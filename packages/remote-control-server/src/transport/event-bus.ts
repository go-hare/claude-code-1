import { log, error as logError } from '../logger'

export interface SessionEvent {
  id: string
  sessionId: string
  agentId?: string
  type: string
  payload: unknown
  direction: 'inbound' | 'outbound'
  seqNum: number
  createdAt: number
}

type Subscriber = (event: SessionEvent) => void

const MAX_EVENTS_PER_BUS = 5000

export class EventBus {
  private subscribers = new Set<Subscriber>()
  private workerStatusSubscribers = new Set<(connected: boolean) => void>()
  private events: SessionEvent[] = []
  private seqNum = 0
  private closed = false
  private workerConnected = false

  subscribe(callback: Subscriber): () => void {
    this.subscribers.add(callback)
    return () => this.subscribers.delete(callback)
  }

  subscribeWorkerStatus(callback: (connected: boolean) => void): () => void {
    this.workerStatusSubscribers.add(callback)
    return () => this.workerStatusSubscribers.delete(callback)
  }

  setWorkerConnected(connected: boolean): void {
    if (this.closed || this.workerConnected === connected) return
    this.workerConnected = connected
    for (const cb of this.workerStatusSubscribers) {
      try {
        cb(connected)
      } catch (err) {
        logError(`[RC-DEBUG] bus worker status subscriber error:`, err)
      }
    }
  }

  isWorkerConnected(): boolean {
    return this.workerConnected
  }

  subscriberCount(): number {
    return this.subscribers.size
  }

  publish(event: Omit<SessionEvent, 'seqNum' | 'createdAt'>): SessionEvent {
    if (this.closed) throw new Error('EventBus is closed')
    const full: SessionEvent = {
      ...event,
      seqNum: ++this.seqNum,
      createdAt: Date.now(),
    }
    this.events.push(full)
    // Evict oldest events when exceeding limit
    if (this.events.length > MAX_EVENTS_PER_BUS) {
      this.events = this.events.slice(-Math.floor(MAX_EVENTS_PER_BUS / 2))
    }
    log(
      `[RC-DEBUG] bus publish: sessionId=${event.sessionId} type=${event.type} dir=${event.direction} seq=${full.seqNum} subscribers=${this.subscribers.size}`,
      event.type === 'error' ? `payload=${JSON.stringify(event.payload)}` : '',
    )
    for (const cb of this.subscribers) {
      try {
        cb(full)
      } catch (err) {
        logError(`[RC-DEBUG] bus subscriber error:`, err)
      }
    }
    return full
  }

  getLastSeqNum(): number {
    return this.seqNum
  }

  getEventsSince(seqNum: number): SessionEvent[] {
    const idx = this.events.findIndex(e => e.seqNum > seqNum)
    if (idx === -1) return []
    return this.events.slice(idx)
  }

  close() {
    this.closed = true
    this.subscribers.clear()
    this.workerStatusSubscribers.clear()
  }
}

/** Global registry of per-session event buses */
const buses = new Map<string, EventBus>()

export function getEventBus(sessionId: string): EventBus {
  let bus = buses.get(sessionId)
  if (!bus) {
    bus = new EventBus()
    buses.set(sessionId, bus)
  }
  return bus
}

export function removeEventBus(sessionId: string) {
  const bus = buses.get(sessionId)
  if (bus) {
    bus.close()
    buses.delete(sessionId)
  }
}

export function getAllEventBuses(): Map<string, EventBus> {
  return buses
}

/** Global registry of per-channel-group ACP event buses */
const acpBuses = new Map<string, EventBus>()

export function getAcpEventBus(channelGroupId: string): EventBus {
  let bus = acpBuses.get(channelGroupId)
  if (!bus) {
    bus = new EventBus()
    acpBuses.set(channelGroupId, bus)
  }
  return bus
}
