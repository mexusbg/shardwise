import type { TransferFormat } from '@shared/api'
import { COPY_CONFLICT_LABELS } from '@shared/copyApi'
import type { TaskJob } from '@shared/tasksApi'

const fileName = (p: string): string => p.split(/[\\/]/).pop() || p

const FORMAT: Record<TransferFormat, string> = { json: 'JSON', csv: 'CSV', xlsx: 'Excel', bson: '.bson', 'bson-folder': 'BSON', 'bson-archive': 'BSON archive' }

/** One line describing what the task does. `hidden`: without the code of a script, which can hold values. */
export function describe(t: TaskJob, hidden = false): string {
  switch (t.kind) {
    case 'export': {
      const r = t.request
      const own = r.collections.length === 1 ? `${r.db}${r.collections[0] ? `.${r.collections[0]}` : ''}` : r.collections.length ? `${r.db} (${r.collections.length} collections)` : ''
      const what = r.bson?.wholeServer ? 'Whole server' : [own, ...(r.moreDatabases ?? [])].filter(Boolean).join(', ')
      return `${what} → ${FORMAT[r.format]} ${fileName(r.target)}${r.pipeline ? ' · aggregation' : r.query ? ' · with query' : ''}${r.incremental ? ` · new by ${r.incremental.field}` : ''}`
    }
    case 'import': {
      const r = t.request
      const files = r.files?.length ? (r.files.length === 1 ? fileName(r.files[0].source) : `${r.files.length} files`) : fileName(r.source)
      const coll = r.files?.length === 1 ? r.files[0].collection : r.files?.length ? '' : r.collection
      return `${files} → ${r.db || 'databases as in the dump'}${coll ? `.${coll}` : ''}${r.dropFirst ? ' · drop first' : r.clearFirst ? ' · delete documents first' : ''}`
    }
    case 'compareSync': {
      const { compare: c, sync, dryRun, set } = t.request
      const name = (s: { db: string; coll: string }): string => (set ? `${s.db} (${set.pairs ? `${set.pairs.length} collection${set.pairs.length === 1 ? '' : 's'}` : 'all collections'})` : `${s.db}.${s.coll}`)
      const s2t = sync.direction === 'sourceToTarget'
      const actions = [sync.insertMissing && 'insert', sync.overwrite !== 'none' && 'overwrite', sync.deleteExtra && (sync.emptySource ? 'delete, also from an empty source' : 'delete')].filter(Boolean).join(' + ')
      return `${name(c.source)} ${s2t ? '→' : '←'} ${name(c.target)} · ${dryRun ? 'dry run' : actions || 'compare only'}`
    }
    case 'sqlExport': {
      const r = t.request
      const n = r.collections.filter((c) => c.include).length
      return `${r.db} (${n} collection${n === 1 ? '' : 's'}) → ${r.target.kind === 'file' ? fileName(r.target.path) : 'SQL database'}`
    }
    case 'sqlImport': {
      const r = t.request
      const n = r.sources.filter((s) => s.include).length
      return `${n} SQL source${n === 1 ? '' : 's'} → ${r.db}`
    }
    case 'mask': {
      const r = t.request
      const to = r.target.kind === 'collection' ? `${r.target.db}.${r.target.coll}` : r.target.kind === 'file' ? fileName(r.target.path) : 'in place'
      return `${r.source.db}.${r.source.coll} → ${to}`
    }
    case 'script': {
      const r = t.request
      if (hidden) return `${r.db} · script`
      const line = r.code.split('\n').find((l) => l.trim() && !l.trim().startsWith('//')) ?? ''
      return `${r.db} · ${line.trim().slice(0, 120)}`
    }
    case 'reschema': {
      const r = t.request
      return `${r.db}.${r.coll} · ${r.ops.length} change${r.ops.length === 1 ? '' : 's'}${Object.keys(r.filter).length ? ' · with filter' : ''}`
    }
    case 'copy': {
      const r = t.request
      const one = r.items?.length === 1 ? r.items[0] : null
      const what = one ? `${r.source.db}.${one.source} → ${r.target.db}.${one.target}` : `${r.source.db}${r.items ? ` (${r.items.length} collections)` : ''} → ${r.target.db}`
      return `${what} · ${COPY_CONFLICT_LABELS[one?.conflict ?? r.options.conflict].toLowerCase()}${r.items?.some((i) => i.filter) ? ' · with filter' : ''}`
    }
  }
}
