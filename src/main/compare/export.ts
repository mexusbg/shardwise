import { BSON } from 'mongodb'
import { promises as fs } from 'fs'
import type { CompareExportRequest, SyncCategory } from '@shared/compareApi'
import { csvCell, rowWriter } from '@shared/delimited'
import { TextFile } from '../transfer/io'
import { fmt, plural } from '../sql/job'
import type { Job } from '../sql/job'
import { docVal, hasOdd, hexOf, T, toValue, valText } from './raw'
import type { Val } from './raw'
import { hash, portions, valKey } from './server'
import { orderText } from './state'
import type { CompareState } from './state'
import type { Rec } from './store'
import { readPart } from './sync'
import { diffRaw } from './walk'
import type { RawDiff } from './walk'

/** Writes the differences to a file: CSV with one line per changed field, or JSON Lines with one per document. */

const CHANGE = { added: 'only in target', removed: 'only in source', changed: 'changed', order: 'field order', bytes: 'stored differently' }

const cell = (v: Val | undefined): string => (!v ? '' : v.type === T.null ? 'null' : hasOdd(v) ? valText(v) : csvCell(toValue(v)))
/** Two values side by side; where they read the same, with their types, or with their bytes as a last resort. */
function cells(a: Val | undefined, b: Val | undefined): [string, string] {
  const [x, y] = [cell(a), cell(b)]
  if (!a || !b || x !== y) return [x, y]
  const [p, q] = [valText(a), valText(b)]
  return p !== q ? [p, q] : [`${p} /* bytes ${hexOf(a)} */`, `${q} /* bytes ${hexOf(b)} */`]
}
const csvRow = rowWriter({})
const csvLine = (cells: string[]): string => csvRow.row(cells.map((value) => ({ found: true, value })))
const json = (o: unknown): string => BSON.EJSON.stringify(o, { relaxed: false })
/** `name: value`, or `nameText: "…"` for values Extended JSON cannot hold exactly. */
const member = (name: string, v: Val | undefined | null): Record<string, unknown> => (!v ? {} : hasOdd(v) ? { [`${name}Text`]: valText(v) } : { [name]: toValue(v) })

interface Line {
  rec: Rec
  category: string
  diffs: RawDiff[]
  source?: Buffer
  target?: Buffer
  note: string
}

export async function exportDifferences(job: Job, st: CompareState, req: CompareExportRequest): Promise<string> {
  if (!req.categories.length) throw new Error('Choose what to export')
  const temp = `${req.path}.part`
  const file = new TextFile(temp)
  const csv = req.format === 'csv'
  const fields = st.fields.source
  let documents = 0
  let settled = 0
  let total = 0
  for (const c of req.categories) total += st.list(c).count
  job.update({ total, done: 0 })

  const format = (l: Line): string => {
    const key = st.key(l.rec)
    if (csv) {
      const row = (path: string, change: string, a: string, b: string): string =>
        csvLine([l.category, ...fields.map((_, i) => (key[i] ? cell(key[i]) : '')), path, change, a, b, l.note])
      if (l.rec.reason) return row('', l.rec.reason, String(l.rec.sourceSize), String(l.rec.targetSize))
      if (l.category !== 'different') return row('', '', l.source ? cell(docVal(l.source)) : '', l.target ? cell(docVal(l.target)) : '')
      if (!l.diffs.length) return row('', '', '', '')
      return l.diffs
        .map((d) => {
          const [a, b] = d.kind === 'order' ? [orderText(d.source!), orderText(d.target!)] : cells(d.source, d.target)
          return row(d.segs.join('.'), CHANGE[d.kind], a, b)
        })
        .join('')
    }
    const o: Record<string, unknown> = { category: l.category, key: fields.map((f, i) => ({ field: f, ...member('value', key[i]) })) }
    if (l.note) o.note = l.note
    if (l.rec.reason) Object.assign(o, { reason: l.rec.reason, sourceDocuments: l.rec.sourceSize, targetDocuments: l.rec.targetSize })
    else if (l.category === 'different') o.differences = l.diffs.map((d) => ({ path: d.segs.join('.'), change: d.kind, ...member('source', d.source), ...member('target', d.target) }))
    else Object.assign(o, member('source', l.source && docVal(l.source)), member('target', l.target && docVal(l.target)))
    return `${json(o)}\n`
  }

  try {
    if (csv) await file.write(csvLine(['category', ...fields, 'path', 'change', 'source', 'target', 'note']))
    let done = 0
    for (const category of req.categories) {
      const match = req.filter ? st.matcher(req.filter) : null
      for await (const portion of st.list(category).read()) {
        const items = portion
          .filter((p) => (st.isSettled(category, p.index) ? (settled++, false) : true))
          .map((p) => ({ index: p.index, rec: st.current(category, p.index, p.rec) }))
          .filter((p) => !match || match(p.rec))
        const reads = category === 'different' || category === 'onlySource' || category === 'onlyTarget'
        for (const part of portions(items, (x) => (reads ? x.rec.sourceSize + x.rec.targetSize : 0))) {
          job.check()
          const docs = reads ? await readPart(st, part, category as SyncCategory) : null
          let out = ''
          for (const { rec } of part) {
            const source = rec.sourceId ? docs?.source.get(valKey(rec.sourceId)) : undefined
            const target = rec.targetId ? docs?.target.get(valKey(rec.targetId)) : undefined
            const notes: string[] = []
            if (rec.outsideFilter) notes.push('exists on the other side, outside its filter')
            let diffs: RawDiff[] = []
            if (reads) {
              const moved = [
                [source, rec.sourceHash],
                [target, rec.targetHash]
              ].some(([d, h]) => h && (!d || !hash(d).equals(h)))
              if (moved) notes.push('changed since the comparison')
              if (category === 'different' && source && target) diffs = diffRaw(source, st.names.toSource(target), st.rules).diffs
            }
            documents++
            out += format({ rec, category, diffs, source, target, note: notes.join('; ') })
            if (out.length > 1 << 20) {
              await file.write(out)
              out = ''
            }
          }
          await file.write(out)
        }
        done += portion.length
        job.update({ done, message: `${fmt(done)} / ${fmt(total)}` })
      }
    }
    job.check()
    await file.close()
    await fs.rename(temp, req.path)
  } catch (e) {
    await file.destroy()
    throw e
  }
  if (settled) job.addLog(`Left out, synced or edited since the comparison: ${fmt(settled)}`)
  const text = `Exported ${plural(documents, 'difference')} to ${req.path}`
  job.addLog(text)
  return text
}

