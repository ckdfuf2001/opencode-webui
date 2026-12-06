export interface RetryState {
  sessionId: string
  attempt: number
  message: string
  next: number
}

const retries = new Map<string, RetryState>()

export function setRetry(state: RetryState): void {
  retries.set(state.sessionId, state)
}

export function clearRetry(sessionId: string): void {
  retries.delete(sessionId)
}

export function listRetries(): RetryState[] {
  return [...retries.values()]
}
