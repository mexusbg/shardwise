import { createHash } from 'crypto'
import { MongoBulkWriteError } from 'mongodb'
import type { AnyBulkWriteOperation, Collection, Document, Filter } from 'mongodb'
import type { Doc } from '@shared/api'
import type { ChangePathDiff, ChangeRecordDetail, ChangeRecordInfo, RestoreAction, RestoreIssue, RestorePlan, RestoreResult, RestoreSelection } from '@shared/changeHistoryApi'
import { diffDocs } from '../compare/diff'
import { docHash, docIdText, exactBytes, imageBytes, parseDocId, readByIds, readExact, sameDoc } from './recorder'
import { asBuffer, writeRaw } from '../mongo/rawBson'
import { EXACT, MAX_GUARDED_BYTES, refusesGuard, unchangedFilter } from '../mongo/unchanged'
import type { ChangeEntry } from './recorder'
import { ownerOf } from './store'
import type { ChangeHistory, ChangeRow, Owner } from './store'
import { ReadOnlyError } from '../mongo/readOnly'

const BATCH = 500
const fmt = (n: number): string => n.toLocaleString('en-US')

/** Equal ignoring field order (BSON types count). */
const same = (a: Doc, b: Doc): boolean => diffDocs(a, b, 0).total === 0

function pathDiffs(a: Doc | null | undefined, b: Doc | null | undefined): ChangePathDiff[] {
  if (!a || !b) return []
  return diffDocs(a, b, 500).diffs.map((d) => ({ path: d.segs.join('.'), kind: d.kind }))
}

type Conflict = Pick<RestoreIssue, 'reason' | 'unchecked'>

/**
 * Why restoring `newest` (the latest selected record of a document) over `current` would lose a later change. When the
 * state after the change is not known, that is a conflict too: it must not look like "nothing changed".
 */
export function conflictOf(newest: ChangeRow, current: Doc | null): Conflict | undefined {
  if (newest.op === 'delete') return current ? { reason: 'The document exists again' } : undefined
  if (!current) return newest.op === 'insert' ? undefined : { reason: 'Deleted since this change' }
  if (newest.after) {
    if (same(current, newest.after)) return undefined
    const n = diffDocs(newest.after, current).total
    return { reason: `Changed since this change (${fmt(n)} field${n === 1 ? '' : 's'} differ)` }
  }
  if (newest.afterHash) return docHash(current) === newest.afterHash ? undefined : { reason: 'Changed since this change' }
  return { reason: 'Cannot be checked: its state after this change was not recorded', unchecked: true }
}

interface Planned {
  newest: ChangeRow
  oldest: ChangeRow
  id: unknown
  target: Doc | null
  current: Doc | null
  action: RestoreAction
  conflict?: Conflict
}

interface NsPlan {
  db: string
  coll: string
  items: Planned[]
}

interface Built {
  records: number
  skipped: RestoreIssue[]
  plans: NsPlan[]
}

const issue = (r: ChangeRow, why: string | Conflict): RestoreIssue => ({ id: r.id, coll: `${r.db}.${r.coll}`, docId: r.docId, ...(typeof why === 'string' ? { reason: why } : why) })

function planOf(b: Built): RestorePlan {
  const plan: RestorePlan = { records: b.records, documents: 0, actions: { replace: 0, reinsert: 0, remove: 0 }, conflicts: [], skipped: b.skipped, state: '' }
  const states: string[] = []
  for (const p of b.plans) {
    for (const i of p.items) {
      plan.documents++
      plan.actions[i.action]++
      if (!i.conflict) continue
      plan.conflicts.push(issue(i.newest, i.conflict))
      states.push(`${i.newest.id} ${i.current ? docHash(i.current) : 'gone'}`)
    }
  }
  plan.state = createHash('sha256').update(states.sort().join('\n')).digest('hex')
  return plan
}

const DUPLICATE_KEY = 11000
const JUST_NOW: Conflict = { reason: 'Changed while it was being restored' }
/** A guarded write carries both states of the document; together they must fit into one message. */
const MAX_WITH_TARGET = 8 * 1024 * 1024

/** Restore planning and execution over a ChangeHistory, for the connection `connId`. */
export class Restorer {
  constructor(private h: ChangeHistory) {}

  private owner(connId: string): Owner {
    return ownerOf(this.h.mgr.config(connId))
  }

  private coll(connId: string, db: string, coll: string): Collection<Document> {
    return this.h.mgr.get(connId).db(db).collection(coll)
  }

