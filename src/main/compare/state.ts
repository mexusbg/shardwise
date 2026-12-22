import type { Collection, Document, MongoClient } from 'mongodb'
import type { CompareCategory, CompareEntry, CompareListFilter, CompareRequest, CompareSide, CompareSummary, CompareValue, SyncCategory, SyncResult } from '@shared/compareApi'
import type { Present } from './present'
import { docVal, fieldsOf, hasOdd, isContainer, NULL, oddText, own, toValue, valText, valueAt } from './raw'
import type { Val } from './raw'
import { Names } from './rename'
import { idOf, hash } from './server'
import { EntryList, Marks } from './store'
import type { Rec, SpillPool } from './store'
import { diffRaw, hasPath, pathForms, rulesOf, splitPath } from './walk'
import type { RawDiff, Rules } from './walk'

/** Listed identical documents: they are never synced, so the rest is only counted. */
export const IDENTICAL_CAP = 10_000
/** Differences looked at per document for the list of changed fields. */
const MAX_PATTERNS = 2000
/** Different field names remembered; documents used as maps can have millions. */
const MAX_FIELDS = 20_000
const OTHER_FIELDS = '(other fields)'
export const SYNC_CATEGORIES: SyncCategory[] = ['onlySource', 'onlyTarget', 'different']

/** Text for a value a JavaScript object cannot hold, the value itself otherwise. */
export function show(v: Val): CompareValue {
  if (isContainer(v) ? hasOdd(v) : oddText(v) !== undefined) return { text: valText(v) }
  return { v: toValue(v) }
}

export const keyLabel = (key: Val[]): string => {
  const s = key.map(valText).join(', ')
  return s.length > 80 ? `${s.slice(0, 77)}…` : s
}

export interface CompareConnections {
  get(connId: string): MongoClient
  /** Refuses read-only connections (ConnectionManager); the guarded client refuses the writes anyway. */
  assertWritable?(connId: string, action?: string): void
}

export type Side = 'source' | 'target'

/** One comparison: its settings in the form the engine uses, and what it found. */
export class CompareState {
  readonly rules: Rules
  readonly names: Names
  readonly fields: Record<Side, string[]>
  readonly lists: Record<CompareCategory, EntryList>
  /** Entries settled since: synced, edited or found equal. */
  readonly settled: Record<SyncCategory, Marks> = { onlySource: new Marks(), onlyTarget: new Marks(), different: new Marks() }
  /** Entries compared again since, with their new fingerprints. */
  readonly fresh = new Map<string, Rec>()
  readonly syncs = new Map<string, SyncResult>()
  readonly started = Date.now()
  /** A sync or an edit is writing. */
  busy = false
  /** The two collections as found when the comparison started. */
  present?: Record<Side, Present>
  /** Fields to compare that no document had so far. */
  unseen: { path: string; forms: { segs: string[]; first: Buffer[] }[] }[]
  readonly chosenFields: number
  /** Documents that syncs of this comparison added to (or took from) groups paired by `_id`, by side and match values. */
  readonly moved = new Map<string, number>()
  private uses = 0
  private gone = false
  /** Set this pair belongs to. */
  setId?: string
  private readonly file
  private fieldNames: string[] = [OTHER_FIELDS]
  private fieldIds = new Map<string, number>()
  private fieldDocs: number[] = [0]
  private version = 0
  private lastFilter: { id: string; hits: Uint32Array } | null = null

  constructor(
    readonly summary: CompareSummary,
    private mgr: CompareConnections,
    private pool: SpillPool
  ) {
    const r = summary.request
    this.names = new Names(r.rename)
    this.rules = rulesOf(r.fields, r.ignore, r.options)
    this.unseen = r.fields.mode === 'include' ? [...new Set(r.fields.paths)].map((path) => ({ path, forms: pathForms(path).map((segs) => ({ segs, first: [Buffer.from(segs[0])] })) })).filter((f) => f.forms.length) : []
    this.chosenFields = this.unseen.length
    const source = keyFields(r)
    this.fields = { source, target: source.map((f) => this.names.targetPath(f)) }
    this.file = pool.file()
    const list = (): EntryList => new EntryList(pool, this.file)
    this.lists = { onlySource: list(), onlyTarget: list(), different: list(), identical: list(), unpaired: list() }
  }

  get request(): CompareRequest {
    return this.summary.request
  }

  /** Documents are paired by `_id`, so an entry's ids are its match values. */
  get byId(): boolean {
    return this.fields.source.length === 1 && this.fields.source[0] === '_id'
  }

