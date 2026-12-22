import { BSON } from 'mongodb'
import type { Collection, Document } from 'mongodb'
import type { Doc } from '@shared/api'
import type { SyncCategory, SyncOperation, SyncOptions, SyncPlace, SyncPlan, SyncProblem, SyncRequest, SyncResult } from '@shared/compareApi'
import { otherCounts, otherSync } from '@shared/compareSync'
import type { ChangeBatch, ChangeEntry, ChangeRecorders } from '../changes/recorder'
import { isAccessError, isDuplicateId } from '../copy/copy'
import { fmt, plural } from '../sql/job'
import type { Job } from '../sql/job'
import { nameOf, stillThere } from './present'
import { compareVal, docVal, document, element, elements, hasOdd, keysText, LIST, T, valueAt } from './raw'
import type { Val } from './raw'
import { asRaw, bulkRaw, byIds, exactId, existingKeys, hash, idOf, keyFilter, onlyId, portions, rawFind, unchanged, updateDoc, valKey, withId } from './server'
import type { RawOp, RawResult } from './server'
import { keyLabel, show } from './state'
import type { CompareState, Side } from './state'
import type { Rec } from './store'
import { diffRaw, mergeRaw, Unmergeable } from './walk'
import type { Tree } from './walk'

/*
 * A sync works through the stored entries in portions. Every document is read again first and must still have the
 * fingerprint it had when it was compared; updates and deletes also carry the document as read in their filter, so
 * a change in the last moment makes them match nothing. Whatever is skipped or refused is named in the result.
 */

const PLAN_SAMPLE = 50
const MAX_PROBLEMS = 1000
const MAX_LOGGED = 200
const MAX_RETRIES = 1000

export const emptyResult = (): SyncResult => ({ inserted: 0, deleted: 0, overwritten: 0, changed: 0, refused: 0, problems: [] })

export function resultText(o: SyncOptions, r: SyncResult): string {
  const parts: string[] = []
  if (o.insertMissing) parts.push(`${fmt(r.inserted)} inserted`)
  if (o.deleteExtra) parts.push(`${fmt(r.deleted)} deleted`)
  if (o.overwrite !== 'none') parts.push(`${fmt(r.overwritten)} overwritten`)
  if (r.changed) parts.push(`${fmt(r.changed)} skipped (changed since the comparison)`)
  if (r.refused) parts.push(`${fmt(r.refused)} refused by the server`)
  return parts.join(', ')
}

/** From this size on, a search without an index is worth a word. */
const LARGE = 10_000
/** Match values looked for in one query when the server has to read the whole collection for each. */
const WIDE_LOOKUPS = 10_000

/** Has the collection an index that finds documents by one of the match fields? */
async function searchable(coll: Collection<Document>, fields: string[]): Promise<boolean> {
  if (fields.includes('_id')) return true
  try {
    const list = await coll.listIndexes().toArray()
    return list.some((i) => {
      const first = Object.keys(i.key as Document)[0]
      return !i.partialFilterExpression && !i.hidden && (fields.includes(first) || first.endsWith('$**'))
    })
  } catch {
    // This user may not list them: nothing to say then.
    return true
  }
}

/** The side a sync searches for each match value: where a document is missing, so that it still is. */
async function slowSides(st: CompareState, req: SyncOptions, c: Pick<Counts, 'inserts' | 'deletes'>): Promise<Side[]> {
  const [f, i] = sidesOf(req)
  const sides = [...(c.inserts ? [i] : []), ...(c.deletes ? [f] : [])]
  const slow = await Promise.all(sides.map(async (s) => !(await searchable(st.collection(s), st.fields[s])) && (await st.collection(s).estimatedDocumentCount().catch(() => 0)) >= LARGE))
  return sides.filter((_, n) => slow[n])
}

/** Several portions as one, up to `max` entries. */
async function* wider(source: AsyncIterable<Item[]>, max: number): AsyncGenerator<Item[]> {
  let all: Item[] = []
  for await (const items of source) {
    all.push(...items)
    if (all.length < max) continue
    yield all
    all = []
  }
  if (all.length) yield all
}

