/**
 * Loads one list per key, a few at a time, and remembers the results for a while. Used to search the collections of
 * databases that have not been opened in the tree: a server can have hundreds, so they are not all asked at once.
 */
export interface ListState<T> {
  lists: Record<string, T>
  /** Message by key. */
  failed: Record<string, string>
  /** Keys asked for last, minus the ones answered or failed. */
  pending: number
  /** How many keys were asked for last. */
  total: number
}

export const emptyListState = <T>(): ListState<T> => ({ lists: {}, failed: {}, pending: 0, total: 0 })

export interface ListLoaderOptions {
  /** Calls running at the same time. */
  limit?: number
  /** Results older than this are asked for again (the old one stays until the new one arrives). */
  ttlMs?: number
  now?: () => number
}

export class ListLoader<T> {
  private state = emptyListState<T>()
  private at = new Map<string, number>()
  private wanted: string[] = []
  private queue: string[] = []
  private running = new Set<string>()
  private readonly limit: number
  private readonly ttl: number
  private readonly now: () => number

  constructor(
    private readonly fetch: (key: string) => Promise<T>,
    private readonly changed: (s: ListState<T>) => void,
    o: ListLoaderOptions = {}
  ) {
    this.limit = o.limit ?? 4
    this.ttl = o.ttlMs ?? 60_000
    this.now = o.now ?? Date.now
  }

  /** Load these keys (known, fresh ones are kept). Keys not in the list are forgotten and no longer waited for. */
  want(keys: readonly string[], retryFailed = false): void {
    const set = new Set(keys)
    const keep = <V>(r: Record<string, V>): Record<string, V> => Object.fromEntries(Object.entries(r).filter(([k]) => set.has(k)))
    this.state = { ...this.state, lists: keep(this.state.lists), failed: retryFailed ? {} : keep(this.state.failed) }
    for (const k of [...this.at.keys()]) if (!set.has(k)) this.at.delete(k)
    this.wanted = [...set]
    this.queue = this.wanted.filter((k) => !this.running.has(k) && !(k in this.state.failed) && !this.fresh(k))
    this.emit()
    this.pump()
  }

  /** Give up on what has not started yet; running calls finish and their results are kept. */
  stop(): void {
    this.queue = []
    this.wanted = this.wanted.filter((k) => k in this.state.lists || k in this.state.failed || this.running.has(k))
    this.emit()
  }

  private fresh(k: string): boolean {
    const t = this.at.get(k)
    return t !== undefined && this.now() - t < this.ttl
  }

  private emit(): void {
    const open = (k: string): boolean => (this.running.has(k) || this.queue.includes(k)) && !(k in this.state.lists)
    this.state = { ...this.state, total: this.wanted.length, pending: this.wanted.filter(open).length }
    this.changed(this.state)
  }

  private pump(): void {
    while (this.running.size < this.limit && this.queue.length) {
      const k = this.queue.shift()!
      this.running.add(k)
      this.fetch(k)
        .then(
          (list) => {
            if (!this.wanted.includes(k)) return
            this.at.set(k, this.now())
            const { [k]: _gone, ...failed } = this.state.failed
            this.state = { ...this.state, lists: { ...this.state.lists, [k]: list }, failed }
          },
          (e: unknown) => {
            if (!this.wanted.includes(k)) return
            this.state = { ...this.state, failed: { ...this.state.failed, [k]: e instanceof Error ? e.message : String(e) } }
          }
        )
        .finally(() => {
          this.running.delete(k)
          this.emit()
          this.pump()
        })
    }
  }
}

/** Run `work` for every item, at most `limit` at a time; stops starting new ones once `cancelled` says so. */
export async function eachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>, cancelled: () => boolean = () => false): Promise<void> {
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < items.length && !cancelled()) await work(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}
