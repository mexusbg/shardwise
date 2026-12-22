import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { EJSON, ObjectId } from 'bson'
import type { Collection, Document, Filter } from 'mongodb'
import type { Doc, ExportMark } from '@shared/api'
import { ejsonText } from '@shared/bsonText'
import { shellText } from '@shared/bsonValue'
import { bsonTypeTag, isDateValue, lookupPath } from '@shared/orderedDoc'
import { collationOption, RAW_TYPES } from '../mongo/ops'

/*
 * Incremental exports: which documents are new since the last run, and where that position is kept.
 */

interface StoredMark {
  configId: string
  ns: string
  field: string
  /** Hash of the filter and collation: another filter starts from the beginning. */
  source: string
  /** Canonical EJSON of the value. */
  value: string
  at: string
}

interface MarkFile {
  version: 1
  tasks: Record<string, StoredMark[]>
}

export interface MarkKey {
  configId: string
  ns: string
  field: string
  filter: Doc
  collation?: Doc | null
}

const sourceHash = (k: MarkKey): string =>
  createHash('sha256')
    .update(EJSON.stringify([k.filter, k.collation ?? null] as never, { relaxed: false }))
    .digest('hex')
    .slice(0, 16)

const parse = (text: string): unknown => (EJSON.parse(`{"v":${text}}`, { relaxed: false }) as Doc).v

/** Last exported values per task, in `<userData>/export-marks.json`. */
export class ExportMarks {
  private readonly path: string

  constructor(userData: string) {
    this.path = join(userData, 'export-marks.json')
  }

  private read(): MarkFile {
    if (!existsSync(this.path)) return { version: 1, tasks: {} }
    try {
      const f = JSON.parse(readFileSync(this.path, 'utf8')) as MarkFile
      if (f && typeof f.tasks === 'object') return f
    } catch {
      // Falls through: guessing would export everything again without a word.
    }
    throw new Error(`The positions of incremental exports cannot be read (${this.path}). Reset the position of the task, or delete the file, to start again.`)
  }

  /** Reading, changing and writing happen without a pause in between, so two exports that end together both count. */
  private write(f: MarkFile): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(f, null, 2), { mode: 0o600 })
    renameSync(tmp, this.path)
  }

  get(taskId: string, k: MarkKey): unknown {
    const m = (this.read().tasks[taskId] ?? []).find((x) => x.configId === k.configId && x.ns === k.ns && x.field === k.field && x.source === sourceHash(k))
    return m && parse(m.value)
  }

  async save(taskId: string, marks: { key: MarkKey; value: unknown }[]): Promise<void> {
    const f = this.read()
    const list = f.tasks[taskId] ?? []
    for (const { key, value } of marks) {
      const rest = list.filter((x) => !(x.configId === key.configId && x.ns === key.ns && x.field === key.field))
      rest.push({
        configId: key.configId,
        ns: key.ns,
        field: key.field,
        source: sourceHash(key),
        value: EJSON.stringify({ v: value } as never, { relaxed: false }).slice(5, -1),
        at: new Date().toISOString()
      })
      list.splice(0, list.length, ...rest)
    }
    f.tasks[taskId] = list
    this.write(f)
  }

  list(taskId: string): ExportMark[] {
    return (this.read().tasks[taskId] ?? []).map((m) => ({ ns: m.ns, field: m.field, value: shellText(parse(m.value)), at: new Date(m.at) }))
  }

  async reset(taskId: string): Promise<void> {
    let f: MarkFile
    try {
      f = this.read()
    } catch {
      // Unreadable: keep it for a look, start with an empty one.
      renameSync(this.path, `${this.path}.bak`)
      return
    }
    if (!(taskId in f.tasks)) return
    delete f.tasks[taskId]
    this.write(f)
  }
}

type Bracket = 'number' | 'string' | 'objectId' | 'date' | 'timestamp'

