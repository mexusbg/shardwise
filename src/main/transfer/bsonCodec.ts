import { isUtf8 } from 'buffer'
import { Binary, BSONSymbol, Code, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp } from 'bson'
import type { DBRef } from 'bson'
import type { LossNotes } from '@shared/lossNotes'
import { bsonTypeTag, dateFromMs, entriesOf, isDateValue, isDocValue, isRegExpValue, ODate, ODbPointer, ODoc, ORegex, toPlainDoc } from '@shared/orderedDoc'
import { isInt32Number, regexParts } from '@shared/bsonText'
import { idElement } from '../mongo/rawBson'

/*
 * BSON bytes ↔ ordered documents. The decoder of the `bson` package builds plain objects, which moves
 * integer-like field names to the front, merges repeated ones and rejects or rewrites unusual values.
 */

const MAX_DEPTH = 250

class Reader {
  constructor(
    private b: Buffer,
    private notes?: LossNotes
  ) {}

  private text(at: number, end: number): string {
    const s = this.b.toString('utf8', at, end)
    // U+FFFD can also be in the data itself: only then look at the bytes.
    if (this.notes && s.includes('\uFFFD') && !isUtf8(this.b.subarray(at, end))) this.notes.add('utf8')
    return s
  }

  /** A string value: int32 length with the final 0, then the text. */
  private str(at: number): { v: string; next: number } {
    const n = this.b.readInt32LE(at)
    if (n < 1 || at + 4 + n > this.b.length) throw new Error('Damaged BSON: a text runs past the end of the document')
    return { v: this.text(at + 4, at + 3 + n), next: at + 4 + n }
  }

  private cstr(at: number): { v: string; next: number } {
    const end = this.b.indexOf(0, at)
    if (end < 0) throw new Error('Damaged BSON: a field name has no end')
    return { v: this.text(at, end), next: end + 1 }
  }

  elements(at: number, depth: number): [string, unknown][] {
    if (depth > MAX_DEPTH) throw new Error(`The document is nested deeper than ${MAX_DEPTH} levels`)
    const size = this.b.readInt32LE(at)
    const end = at + size - 1
    if (size < 5 || end >= this.b.length) throw new Error('Damaged BSON: wrong document length')
    const out: [string, unknown][] = []
    at += 4
    while (at < end) {
      const type = this.b[at]
      const name = this.cstr(at + 1)
      const r = this.value(type, name.next, depth)
      out.push([name.v, r.v])
      at = r.next
    }
    return out
  }

  private value(type: number, at: number, depth: number): { v: unknown; next: number } {
    const b = this.b
    switch (type) {
      case 0x01:
        return { v: new Double(b.readDoubleLE(at)), next: at + 8 }
      case 0x02:
        return this.str(at)
      case 0x03:
        return { v: new ODoc(this.elements(at, depth + 1)), next: at + b.readInt32LE(at) }
      case 0x04:
        return { v: this.elements(at, depth + 1).map((e) => e[1]), next: at + b.readInt32LE(at) }
      case 0x05: {
        const n = b.readInt32LE(at)
        const sub = b[at + 4]
        const next = at + 5 + n
        // The old binary subtype 2 repeats its length inside the data.
        const from = sub === 2 && n >= 4 && b.readInt32LE(at + 5) === n - 4 ? at + 9 : at + 5
        return { v: new Binary(Buffer.from(b.subarray(from, next)), sub), next }
      }
      case 0x06:
        return { v: undefined, next: at }
      case 0x07:
        return { v: new ObjectId(Buffer.from(b.subarray(at, at + 12))), next: at + 12 }
      case 0x08:
        return { v: b[at] !== 0, next: at + 1 }
      case 0x09:
        return { v: dateFromMs(b.readBigInt64LE(at)), next: at + 8 }
      case 0x0a:
        return { v: null, next: at }
      case 0x0b: {
        const p = this.cstr(at)
        const o = this.cstr(p.next)
        return { v: new ORegex(p.v, o.v), next: o.next }
      }
      case 0x0c: {
        const ns = this.str(at)
        return { v: new ODbPointer(ns.v, new ObjectId(Buffer.from(b.subarray(ns.next, ns.next + 12)))), next: ns.next + 12 }
      }
      case 0x0d: {
        const s = this.str(at)
        return { v: new Code(s.v), next: s.next }
      }
      case 0x0e: {
        const s = this.str(at)
        return { v: new BSONSymbol(s.v), next: s.next }
      }
      case 0x0f: {
        const s = this.str(at + 4)
        return { v: new Code(s.v, new ODoc(this.elements(s.next, depth + 1)) as never), next: at + b.readInt32LE(at) }
      }
      case 0x10:
        return { v: new Int32(b.readInt32LE(at)), next: at + 4 }
      case 0x11:
        return { v: new Timestamp({ i: b.readUInt32LE(at), t: b.readUInt32LE(at + 4) }), next: at + 8 }
      case 0x12:
        return { v: new Long(b.readInt32LE(at), b.readInt32LE(at + 4)), next: at + 8 }
      case 0x13:
        return { v: new Decimal128(Buffer.from(b.subarray(at, at + 16))), next: at + 16 }
      case 0x7f:
        return { v: new MaxKey(), next: at }
      case 0xff:
        return { v: new MinKey(), next: at }
    }
    throw new Error(`Unknown BSON type 0x${type.toString(16)}`)
  }
}

