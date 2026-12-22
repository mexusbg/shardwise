import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { TEXT_ENCODING_LABELS } from '@shared/api'
import type { CsvColumnType, FilePreview, ImportMode, ImportTargetInfo, PreviewOptions, TextEncoding, TransferFormat } from '@shared/api'
import { cellText, shellText } from '@shared/bsonValue'
import { idColumns } from '@shared/columnTypes'
import { lookupPath } from '@shared/orderedDoc'
import { collectionFor, columnOptions, detectFormat, IMPORT_DEFAULTS, importRequest, isDump, isTabular, readOptions } from '@shared/transferForm'
import type { Existing, ImportForm } from '@shared/transferForm'
import { api } from '../../lib/api'
import { connName, errorText, isConnReadOnly, toast } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { Icon } from '../Icon'
import { Modal, openModal } from '../Modal'
import { openSaveTaskDialog } from '../tasks/SaveTaskDialog'
import { ALL_FILES, ALL_SUPPORTED, AllNone, baseName, Check, CheckList, DelimiterField, Field, FILE_FILTERS, Footer, FormatCards, FORMATS, More, PathField, Section, Segmented, SelectField, Spinner, TextField, ToolsNotice, useTools } from './dialogParts'
import { registerJob } from './jobMeta'

export interface ImportOpts {
  connId: string
  db?: string
  collection?: string
}

interface ImportFile {
  source: string
  collection: string
}

/** A collection the import empties or drops, with what is in it. */
interface Target extends ImportTargetInfo {
  db: string
  coll: string
}

const IMPORT_SUBS: Partial<Record<TransferFormat, string>> = { json: 'Any flavour, array or lines', bson: '.bson or .bson.gz', 'bson-folder': 'mongorestore', 'bson-archive': 'mongorestore --archive' }
const IMPORT_FORMATS = FORMATS.map((f) => ({ ...f, sub: IMPORT_SUBS[f.id] ?? f.sub }))

const COLUMN_TYPES: [CsvColumnType, string][] = [
  ['auto', 'Auto'],
  ['string', 'String'],
  ['number', 'Number'],
  ['int32', 'Int32'],
  ['long', 'Long'],
  ['double', 'Double'],
  ['decimal', 'Decimal128'],
  ['bool', 'Boolean'],
  ['date', 'Date'],
  ['objectId', 'ObjectId'],
  ['uuid', 'UUID'],
  ['json', 'JSON'],
  ['skip', 'Skip']
]

const MODES: { id: ImportMode; label: string; hint: string }[] = [
  { id: 'insert', label: 'Insert', hint: 'A document whose _id exists already counts as failed; the others are added.' },
  { id: 'upsert', label: 'Replace', hint: 'A document with the same _id is replaced completely, a new one is added.' },
  { id: 'skip', label: 'Skip existing', hint: 'A document whose _id exists already is left out and counted.' },
  { id: 'newId', label: 'New _id', hint: 'Every document gets a new _id. References to the old ones no longer match.' },
  { id: 'abort', label: 'Stop at a clash', hint: 'The import ends at the first document whose _id exists already. What was written before it stays.' }
]

const PREVIEW_ROWS = 8
/** Targets looked up before replacing; more are only counted. */
const MAX_TARGETS = 50

