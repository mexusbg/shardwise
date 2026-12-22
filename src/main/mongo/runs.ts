import { setTimeout as sleep } from 'timers/promises'
import type { Document, MongoClient } from 'mongodb'
import { stoppedMessage, timeLimitMessage } from '@shared/queryRuns'
import type { RunRef } from '@shared/queryRuns'

/** Passed to every read of a run that the user may stop. */
export interface RunOptions {
  signal?: AbortSignal
  /** Marks the operations of the run on the server, so that exactly these can be ended. */
  comment?: string
  /** Time limit in milliseconds; 0 or missing = none. */
  maxTimeMS?: number
}

const isTimeLimitError = (e: unknown): boolean => {
  const err = e as { code?: unknown; codeName?: string }
  return err?.code === 50 || err?.codeName === 'MaxTimeMSExpired'
}

/** An explain that ran into its time limit answers with half a report instead of an error. */
export function checkExplain(report: Document): Document {
  const inspect = (v: unknown, depth: number): void => {
    if (!v || typeof v !== 'object' || depth > 6) return
    const o = v as Record<string, unknown>
    if (o.executionSuccess === false && Number(o.errorCode) === 50) throw Object.assign(new Error(String(o.errorMessage ?? 'operation exceeded time limit')), { code: 50 })
    for (const x of Object.values(o)) inspect(x, depth + 1)
  }
  inspect(report, 0)
  return report
}

/** When the server is asked again for operations of a stopped run: one may only just be starting. */
const KILL_DELAYS = [0, 250, 1000, 3000]

/** Ends the operations that carry this comment. Users may see and end their own operations without a special role. */
export async function killByComment(client: MongoClient, comment: string): Promise<number> {
  const admin = client.db('admin')
  const ops = await admin
    .aggregate([
      { $currentOp: { allUsers: false, idleConnections: false } },
      { $match: { $or: [{ 'command.comment': comment }, { 'command.explain.comment': comment }, { 'cursor.originatingCommand.comment': comment }] } },
      { $project: { opid: 1 } }
    ])
    .toArray()
  await Promise.all(ops.map((o) => admin.command({ killOp: 1, op: o.opid }).catch(() => {})))
  return ops.length
}

/** The reads the user is waiting for. Stopping one ends it here at once and on the server right after. */
export class QueryRuns {
  private active = new Map<string, { connId: string; ctl: AbortController; comment: string }>()

  /**
   * `client` gives the driver's client without the read-only guard, which refuses killOp: only operations started
   * here are ended with it, also on a read-only connection.
   */
  constructor(private client: (connId: string) => MongoClient) {}

  async run<T>(connId: string, ref: RunRef | undefined, limitMS: number, fn: (o: RunOptions) => Promise<T>): Promise<T> {
    if (!ref) return fn({ maxTimeMS: limitMS })
    const maxTimeMS = ref.maxTimeMS ?? limitMS
    const ctl = new AbortController()
    const comment = `shardwise ${ref.id}`
    this.active.set(ref.id, { connId, ctl, comment })
    const stopped = new Promise<never>((_, reject) => ctl.signal.addEventListener('abort', () => reject(new Error(stoppedMessage())), { once: true }))
    stopped.catch(() => {})
    try {
      const work = fn({ signal: ctl.signal, comment, maxTimeMS })
      work.catch(() => {})
      return await Promise.race([work, stopped])
    } catch (e) {
      if (ctl.signal.aborted) throw new Error(stoppedMessage())
      if (isTimeLimitError(e)) throw new Error(timeLimitMessage(maxTimeMS))
      throw e
    } finally {
      this.active.delete(ref.id)
    }
  }

  /** False when the run is over already. */
  stop(id: string): boolean {
    const r = this.active.get(id)
    if (!r) return false
    r.ctl.abort(new Error(stoppedMessage()))
    void this.kill(r.connId, r.comment)
    return true
  }

  stopConnection(connId: string): void {
    for (const [id, r] of this.active) if (r.connId === connId) this.stop(id)
  }

  private async kill(connId: string, comment: string): Promise<void> {
    for (const ms of KILL_DELAYS) {
      if (ms) await sleep(ms, undefined, { ref: false })
      try {
        await killByComment(this.client(connId), comment)
      } catch {
        // Not allowed or not connected any more: the closed connection ends the operation then.
        return
      }
    }
  }
}
