import type { FindCursor } from 'mongodb'
import type { UnpairedReason } from '@shared/compareApi'
import { compareKeys, LIST, valText, valueAt } from './raw'
import type { Val } from './raw'
import { asRaw } from './server'

/** Documents of one side with the same match values (nearly always one). */
export interface Group {
  key: Val[]
  docs: Buffer[]
  /** Documents in the group; more than `docs` when the group is too large to hold. */
  count: number
  /** The sample ended inside this group: more documents have these match values. */
  cut?: boolean
}

/** A group is held in memory up to these limits. */
const GROUP_BYTES = 32 * 1024 * 1024
const GROUP_DOCS = 5000

/** Returned by `take` when the next batch has to be awaited first. */
export const WAIT = Symbol('wait')

interface Head {
  doc: Buffer
  key: Val[]
}

/** One side of the merge-join: a cursor sorted by the match fields, read ahead by one batch. */
export class SortedSide {
  private batch: Buffer[] = []
  private pos = 0
  private ahead: Promise<Buffer[] | null> | null = null
  private ended = false
  private head: Head | null = null
  private group: (Group & { bytes: number }) | null = null
  private read = 0
  private cut = false
  /** The sample limit was reached: more documents exist. */
  limited = false

  constructor(
    private cursor: FindCursor<Buffer>,
    private name: string,
    private fields: string[],
    private segs: Buffer[][],
    private limit: number,
    private onOdd: (doc: Buffer, key: Val[], reason: UnpairedReason) => void
  ) {
    this.ahead = this.nextBatch()
    // An error is reported by fill(); until then it must not count as unhandled.
    this.ahead.catch(() => {})
  }

  private async nextBatch(): Promise<Buffer[] | null> {
    return (await this.cursor.hasNext()) ? (this.cursor.readBufferedDocuments() as Buffer[]) : null
  }

  async fill(): Promise<void> {
    if (this.pos < this.batch.length || this.ended) return
    const next = await this.ahead!
    if (!next) {
      this.ended = true
      this.batch = []
      return
    }
    this.batch = next
    this.pos = 0
    this.ahead = this.nextBatch()
    this.ahead.catch(() => {})
  }

  /** The next document that has a usable key; undefined = await fill(), null = no more. */
  private nextHead(): Head | null | undefined {
    for (;;) {
      if (this.pos >= this.batch.length) return this.ended ? null : undefined
      const doc = asRaw(this.batch[this.pos++])
      const key: Val[] = []
      let odd: UnpairedReason | null = null
      try {
        for (const s of this.segs) {
          const v = valueAt(doc, s)
          if (v === LIST) odd = 'list'
          else key.push(v)
        }
      } catch {
        odd = 'unreadable'
      }
      if (odd) {
        this.onOdd(doc, key, odd)
        continue
      }
      if (this.limit && this.read >= this.limit) {
        this.limited = true
        this.cut = !!this.head && compareKeys(this.head.key, key) === 0
        this.ended = true
        this.batch = []
        return null
      }
      this.read++
      return { doc, key }
    }
  }

  /** The next group, null at the end, or WAIT when fill() has to be awaited first. */
  take(): Group | null | typeof WAIT {
    if (!this.head) {
      const h = this.nextHead()
      if (h === undefined) return WAIT
      if (!h) return null
      this.head = h
    }
    for (;;) {
      const next = this.nextHead()
      if (next === undefined) return WAIT
      const head = this.head
      if (next) {
        const c = compareKeys(head.key, next.key)
        if (c > 0) throw new Error(`The ${this.name} is not sorted as expected near ${this.fields.join(', ')} = ${next.key.map(valText).join(', ')}; it may have changed while it was read. Compare again`)
        if (c === 0) {
          // Copies: a group can span batches, and its documents must not keep whole batches in memory.
          this.group ??= { key: head.key, docs: [Buffer.from(head.doc)], count: 1, bytes: head.doc.length }
          const g = this.group
          g.count++
          g.bytes += next.doc.length
          if (g.bytes <= GROUP_BYTES && g.docs.length < GROUP_DOCS && g.docs.length === g.count - 1) g.docs.push(Buffer.from(next.doc))
          this.head = next
          continue
        }
      }
      const out: Group = this.group ?? { key: head.key, docs: [head.doc], count: 1 }
      this.group = null
      this.head = next
      if (!next && this.cut) out.cut = true
      return out
    }
  }

  close(): Promise<void> {
    return this.cursor.close().catch(() => {})
  }
}