  async detail(connId: string, id: number): Promise<ChangeRecordDetail> {
    const row = this.h.get(id)
    if (!row || row.configId !== this.owner(connId).configId) throw new Error('Change record not found')
    const { before, after } = row
    const record: ChangeRecordInfo = {
      id: row.id,
      at: row.at,
      batchId: row.batchId,
      db: row.db,
      coll: row.coll,
      op: row.op,
      source: row.source,
      docId: row.docId,
      label: row.label,
      hasBefore: row.hasBefore,
      hasAfter: row.hasAfter,
      size: row.size
    }
    const detail: ChangeRecordDetail = { record, before, after, changed: pathDiffs(before, after), since: [], revert: [] }
    if (row.op === 'drop') return detail
    try {
      const raw = (await this.coll(connId, row.db, row.coll).findOne({ _id: row.docId } as Filter<Document>, { raw: true })) as unknown as Uint8Array | null
      const current = raw && readExact(raw)
      detail.current = current
      detail.since = pathDiffs(after, current)
      detail.revert = row.op === 'insert' ? [] : pathDiffs(current, before)
      const conflict = conflictOf(row, current)
      detail.conflict = conflict?.reason
      detail.unchecked = conflict?.unchecked
    } catch (e) {
      detail.currentError = (e as Error).message
    }
    return detail
  }

  private async build(connId: string, sel: RestoreSelection): Promise<Built> {
    const { configId } = this.owner(connId)
    const rows = this.h.select(sel.ids, sel.batchIds)
    const skipped: RestoreIssue[] = []
    const groups = new Map<string, ChangeRow[]>()
    for (const r of rows) {
      if (r.configId !== configId) skipped.push(issue(r, 'Recorded on another connection'))
      else if (r.op === 'drop') skipped.push(issue(r, 'A dropped collection cannot be restored from history'))
      else if (r.op !== 'insert' && !r.before) skipped.push(issue(r, 'No before image was recorded'))
      else {
        const k = `${r.db}\u0000${r.coll}\u0000${r.docIdText}`
        groups.set(k, [...(groups.get(k) ?? []), r])
      }
    }
    const byNs = new Map<string, NsPlan>()
    for (const list of groups.values()) {
      const newest = list[0]
      const oldest = list[list.length - 1]
      const k = `${newest.db}\u0000${newest.coll}`
      if (!byNs.has(k)) byNs.set(k, { db: newest.db, coll: newest.coll, items: [] })
      byNs.get(k)!.items.push({
        newest,
        oldest,
        id: parseDocId(newest.docIdText),
        target: oldest.op === 'insert' ? null : oldest.before,
        current: null,
        action: 'replace'
      })
    }
    const plans = [...byNs.values()]
    for (const p of plans) {
      const current = await readByIds(this.coll(connId, p.db, p.coll), p.items.map((i) => i.id))
      p.items = p.items.filter((i) => {
        i.current = current.get(docIdText(i.id)) ?? null
        if (!i.target) {
          if (!i.current) return !skipped.push(issue(i.newest, 'Already removed'))
          i.action = 'remove'
        } else {
          if (i.current && same(i.current, i.target)) return !skipped.push(issue(i.newest, 'Already in the recorded state'))
          i.action = i.current ? 'replace' : 'reinsert'
        }
        i.conflict = conflictOf(i.newest, i.current)
        return true
      })
    }
    return { records: rows.length, skipped, plans: plans.filter((p) => p.items.length) }
  }

  async plan(connId: string, sel: RestoreSelection): Promise<RestorePlan> {
    return planOf(await this.build(connId, sel))
  }

  /** With `force` and the `state` of a plan, nothing is written when the conflicts are not the ones of that plan. */
  async restore(connId: string, sel: RestoreSelection, force: boolean, state?: string): Promise<RestoreResult> {
    const cfg = this.h.mgr.config(connId)
    if (cfg.readOnly) throw new ReadOnlyError(cfg.name, 'restoring from Change History')
    const b = await this.build(connId, sel)
    const result: RestoreResult = { restored: 0, skipped: b.skipped, conflicts: [], failed: [], batchIds: [] }
    if (force && state !== undefined) {
      const now = planOf(b)
      if (now.state !== state) return { ...result, changed: now }
    }
    const rec = this.h.forOwner(this.owner(connId), Number.MAX_SAFE_INTEGER)
    for (const p of b.plans) {
      const items = p.items.filter((i) => {
        if (i.conflict && !force) return !result.conflicts.push(issue(i.newest, i.conflict))
        return true
      })
      if (!items.length) continue
      const coll = this.coll(connId, p.db, p.coll)
      // With a default collation the comparison could not use the index on _id; those are compared before the write only.
      const guarded = !(await coll.options().catch(() => ({}) as Document)).collation
      const batch = rec.begin(p.db, p.coll, 'restore', `Restore of ${fmt(items.length)} document${items.length === 1 ? '' : 's'}`)
      if (batch) result.batchIds.push(batch.id)
      for (let i = 0; i < items.length; i += BATCH) {
        const chunk = items.slice(i, i + BATCH)
        const left = await writeBack(coll, chunk, guarded)
        for (const [it, why] of left) (why.conflict ? result.conflicts : result.failed).push(issue(it.newest, why.conflict ?? why.error ?? 'write error'))
        const entries: ChangeEntry[] = []
        chunk.forEach((it) => {
          if (left.has(it)) return
          result.restored++
          if (!it.target) entries.push({ op: 'delete', docId: it.id, before: it.current })
          else if (!it.current) entries.push({ op: 'insert', docId: it.id, after: it.target })
          else entries.push({ op: 'replace', docId: it.id, before: it.current, after: it.target })
        })
        batch?.add(entries)
      }
    }
    return result
  }
}