/** A server error without the command the driver appends. */
export const reason = (e: unknown): string => String((e as Error)?.message ?? e).replace(/ to execute command \{[\s\S]*$/, '')

type Action = 'delete' | 'overwrite' | 'insert'
export interface Item {
  index: number
  rec: Rec
}

/** Deletes first and inserts last, so that a unique value moves from one document to another. */
function actions(req: SyncOptions): { action: Action; cat: SyncCategory }[] {
  const s2t = req.direction === 'sourceToTarget'
  const out: { action: Action; cat: SyncCategory }[] = []
  if (req.deleteExtra) out.push({ action: 'delete', cat: s2t ? 'onlyTarget' : 'onlySource' })
  if (req.overwrite !== 'none') out.push({ action: 'overwrite', cat: 'different' })
  if (req.insertMissing) out.push({ action: 'insert', cat: s2t ? 'onlySource' : 'onlyTarget' })
  return out
}

/** The entries of a category a sync acts on, in portions; `leftAlone` counts chosen ones it never touches. */
async function* chosen(st: CompareState, req: SyncRequest, cat: SyncCategory, leftAlone: () => void): AsyncGenerator<Item[]> {
  const list = st.lists[cat]
  const pick = req.pick ? req.pick[cat] : { filter: {}, except: [] }
  if (!pick) return
  const match = 'filter' in pick ? st.matcher(pick.filter) : null
  const except = 'filter' in pick ? new Set(pick.except) : null
  const source = 'indexes' in pick ? list.pick([...new Set(pick.indexes)].sort((a, b) => a - b)) : list.read()
  for await (const portion of source) {
    const out: Item[] = []
    for (const p of portion) {
      if (st.isSettled(cat, p.index) || except?.has(p.index)) continue
      const rec = st.current(cat, p.index, p.rec)
      if (match && !match(rec)) continue
      if (rec.outsideFilter || rec.idOnly) leftAlone()
      else out.push({ index: p.index, rec })
    }
    if (out.length) yield out
  }
}

const sidesOf = (req: Pick<SyncOptions, 'direction'>): [Side, Side] => (req.direction === 'sourceToTarget' ? ['source', 'target'] : ['target', 'source'])
const placeOf = (st: CompareState, s: Side): SyncPlace => ({ connId: st.side(s).connId, db: st.side(s).db, coll: st.side(s).coll })
const comparedOn = (st: CompareState, s: Side): number => (s === 'source' ? st.summary.sourceCount : st.summary.targetCount)

/** Is the request what the user confirmed? The numbers follow when it runs (see checkCounts). */
export function assertConfirmed(st: CompareState, req: SyncRequest): void {
  const [f, i] = sidesOf(req)
  if (req.confirmed && otherSync(req, placeOf(st, f), placeOf(st, i), req.confirmed)) throw new Error('This is not what was confirmed. Nothing was written; look at the sync again')
}

type Counts = Pick<SyncPlan, 'inserts' | 'updates' | 'deletes' | 'leftAlone'>

async function countSync(st: CompareState, req: SyncRequest): Promise<Counts> {
  const c: Counts = { inserts: 0, updates: 0, deletes: 0, leftAlone: 0 }
  for (const { action, cat } of actions(req)) for await (const items of chosen(st, req, cat, () => c.leftAlone++)) c[action === 'insert' ? 'inserts' : action === 'delete' ? 'deletes' : 'updates'] += items.length
  return c
}

/** The numbers a sync would write, which must be the confirmed ones. */
export async function checkCounts(st: CompareState, req: SyncRequest): Promise<Counts> {
  const c = await countSync(st, req)
  const other = req.confirmed && otherCounts(c, req.confirmed)
  if (other) throw new Error(`${nameOf(st, sidesOf(req)[1])}: ${other}. Nothing was written; look at the sync again`)
  return c
}

/** Last look before a sync writes: the same collections, and no giving side that has nothing to give. */
export async function checkSides(st: CompareState, req: SyncRequest, c: Counts): Promise<void> {
  const [f, i] = sidesOf(req)
  await stillThere(st)
  if (!c.deletes || (req.confirmed ? req.confirmed.fromEmpty : req.emptySource)) return
  const { filter } = st.side(f)
  if (comparedOn(st, f) && (await st.collection(f).findOne(filter, { projection: { _id: 1 } }))) return
  const which = Object.keys(filter).length ? 'no documents that match its filter' : 'no documents'
  const all = c.deletes === comparedOn(st, i) ? 'all ' : ''
  throw new Error(`${nameOf(st, f)} has ${which}. This sync would delete ${all}${plural(c.deletes, 'document')} of ${nameOf(st, i)}. Nothing was written`)
}

export async function planSync(st: CompareState, req: SyncRequest): Promise<SyncPlan> {
  const [f, i] = sidesOf(req)
  const plan: SyncPlan = { from: placeOf(st, f), into: placeOf(st, i), fromEmpty: !comparedOn(st, f), inserts: 0, deletes: 0, updates: 0, leftAlone: 0, sample: [] }
  const first: Item[] = []
  for (const { action, cat } of actions(req))
    for await (const items of chosen(st, req, cat, () => plan.leftAlone++)) {
      if (action === 'insert') plan.inserts += items.length
      else if (action === 'delete') plan.deletes += items.length
      else plan.updates += items.length
      const room = PLAN_SAMPLE - plan.sample.length - first.length
      if (room <= 0) continue
      if (action === 'overwrite') first.push(...items.slice(0, room))
      else for (const { rec } of items.slice(0, room)) plan.sample.push({ op: action, key: st.key(rec).map(show) })
    }
  if (first.length) {
    const ops: SyncOperation[] = []
    for (const part of portions(first, (x) => x.rec.sourceSize + x.rec.targetSize)) {
      const docs = await readBoth(st, part)
      for (const { rec } of part) {
        const [a, b] = [docs.source.get(idKey(rec.sourceId)), docs.target.get(idKey(rec.targetId))]
        if (!a || !b) continue
        const key = st.key(rec).map(show)
        let w: ReturnType<typeof overwrite>
        try {
          w = overwrite(st, req, a, b)
        } catch (e) {
          // Named as refused when the sync gets to it.
          if (e instanceof Unmergeable) continue
          throw e
        }
        if (w) ops.push(w.update ? { op: 'update', key, update: show(docVal(w.update)) } : { op: 'replace', key })
      }
    }
    plan.sample.push(...ops)
  }
  const slow = await slowSides(st, req, plan)
  if (slow.length) plan.noIndex = slow.map((s) => placeOf(st, s))
  return plan
}

const idKey = (id: Val | null): string => (id ? valKey(id) : '')

async function readBoth(st: CompareState, items: Item[], into?: Side): Promise<Record<Side, Map<string, Buffer>>> {
  const ids = (which: Side): Val[] => items.flatMap(({ rec }) => (which === 'source' ? rec.sourceId : rec.targetId) ?? [])
  const [source, target] = await Promise.all([byIds(st.collection('source', into === 'source'), ids('source')), byIds(st.collection('target', into === 'target'), ids('target'))])
  return { source, target }
}

/** What an overwrite writes: the resulting document, and the `$set` / `$unset` form when that gives the same. */
export function overwrite(st: CompareState, req: Pick<SyncOptions, 'direction' | 'overwrite'>, source: Buffer, target: Buffer, take?: Tree): { doc: Buffer; update: Buffer | null } | null {
  const s2t = req.direction === 'sourceToTarget'
  const inSource = st.names.toSource(target)
  const [from, into] = s2t ? [source, inSource] : [inSource, source]
  const back = s2t ? st.names.toTarget : (d: Buffer): Buffer => d
  if (req.overwrite === 'replace') return { doc: back(withId(from, idOf(into)!)), update: null }
  const m = mergeRaw(from, into, st.rules, take)
  if (!m.changed) return null
  return { doc: back(m.doc), update: m.update && !(s2t && st.names.any) ? updateDoc(m.update) : null }
}

/**
 * The server replaces an empty Timestamp(0, 0) in a top-level field with the current time when a document is
 * inserted or replaced. An update that sets the field keeps it.
 */
export function emptyTimestamps(doc: Buffer): Buffer | null {
  const list = elements(doc).filter((e) => e.type === T.timestamp && e.name !== '_id' && e.buf.readBigUInt64LE(e.at) === 0n && !e.name.includes('.') && !e.name.startsWith('$'))
  return list.length ? document([element('$set', docVal(document(list.map((e) => element(e.name, e)))))]) : null
}

interface Write {
  item: Item
  cat: SyncCategory
  action: Action
  op: RawOp
  /** The document before (delete, overwrite) and after (insert, overwrite) as the receiving side has it. */
  before?: Buffer
  after?: Buffer
}

/** Writes to the receiving side and keeps the books. */
class Writer {
  bypass: boolean
  private again: Write[] = []
  /** Why the sync ends after what was written has been booked. */
  private halt: Error | null = null
  private logged = 0

  constructor(
    private job: Job,
    private st: CompareState,
    private req: SyncRequest,
    private into: Collection<Document>,
    private side: Side,
    private result: SyncResult,
    private history: ChangeBatch | null
  ) {
    this.bypass = !!req.bypassValidation
  }

  private get where(): string {
    return `${this.into.dbName}.${this.into.collectionName}`
  }

  problem(item: Item, op: Action, kind: SyncProblem['kind'], why: string): void {
    const key = this.st.key(item.rec)
    this.result[kind === 'changed' ? 'changed' : 'refused']++
    if (this.result.problems.length < MAX_PROBLEMS) this.result.problems.push({ op, key: key.map(show), kind, reason: why, coll: this.st.setId ? this.where : undefined })
    if (this.logged++ < MAX_LOGGED) this.job.addLog(`${kind === 'changed' ? 'Skipped' : 'Refused'}: ${op} of ${keyLabel(key)}: ${why}`)
    else if (this.logged === MAX_LOGGED + 1) this.job.addLog('Further skipped or refused documents are not logged one by one')
  }

  private refusedAll(e: unknown): Error {
    return new Error(`Cannot write to ${this.where}: ${reason(e)}`)
  }

  private async send(ops: RawOp[]): Promise<RawResult> {
    const r = await this.sendAll(ops)
    if (r.unconfirmed) this.halt ??= new Error(notConfirmed(this.where, r.unconfirmed))
    if (r.stopped) this.halt ??= this.refusedAll(r.stopped)
    return r
  }

  private async sendAll(ops: RawOp[]): Promise<RawResult> {
    try {
      return await bulkRaw(this.into, ops, this.bypass)
    } catch (e) {
      if (!this.bypass || !isAccessError(e as Error)) throw this.refusedAll(e)
      this.bypass = false
      let r: RawResult
      try {
        r = await bulkRaw(this.into, ops, false)
      } catch (e2) {
        throw this.refusedAll(e2)
      }
      this.job.addLog('This user may not bypass document validation: documents that the validation rules refuse are not written')
      return r
    }
  }

  async write(list: Write[], last = false): Promise<void> {
    if (!list.length) return
    const res = await this.send(list.map((w) => w.op))
    const failed = new Set<number>()
    for (const e of res.errors) {
      const w = list[e.index]
      failed.add(e.index)
      if (isAccessError({ code: e.code, message: e.message })) this.halt ??= this.refusedAll(e)
      else if (e.code !== 11000) this.problem(w.item, w.action, 'refused', `${e.message} (code ${e.code})`)
      else if (w.action === 'insert' && this.st.byId && isDuplicateId(e.message)) this.problem(w.item, 'insert', 'changed', `it now exists in ${this.where}`)
      // Another document that still has this unique value may give it up later in this sync.
      else if (!last && this.again.length < MAX_RETRIES) this.again.push(w)
      else this.problem(w.item, w.action, 'refused', e.message)
    }
    let ok = list.filter((_, i) => !failed.has(i))
    const written = ok[0]?.action === 'insert' ? res.inserted : ok[0]?.action === 'delete' ? res.deleted : res.matched
    if (written < ok.length && (res.stopped || res.unconfirmed)) ok = await this.done(ok)
    else if (written < ok.length && ok[0].action !== 'insert') ok = await this.sortOut(ok)
    for (const w of ok) {
      if (w.action === 'insert') this.result.inserted++
      else if (w.action === 'delete') this.result.deleted++
      else this.result.overwritten++
      this.st.settle(w.cat, w.item.index, null)
      if (w.item.rec.group) {
        const at = groupAt(this.side, keysText(this.st.key(w.item.rec)))
        this.st.moved.set(at, (this.st.moved.get(at) ?? 0) + (w.action === 'insert' ? 1 : -1))
      }
    }
    this.record(ok)
    if (!res.stopped) await this.fixTimestamps(ok)
    if (this.halt) throw this.halt
  }

  /** The server or the connection gave up in the middle of a portion: what of it was written? */
  private async done(list: Write[]): Promise<Write[]> {
    let now: Map<string, Buffer>
    try {
      now = await byIds(this.into, list.map((w) => idOf(w.after ?? w.before!)!))
    } catch {
      this.job.addLog(`Up to ${plural(list.length, 'document')} more may have been written: ${this.where} could not be read again`)
      return []
    }
    return list.filter((w) => {
      const doc = now.get(valKey(idOf(w.after ?? w.before!)!))
      return w.action === 'delete' ? !doc : !!doc && (this.isAfter(doc, w) || (w.op.op !== 'update' && !!emptyTimestamps(w.after!)))
    })
  }

  private isAfter(doc: Buffer, w: Write): boolean {
    return doc.equals(w.after!) || diffRaw(doc, w.after!, { ...this.st.rules, anyFieldOrder: true }, 1).total === 0
  }

  /** Fewer documents matched than sent: find out which, by reading them again. */
  private async sortOut(list: Write[]): Promise<Write[]> {
    const now = await byIds(this.into, list.map((w) => idOf(w.before!)!))
    const done: Write[] = []
    for (const w of list) {
      const id = idOf(w.before!)!
      const doc = now.get(valKey(id))
      if (doc?.equals(w.before!)) {
        // Unchanged, yet not equal to itself for the server (damaged or very odd content): it was just read, so go by _id.
        const op = w.op.op === 'insert' ? w.op : { ...w.op, q: onlyId(id) }
        const r = await this.send([op])
        if (r.stopped) break
        if (r.errors.length) this.problem(w.item, w.action, 'refused', r.errors[0].message)
        else done.push(w)
      } else if (w.action === 'delete' ? !doc : doc && this.isAfter(doc, w)) done.push(w)
      else this.problem(w.item, w.action, 'changed', doc ? 'it was changed while syncing' : `it is no longer in ${this.where}`)
    }
    return done
  }

  private async fixTimestamps(list: Write[]): Promise<void> {
    const ops: RawOp[] = []
    for (const w of list) {
      if (!w.after || (w.op.op === 'update' && w.op.u !== w.after)) continue
      const u = emptyTimestamps(w.after)
      if (u) ops.push({ op: 'update', q: onlyId(idOf(w.after)!), u })
    }
    if (!ops.length) return
    const r = await this.send(ops)
    if (r.errors.length) this.job.addLog(`${plural(r.errors.length, 'document')}: an empty timestamp was filled in by the server and could not be emptied again (${r.errors[0].message})`)
  }

  private record(list: Write[]): void {
    const h = this.history
    if (!h || h.remaining <= 0) return
    const read = (b: Buffer): Doc => BSON.deserialize(b, { promoteValues: false, promoteLongs: false, validation: { utf8: false } }) as Doc
    const entries: ChangeEntry[] = []
    for (const w of list.slice(0, h.remaining + 1)) {
      if (w.before && hasOdd(docVal(w.before)) && this.logged++ < MAX_LOGGED)
        this.job.addLog(`Change History cannot hold every value of ${keyLabel(this.st.key(w.item.rec))} exactly`)
      if (w.action === 'insert') entries.push({ op: 'insert', after: read(w.after!) })
      else if (w.action === 'delete') entries.push({ op: 'delete', before: read(w.before!) })
      else entries.push({ op: w.op.op === 'update' && w.op.u !== w.after ? 'update' : 'replace', before: read(w.before!), after: read(w.after!) })
    }
    h.add(entries)
  }

  /** Unique values may have been given up by now: try the clashes again, as long as that helps. */
  async retry(): Promise<void> {
    let before = Infinity
    while (this.again.length && this.again.length < before) {
      this.job.check()
      before = this.again.length
      const list = this.again
      this.again = []
      for (const action of ['overwrite', 'insert'] as const)
        for (const part of portions(list.filter((w) => w.action === action), size)) await this.write(part)
    }
    const list = this.again
    this.again = []
    for (const action of ['overwrite', 'insert'] as const) for (const part of portions(list.filter((w) => w.action === action), size)) await this.write(part, true)
  }
}

/** Written, although this is an error: the run fails, what it did counts. */
export const notConfirmed = (where: string, why: string): string => `${where}: written, but not confirmed by the other members (${why})`
const groupAt = (side: Side, key: string): string => `${side} ${key}`

const size = (w: Write): number => (w.op.op === 'insert' ? w.op.doc.length : w.op.q.length + (w.op.op === 'update' ? w.op.u.length : 0))

export async function runSync(job: Job, st: CompareState, req: SyncRequest, result: SyncResult, recorders?: ChangeRecorders): Promise<void> {
  const [f, i] = sidesOf(req)
  const counts = await checkCounts(st, req)
  job.check()
  await checkSides(st, req, counts)
  job.check()
  st.summary.stale = true
  const into = st.collection(i, true)
  const here = `${st.side(i).db}.${st.side(i).coll}`
  const there = f === 'source' ? 'the source' : 'the target'
  const work = actions(req)
  const total = counts.inserts + counts.updates + counts.deletes
  const left = counts.leftAlone
  let done = 0
  job.update({ total, done })
  const history = recorders?.forConn(st.side(i).connId)?.begin(st.side(i).db, st.side(i).coll, 'sync', `Sync from ${st.side(f).db}.${st.side(f).coll}`) ?? null
  const w = new Writer(job, st, req, into, i, result, history)
  const myId = (r: Rec, s: Side): Val | null => (s === 'source' ? r.sourceId : r.targetId)
  const myHash = (r: Rec, s: Side): Buffer | null => (s === 'source' ? r.sourceHash : r.targetHash)
  const mySize = (r: Rec, s: Side): number => (s === 'source' ? r.sourceSize : r.targetSize)
  const slow = await slowSides(st, req, counts)
  for (const s of slow) job.addLog(`${nameOf(st, s)} has no index on ${st.fields[s].join(', ')}: searching it for every match value takes long. An index makes this sync fast`)
  const LABEL: Record<Action, string> = { delete: 'Deleting', overwrite: 'Overwriting', insert: 'Inserting' }

  /** The document as compared, or why it is skipped. */
  const check = (item: Item, side: Side, docs: Map<string, Buffer>): Buffer | string => {
    const id = myId(item.rec, side)
    const doc = id && docs.get(valKey(id))
    const place = side === i ? here : there
    if (!doc) return id ? `it is no longer in ${place}` : `it has no _id in ${place}`
    return hash(doc).equals(myHash(item.rec, side)!) ? doc : `it was changed in ${place}`
  }

  for (const { action, cat } of work) {
    const side: Side = cat === 'different' ? i : cat === 'onlySource' ? 'source' : 'target'
    // Overwriting reads two documents and writes one with the old one as a guard.
    const weight = (x: Item): number => (cat === 'different' ? mySize(x.rec, 'source') + 2 * mySize(x.rec, 'target') : 2 * mySize(x.rec, side))
    const before = result.inserted + result.deleted + result.overwritten
    /** Match values of the last document inserted: the next one can belong to the same group. */
    let mine = ''
    const other: Side = cat === 'onlySource' ? 'target' : 'source'
    // A document that exists on one side only must still be missing on the other one.
    const search = async (s: Side, list: Item[], within?: Document): Promise<Map<string, number>> => {
      const found = await existingKeys(st.collection(s, s === i), st.fields[s], cat === 'different' ? [] : list.map((x) => st.key(x.rec)), within)
      // Counted as if this comparison had written nothing to its groups.
      if (st.moved.size) for (const [k, n] of found) found.set(k, n - (st.moved.get(groupAt(s, k)) ?? 0))
      return found
    }
    const keySize = (x: Item): number => 2 * st.key(x.rec).reduce((n, v) => n + v.end - v.at, 0)
    // Without an index one query reads the whole collection, so it asks for as much as possible at once.
    // (Several match fields need a condition per document, which costs the server the same either way.)
    const wide = cat !== 'different' && slow.includes(other) && st.fields[other].length === 1
    const source = chosen(st, req, cat, () => {})
    for await (const items of wide ? wider(source, WIDE_LOOKUPS) : source) {
      const ahead = new Map<string, number>()
      if (wide)
        for (const part of portions(items, keySize, WIDE_LOOKUPS)) {
          job.check()
          job.update({ message: `Searching ${nameOf(st, other)}…` })
          for (const [k, n] of await search(other, part)) ahead.set(k, n)
        }
      for (const part of portions(items, weight)) {
        job.check()
        const [docs, present, own] = await Promise.all([
          readPart(st, part, cat, i),
          wide ? ahead : search(other, part),
          search(side, part.filter((x) => x.rec.group), st.side(side).filter)
        ])
        job.check()
        /** The other documents of the group are there of course, but no more and no fewer than when they were paired. */
        const regrouped = ({ group }: Rec, key: string): boolean => {
          if (!group) return false
          const [source, target] = side === 'source' ? [own, present] : [present, own]
          return (source.get(key) ?? 0) !== group[0] || (target.get(key) ?? 0) !== group[1]
        }
        const ops: Write[] = []
        for (const item of part) {
          const doc = check(item, side, docs[side])
          if (typeof doc === 'string') {
            w.problem(item, action, 'changed', doc)
            continue
          }
          const key = action === 'overwrite' ? '' : keysText(st.key(item.rec))
          if (action !== 'overwrite' && regrouped(item.rec, key)) {
            w.problem(item, action, 'changed', 'documents with these match values were added or removed')
            continue
          }
          if (action !== 'overwrite' && !item.rec.grouped && key !== mine && present.has(key)) {
            w.problem(item, action, 'changed', `it now exists in ${action === 'insert' ? here : there}`)
            continue
          }
          const exact = st.collated(i) && exactId(idOf(doc)!)
          if (action === 'delete') ops.push({ item, cat, action, op: { op: 'delete', q: unchanged(doc), exact }, before: doc })
          else if (action === 'insert') {
            mine = key
            const after = f === 'source' ? st.names.toTarget(doc) : st.names.toSource(doc)
            ops.push({ item, cat, action, op: { op: 'insert', doc: after }, after })
          } else {
            const src = check(item, f, docs[f])
            if (typeof src === 'string') {
              w.problem(item, action, 'changed', src)
              continue
            }
            let o: ReturnType<typeof overwrite>
            try {
              o = overwrite(st, req, f === 'source' ? src : doc, f === 'source' ? doc : src)
            } catch (e) {
              if (!(e instanceof Unmergeable)) throw e
              w.problem(item, action, 'refused', e.message)
              continue
            }
            if (!o) {
              w.problem(item, action, 'refused', 'the documents differ only in the way they are stored, which writing the differing fields cannot change; overwrite the whole document instead')
              continue
            }
            ops.push({ item, cat, action, op: { op: 'update', q: unchanged(doc), u: o.update ?? o.doc, exact }, before: doc, after: o.doc })
          }
        }
        await w.write(ops)
        done += part.length
        job.update({ done, message: `${LABEL[action]}… ${fmt(done)} / ${fmt(total)}` })
      }
    }
    const n = result.inserted + result.deleted + result.overwritten - before
    job.addLog(action === 'insert' ? `Inserted ${plural(n, 'document')} into ${here}` : action === 'delete' ? `Deleted ${plural(n, 'document')} from ${here}` : `Overwrote ${plural(n, 'document')} in ${here}`)
  }
  await w.retry()
  if (left) job.addLog(`${plural(left, 'document')} left alone: they exist on the other side outside its filter, or only their _id differs`)
  if (history?.truncated) job.addLog(`Change History kept the first ${fmt(history.cap)} changed documents only`)
  job.update({ done: total })
}

/** The documents of these entries as they are now; `into`: the side that is written to. */
export async function readPart(st: CompareState, part: Item[], cat: SyncCategory, into?: Side): Promise<Record<Side, Map<string, Buffer>>> {
  if (cat === 'different') return readBoth(st, part, into)
  const which: Side = cat === 'onlySource' ? 'source' : 'target'
  const docs = await byIds(st.collection(which, which === into), part.flatMap((x) => (which === 'source' ? x.rec.sourceId : x.rec.targetId) ?? []))
  return { source: which === 'source' ? docs : new Map(), target: which === 'target' ? docs : new Map() }
}

/** One document of a side by its match values (for entries without a usable `_id`). */
export async function byKey(st: CompareState, which: Side, key: Val[], limit = 1): Promise<Buffer[]> {
  const out: Buffer[] = []
  // A collation of its own finds other values as well ("rome" for "Rome").
  const own = st.collated(which)
  const same = (doc: Buffer): boolean =>
    st.segs(which).every((s, n) => {
      const v = valueAt(doc, s)
      return v === LIST || compareVal(v, key[n]) === 0
    })
  for await (const d of rawFind(st.collection(which), { $and: [st.side(which).filter, keyFilter(st.fields[which], key)] }, { limit: own ? 0 : limit })) {
    if (own && !same(asRaw(d))) continue
    out.push(Buffer.from(d))
    if (out.length >= limit) break
  }
  return out
}