  side(which: Side): CompareSide {
    return this.request[which]
  }

  client(which: Side): MongoClient {
    return this.mgr.get(this.side(which).connId)
  }

  /**
   * `primary`: for the side a sync writes to, where a member that lags behind would show the documents of before.
   * Its writes are always acknowledged: with w=0 nobody would learn which of them were refused.
   */
  collection(which: Side, primary = false): Collection<Document> {
    const s = this.side(which)
    const client = this.client(which)
    return client.db(s.db).collection(s.coll, primary ? { readPreference: 'primary', ...(client.writeConcern?.w === 0 && { writeConcern: { w: 1 } }) } : undefined)
  }

  /** The collection has a collation of its own, which its queries use when they name none. */
  collated(which: Side): boolean {
    const p = this.present?.[which]
    return !!p && p !== 'unknown' && !!p.collated
  }

  /** Looks for the chosen fields in a document, as long as some were not found. */
  look(which: Side, stored: Buffer): void {
    try {
      const doc = which === 'target' ? this.names.toSource(stored) : stored
      const v = docVal(doc)
      this.unseen = this.unseen.filter((f) => !f.forms.some(({ segs, first }) => valueAt(doc, first) !== NULL && hasPath(v, segs)))
    } catch {
      // A damaged document says nothing about the fields of the others.
    }
  }

  /** The entries of a category; none are identical when nothing was compared. */
  list(cat: CompareCategory): EntryList {
    return cat === 'identical' && this.summary.notCompared ? new EntryList(this.pool, this.file) : this.lists[cat]
  }

  segs(which: Side): Buffer[][] {
    return this.fields[which].map((f) => splitPath(f).map((s) => Buffer.from(s)))
  }

  /** Keeps the records until the returned function is called, also when the comparison is closed meanwhile. */
  hold(): () => void {
    this.uses++
    let held = true
    return () => {
      if (!held) return
      held = false
      this.uses--
      if (this.gone && !this.uses) this.free()
    }
  }

  async using<R>(run: () => Promise<R>): Promise<R> {
    const release = this.hold()
    try {
      return await run()
    } finally {
      release()
    }
  }

  /** Frees the records, at the end of the last job that uses them. */
  dispose(): void {
    if (this.gone) return
    this.gone = true
    if (!this.uses) this.free()
  }

  private free(): void {
    void this.pool.release(this.file, Object.values(this.lists).flatMap((l) => l.chunks)).catch(() => {})
  }

  // -------------------------------------------------------------------------
  // Records
  // -------------------------------------------------------------------------

  private fieldId(name: string): number {
    let id = this.fieldIds.get(name)
    if (id === undefined) {
      if (this.fieldNames.length >= MAX_FIELDS) return 0
      id = this.fieldNames.length
      this.fieldIds.set(name, id)
      this.fieldNames.push(name)
      this.fieldDocs.push(0)
    }
    return id
  }

  key(r: Rec): Val[] {
    return r.key.length ? r.key : [r.sourceId ?? r.targetId!]
  }

  /** Record of a pair (documents in source names); null when they are equal. */
  diffRecord(a: Buffer, b: Buffer, targetHash: Buffer, targetSize: number, key: Val[]): Rec | null {
    let d: { diffs: RawDiff[]; total: number }
    try {
      d = diffRaw(a, b, this.rules, MAX_PATTERNS)
    } catch {
      // Damaged on one side: certainly different, but not field by field.
      d = { diffs: [{ segs: [], pattern: '', kind: 'bytes' }], total: 1 }
    }
    if (!d.total) return null
    const paths = [...new Set(d.diffs.map((x) => x.pattern || (x.kind === 'order' ? '(field order)' : '(whole document)')))].map((p) => this.fieldId(p))
    return {
      sourceId: idOf(a),
      targetId: idOf(b),
      key: this.byId ? [] : key,
      sourceHash: hash(a),
      targetHash,
      sourceSize: a.length,
      targetSize,
      total: d.total,
      paths: [...new Set(paths)],
      outsideFilter: false,
      idOnly: d.total === d.diffs.length && d.diffs.every((x) => x.segs[0] === '_id'),
      orderOnly: d.total === d.diffs.length && d.diffs.every((x) => x.kind === 'order'),
      grouped: false,
      reason: null
    }
  }

