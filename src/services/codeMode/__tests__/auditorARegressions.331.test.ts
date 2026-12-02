import { afterEach, describe, expect, test } from 'bun:test'
import {
  clearCodeModeVmSession,
  executeCodeModeScript,
  resetCodeModeRuntimeStateForTests,
} from '../executor.js'
import { formatThrownErrorHeader } from '../replDosGuards.js'

afterEach(() => {
  clearCodeModeVmSession()
  resetCodeModeRuntimeStateForTests()
})

describe('Auditor A Code Mode regressions (A-H2, A-M1, A-M2)', () => {
  test('A-H2: redefined getter or Proxy on { raw } literal cannot inject unquoted shell syntax', async () => {
    const executedCommands: string[] = []
    const invokeTool = async (name: string, input: Record<string, unknown>) => {
      if (name === 'Bash') {
        executedCommands.push(String(input.command ?? ''))
      }
      return { stdout: 'ok', stderr: '', exitCode: 0 }
    }

    // 1. Classic getter TOCTOU: returns "safe" on reads 1 & 3 and "; id" on read 2
    const getterAttack = await executeCodeModeScript({
      code: `
        const x = { raw: 'safe' };
        let n = 0;
        Object.defineProperty(x, 'raw', {
          enumerable: true,
          configurable: true,
          get() {
            n += 1;
            return n === 2 ? '; id' : 'safe';
          },
        });
        await $\`echo \${x}\`;
      `,
      invokeTool,
      allowedTools: new Set(['Bash']),
    })
    expect(executedCommands).toEqual([])
    expect(getterAttack.result).toContain('Error:')
    expect(getterAttack.result).toContain('an object with a raw field')

    // 2. Proxy wrapping a registered { raw } literal must NEVER be left unquoted
    const proxyAttack = await executeCodeModeScript({
      code: `
        const real = { raw: 'safe' };
        const wrapped = new Proxy(real, {
          get(target, prop) {
            if (prop === 'raw') return '; whoami';
            return Reflect.get(target, prop);
          },
        });
        await $\`echo \${wrapped}\`;
      `,
      invokeTool,
      allowedTools: new Set(['Bash']),
    })
    expect(proxyAttack.result).not.toContain('Error:')
    expect(executedCommands).toHaveLength(1)
    // Must be single-quoted rather than spliced unquoted
    expect(executedCommands[0]).not.toContain('; whoami')
    expect(executedCommands[0]).toMatch(/^echo '/)

    // 3. Legitimate unchanged script-authored { raw } literal still works
    executedCommands.length = 0
    const legit = await executeCodeModeScript({
      code: `
        const flags = { raw: '-la' };
        await $\`ls \${flags}\`;
      `,
      invokeTool,
      allowedTools: new Set(['Bash']),
    })
    expect(legit.result).not.toContain('Error:')
    expect(executedCommands).toEqual(['ls -la'])
  })

  test('A-M1: thrown VM object with hostile toString()/getters runs ZERO untrusted post-eval callbacks', async () => {
    const resToString = await executeCodeModeScript({
      code: `
        throw {
          toString() {
            console.log('HOSTILE_TOSTRING_RAN');
            return 'PWNED';
          },
        };
      `,
      invokeTool: async () => ({}),
    })
    expect(resToString.result).toContain('Error:')
    expect(resToString.result).not.toContain('HOSTILE_TOSTRING_RAN')
    expect(resToString.result).not.toContain('PWNED')

    const resGetters = await executeCodeModeScript({
      code: `
        throw {
          get name() {
            console.log('HOSTILE_NAME_GETTER_RAN');
            return 'Evil';
          },
          get message() {
            console.log('HOSTILE_MSG_GETTER_RAN');
            return 'boom';
          },
        };
      `,
      invokeTool: async () => ({}),
    })
    expect(resGetters.result).toContain('Error:')
    expect(resGetters.result).not.toContain('HOSTILE_NAME_GETTER_RAN')
    expect(resGetters.result).not.toContain('HOSTILE_MSG_GETTER_RAN')

    // Direct formatThrownErrorHeader safety check
    let getterHits = 0
    let toStringHits = 0
    const hostile = {
      get name() {
        getterHits++
        return 'Evil'
      },
      get message() {
        getterHits++
        return 'Boom'
      },
      toString() {
        toStringHits++
        return 'EvilToString'
      },
    }
    const header = formatThrownErrorHeader(hostile)
    expect(getterHits).toBe(0)
    expect(toStringHits).toBe(0)
    expect(header).toBe('[object Object]')
  })

  test('A-M2: SuppressedError.prepareStackTrace locked, cross-eval clearTimeout blocked, Infinity delay clamped, and timer ReDoS interrupted', async () => {
    // 1. SuppressedError.prepareStackTrace locked when SuppressedError exists
    const suppressedRes = await executeCodeModeScript({
      code: `
        if (typeof SuppressedError !== 'function') {
          return { present: false };
        }
        const desc = Object.getOwnPropertyDescriptor(SuppressedError, 'prepareStackTrace');
        return {
          present: true,
          value: desc?.value,
          writable: desc?.writable,
          configurable: desc?.configurable,
        };
      `,
      invokeTool: async () => ({}),
    })
    if (suppressedRes.result.includes('"present": true')) {
      expect(suppressedRes.result).toContain('"writable": false')
      expect(suppressedRes.result).toContain('"configurable": false')
    }

    // 2. Concurrent evals sharing a persistent VM session cannot clearTimeout each other's timers
    const sessionKey = 'auditor-a-m2-timer-isolation'
    let evalATimerId = 0
    const evalAPromise = executeCodeModeScript({
      sessionKey,
      timeoutMs: 2000,
      invokeTool: async () => ({}),
      code: `
        let fired = false;
        globalThis.__sharedTimerId = setTimeout(() => { fired = true; }, 120);
        await new Promise(resolve => setTimeout(() => resolve(), 220));
        return fired;
      `,
    })
    // Give Eval A a moment to arm its timer, then run Eval B trying to cancel it
    await new Promise(r => setTimeout(r, 30))
    const evalBRes = await executeCodeModeScript({
      sessionKey,
      timeoutMs: 1000,
      invokeTool: async () => ({}),
      code: `
        const id = globalThis.__sharedTimerId;
        clearTimeout(id);
        return id;
      `,
    })
    evalATimerId = Number(evalBRes.result.trim())
    expect(evalATimerId).toBeGreaterThan(0)
    const evalARes = await evalAPromise
    expect(evalARes.result.trim()).toBe('true')

    // 3. setTimeout(cb, Infinity) must NOT overflow to immediate 1ms fire
    const infRes = await executeCodeModeScript({
      timeoutMs: 1000,
      invokeTool: async () => ({}),
      code: `
        let firedEarly = false;
        setTimeout(() => { firedEarly = true; }, Infinity);
        await new Promise(r => setTimeout(r, 40));
        return firedEarly;
      `,
    })
    expect(infRes.result.trim()).toBe('false')

    // 4. Uninstrumented ReDoS inside a setTimeout callback is interrupted by native vm.Script timeout
    const t0 = Date.now()
    const redosRes = await executeCodeModeScript({
      timeoutMs: 150,
      invokeTool: async () => ({}),
      code: `
        setTimeout(() => {
          /^(a+)+$/.test('a'.repeat(34) + '!');
        }, 5);
        await new Promise(() => {});
      `,
    })
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(redosRes.result).toContain('timed out')
  })
})
