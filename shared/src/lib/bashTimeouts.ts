export const BASH_DEFAULT_TIMEOUT_MS = 120_000
export const BASH_MAX_TIMEOUT_MS = 600_000
export const BASH_GRACE_MS = 5_000

export function bashTimeoutMs(rawTimeout: number | null): number {
  const t =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : BASH_DEFAULT_TIMEOUT_MS
  return Math.min(t, BASH_MAX_TIMEOUT_MS)
}
