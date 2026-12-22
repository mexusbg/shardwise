import type { ApplyRequest, CompareCategory, CompareDetails, CompareDoc, CompareEntry, CompareValue, DocNode, FieldDiff } from '@shared/compareApi'
import { BSON } from 'mongodb'
import type { Doc } from '@shared/api'
import type { ChangeRecorders } from '../changes/recorder'
import { docVal, fieldsOf, hasOdd, hexOf, isContainer, T } from './raw'
import type { Val } from './raw'
import { bulkRaw, byIds, exactId, hash, idOf, onlyId, unchanged, valKey } from './server'
import { orderText, show } from './state'
import type { CompareState, Side } from './state'
import type { Rec } from './store'
import { byKey, emptyTimestamps, notConfirmed, overwrite, reason } from './sync'
import { diffRaw, treeOf } from './walk'
import type { RawDiff } from './walk'

/** Lines shown per document; fields that do not differ are left out beyond it. */
const MAX_NODES = 3000
const MAX_DIFFS = 1000
const GROUP_SHOWN = 20

/** The documents of an entry as they are now (each with its own field names). */
async function load(st: CompareState, cat: CompareCategory, r: Rec): Promise<Record<Side, Buffer | null>> {
  const one = async (which: Side): Promise<Buffer | null> => {
    const id = which === 'source' ? r.sourceId : r.targetId
    if (id) return (await byIds(st.collection(which), [id])).get(valKey(id)) ?? null
    // Not there when compared (or without an _id): is there one with these match values?
    if (cat === 'unpaired' || r.grouped) return null
    return (await byKey(st, which, st.key(r)))[0] ?? null
  }
  const [source, target] = await Promise.all([one('source'), cat === 'identical' && !r.targetId ? byKey(st, 'target', st.key(r)).then((l) => l[0] ?? null) : one('target')])
  return { source, target }
}

function fieldDiff(d: RawDiff): FieldDiff {
  const f: FieldDiff = { path: d.segs.join('.') || '(whole document)', kind: d.kind }
  if (d.take) f.take = d.take
  if (d.kind === 'order') {
    f.source = { text: orderText(d.source!) }
    f.target = { text: orderText(d.target!) }
    return f
  }
  if (d.source) f.source = show(d.source)
  if (d.target) f.target = show(d.target)
  // Two values that read the same: only the bytes tell them apart.
  if (d.source && d.target && d.source.type === d.target.type && JSON.stringify(textOf(f.source!)) === JSON.stringify(textOf(f.target!))) {
    f.source = { text: `${textOf(f.source!)} /* bytes ${hexOf(d.source)} */` }
    f.target = { text: `${textOf(f.target!)} /* bytes ${hexOf(d.target)} */` }
  }
  return f
}
const textOf = (v: CompareValue): string => v.text ?? BSON.EJSON.stringify({ v: v.v }, { relaxed: false })

/** Paths that differ, with everything around them. */
function marks(diffs: RawDiff[]): Set<string> {
  const out = new Set<string>()
  for (const d of diffs) for (let i = 1; i <= d.segs.length; i++) out.add(d.segs.slice(0, i).join('\0'))
  return out
}

function tree(st: CompareState, which: Side, doc: Buffer, diffs: RawDiff[]): DocNode {
  const marked = marks(diffs)
  let count = 0
  const node = (v: Val, segs: string[], name?: string): DocNode => {
    count++
    const n: DocNode = { path: segs.join('.') }
    if (name !== undefined) n.name = name
    if (!isContainer(v)) return { ...n, value: show(v) }
    n.open = v.type === T.array ? '[' : '{'
    const list = fieldsOf(v)
    n.children = []
    let skipped = 0
    for (const e of list) {
      const path = [...segs, e.name]
      if (count > MAX_NODES && !marked.has(path.join('\0'))) {
        skipped++
        continue
      }
      n.children.push(node(e, path, v.type === T.array ? undefined : which === 'target' ? st.names.targetName(segs, e.name) : e.name))
    }
    if (skipped) n.skipped = skipped
    return n
  }
  return node(docVal(doc), [])
}

function sideDoc(st: CompareState, which: Side, doc: Buffer, diffs: RawDiff[]): CompareDoc {
  const id = idOf(doc)
  const own = which === 'target' ? st.names.toSource(doc) : doc
  return { id: id ? show(id) : { text: '(no _id)' }, root: tree(st, which, own, diffs), editable: !!id && !hasOdd(docVal(doc)), hash: hash(doc).toString('hex') }
}

