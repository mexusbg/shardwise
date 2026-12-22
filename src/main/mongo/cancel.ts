import type { ClientSession, MongoClient } from 'mongodb'

/** Work of the window that can be stopped: every run has an id chosen by the window. */
export class CancelableRuns {
  private runs = new Map<string, AbortController>()

  /** Runs `work` with a signal that `cancel(id)` triggers; without an id it cannot be stopped. */
  async run<T>(id: string | undefined, work: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    if (!id) return work()
    const abort = new AbortController()
    this.runs.set(id, abort)
    try {
      return await work(abort.signal)
    } catch (e) {
      throw abort.signal.aborted && !(e instanceof StillRunning) ? new Error(CANCELLED) : e
    } finally {
      if (this.runs.get(id) === abort) this.runs.delete(id)
    }
  }

  cancel(id: string): void {
    this.runs.get(id)?.abort()
  }
}

export const CANCELLED = 'Stopped'

/** The window no longer waits, but the server could not be told to stop. */
export class StillRunning extends Error {
  constructor(reason: string) {
    super(`No longer waiting, but the server goes on until it is done or reaches the time limit: ${reason}`)
    this.name = 'StillRunning'
  }
}

/**
 * Runs `work` in a session of its own and ends that session on the server when `signal` is aborted. Closing the
 * connection alone stops pipelines, but not an explain or a map-reduce: those go on until they are done. Every user
 * may end its own sessions. A read-only connection does not send the command; then this fails with StillRunning.
 */
export async function inOwnSession<T>(client: MongoClient, signal: AbortSignal | undefined, work: (session?: ClientSession) => Promise<T>): Promise<T> {
  if (!signal) return work()
  signal.throwIfAborted()
  const session = client.startSession()
  let killed: Promise<StillRunning | undefined> | undefined
  const kill = (): void => {
    killed = client
      .db('admin')
      .command({ killSessions: [session.id] })
      .then(
        () => undefined,
        (e: Error) => new StillRunning(e.message)
      )
  }
  signal.addEventListener('abort', kill, { once: true })
  try {
    return await work(session)
  } catch (e) {
    throw (await killed) ?? e
  } finally {
    signal.removeEventListener('abort', kill)
    await killed
    await session.endSession().catch(() => {})
  }
}
