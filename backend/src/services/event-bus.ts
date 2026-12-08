import { EventEmitter } from 'node:events'

export type WebuiEventName =
  | 'session.status'
  | 'session.turn-end'
  | 'session.retry'
  | 'file.changed'
  | 'tool.ended'
  | 'permission.asked'
  | 'permission.resolved'
  | 'question.asked'
  | 'question.resolved'
  | 'queue.changed'
  | 'messages.changed'
  | 'opencode.health'

export interface WebuiEvent {
  id: number
  name: WebuiEventName
  payload: unknown
  at: number
}

export class WebuiEventBus {
  private emitter = new EventEmitter()
  private nextId = 1

  on(listener: (event: WebuiEvent) => void): () => void {
    this.emitter.on('event', listener)
    return () => this.emitter.off('event', listener)
  }

  emit(name: WebuiEventName, payload: unknown): WebuiEvent {
    const event: WebuiEvent = { id: this.nextId++, name, payload, at: Date.now() }
    this.emitter.emit('event', event)
    return event
  }

  listenerCount(): number {
    return this.emitter.listenerCount('event')
  }
}

export const webuiEventBus = new WebuiEventBus()

export function emitWebuiEvent(name: WebuiEventName, payload: unknown): WebuiEvent {
  return webuiEventBus.emit(name, payload)
}