export async function details(st: CompareState, cat: CompareCategory, index: number): Promise<CompareDetails> {
  const r = await st.record(cat, index)
  if (cat === 'unpaired' && r.reason === 'duplicates') {
    const [source, target] = await Promise.all((['source', 'target'] as const).map((w) => byKey(st, w, st.key(r), GROUP_SHOWN)))
    return { source: null, target: null, diffs: [], more: 0, changed: false, group: { source: source.map((d) => sideDoc(st, 'source', d, [])), target: target.map((d) => sideDoc(st, 'target', d, [])) } }
  }
  const { source, target } = await load(st, cat, r)
  const d = source && target ? diffRaw(source, st.names.toSource(target), st.rules, MAX_DIFFS) : { diffs: [], total: 0 }
  const changed = [
    [source, r.sourceHash],
    [target, r.targetHash]
  ].some(([doc, h]) => (doc ? (h ? !hash(doc).equals(h) : cat !== 'identical') : !!h))
  return {
    source: source && sideDoc(st, 'source', source, d.diffs),
    target: target && sideDoc(st, 'target', target, d.diffs),
    diffs: d.diffs.map(fieldDiff),
    more: d.total - d.diffs.length,
    changed: cat === 'unpaired' ? false : changed
  }
}

export async function refresh(st: CompareState, cat: CompareCategory, index: number): Promise<CompareEntry> {
  const r = await st.record(cat, index)
  if (cat === 'identical' || cat === 'unpaired') return st.entry(cat, index, r)
  const { source, target } = await load(st, cat, r)
  st.summary.stale = true
  if (!source && !target) st.settle(cat, index, null)
  else if (source && target) {
    const b = st.names.toSource(target)
    const next = st.diffRecord(source, b, hash(target), target.length, st.key(r))
    // A document that appeared on the other side keeps this entry as it was: a sync skips it and says why.
    if (!next) st.settle(cat, index, null)
    else if (cat === 'different') st.settle(cat, index, { ...next, grouped: r.grouped })
  } else if (cat !== 'different') {
    const which: Side = cat === 'onlySource' ? 'source' : 'target'
    const doc = which === 'source' ? source : target
    if (doc) st.settle(cat, index, { ...st.oneSided(which, doc, st.key(r), r.grouped), outsideFilter: r.outsideFilter, group: r.group })
  }
  return st.entry(cat, index, await st.record(cat, index))
}

/** Takes chosen fields of one document from the other side. */
export async function applyFields(st: CompareState, req: ApplyRequest, recorders?: ChangeRecorders): Promise<CompareEntry> {
  if (!req.paths.length) throw new Error('Choose at least one field')
  if (req.category !== 'different') throw new Error('This document exists on one side only')
  const r = await st.record(req.category, req.index)
  const { source, target } = await load(st, req.category, r)
  if (!source || !target) throw new Error('This document no longer exists on both sides')
  if (hash(source).toString('hex') !== req.seen.source || hash(target).toString('hex') !== req.seen.target) throw new Error('This document was changed in the meantime. Nothing was written; look at it again first')
  const w = overwrite(st, { direction: req.direction, overwrite: 'set' }, source, target, treeOf(req.paths))
  if (w) {
    const which: Side = req.direction === 'sourceToTarget' ? 'target' : 'source'
    const before = which === 'target' ? target : source
    const into = st.collection(which, true)
    let res: Awaited<ReturnType<typeof bulkRaw>>
    try {
      res = await bulkRaw(into, [{ op: 'update', q: unchanged(before), u: w.update ?? w.doc, exact: st.collated(which) && exactId(idOf(before)!) }])
      if (res.stopped) throw res.stopped
    } catch (e) {
      throw new Error(`Cannot write to ${into.dbName}.${into.collectionName}: ${reason(e)}`)
    }
    if (res.errors.length) throw new Error(`Refused by ${into.dbName}.${into.collectionName}: ${res.errors[0].message}`)
    if (!res.matched) throw new Error('This document was changed in the meantime. Nothing was written; look at it again first')
    const s = st.side(which)
    const read = (b: Buffer): Doc => BSON.deserialize(b, { promoteValues: false, promoteLongs: false, validation: { utf8: false } }) as Doc
    recorders?.forConn(s.connId)?.begin(s.db, s.coll, 'sync', 'Take fields from the comparison')?.add([{ op: w.update ? 'update' : 'replace', before: read(before), after: read(w.doc) }])
    // Replacing a document lets the server fill in its empty timestamps.
    const stamps = w.update ? null : emptyTimestamps(w.doc)
    const filled = stamps && (await bulkRaw(into, [{ op: 'update', q: onlyId(idOf(w.doc)!), u: stamps }]))
    if (filled && !filled.matched) throw new Error(`Written, but the server filled in an empty timestamp of this document in ${into.dbName}.${into.collectionName}`)
    if (res.unconfirmed) {
      await refresh(st, req.category, req.index)
      throw new Error(notConfirmed(`${into.dbName}.${into.collectionName}`, res.unconfirmed))
    }
  }
  return refresh(st, req.category, req.index)
}
