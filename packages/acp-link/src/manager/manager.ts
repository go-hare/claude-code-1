import { type ChildProcess, spawn } from 'node:child_process'
import type { Readable } from 'node:stream'
import type { AcpInstance, InstanceSummary, LogEntry } from './types.js'

function log(tag: string, msg: string) {
  const ts = new Date().toISOString()
  console.log(`[${ts}] [${tag}] ${msg}`)
}

const MAX_LOG_LINES = 2000
const SHUTDOWN_TIMEOUT_MS = 5000

interface ManagedProcess {
  child: ChildProcess
  exited?: Promise<number>
  stopping?: boolean
}

function waitForChildExit(child: ChildProcess): Promise<number> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode ?? 1)
  }
  return new Promise<number>(resolve => {
    let settled = false
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      resolve(code ?? 1)
    }
    child.once('error', () => finish(1))
    child.once('exit', code => finish(code))
    child.once('close', code => finish(code))
  })
}

export class ProcessManager {
  private instances = new Map<string, AcpInstance>()
  private processes = new Map<string, ManagedProcess>()

  create(group: string, command: string): AcpInstance {
    const id = crypto.randomUUID()
    const instance: AcpInstance = {
      id,
      group,
      command,
      status: 'running',
      pid: undefined,
      startTime: Date.now(),
      exitCode: null,
      logs: [],
      subscribers: new Set(),
    }

    const args = this.parseCommand(command)
    const fullArgs = ['--group', group, ...args]

    const child = spawn('acp-link', fullArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ACP_CHILD: '1' },
    })

    const exited = new Promise<number>(resolve => {
      child.once('error', () => resolve(1))
      child.once('close', code => resolve(code ?? 1))
    })

    instance.pid = child.pid
    this.instances.set(id, instance)
    const managed: ManagedProcess = { child, exited, stopping: false }
    this.processes.set(id, managed)
    log(
      'manager',
      `created instance ${id.slice(0, 8)} group=${group} pid=${child.pid} cmd="acp-link ${fullArgs.join(' ')}"`,
    )

    this.pipeStream(child.stdout, id, 'stdout')
    this.pipeStream(child.stderr, id, 'stderr')

    void exited.then(code => {
      instance.status = managed.stopping || code === 0 ? 'stopped' : 'failed'
      instance.exitCode = code
      instance.pid = undefined
      this.processes.delete(id)
      log(
        'manager',
        `instance ${id.slice(0, 8)} ${instance.status} exit=${code}`,
      )
      this.notifyStatus(instance)
    })

    return instance
  }

  async stop(
    id: string,
    timeoutMs: number = SHUTDOWN_TIMEOUT_MS,
  ): Promise<boolean> {
    const managed = this.processes.get(id)
    if (!managed) return false
    const inst = this.instances.get(id)
    log(
      'manager',
      `stopping instance ${id.slice(0, 8)} pid=${managed.child.pid}`,
    )
    managed.stopping = true
    const exitPromise = managed.exited ?? waitForChildExit(managed.child)
    managed.exited = exitPromise
    try {
      managed.child.kill('SIGTERM')
    } catch {}

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>(resolve => {
      timeoutTimer = setTimeout(() => resolve('timeout'), timeoutMs)
      timeoutTimer.unref?.()
    })
    try {
      const outcome = await Promise.race([exitPromise.catch(() => 1), timeout])
      if (
        outcome === 'timeout' &&
        managed.child.exitCode === null &&
        managed.child.signalCode === null
      ) {
        try {
          managed.child.kill('SIGKILL')
          log('manager', `sent SIGKILL to ${id.slice(0, 8)}`)
        } catch {}
        let killTimer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            exitPromise.catch(() => 1),
            new Promise<void>(resolve => {
              killTimer = setTimeout(resolve, 1000)
              killTimer.unref?.()
            }),
          ])
        } finally {
          if (killTimer !== undefined) clearTimeout(killTimer)
        }
      }
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    }

    this.processes.delete(id)
    if (inst) {
      inst.status = 'stopped'
      inst.exitCode = managed.child.exitCode ?? 1
      inst.pid = undefined
    }
    return true
  }

  remove(id: string): boolean {
    const instance = this.instances.get(id)
    if (!instance) return false
    if (instance.status === 'running' || this.processes.has(id)) return false
    instance.subscribers.clear()
    this.instances.delete(id)
    log('manager', `removed instance ${id.slice(0, 8)} group=${instance.group}`)
    return true
  }

  list(): InstanceSummary[] {
    return Array.from(this.instances.values()).map(this.toSummary)
  }

  get(id: string): AcpInstance | undefined {
    return this.instances.get(id)
  }

  subscribe(id: string, callback: (entry: LogEntry) => void): () => void {
    const instance = this.instances.get(id)
    if (!instance) return () => {}
    instance.subscribers.add(callback)
    return () => instance.subscribers.delete(callback)
  }

  async shutdownAll(): Promise<void> {
    const running = Array.from(this.processes.entries())
    if (running.length === 0) return

    log('manager', `shutting down ${running.length} running instance(s)...`)
    for (const [id, managed] of running) {
      managed.stopping = true
      const inst = this.instances.get(id)
      if (inst) {
        inst.status = 'stopped'
      }
      try {
        managed.child.kill('SIGTERM')
        log(
          'manager',
          `sent SIGTERM to ${id.slice(0, 8)} pid=${managed.child.pid}`,
        )
      } catch {
        // already dead
      }
    }

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>(resolve => {
      timeoutTimer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)
      timeoutTimer.unref?.()
    })
    try {
      await Promise.race([
        Promise.all(
          running.map(([, managed]) =>
            (managed.exited ?? waitForChildExit(managed.child)).catch(() => {}),
          ),
        ),
        timeout,
      ])
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
      }
    }

    for (const [id, managed] of running) {
      if (
        managed.child.exitCode !== null ||
        managed.child.signalCode !== null
      ) {
        continue
      }
      try {
        managed.child.kill('SIGKILL')
        log('manager', `sent SIGKILL to ${id.slice(0, 8)}`)
      } catch {
        // already dead
      }
    }
    log('manager', 'all instances shut down')
  }

  private parseCommand(command: string): string[] {
    const args: string[] = []
    let current = ''
    let inQuote: string | null = null

    for (const ch of command) {
      if (inQuote) {
        if (ch === inQuote) {
          inQuote = null
        } else {
          current += ch
        }
      } else if (ch === '"' || ch === "'") {
        inQuote = ch
      } else if (ch === ' ' || ch === '\t') {
        if (current) {
          args.push(current)
          current = ''
        }
      } else {
        current += ch
      }
    }
    if (current) args.push(current)
    return args
  }

  private pipeStream(
    readable: Readable | null,
    instanceId: string,
    stream: 'stdout' | 'stderr',
  ) {
    if (!readable) return
    const decoder = new TextDecoder()
    let buffer = ''

    readable.on('data', (chunk: Buffer | Uint8Array) => {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line) this.appendLog(instanceId, line, stream)
      }
    })
    readable.on('end', () => {
      const tail = buffer + decoder.decode()
      if (tail) this.appendLog(instanceId, tail, stream)
    })
    readable.on('error', () => {
      // stream ended or error
    })
  }

  private appendLog(
    instanceId: string,
    text: string,
    stream: 'stdout' | 'stderr',
  ) {
    const instance = this.instances.get(instanceId)
    if (!instance) return

    const entry: LogEntry = { timestamp: Date.now(), stream, text }
    instance.logs.push(entry)
    if (instance.logs.length > MAX_LOG_LINES) {
      instance.logs.splice(0, instance.logs.length - MAX_LOG_LINES)
    }

    for (const sub of instance.subscribers) {
      try {
        sub(entry)
      } catch {
        // subscriber error, remove it
        instance.subscribers.delete(sub)
      }
    }
  }

  private notifyStatus(instance: AcpInstance) {
    const statusEntry: LogEntry = {
      timestamp: Date.now(),
      stream: 'stderr',
      text: `[${instance.status}] exit code: ${instance.exitCode}`,
    }
    for (const sub of instance.subscribers) {
      try {
        sub(statusEntry)
      } catch {
        instance.subscribers.delete(sub)
      }
    }
  }

  private toSummary(inst: AcpInstance): InstanceSummary {
    return {
      id: inst.id,
      group: inst.group,
      command: inst.command,
      status: inst.status,
      pid: inst.pid,
      startTime: inst.startTime,
      exitCode: inst.exitCode,
    }
  }
}