/** The `$type` alias of values that have an order suited to "after the last one"; null for the others. */
function bracketOf(v: unknown): Bracket | null {
  if (typeof v === 'string') return 'string'
  if (typeof v === 'number') return 'number'
  if (isDateValue(v)) return 'date'
  switch (bsonTypeTag(v)) {
    case 'Int32':
    case 'Double':
    case 'Long':
    case 'Decimal128':
      return 'number'
    case 'ObjectId':
      return 'objectId'
    case 'Timestamp':
      return 'timestamp'
  }
  return null
}

const short = (v: unknown): string => {
  const t = ejsonText(v, { relaxed: true, pretty: false })
  return t.length > 80 ? `${t.slice(0, 80)}…` : t
}

export interface Window {
  /** Filter of the new documents, or null when there are none. */
  filter: Doc | null
  /** New position once they are exported. */
  mark?: unknown
  notes: string[]
  /** Documents that this export can never reach. */
  unreachable: number
}

/**
 * The documents after `last`, up to the largest value there is now: documents written while the export runs are left
 * for the next one. Range operators only compare values of one type, so other types are counted and reported.
 */
export async function incrementalWindow(coll: Collection<Document>, filter: Doc, collation: Doc | null | undefined, inc: { field: string; holdBackMinutes?: number }, last: unknown, now = new Date()): Promise<Window> {
  const { field } = inc
  const notes: string[] = []
  const options = { ...RAW_TYPES, collation: collationOption(collation), projection: { [field]: 1 } }
  const and = (...parts: Doc[]): Doc => {
    const all = [filter, ...parts].filter((p) => Object.keys(p).length)
    return all.length > 1 ? { $and: all } : (all[0] ?? {})
  }
  const extreme = async (dir: 1 | -1, ...parts: Doc[]): Promise<{ found: boolean; value?: unknown } | null> => {
    const d = await coll.findOne(and(...parts) as Filter<Document>, { ...options, sort: { [field]: dir } })
    return d && lookupPath(d, field)
  }

  const highest = await extreme(-1)
  if (!highest) return { filter: null, notes, unreachable: 0 }
  let type = last === undefined ? null : bracketOf(last)
  if (!type) {
    if (highest.found && Array.isArray(highest.value)) throw new Error(`"${field}" holds lists: an incremental export needs a field with one value per document`)
    type = bracketOf(highest.value)
    if (!type) {
      if (highest.found && highest.value !== null) throw new Error(`"${field}" holds values that do not grow in a useful order (such as UUIDs): choose a date, a number or an ObjectId`)
      throw new Error(`No document has a value in "${field}"`)
    }
  }
  if (type === 'string') notes.push(`"${field}" holds texts: only documents whose text sorts after the last one count as new`)

  const range: Doc = {}
  if (last !== undefined) range.$gt = last
  if (inc.holdBackMinutes) {
    const until = new Date(now.getTime() - inc.holdBackMinutes * 60_000)
    if (type === 'date') range.$lt = until
    else if (type === 'objectId') range.$lt = ObjectId.createFromTime(Math.floor(until.getTime() / 1000))
    else notes.push(`Holding back new documents needs a date or an ObjectId; "${field}" has neither`)
  }
  const other: Doc = { $nor: [{ [field]: { $type: type } }] }
  const unreachable = await coll.countDocuments(and(other) as Filter<Document>, { collation: options.collation })
  if (unreachable) notes.push(`${unreachable.toLocaleString('en-US')} document${unreachable === 1 ? ' has' : 's have'} no ${type} in "${field}" and ${unreachable === 1 ? 'is' : 'are'} never part of this export`)

  const top = await extreme(-1, { [field]: { $type: type, ...range } })
  if (!top) return { filter: null, notes, unreachable }
  if (Array.isArray(top.value) || !top.found) throw new Error(`"${field}" holds lists: an incremental export needs a field with one value per document`)
  notes.push(last === undefined ? `First run: every document up to ${short(top.value)}` : `Documents with "${field}" after ${short(last)} up to ${short(top.value)}`)
  return { filter: and({ [field]: { $type: type, ...(last !== undefined ? { $gt: last } : {}), $lte: top.value } }), mark: top.value, notes, unreachable }
}