/** The document of BSON bytes, nothing changed (texts that are not valid UTF-8 are counted in `notes`). */
export function decodeBson(bytes: Buffer, notes?: LossNotes): ODoc {
  return new ODoc(new Reader(bytes, notes).elements(0, 0))
}

class Writer {
  private b = Buffer.allocUnsafe(1024)
  private n = 0

  constructor(private notes?: LossNotes) {}

  private room(extra: number): void {
    if (this.n + extra <= this.b.length) return
    const next = Buffer.allocUnsafe(Math.max(this.b.length * 2, this.n + extra))
    this.b.copy(next, 0, 0, this.n)
    this.b = next
  }

  private byte(v: number): void {
    this.room(1)
    this.b[this.n++] = v
  }

  private int(v: number): void {
    this.room(4)
    this.n = this.b.writeInt32LE(v, this.n)
  }

  private bytes(v: Uint8Array): void {
    this.room(v.length)
    this.b.set(v, this.n)
    this.n += v.length
  }

  private utf8(s: string): void {
    if (this.notes && !(s as string & { isWellFormed(): boolean }).isWellFormed()) this.notes.add('surrogate')
    const max = s.length * 3
    this.room(max)
    this.n += this.b.write(s, this.n, max, 'utf8')
  }

  private str(s: string): void {
    this.int(0)
    const at = this.n
    this.utf8(s)
    this.byte(0)
    this.b.writeInt32LE(this.n - at, at - 4)
  }

  private cstr(s: string, what: string): void {
    if (s.includes('\0')) throw new Error(`${what} contains a zero character, which MongoDB cannot store`)
    this.utf8(s)
    this.byte(0)
  }

  document(entries: Iterable<[string, unknown]>, depth: number): void {
    if (depth > MAX_DEPTH) throw new Error(`The document is nested deeper than ${MAX_DEPTH} levels`)
    const at = this.n
    this.int(0)
    for (const [k, v] of entries) this.element(k, v, depth)
    this.byte(0)
    this.b.writeInt32LE(this.n - at, at)
  }

  private element(name: string, v: unknown, depth: number): void {
    const typeAt = this.n
    this.byte(0)
    this.cstr(name, `The field name ${JSON.stringify(name)}`)
    this.b[typeAt] = this.value(v, depth)
  }

  private double(v: number): number {
    this.room(8)
    this.n = this.b.writeDoubleLE(v, this.n)
    return 0x01
  }

  private int64(v: bigint): void {
    this.room(8)
    this.n = this.b.writeBigInt64LE(BigInt.asIntN(64, v), this.n)
  }