const count = (n: number, one: string): string => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`
const docsText = (t: Target): string => (t.documents < 0 ? 'an unknown number of documents' : `about ${count(t.documents, 'document')}`)
const lossText = (t: Target): string => [t.indexesUnknown ? 'indexes that could not be listed' : t.indexes.length ? `${t.indexes.length === 1 ? 'index' : 'indexes'} ${t.indexes.join(', ')}` : '', ...t.options].filter(Boolean).join('; ')

/** Asks before anything is deleted. The focus is on Cancel, so Enter does not delete. */
function confirmReplace(server: string, targets: Target[], unchecked: number, drop: boolean): Promise<boolean> {
  const one = targets.length === 1
  return openModal<boolean>((close) => (
    <Modal
      title={drop ? (one && !unchecked ? 'Drop the collection?' : 'Drop the collections?') : 'Delete the documents?'}
      icon="warn"
      width={520}
      onClose={() => close(false)}
      footer={
        <>
          <button type="button" className="btn" autoFocus onClick={() => close(false)}>
            Cancel
          </button>
          <button type="button" className="btn danger solid" onClick={() => close(true)}>
            {drop ? 'Drop and import' : 'Delete and import'}
          </button>
        </>
      }
    >
      <div className="col selectable" style={{ lineHeight: 1.5 }}>
        <div>
          On <b>{server}</b>, before the import:
        </div>
        <ul className="trd-preview">
          {targets.map((t) => (
            <li key={`${t.db}.${t.coll}`}>
              {t.db}.{t.coll}: {docsText(t)}
              {drop && lossText(t) && `; also lost: ${lossText(t)}`}
            </li>
          ))}
          {unchecked > 0 && <li>and up to {count(unchecked, 'further collection')} that were not looked at</li>}
        </ul>
        <div>{drop ? 'This cannot be undone.' : 'Indexes and settings stay. The documents cannot be brought back.'}</div>
      </div>
    </Modal>
  ))
}

function SampleTable(p: { columns: string[]; preview: FilePreview; f: ImportForm; set: (p: Partial<ImportForm>) => void; names: boolean }): ReactElement {
  const { columns, preview, f, set } = p
  const rows = preview.sample.slice(0, PREVIEW_ROWS)
  const skipped = (c: string): boolean => f.types[c] === 'skip'
  return (
    <div className="tr-table-wrap" tabIndex={0} role="region" aria-label="Preview of the file">
      <table className="tr-table trd-table">
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c} scope="col" className={skipped(c) ? 'skip' : ''}>
                <div className="ellipsis" title={c}>
                  {c}
                </div>
                {p.names && <input className="input small" aria-label={`Field name for ${c}`} placeholder={c} value={f.names[c] ?? ''} onChange={(e) => set({ names: { ...f.names, [c]: e.target.value } })} />}
                <select className="select small" aria-label={`Type of ${c}`} value={f.types[c] ?? 'auto'} onChange={(e) => set({ types: { ...f.types, [c]: e.target.value as CsvColumnType } })}>
                  {COLUMN_TYPES.map(([t, l]) => (
                    <option key={t} value={t}>
                      {l}
                    </option>
                  ))}
                </select>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {columns.map((c) => {
                const v = lookupPath(r, (p.names && f.names[c]?.trim()) || c)
                return (
                  <td key={c} className={skipped(c) ? 'skip' : ''}>
                    {v.found ? cellText(v.value) : ''}
                  </td>
                )
              })}
            </tr>
          ))}
          {!rows.length && (
            <tr>
              <td className="faint" colSpan={Math.max(1, columns.length)}>
                No data rows
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

function CellOptionsFields({ f, set }: { f: ImportForm; set: (p: Partial<ImportForm>) => void }): ReactElement {
  const csv = f.format === 'csv'
  return (
    <More title="Rows, dates and empty cells">
      <TextField label="Skip lines" value={f.skipLines} onChange={(skipLines) => set({ skipLines })} placeholder="0" numeric hint="at the top of the file, before the column names" />
      <Check checked={!f.header} onChange={(none) => set({ header: !none, names: {}, types: {} })} hint="The columns are called field1, field2 … unless you name them in the preview.">
        The file has no column names
      </Check>
      <SelectField
        label="Dates like 03/04/2026"
        value={f.dateOrder}
        options={[
          ['iso', 'Leave as text'],
          ['dmy', 'Day first (3 April)'],
          ['mdy', 'Month first (March 4)'],
          ['ymd', 'Year first']
        ]}
        onChange={(dateOrder) => set({ dateOrder })}
      />
      <SelectField
        label="Dates without zone"
        value={f.zone}
        options={[
          ['utc', 'UTC'],
          ['local', 'Time zone of this computer']
        ]}
        onChange={(zone) => set({ zone })}
      />
      <Check checked={f.decimalComma} onChange={(decimalComma) => set({ decimalComma })} hint="1.234 without a comma stays text in Auto columns, as it could be a code or an address. Choose Number for such a column.">
        Numbers use a decimal comma (1.234,56)
      </Check>
      <SelectField
        label="Empty cells"
        value={f.empty}
        options={[
          ['omit', 'Leave the field out'],
          ['null', 'Set it to null'],
          ['string', 'Empty text (typed columns: left out)']
        ]}
        onChange={(empty) => set({ empty })}
      />
      {csv && (
        <>
          <TextField label="Text for null" value={f.nullText} onChange={(nullText) => set({ nullText })} placeholder="None" mono hint="For example NULL or \N" />
          <SelectField
            label="Text qualifier"
            value={f.quote}
            options={[
              ['"', 'Double quote ( " )'],
              ["'", "Single quote ( ' )"],
              ['', 'None']
            ]}
            onChange={(quote) => set({ quote })}
          />
          {f.quote && (
            <SelectField
              label="Qualifier inside texts"
              value={f.escape}
              options={[
                ['double', 'Doubled'],
                ['backslash', 'After a backslash']
              ]}
              onChange={(escape) => set({ escape })}
            />
          )}
          <SelectField
            label="Line ending"
            value={f.recordSeparator}
            options={[
              ['', 'Find it'],
              ['\n', 'LF'],
              ['\r\n', 'CRLF'],
              ['\r', 'CR']
            ]}
            onChange={(recordSeparator) => set({ recordSeparator })}
          />
          <Check checked={f.escapeControl} onChange={(escapeControl) => set({ escapeControl })}>
            Read \n and \t in texts as line break and tab
          </Check>
        </>
      )}
    </More>
  )
}

function RestoreOptions({ f, set, preview, usersOk, oplogOk }: { f: ImportForm; set: (p: Partial<ImportForm>) => void; preview: FilePreview | null; usersOk: string | null; oplogOk: string | null }): ReactElement {
  const d = f.dump
  const dump = (p: Partial<ImportForm['dump']>): void => set({ dump: { ...d, ...p } })
  const drop = f.existing === 'drop'
  return (
    <More title="Further mongorestore options">
      <Check checked={d.usersAndRoles && !usersOk} disabled={!!usersOk} onChange={(usersAndRoles) => dump({ usersAndRoles })} hint={usersOk ?? 'Those of this database. Together with dropping, users and roles that are not in the dump may be removed.'}>
        Restore users and roles
      </Check>
      <Check checked={d.oplogReplay && !oplogOk} disabled={!!oplogOk} onChange={(oplogReplay) => dump({ oplogReplay })} hint={oplogOk ?? 'Applies the writes recorded during the dump. Needs the rights to apply operations.'}>
        Replay the oplog of the dump
      </Check>
      <Check checked={d.noIndexes} onChange={(noIndexes) => dump({ noIndexes })} hint="Only the _id index is made.">
        Do not restore indexes
      </Check>
      <Check checked={d.noOptions} onChange={(noOptions) => dump({ noOptions })} hint="Without validation rules, collation or size limit of the original.">
        Do not restore collection options
      </Check>
      <Check checked={d.keepOrder} onChange={(keepOrder) => dump({ keepOrder })} hint="Slower: documents are written one batch after another, and the restore stops at the first error.">
        Keep the order of the documents
      </Check>
      <Check checked={d.preserveUUID && drop} disabled={!drop} onChange={(preserveUUID) => dump({ preserveUUID })} hint={drop ? 'For change streams and tools that remember collections by their UUID.' : 'Only when the collections are dropped first.'}>
        Keep the UUID of each collection
      </Check>
      <TextField label="Collections at once" value={d.parallel} onChange={(parallel) => dump({ parallel })} placeholder="4" numeric hint="More is faster and puts more load on the server." />
      {preview?.namespaces?.length === 0 && <div className="trd-hint">No collections were found in the dump.</div>}
    </More>
  )
}

export function ImportDialog({ o, close }: { o: ImportOpts; close: () => void }): ReactElement {
  const [f, setForm] = useState<ImportForm>(IMPORT_DEFAULTS)
  const set = (p: Partial<ImportForm>): void => setForm((x) => ({ ...x, ...p }))
  const [draft, setDraft] = useState('')
  const [files, setFiles] = useState<ImportFile[]>([])
  const [clip, setClip] = useState(false)
  const [together, setTogether] = useState(false)
  const [preview, setPreview] = useState<FilePreview | null>(null)
  const [typed, setTyped] = useState<FilePreview | null>(null)
  /** Columns that look like ids, with the type set for them. */
  const [guessed, setGuessed] = useState<Record<string, CsvColumnType>>({})
  const [previewErr, setPreviewErr] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [nsSel, setNsSel] = useState<string[] | null>(null)
  const [dbs, setDbs] = useState<string[]>([])
  const [db, setDb] = useState(o.db ?? '')
  /** The name that was filled in from a dump: it goes with that dump. */
  const [dbOfDump, setDbOfDump] = useState('')
  const [ownNames, setOwnNames] = useState(false)
  const [colls, setColls] = useState<{ name: string; type: string }[]>([])
  const [coll, setColl] = useState(o.collection ?? '')
  const [rename, setRename] = useState('')
  const [targets, setTargets] = useState<Target[] | null>(null)
  const [starting, setStarting] = useState(false)
  const collTouched = useRef(!!o.collection)
  const seq = useRef(0)
  const typedSeq = useRef(0)
  const ids = useId()
  const { format } = f
  const dump = isDump(format)
  const tabular = isTabular(format)
  const textFile = format === 'csv' || format === 'json'
  const several = files.length > 1
  const source = files[0]?.source ?? ''
  const tools = useTools(dump)
  const server = connName(o.connId)

  useEffect(() => {
    api.listDatabases(o.connId).then(
      (l) => setDbs(l.map((d) => d.name).sort()),
      () => setDbs([])
    )
  }, [o.connId])

  const dbExists = dbs.includes(db.trim())
  useEffect(() => {
    if (!dbExists) {
      setColls([])
      return
    }
    let live = true
    api.listCollections(o.connId, db.trim()).then(
      (l) => live && setColls(l.map((c) => ({ name: c.name, type: c.type })).sort((a, b) => a.name.localeCompare(b.name))),
      () => live && setColls([])
    )
    return () => {
      live = false
    }
  }, [o.connId, db, dbExists])

  // How the file is read. Types and names of the columns come on top and only change the values shown.
  const read = useMemo((): PreviewOptions => {
    const r = readOptions(f)
    return { ...(format === 'csv' ? { csv: r.csv } : {}), ...(format === 'xlsx' ? { xlsx: r.xlsx } : {}), ...(textFile ? { encoding: f.encoding } : {}) }
  }, [format, f.encoding, f.delimiter, f.quote, f.escape, f.recordSeparator, f.nullText, f.escapeControl, f.header, f.skipLines, f.empty, f.dateOrder, f.zone, f.decimalComma, f.sheet])
  const readKey = JSON.stringify(read)

  useEffect(() => {
    const id = ++seq.current
    setTyped(null)
    if (!source || (format === 'csv' && !f.delimiter)) {
      setPreview(null)
      setPreviewErr(null)
      setReading(false)
      return
    }
    setReading(true)
    setPreviewErr(null)
    const t = setTimeout(() => {
      api
        .previewImport(format, source, read)
        .then(
          (p) => {
            if (id !== seq.current) return
            setPreview(p)
            // Ids would arrive as texts otherwise. What the user chose stays.
            const ids = tabular ? idColumns(p.columns, p.sample) : {}
            setGuessed(ids)
            setForm((x) => (Object.keys(x.types).length ? x : { ...x, types: ids }))
            // Whoever changes it afterwards is told by the job when it does not fit.
            if (p.gzip !== undefined) setForm((x) => ({ ...x, dump: { ...x.dump, gzip: p.gzip! } }))
            const found = [...new Set((p.namespaces ?? []).map((n) => n.slice(0, n.indexOf('.'))))]
            if (found.length) {
              setOwnNames(found.length > 1 && !o.db)
              setDb((d) => d || found[0])
              setDbOfDump(o.db ? '' : found[0])
            }
          },
          (e) => {
            if (id !== seq.current) return
            setPreview(null)
            setPreviewErr(errorText(e))
          }
        )
        .finally(() => id === seq.current && setReading(false))
    }, 150)
    return () => clearTimeout(t)
  }, [format, source, readKey])

  const fileColumns = preview?.columns ?? []
  const canName = tabular && (!several || !f.header)
  const guessedNow = Object.keys(guessed).filter((c) => f.types[c] === guessed[c])
  const chosenColumns = columnOptions(canName ? f : { ...f, names: {} }, fileColumns)
  const columnKey = JSON.stringify([chosenColumns, fileColumns])
  useEffect(() => {
    const id = ++typedSeq.current
    if (!tabular || !source || !preview || (!Object.keys(chosenColumns.columnTypes).length && !chosenColumns.columns)) {
      setTyped(null)
      return
    }
    const t = setTimeout(() => {
      api.previewImport(format, source, { ...read, ...(read.csv ? { csv: { ...read.csv, ...chosenColumns } } : {}), ...(read.xlsx ? { xlsx: { ...read.xlsx, ...chosenColumns } } : {}) }).then(
        (p) => id === typedSeq.current && setTyped(p),
        (e) => id === typedSeq.current && setTyped({ ...preview, errors: [errorText(e)] })
      )
    }, 250)
    return () => clearTimeout(t)
  }, [preview, columnKey])

  const chooseDb = (name: string): void => {
    setDb(name)
    setDbOfDump('')
  }

  const useFiles = (paths: string[], as?: { format: TransferFormat; delimiter: string }): void => {
    const [first] = paths
    setClip(!!as)
    setDraft(as ? 'Clipboard' : (first ?? ''))
    setNsSel(null)
    setRename('')
    // The same file is not read again, and its name stays right.
    if (first !== source) {
      if (dbOfDump && db === dbOfDump) setDb('')
      setDbOfDump('')
    }
    if (!first) {
      setFiles([])
      return
    }
    const next = as?.format ?? (format === 'bson-folder' ? format : detectFormat(first, format))
    const same = paths.filter((p) => detectFormat(p, next) === next)
    if (same.length < paths.length) toast(`Left out because they have another format: ${paths.filter((p) => !same.includes(p)).map(baseName).join(', ')}`, 'error')
    setFiles(same.map((p) => ({ source: p, collection: as ? '' : collectionFor(baseName(p)) })))
    set({
      format: next,
      sheet: undefined,
      names: {},
      types: {},
      ...(as ? { delimiter: as.delimiter, encoding: 'utf-8' as const } : { encoding: 'auto' as const, ...(next === 'csv' && /\.tsv$/i.test(first) ? { delimiter: '\t' } : {}) })
    })
    if (!collTouched.current && !isDump(next) && !as) setColl(collectionFor(baseName(first)))
  }

  const commitDraft = (p: string): void => {
    const path = p.trim()
    if (clip ? path !== 'Clipboard' : path !== source) useFiles(path ? [path] : [])
  }

  const browse = async (): Promise<void> => {
    const r =
      format === 'bson-folder'
        ? await api.openFile({ title: 'Choose a mongodump folder', directory: true })
        : await api.openFile({ title: dump ? 'Choose an archive' : 'Choose files to import', multi: !dump, filters: [...FILE_FILTERS[format], ALL_SUPPORTED, ALL_FILES] })
    if (r?.length) useFiles(r)
  }

  const fromClipboard = async (): Promise<void> => {
    try {
      const c = await api.importClipboardFile()
      if (c) useFiles([c.path], c)
      else toast('The clipboard holds no text', 'error')
    } catch (e) {
      toast(`Could not read the clipboard: ${errorText(e)}`, 'error')
    }
  }

  const chooseFormat = (x: TransferFormat): void => {
    // A folder is not a file and the other way round.
    if ((x === 'bson-folder') !== (format === 'bson-folder') || (isDump(x) && several)) {
      setFiles([])
      setDraft('')
      setClip(false)
    }
    set({ format: x })
  }

  const nsAll = dump ? (preview?.namespaces ?? []) : []
  const nsChosen = nsSel ? nsAll.filter((n) => nsSel.includes(n)) : nsAll
  const nsDbs = [...new Set(nsChosen.map((n) => n.slice(0, n.indexOf('.'))))]
  const nsPart = !!nsSel && nsChosen.length !== nsAll.length
  const single = dump && !ownNames && nsChosen.length === 1 ? nsChosen[0] : null
  const target = dump && ownNames ? '' : db.trim()

  const named: ImportFile[] = dump ? [{ source, collection: single ? rename.trim() : '' }] : files.map((x) => ({ source: x.source, collection: several && !together ? x.collection.trim() : coll.trim() }))

  // Whole folders are restored with their own users: the tool cannot rename or pick collections then.
  const usersOk = preview && preview.hasUsers === false ? 'The dump holds no users and roles.' : ownNames ? 'Only into one database.' : rename.trim() ? 'Not together with a new collection name.' : nsDbs.length > 0 && !nsDbs.includes(target) ? 'Only into a database of the same name.' : null
  const oplogOk = preview && preview.hasOplog === false ? 'The dump holds no oplog.' : !ownNames || nsPart ? 'Only when the whole dump is restored under its own names.' : null
  const form: ImportForm = { ...f, dump: { ...f.dump, usersAndRoles: f.dump.usersAndRoles && !usersOk, oplogReplay: f.dump.oplogReplay && !oplogOk } }

  const writes: { db: string; coll: string }[] = dump
    ? nsChosen.map((n) => ({ db: target || n.slice(0, n.indexOf('.')), coll: (single && rename.trim()) || n.slice(n.indexOf('.') + 1) }))
    : [...new Set(named.map((x) => x.collection))].filter(Boolean).map((c) => ({ db: target, coll: c }))
  const writesKey = JSON.stringify(writes)
  const validDb = !!target && !/[/\\. "$*<>:|?]/.test(target)
  const wantsInfo = f.existing !== 'keep' && writes.length > 0 && (validDb || (dump && ownNames))

  const unchecked = Math.max(0, writes.length - MAX_TARGETS)
  const lookUp = async (): Promise<Target[]> => {
    const all = await Promise.all(writes.slice(0, MAX_TARGETS).map(async (w) => ({ ...w, ...(await api.importTargetInfo(o.connId, w.db, w.coll)) })))
    return all.filter((t) => t.exists)
  }
  useEffect(() => {
    setTargets(null)
    if (!wantsInfo) return
    let live = true
    const t = setTimeout(() => {
      lookUp().then(
        (r) => live && setTargets(r),
        () => {}
      )
    }, 300)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [o.connId, writesKey, wantsInfo])

  const viewHit = dump ? undefined : writes.find((w) => colls.some((c) => c.name === w.coll && c.type === 'view'))
  const error = ((): string | null => {
    if (isConnReadOnly(o.connId)) return `${server} is a read-only connection`
    if (!source) return format === 'bson-folder' ? 'Choose a dump folder' : 'Choose a file to import'
    if (format === 'csv' && !f.delimiter) return 'Enter a delimiter'
    if (reading) return 'Reading file…'
    if (previewErr) return 'The source could not be read'
    if (dump && nsAll.length && !nsChosen.length) return 'Select at least one collection to restore'
    if (tabular && fileColumns.length > 0 && fileColumns.every((c) => f.types[c] === 'skip')) return 'All columns are skipped'
    if (chosenColumns.columns && new Set(chosenColumns.columns).size < chosenColumns.columns.length) return 'Two columns have the same field name'
    if (!(dump && ownNames)) {
      if (!target) return 'Enter a target database'
      if (!validDb) return 'Invalid database name'
    }
    if (!dump) {
      if (named.some((x) => !x.collection)) return several && !together ? 'Every file needs a collection' : 'Enter a target collection'
      const bad = named.find((x) => x.collection.includes('$') || x.collection.startsWith('system.'))
      if (bad) return `Invalid collection name: ${bad.collection}`
      if (viewHit) return `${viewHit.coll} is a view: documents cannot be imported into it`
    }
    if (dump && !tools.status?.found) return tools.status ? 'MongoDB Database Tools are required' : 'Looking for MongoDB Database Tools…'
    return null
  })()

  const build = (): ReturnType<typeof importRequest> => importRequest(form, { connId: o.connId, db: target, files: named, columns: fileColumns, ...(nsPart ? { nsInclude: nsChosen } : {}) })

  const saveTask = async (): Promise<void> => {
    const req = build()
    const into = req.files ? req.db : req.collection ? `${req.db}.${req.collection}` : req.db || 'its own databases'
    if (await openSaveTaskDialog({ kind: 'import', request: req }, `Import into ${into}`)) close()
  }

  const start = async (): Promise<void> => {
    const req = build()
    setStarting(true)
    try {
      if (f.existing !== 'keep') {
        // Counted again now, so the question names what is really there.
        const now = await lookUp()
        if ((now.length || unchecked) && !(await confirmReplace(server, now, unchecked, f.existing === 'drop'))) {
          setStarting(false)
          return
        }
      }
      const jobId = await api.startImport(req)
      registerJob(jobId, { kind: 'import', connId: o.connId, db: req.db || nsDbs[0] || '' })
      close()
      toast('Import started')
    } catch (e) {
      toast(`Could not start import: ${errorText(e)}`, 'error')
      setStarting(false)
    }
  }

  const shown = typed ?? preview
  const replacing = f.existing !== 'keep'
  const mode = MODES.find((m) => m.id === f.mode)!

  return (
    <Modal
      title={
        <>
          Import <span className="faint tr-title-sub">{o.db ?? server}</span>
        </>
      }
      icon="import"
      width={720}
      onClose={close}
      footer={<Footer error={error} busy={starting} label="Start import" onCancel={close} onStart={() => void start()} onSave={clip ? undefined : () => void saveTask()} />}
    >
      <Section n={1} title="Source">
        <FormatCards formats={IMPORT_FORMATS} value={format} onChange={chooseFormat} />
        <div className="tr-gap">
          <PathField
            label={format === 'bson-folder' ? 'Dump folder' : several ? 'Files' : 'File'}
            value={several ? `${files.length} files` : draft}
            onChange={setDraft}
            onCommit={several ? undefined : commitDraft}
            readOnly={several}
            onBrowse={() => void browse()}
            placeholder={format === 'bson-folder' ? 'Folder created by mongodump' : dump ? 'Choose an archive…' : 'Choose one or more files…'}
          >
            {!dump && (
              <button type="button" className="btn" title="JSON, CSV or a range copied from Excel" onClick={() => void fromClipboard()}>
                <Icon name="copy" size={14} />
                Clipboard
              </button>
            )}
          </PathField>
          {format === 'csv' && <DelimiterField key={clip ? source : 'file'} value={f.delimiter} onChange={(delimiter) => set({ delimiter })} />}
          {textFile && !clip && (
            <SelectField
              label="Encoding"
              value={f.encoding}
              options={(Object.keys(TEXT_ENCODING_LABELS) as TextEncoding[]).map((k) => [k, k === 'auto' && preview?.encoding ? `${TEXT_ENCODING_LABELS.auto} (${TEXT_ENCODING_LABELS[preview.encoding]})` : TEXT_ENCODING_LABELS[k]])}
              onChange={(encoding) => set({ encoding })}
            />
          )}
          {textFile && f.encoding === 'auto' && preview?.encodingNote && <div className="notice">{preview.encodingNote}</div>}
          {format === 'xlsx' && !!preview?.sheets?.length && <SelectField label="Sheet" value={f.sheet ?? preview.sheets[0]} options={preview.sheets.map((s) => [s, s])} onChange={(sheet) => set({ sheet, names: {}, types: {} })} />}
          {tabular && <CellOptionsFields f={f} set={set} />}
          {dump && <ToolsNotice t={tools} />}
        </div>
      </Section>

      {source && (
        <Section n={2} title={dump ? 'Collections in dump' : several ? `Preview of ${baseName(source)}` : 'Preview'} aside={dump && nsAll.length ? <AllNone what="collections" items={nsAll} selected={nsChosen} onChange={setNsSel} /> : reading ? <Spinner /> : undefined}>
          {previewErr ? (
            <div className="notice error selectable" role="alert">
              {previewErr}
            </div>
          ) : !preview || !shown ? (
            <div className="row muted">
              <Spinner /> Reading {clip ? 'the clipboard' : baseName(source)}…
            </div>
          ) : dump ? (
            <CheckList
              label="Collections in the dump"
              items={nsAll}
              selected={nsChosen}
              onChange={setNsSel}
              empty="No collections found in the dump"
              render={(n) => (
                <>
                  <Icon name="collection" size={14} className="faint" />
                  <span className="grow ellipsis mono">{n}</span>
                </>
              )}
            />
          ) : tabular ? (
            <>
              <SampleTable columns={fileColumns} preview={shown} f={f} set={set} names={canName} />
              {guessedNow.length > 0 && (
                <div className="trd-hint tr-gap" role="status">
                  Read as ids because of their form: <span className="mono">{guessedNow.join(', ')}</span>.{' '}
                  <button type="button" className="link" onClick={() => set({ types: { ...f.types, ...Object.fromEntries(guessedNow.map((c) => [c, 'string' as const])) } })}>
                    Keep as text
                  </button>
                </div>
              )}
              <div className="trd-hint tr-gap">
                {count(fileColumns.length, 'column')}, first {Math.min(PREVIEW_ROWS, shown.sample.length)} rows as they will be stored.
                {several && ' The types are used for every file, by column name.'}
              </div>
            </>
          ) : preview.sample.length ? (
            <>
              <CodeEditor value={preview.sample.map((d) => shellText(d, 2)).join('\n')} readOnly minHeight={80} maxHeight={240} />
              <div className="trd-hint tr-gap">First {count(preview.sample.length, 'document')}</div>
            </>
          ) : (
            <div className="faint">No documents found in the file</div>
          )}
          {!previewErr && !!shown?.errors?.length && (
            <div className="notice error selectable trd-errors" role="status">
              {shown.errors.slice(0, 5).join('\n')}
              {shown.errors.length > 5 && `\n… and ${shown.errors.length - 5} more`}
            </div>
          )}
        </Section>
      )}

      <Section n={source ? 3 : 2} title="Target">
        {dump && nsAll.length > 0 && (
          <Field label="Restore into">
            <Segmented
              value={ownNames ? 'own' : 'one'}
              onChange={(v) => setOwnNames(v === 'own')}
              options={[
                { id: 'own', label: 'Databases as in the dump' },
                { id: 'one', label: 'One database' }
              ]}
            />
          </Field>
        )}
        {dump && ownNames ? (
          <div className="trd-hint tr-indent">{nsDbs.join(', ')}</div>
        ) : (
          <Field label="Database" id={`${ids}-db`}>
            <input id={`${ids}-db`} className="input grow" list={`${ids}-dbs`} value={db} placeholder="Existing or new database" spellCheck={false} onChange={(e) => chooseDb(e.target.value)} />
            <datalist id={`${ids}-dbs`}>
              {dbs.map((d) => (
                <option key={d} value={d} />
              ))}
            </datalist>
            {db.trim() && !dbExists && <span className="badge tr-new">new</span>}
          </Field>
        )}
        {dump && !ownNames && nsDbs.length > 1 && <div className="trd-hint tr-indent">Collections with the same name from several databases end up in one.</div>}
        {several && (
          <Field label="Collections">
            <Segmented
              value={together ? 'one' : 'each'}
              onChange={(v) => setTogether(v === 'one')}
              options={[
                { id: 'each', label: 'One per file' },
                { id: 'one', label: 'All files into one' }
              ]}
            />
          </Field>
        )}
        {!dump && (!several || together) && (
          <Field label="Collection" id={`${ids}-coll`}>
            <input
              id={`${ids}-coll`}
              className="input grow"
              list={`${ids}-colls`}
              value={coll}
              placeholder="Existing or new collection"
              spellCheck={false}
              onChange={(e) => {
                collTouched.current = true
                setColl(e.target.value)
              }}
            />
            {coll.trim() && !colls.some((c) => c.name === coll.trim()) && <span className="badge tr-new">new</span>}
          </Field>
        )}
        {several && !together && (
          <div className="list tr-checklist trd-files" role="group" aria-label="Collection of each file">
            {files.map((x, i) => (
              <div key={x.source} className="list-row row">
                <span className="grow ellipsis" title={x.source}>
                  {baseName(x.source)}
                </span>
                <input className="input small" list={`${ids}-colls`} aria-label={`Collection for ${baseName(x.source)}`} value={x.collection} spellCheck={false} onChange={(e) => setFiles((l) => l.map((y, j) => (j === i ? { ...y, collection: e.target.value } : y)))} />
                <button type="button" className="btn ghost icon small" aria-label={`Leave out ${baseName(x.source)}`} title="Leave out" onClick={() => setFiles((l) => l.filter((_, j) => j !== i))}>
                  <Icon name="close" size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        <datalist id={`${ids}-colls`}>
          {colls
            .filter((c) => c.type !== 'view')
            .map((c) => (
              <option key={c.name} value={c.name} />
            ))}
        </datalist>
        {single && (
          <Field label="Restore as" id={`${ids}-as`}>
            <input id={`${ids}-as`} className="input grow" value={rename} placeholder={single.slice(single.indexOf('.') + 1)} spellCheck={false} onChange={(e) => setRename(e.target.value)} />
          </Field>
        )}
      </Section>

      <Section n={source ? 4 : 3} title="Options">
        <Field label="Present documents">
          <Segmented<Existing>
            value={f.existing}
            onChange={(existing) => set({ existing })}
            options={[
              { id: 'keep', label: 'Keep' },
              { id: 'clear', label: 'Delete them' },
              { id: 'drop', label: dump ? 'Drop the collections' : 'Drop the collection' }
            ]}
          />
        </Field>
        <div className="trd-hint tr-indent">
          {f.existing === 'keep'
            ? 'The import adds to what is there.'
            : f.existing === 'clear'
              ? 'Suggested for replacing: indexes, validation rules and other settings of the collection stay.'
              : dump
                ? 'Each collection is made again as it is in the dump, with its indexes. Collections that are not in the dump stay.'
                : 'Indexes, validation rules and other settings are lost. “Delete them” keeps those.'}
        </div>
        {replacing && targets && (
          <div className={`notice ${targets.length ? 'error' : ''} row tr-gap`} role="status">
            <Icon name={targets.length ? 'warn' : 'check'} />
            <span className="selectable">
              {!targets.length && !unchecked
                ? 'Nothing to delete: the target does not exist yet.'
                : targets.slice(0, 5).map((t) => (
                    <div key={`${t.db}.${t.coll}`}>
                      <b>
                        {t.db}.{t.coll}
                      </b>{' '}
                      on {server}: {docsText(t)} will be deleted{f.existing === 'drop' && lossText(t) ? `, with ${lossText(t)}` : ''}.
                    </div>
                  ))}
              {targets.length + unchecked > 5 && <div>and {(targets.length + unchecked - 5).toLocaleString()} more collections</div>}
              {targets.length > 0 && <div>Only after the {dump ? 'dump was' : several ? 'files were' : 'file was'} read to the end without damage.</div>}
              {targets.length > 0 && <div>A saved task does this on every run, without asking.</div>}
            </span>
          </div>
        )}
        {!dump && (
          <div className="tr-gap">
            <Field label="Same _id">
              <Segmented className="tr-scopes" value={f.mode} onChange={(m) => set({ mode: m })} options={MODES} />
            </Field>
            <div className="trd-hint tr-indent">
              {mode.hint} {f.mode !== 'abort' && 'A clash on another unique index always counts as failed.'}
            </div>
          </div>
        )}
        {dump && (
          <Check checked={f.dump.gzip} onChange={(gzip) => set({ dump: { ...f.dump, gzip } })}>
            Dump is gzip-compressed
          </Check>
        )}
        <Check checked={f.stopOnError} onChange={(stopOnError) => set({ stopOnError })}>
          Stop on first error
        </Check>
        <Check checked={f.bypassValidation} onChange={(bypassValidation) => set({ bypassValidation })} hint="Otherwise documents that break the rules of the collection are refused and named in the job log.">
          Ignore the validation rules
        </Check>
        {dump && <RestoreOptions f={form} set={set} preview={preview} usersOk={usersOk} oplogOk={oplogOk} />}
      </Section>
    </Modal>
  )
}