  oneSided(which: Side, doc: Buffer, key: Val[], grouped: boolean): Rec {
    const id = idOf(doc)
    const mine = id && own(id)
    const h = hash(doc)
    return {
      sourceId: which === 'source' ? mine : null,
      targetId: which === 'target' ? mine : null,
      key: this.byId ? [] : key.map(own),
      sourceHash: which === 'source' ? h : null,
      targetHash: which === 'target' ? h : null,
      sourceSize: which === 'source' ? doc.length : 0,
      targetSize: which === 'target' ? doc.length : 0,
      total: 0,
      paths: [],
      outsideFilter: false,
      idOnly: false,
      orderOnly: false,
      grouped,
      reason: null
    }
  }

  add(cat: CompareCategory, r: Rec): void {
    this.summary[cat]++
    if (r.idOnly) this.summary.idOnly++
    if (r.orderOnly) this.summary.orderOnly++
    if (r.outsideFilter) this.summary.outsideFilter[cat as 'onlySource' | 'onlyTarget']++
    for (const p of r.paths) this.fieldDocs[p]++
    if (cat !== 'identical' || this.lists.identical.count < IDENTICAL_CAP) this.lists[cat].add(r)
  }

  changedFields(): { path: string; docs: number }[] {
    return this.fieldDocs
      .map((docs, i) => ({ path: this.fieldNames[i], docs }))
      .filter((f) => f.docs > 0)
      .sort((a, b) => b.docs - a.docs || (a.path < b.path ? -1 : 1))
      .slice(0, 200)
  }

  isSettled(cat: CompareCategory, index: number): boolean {
    return cat in this.settled && this.settled[cat as SyncCategory].has(index)
  }

  /** Notes what an entry is now: settled, or still different with new fingerprints. */
  settle(cat: CompareCategory, index: number, still: Rec | null): void {
    this.version++
    if (cat in this.settled) this.settled[cat as SyncCategory].set(index, !still)
    if (still) this.fresh.set(`${cat}:${index}`, still)
    else this.fresh.delete(`${cat}:${index}`)
  }

  current(cat: CompareCategory, index: number, stored: Rec): Rec {
    return this.fresh.get(`${cat}:${index}`) ?? stored
  }

  async record(cat: CompareCategory, index: number): Promise<Rec> {
    const r = await this.lists[cat].get(index)
    if (!r) throw new Error('This entry is no longer available; compare again')
    return this.current(cat, index, r)
  }

  entry(category: CompareCategory, index: number, r: Rec): CompareEntry {
    const e: CompareEntry = { category, index, key: this.key(r).map(show), paths: r.paths.slice(0, 100).map((p) => this.fieldNames[p]), total: r.total }
    if (r.outsideFilter) e.outsideFilter = true
    if (r.idOnly) e.idOnly = true
    if (this.isSettled(category, index)) e.settled = true
    if (r.reason) e.unpaired = { reason: r.reason, source: r.sourceSize, target: r.targetSize }
    return e
  }

  // -------------------------------------------------------------------------
  // Filtered lists
  // -------------------------------------------------------------------------

  /** Test for a list filter; null = everything matches. */
  matcher(f?: CompareListFilter): ((r: Rec) => boolean) | null {
    const text = f?.text?.trim().toLowerCase()
    if (!f?.field && !text) return null
    const field = f?.field ? (f.field === OTHER_FIELDS ? 0 : (this.fieldIds.get(f.field) ?? -1)) : null
    return (r) => (field === null || r.paths.includes(field)) && (!text || this.key(r).some((k) => valText(k).toLowerCase().includes(text)))
  }

  /** Positions of the entries that match, ascending; kept for the filter used last. */
  async hits(cat: CompareCategory, f: CompareListFilter): Promise<Uint32Array> {
    const id = JSON.stringify([cat, f.field ?? '', f.text ?? '', this.version])
    if (this.lastFilter?.id === id) return this.lastFilter.hits
    const match = this.matcher(f)
    let out = new Uint32Array(1024)
    let n = 0
    for await (const portion of this.lists[cat].read())
      for (const { index, rec } of portion) {
        if (match && !match(this.current(cat, index, rec))) continue
        if (n === out.length) {
          const next = new Uint32Array(n * 2)
          next.set(out)
          out = next
        }
        out[n++] = index
      }
    const hits = out.slice(0, n)
    this.lastFilter = { id, hits }
    return hits
  }
}

export const keyFields = (r: CompareRequest): string[] => {
  const list = (r.keys?.length ? r.keys : [r.key]).map((k) => k.trim()).filter(Boolean)
  return list.length ? [...new Set(list)] : ['_id']
}

/** `a, b, c` for messages about the order of fields. */
export const orderText = (v: Val): string => fieldsOf(v).map((e) => e.name).join(', ')
