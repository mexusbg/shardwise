import type { Collection, Document, FindCursor } from 'mongodb'
import { compareKeys, compareVal, docVal, LIST, NULL, own, T, valueAt, valuesAt } from './raw'
import type { Val } from './raw'
import type { Source } from './reader'
import { asRaw, byIds, idOf, keeping, rawFind, valKey } from './server'

/*
 * A query has one collation, for its filter and its order alike. In a collection with a collation of its own the
 * filter must mean what it means in every other query there ("rome" finds "Rome"), while a comparison needs the
 * order of the bytes. So the matching documents are found first, sorted here, and then read in that order.
 */

const PLAIN = new Set(['ObjectId', 'Long', 'Int32', 'Double', 'Decimal128', 'Timestamp', 'Binary', 'MinKey', 'MaxKey', 'BSONRegExp'])

/** Holds a filter anything that a collation reads in its own way? */
export function hasText(v: unknown): boolean {
  if (typeof v === 'string') return true
  if (!v || typeof v !== 'object' || v instanceof Date || v instanceof RegExp) return false
  const type = (v as { _bsontype?: string })._bsontype
  if (type) return !PLAIN.has(type)
  return (Array.isArray(v) ? v : v instanceof Map ? [...v.values()] : Object.values(v)).some(hasText)
}

const PORTION_BYTES = 8 * 1024 * 1024
const PORTION_DOCS = 1000

interface Found {
  id: Val
  key: Val[]
}

export class OwnOrder implements Source {
  private list: Found[] | null = null
  private cursor: FindCursor<Buffer> | null = null
  private at = 0
  /** Documents of the next portion; follows from the size of the last one. */
  private size = 20
  private closed = false

  constructor(
    private coll: Collection<Document>,
    private filter: Document,
    private fields: string[],
    private segs: Buffer[][],
    private limit: number
  ) {}

  /** Where the server's sort puts a document: a list goes by its smallest item. */
  private place(doc: Buffer): Val[] {
    return this.segs.map((s, i) => {
      try {
        const v = valueAt(doc, s)
        if (v !== LIST) return own(v)
        const items = valuesAt(docVal(doc), this.fields[i].split('.')).filter((x) => x.type !== T.array)
        return items.length ? own(items.reduce((a, b) => (compareVal(b, a) < 0 ? b : a))) : { ...NULL, type: T.undefined }
      } catch {
        return NULL
      }
    })
  }

  private async find(): Promise<Found[]> {
    const byId = this.fields.length === 1 && this.fields[0] === '_id'
    this.cursor = rawFind(this.coll, this.filter, { projection: { ...keeping(this.fields), _id: 1 } })
    const out: Found[] = []
    for await (const d of this.cursor) {
      const doc = asRaw(d)
      const id = idOf(doc)
      if (!id) throw new Error(`${this.coll.dbName}.${this.coll.collectionName} has documents without _id. With a filter and a collation of its own it cannot be compared`)
      const mine = own(id)
      out.push({ id: mine, key: byId ? [mine] : this.place(doc) })
    }
    out.sort((a, b) => compareKeys(a.key, b.key))
    return this.limit ? out.slice(0, this.limit) : out
  }

  async next(): Promise<Buffer[] | null> {
    this.list ??= await this.find()
    while (!this.closed && this.at < this.list.length) {
      const part = this.list.slice(this.at, this.at + this.size)
      this.at += part.length
      const docs = await byIds(this.coll, part.map((x) => x.id))
      // One that is gone by now is left out.
      const out = part.flatMap((x) => docs.get(valKey(x.id)) ?? [])
      if (!out.length) continue
      const bytes = out.reduce((n, d) => n + d.length, 0)
      this.size = Math.max(1, Math.min(PORTION_DOCS, Math.floor((PORTION_BYTES * out.length) / bytes)))
      return out
    }
    return null
  }

  async close(): Promise<void> {
    this.closed = true
    await this.cursor?.close()
  }
}