interface Left {
  conflict?: Conflict
  error?: string
}

/**
 * Puts documents back, each only while it still is what was read (`current`): somebody may have changed it since.
 * Returns the ones that were not written.
 */
async function writeBack(coll: Collection<Document>, items: Planned[], guarded: boolean): Promise<Map<Planned, Left>> {
  const left = new Map<Planned, Left>()
  const read = (list: Planned[]): Promise<Map<string, Doc>> => readByIds(coll, list.map((it) => it.id))
  /** Runs one operation per document; `onError` may take a refusal over. */
  const run = async (list: Planned[], op: (it: Planned) => AnyBulkWriteOperation<Document>, onError: (it: Planned, code: unknown) => boolean): Promise<number> => {
    if (!list.length) return 0
    const count = (r: { matchedCount: number; deletedCount: number; insertedCount: number }): number => r.matchedCount + r.deletedCount + r.insertedCount
    try {
      return count(await coll.bulkWrite(list.map(op), { ordered: false }))
    } catch (e) {
      if (!(e instanceof MongoBulkWriteError)) throw e
      const errors = Array.isArray(e.writeErrors) ? e.writeErrors : [e.writeErrors]
      if (!errors.length) throw e
      for (const w of errors) if (!onError(list[w.index], w.code)) left.set(list[w.index], { error: w.errmsg ?? 'write error' })
      return count(e) + errors.length
    }
  }
  const existsAgain = (it: Planned, code: unknown): boolean => code === DUPLICATE_KEY && !it.current && !!left.set(it, { conflict: { reason: 'The document exists again' } })

  const canGuard = (it: Planned): boolean => {
    if (it.target && exactBytes(it.target)) return false
    if (!it.current) return true
    const size = imageBytes(it.current).length
    return guarded && !exactBytes(it.current) && size <= MAX_GUARDED_BYTES && size + (it.target ? imageBytes(it.target).length : 0) <= MAX_WITH_TARGET
  }
  const first = items.filter(canGuard)
  // Not comparable in the write itself: compared right before it.
  const second = items.filter((it) => !first.includes(it))
  const done = await run(
    first,
    ({ id, target, current }) =>
      !target
        ? { deleteOne: { filter: unchangedFilter(id, current!), collation: EXACT } }
        : current
          ? { replaceOne: { filter: unchangedFilter(id, current), replacement: target, collation: EXACT } }
          : { insertOne: { document: target } },
    (it, code) => existsAgain(it, code) || (!!it.current && refusesGuard(code) && !!second.push(it))
  )
  if (done < first.length) {
    const now = await read(first)
    for (const it of first) {
      if (left.has(it) || second.includes(it)) continue
      const d = now.get(docIdText(it.id)) ?? null
      if (it.target ? d && same(d, it.target) : !d) continue
      // Still what was read: the server compares more strictly than we do.
      if (d && it.current && sameDoc(d, it.current)) second.push(it)
      else left.set(it, { conflict: d ? JUST_NOW : { reason: 'Deleted while it was being restored' } })
    }
  }

  if (second.length) {
    const now = await read(second)
    const plain: Planned[] = []
    for (const it of second) {
      const d = now.get(docIdText(it.id)) ?? null
      if (d && it.current ? !sameDoc(d, it.current) : d !== it.current) {
        left.set(it, { conflict: d ? JUST_NOW : { reason: 'Deleted while it was being restored' } })
        continue
      }
      const bytes = it.target && exactBytes(it.target)
      if (!bytes) {
        plain.push(it)
        continue
      }
      // Images a JavaScript object cannot hold go back as the bytes they were.
      try {
        await writeRaw(coll, [asBuffer(bytes)], { mode: it.current ? 'upsert' : 'insert', bypassDocumentValidation: false })
      } catch (e) {
        if (!existsAgain(it, (e as { code?: unknown }).code)) left.set(it, { error: (e as Error).message })
      }
    }
    const written = await run(
      plain,
      ({ id, target }) => (target ? { replaceOne: { filter: { _id: id } as Filter<Document>, replacement: target } } : { deleteOne: { filter: { _id: id } as Filter<Document> } }),
      existsAgain
    )
    if (written < plain.length) {
      const after = await read(plain)
      for (const it of plain) if (it.target && !left.has(it) && !after.has(docIdText(it.id))) left.set(it, { conflict: { reason: 'Deleted while it was being restored' } })
    }
  }
  return left
}