  /** Writes the value and returns its BSON type. */
  private value(v: unknown, depth: number): number {
    if (v === null) return 0x0a
    if (v === undefined) return 0x06
    switch (typeof v) {
      case 'string':
        this.str(v)
        return 0x02
      case 'boolean':
        this.byte(v ? 1 : 0)
        return 0x08
      case 'number':
        if (!isInt32Number(v)) return this.double(v)
        this.int(v)
        return 0x10
      case 'bigint':
        this.int64(v)
        return 0x12
    }
    if (v instanceof ODate) {
      this.int64(v.ms)
      return 0x09
    }
    if (Array.isArray(v)) {
      this.document(v.map((x, i) => [String(i), x] as [string, unknown]), depth + 1)
      return 0x04
    }
    if (isDocValue(v)) {
      this.document(entriesOf(v), depth + 1)
      return 0x03
    }
    if (isDateValue(v)) {
      if (Number.isNaN(v.getTime())) throw new Error('Invalid date')
      this.int64(BigInt(v.getTime()))
      return 0x09
    }
    if (isRegExpValue(v) || bsonTypeTag(v) === 'BSONRegExp') {
      const r = regexParts(v)
      this.cstr(r.pattern, 'A regular expression')
      this.cstr(r.options, 'A regular expression option')
      return 0x0b
    }
    switch (bsonTypeTag(v)) {
      case 'ObjectId':
        this.bytes((v as ObjectId).id)
        return 0x07
      case 'Int32':
        this.int((v as Int32).valueOf())
        return 0x10
      case 'Double':
        return this.double((v as Double).valueOf())
      case 'Long':
        this.int((v as Long).low)
        this.int((v as Long).high)
        return 0x12
      case 'Timestamp':
        this.int((v as Timestamp).low)
        this.int((v as Timestamp).high)
        return 0x11
      case 'Decimal128':
        this.bytes((v as Decimal128).bytes)
        return 0x13
      case 'Binary': {
        const b = v as Binary
        const data = b.buffer.subarray(0, b.length())
        this.int(b.sub_type === 2 ? data.length + 4 : data.length)
        this.byte(b.sub_type)
        if (b.sub_type === 2) this.int(data.length)
        this.bytes(data)
        return 0x05
      }
      case 'BSONSymbol':
        this.str((v as BSONSymbol).valueOf())
        return 0x0e
      case 'Code': {
        const c = v as Code
        if (!c.scope) {
          this.str(c.code)
          return 0x0d
        }
        const at = this.n
        this.int(0)
        this.str(c.code)
        this.document(entriesOf(c.scope as ODoc), depth + 1)
        this.b.writeInt32LE(this.n - at, at)
        return 0x0f
      }
      case 'DBRef': {
        const r = v as DBRef
        const e: [string, unknown][] = [['$ref', r.collection], ['$id', r.oid]]
        if (r.db) e.push(['$db', r.db])
        this.document([...e, ...Object.entries(r.fields ?? {})], depth + 1)
        return 0x03
      }
      case 'DBPointer':
        this.str((v as ODbPointer).ns)
        this.bytes((v as ODbPointer).id.id)
        return 0x0c
      case 'MinKey':
        return 0xff
      case 'MaxKey':
        return 0x7f
    }
    throw new Error(`A value of type ${bsonTypeTag(v) ?? typeof v} cannot be stored`)
  }

  result(): Buffer {
    return Buffer.from(this.b.subarray(0, this.n))
  }
}

/** BSON bytes of an ordered or plain document. */
export function encodeBson(doc: ODoc | Record<string, unknown>, notes?: LossNotes): Buffer {
  const w = new Writer(notes)
  w.document(entriesOf(doc), 0)
  return w.result()
}

/** The `_id` of raw BSON as plain values with their number types; undefined when there is none. */
export function decodeId(bytes: Buffer): unknown {
  const el = idElement(bytes)
  if (!el) return undefined
  const doc = Buffer.alloc(el.length + 5)
  doc.writeInt32LE(doc.length, 0)
  el.copy(doc, 4)
  return toPlainDoc(decodeBson(doc))._id
}

/** Canonical text of one value for messages, cut to a readable length. */
export function idText(id: unknown, text: (v: unknown) => string, max = 120): string {
  if (id === undefined) return 'no _id'
  const s = text(id)
  return `_id ${s.length > max ? `${s.slice(0, max)}…` : s}`
}
