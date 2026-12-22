import { hintText } from '@shared/hint'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { JSON_FLAVOR_LABELS } from '@shared/api'
import type { CollectionInfo, ExportPipeline, ExportRequest, IfExists, JsonFlavor } from '@shared/api'
import { shellText } from '@shared/bsonValue'
import type { ExportScope, ExportScopeId } from '@shared/exportScopes'
import { FieldFinder } from '@shared/delimited'
import { changesPerRun, PLACEHOLDERS } from '@shared/fileNames'
import { EXPORT_DEFAULTS, exportRequest, forCollection, FOUND_FIELDS, insertPlaceholder, isDump, isTabular, withEnding } from '@shared/transferForm'
import type { ExportForm } from '@shared/transferForm'
import { api } from '../../lib/api'
import { errorText, toast } from '../../state/store'
import { Icon } from '../Icon'
import { Modal } from '../Modal'
import { openSaveTaskDialog } from '../tasks/SaveTaskDialog'
import { ALL_FILES, AllNone, Check, CheckList, DelimiterField, Field, FILE_FILTERS, Footer, FormatCards, FORMATS, More, PathField, Section, Segmented, SelectField, Spinner, TextField, ToolsNotice, useTools } from './dialogParts'
import { registerJob } from './jobMeta'
import { SensitiveCover, useDialogScope } from '../sensitive/Sensitive'

export interface ExportOpts {
  connId: string
  db: string
  collections?: string[]
  /** From a collection tab: which documents of collections[0] can be exported (query result, page, selection, all). */
  scopes?: ExportScope[]
  /** Preselected scope. */
  scope?: ExportScopeId
  /** The result of an aggregation, a SQL statement or a shell cursor: runs again in the main process, without a limit. */
  result?: { title: string; coll: string; query?: ExportRequest['query']; pipeline?: ExportPipeline }
}

const hasKeys = (d: unknown): boolean => !!d && typeof d === 'object' && Object.keys(d).length > 0

function QueryBox({ connId, q, pipeline }: { connId: string; q?: ExportRequest['query']; pipeline?: ExportPipeline }): ReactElement {
  const scope = useDialogScope()
  const rows: [string, string][] = []
  if (pipeline) rows.push(['pipeline', shellText(pipeline.stages)])
  if (q) rows.push(['filter', shellText(q.filter ?? {})])
  if (hasKeys(q?.projection)) rows.push(['projection', shellText(q!.projection)])
  if (hasKeys(q?.sort)) rows.push(['sort', shellText(q!.sort)])
  if (q?.skip) rows.push(['skip', String(q.skip)])
  if (q?.limit) rows.push(['limit', String(q.limit)])
  if (q?.hint) rows.push(['index hint', hintText(q.hint)])
  const collation = q?.collation ?? pipeline?.collation
  if (hasKeys(collation)) rows.push(['collation', shellText(collation)])
  return (
    <SensitiveCover connId={connId} scope={scope}>
      <div className="tr-query mono selectable">
        {rows.map(([k, v]) => (
          <div key={k}>
            <span className="faint">{k}:</span> {v}
          </div>
        ))}
      </div>
    </SensitiveCover>
  )
}

const NUMBER_FORMATS: [string, string][] = [
  ['', 'As in the data'],
  ['0.00', '1234.50'],
  ['#,##0.00', '1,234.50'],
  ['0.00%', '12.34 %']
]
const INTEGER_FORMATS: [string, string][] = [
  ['', '1234'],
  ['#,##0', '1,234']
]
const DATE_FORMATS: [string, string][] = [
  ['', '2026-12-31 18:30:05'],
  ['yyyy-mm-dd', '2026-12-31'],
  ['dd.mm.yyyy hh:mm:ss', '31.12.2026 18:30:05'],
  ['dd.mm.yyyy', '31.12.2026'],
  ['dd/mm/yyyy hh:mm', '31/12/2026 18:30'],
  ['mm/dd/yyyy hh:mm', '12/31/2026 18:30']
]

/** Fields to write and the names of their columns. */
function FieldsChooser(p: { f: ExportForm; set: (p: Partial<ExportForm>) => void; first?: string; several: boolean; sample: () => Promise<string[]> }): ReactElement {
  const { f, set } = p
  const known = f.known?.fields ?? null
  const [filter, setFilter] = useState('')
  const [busy, setBusy] = useState(false)
  const selected = f.fields ?? []
  const q = filter.trim().toLowerCase()
  const visible = (known ?? []).filter((x) => x.toLowerCase().includes(q))
  const choose = (s: string[]): void => set({ fields: (known ?? []).filter((x) => s.includes(x)) })
  const detect = async (): Promise<void> => {
    if (!p.first) return
    const of = p.first
    setBusy(true)
    try {
      const found = await p.sample()
      set({ known: { of, fields: found }, fields: found })
    } catch (e) {
      toast(`Could not sample fields: ${errorText(e)}`, 'error')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Field label="Fields" top>
      <div className="col grow">
        <div className="row">
          <button type="button" className="btn small" disabled={busy || !p.first} onClick={() => void detect()}>
            {busy ? <Spinner size={12} /> : <Icon name="search" size={12} />}
            {known ? 'Look again' : 'Choose fields…'}
          </button>
          {known && (
            <>
              <label className="check tr-small">
                <input type="checkbox" checked={f.nameColumns} onChange={(e) => set({ nameColumns: e.target.checked })} />
                Name the columns
              </label>
              <span className="spacer" />
              <AllNone what="fields" items={visible} selected={selected} onChange={choose} />
              <button
                type="button"
                className="btn ghost small"
                title="Let the export find the fields"
                onClick={() => set(FOUND_FIELDS)}
              >
                Reset
              </button>
            </>
          )}
        </div>
        {known && known.length > 8 && <input className="input tr-filter" aria-label="Filter fields" placeholder="Filter fields…" value={filter} onChange={(e) => setFilter(e.target.value)} />}
        {!known ? (
          <>
            <div className="trd-hint">
              Taken from the first 1,000 documents{p.several ? ' of each collection' : ''}. Fields that appear only later are named in the job log.
            </div>
            <label className="check">
              <input type="checkbox" checked={f.allFields} onChange={(e) => set({ allFields: e.target.checked })} />
              Look through all documents first (reads everything twice)
            </label>
          </>
        ) : f.nameColumns ? (
          <div className="list trd-names">
            {visible.map((x) => (
              <div key={x} className="list-row row">
                <label className="check">
                  <input type="checkbox" checked={selected.includes(x)} onChange={() => choose(selected.includes(x) ? selected.filter((y) => y !== x) : [...selected, x])} />
                  <span className="ellipsis" title={x}>
                    {x}
                  </span>
                </label>
                <input className="input small" aria-label={`Column name of ${x}`} placeholder={x} value={f.headerNames[x] ?? ''} onChange={(e) => set({ headerNames: { ...f.headerNames, [x]: e.target.value } })} />
              </div>
            ))}
          </div>
        ) : (
          <CheckList label="Fields" items={visible} selected={selected} onChange={choose} grid empty={q ? 'No matching fields' : 'No fields found'} />
        )}
        {known && p.several && <div className="trd-hint">Fields of {p.first}. They are used for every collection.</div>}
      </div>
    </Field>
  )
}

function CsvOptions({ f, set }: { f: ExportForm; set: (p: Partial<ExportForm>) => void }): ReactElement {
  const c = f.csv
  const csv = (p: Partial<ExportForm['csv']>): void => set({ csv: { ...c, ...p } })
  return (
    <>
      <DelimiterField value={c.delimiter} onChange={(delimiter) => csv({ delimiter })} />
      <Check checked={c.header} onChange={(header) => csv({ header })}>
        First row holds the column names
      </Check>
      <Check checked={c.bom} onChange={(bom) => csv({ bom })} hint="Starts the file with a byte order mark. Without it, Excel on Windows garbles non-Latin text.">
        For Excel (UTF-8 with BOM)
      </Check>
      <More title="Text and null values">
        <SelectField
          label="Text qualifier"
          value={c.quote ?? '"'}
          options={[
            ['"', 'Double quote ( " )'],
            ["'", "Single quote ( ' )"],
            ['', 'None']
          ]}
          onChange={(quote) => csv({ quote })}
          hint={c.quote === '' ? 'Texts with the delimiter or a line break cannot be read back.' : undefined}
        />
        {c.quote !== '' && (
          <>
            <SelectField
              label="Qualifier inside texts"
              value={c.escape ?? 'double'}
              options={[
                ['double', 'Doubled'],
                ['backslash', 'After a backslash']
              ]}
              onChange={(escape) => csv({ escape })}
            />
            <Check checked={c.quoteAll} onChange={(quoteAll) => csv({ quoteAll })}>
              Put every value in qualifiers
            </Check>
          </>
        )}
        <SelectField
          label="Line ending"
          value={c.recordSeparator ?? '\n'}
          options={[
            ['\n', 'LF (Linux, macOS)'],
            ['\r\n', 'CRLF (Windows)'],
            ['\r', 'CR']
          ]}
          onChange={(recordSeparator) => csv({ recordSeparator })}
        />
        <TextField label="Text for null" value={c.nullText} onChange={(nullText) => csv({ nullText })} placeholder="Empty" mono hint="For example NULL. A missing field stays empty." />
        {c.quote !== '' && (
          <Check checked={c.quoteEmpty} onChange={(quoteEmpty) => csv({ quoteEmpty })}>
            Write empty texts as {c.quote}
            {c.quote}, to tell them from missing fields
          </Check>
        )}
        <Check checked={c.escapeControl} onChange={(escapeControl) => csv({ escapeControl })}>
          Write line breaks and tabs in texts as \n and \t
        </Check>
        <Check checked={c.guardFormulas} onChange={(guardFormulas) => csv({ guardFormulas })} hint="Changes those texts in the file. For files opened in a spreadsheet with data from strangers.">
          Put an apostrophe before texts that start like a formula
        </Check>
      </More>
    </>
  )
}

function ExcelOptions({ f, set }: { f: ExportForm; set: (p: Partial<ExportForm>) => void }): ReactElement {
  const x = f.xlsx
  const xlsx = (p: Partial<ExportForm['xlsx']>): void => set({ xlsx: { ...x, ...p } })
  return (
    <>
      <Check checked={x.boldHeader} onChange={(boldHeader) => xlsx({ boldHeader })}>
        Bold header
      </Check>
      <SelectField label="Dates" value={x.dateFormat} options={DATE_FORMATS} onChange={(dateFormat) => xlsx({ dateFormat })} hint="In UTC" />
      <SelectField label="Numbers" value={x.numberFormat} options={NUMBER_FORMATS} onChange={(numberFormat) => xlsx({ numberFormat })} />
      <SelectField label="Whole numbers" value={x.integerFormat} options={INTEGER_FORMATS} onChange={(integerFormat) => xlsx({ integerFormat })} />
      <SelectField
        label="Column width"
        value={x.width}
        options={[
          ['header', 'From the header'],
          ['auto', 'From the contents'],
          ['fixed', 'Fixed']
        ]}
        onChange={(width) => xlsx({ width })}
      >
        {x.width === 'fixed' && <input className="input trd-num" inputMode="numeric" aria-label="Width in characters" value={x.fixedWidth} onChange={(e) => xlsx({ fixedWidth: e.target.value.replace(/\D/g, '') })} />}
      </SelectField>
    </>
  )
}

function DumpOptions({ f, set, wholeDb, query }: { f: ExportForm; set: (p: Partial<ExportForm>) => void; wholeDb: boolean; query: boolean }): ReactElement {
  const d = f.dump
  const dump = (p: Partial<ExportForm['dump']>): void => set({ dump: { ...d, ...p } })
  return (
    <>
      <Check checked={d.gzip} onChange={(gzip) => dump({ gzip })}>
        Compress with gzip
      </Check>
      <Check checked={d.wholeServer} onChange={(wholeServer) => dump({ wholeServer })} hint="Every database except “local”, with users and roles. Needs the rights of a backup user.">
        Dump the whole server
      </Check>
      {d.wholeServer ? (
        <Check checked={d.oplog} onChange={(oplog) => dump({ oplog })} hint="Records the writes during the dump, so a restore can bring back one point in time. Replica sets only, not through mongos.">
          Include the oplog
        </Check>
      ) : (
        <Check checked={d.usersAndRoles && wholeDb} disabled={!wholeDb || query} onChange={(usersAndRoles) => dump({ usersAndRoles })} hint={wholeDb ? 'Those defined in this database.' : 'Only with every collection of the database.'}>
          Include users and roles
        </Check>
      )}
      <TextField label="Collections at once" value={d.parallel} onChange={(parallel) => dump({ parallel })} placeholder="4" numeric hint="More is faster and puts more load on the server." />
    </>
  )
}

export function ExportDialog({ o, close }: { o: ExportOpts; close: () => void }): ReactElement {
  const [f, setForm] = useState<ExportForm>(EXPORT_DEFAULTS)
  const set = (p: Partial<ExportForm>): void => setForm((x) => ({ ...x, ...p }))
  const [colls, setColls] = useState<CollectionInfo[] | null>(o.result ? [] : null)
  const [sel, setSel] = useState<string[]>(o.collections ?? [])
  const [filter, setFilter] = useState('')
  const [databases, setDatabases] = useState<string[]>([])
  const [scopeId, setScopeId] = useState<ExportScopeId | undefined>(o.scope ?? o.scopes?.find((x) => !x.disabled)?.id)
  const [queryCount, setQueryCount] = useState<number | null>(o.scopes?.find((x) => x.id === 'query')?.count ?? null)
  const [file, setFile] = useState('')
  const [folder, setFolder] = useState('')
  const [names, setNames] = useState<{ path: string; exists: boolean }[]>([])
  const [namesError, setNamesError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const fieldsList = useId()
  const { format } = f
  const dump = isDump(format)
  const tools = useTools(dump)

  useEffect(() => {
    // Runs after Modal's own autofocus, which would otherwise jump to an input further down.
    const modals = document.querySelectorAll('.modal')
    modals[modals.length - 1]?.querySelector<HTMLElement>('.tr-format.on')?.focus()
  }, [])

  useEffect(() => {
    if (o.result) return
    api.listCollections(o.connId, o.db).then(
      (l) => {
        const sorted = [...l].sort((a, b) => a.name.localeCompare(b.name))
        setColls(sorted)
        if (sorted.length) setSel((s) => s.filter((n) => sorted.some((c) => c.name === n)))
      },
      (e) => {
        toast(`Could not list collections: ${errorText(e)}`, 'error')
        setColls([])
      }
    )
    api.listDatabases(o.connId).then(
      (l) => setDatabases(l.map((d) => d.name).filter((d) => d !== o.db && d !== 'local' && d !== 'config')),
      () => {}
    )
  }, [o])

  // The tab may not have counted its query: count it here, within the query's skip and limit.
  useEffect(() => {
    const qs = o.scopes?.find((x) => x.id === 'query')
    if (!qs?.query || qs.count !== null || !o.collections?.[0]) return
    let alive = true
    const { filter: cond, collation, skip = 0, limit = 0 } = qs.query
    api.count(o.connId, o.db, o.collections[0], cond, collation ?? null).then(
      (n) => alive && setQueryCount(limit ? Math.min(limit, Math.max(0, n - skip)) : Math.max(0, n - skip)),
      () => {}
    )
    return () => {
      alive = false
    }
  }, [o])

  const all = colls ?? (o.collections ?? []).map((name) => ({ name, type: 'collection' as const }))
  const collNames = all.map((c) => c.name)
  const visible = filter ? collNames.filter((n) => n.toLowerCase().includes(filter.toLowerCase())) : collNames
  const chosen = o.result ? [o.result.coll] : collNames.filter((n) => sel.includes(n))
  const first = o.result ? o.result.title : chosen[0]
  // Set while rendering, so that a choice made for another collection is neither shown nor sent.
  const fitting = forCollection(f, first)
  if (fitting !== f) setForm(fitting)
  const typeOf = (n: string): CollectionInfo['type'] | undefined => all.find((c) => c.name === n)?.type
  const whole = dump && f.dump.wholeServer

  // The tab's scopes apply while only the tab's own collection is chosen.
  const scopesApply = !!o.scopes && !whole && chosen.length === 1 && (!o.collections?.length || o.collections[0] === chosen[0])
  const scope = scopesApply ? o.scopes!.find((x) => x.id === scopeId) : undefined
  const countOf = (x: ExportScope): number | null => (x.id === 'query' ? queryCount : x.count)
  const q = o.result?.query ?? scope?.query
  const pipeline = o.result?.pipeline
  // mongodump takes only a filter: the page and the selection are exported by _id, but a query result's
  // projection, sort, skip and limit are dropped.
  const dumpDrops = dump && !!q && (hasKeys(q.projection) || hasKeys(q.sort) || !!q.skip || !!q.limit)
  const canAddDatabases = !q && !pipeline && !whole
  const more = canAddDatabases ? f.moreDatabases : []
  const ext = format === 'bson-archive' ? (f.dump.gzip ? '.archive.gz' : '.archive') : format === 'json' ? '.json' : format === 'csv' ? '.csv' : format === 'bson' ? '.bson' : '.xlsx'
  const toFile = !more.length && (format === 'bson-archive' || (!dump && chosen.length === 1))
  const target = toFile ? (file ? withEnding(file, ext) : '') : folder
  const defaultName = o.result ? o.result.title.replace(/[^\p{L}\p{N}_-]+/gu, '-') : whole ? 'server' : format === 'bson-archive' ? o.db : (chosen[0] ?? o.db)

  const wholeDb = collNames.length > 0 && chosen.length === collNames.length
  const req = useMemo(() => exportRequest(f, { connId: o.connId, db: o.db, collections: chosen, target, wholeDb, query: q, pipeline }), [f, o, chosen.join('\0'), target, wholeDb, q, pipeline])

  // The names the export would write now.
  const namesSeq = useRef(0)
  useEffect(() => {
    const id = ++namesSeq.current
    if (!target.trim() || (!chosen.length && !more.length && !whole)) {
      setNames([])
      setNamesError(null)
      return
    }
    const t = setTimeout(() => {
      api.previewExportTarget(req).then(
        (n) => {
          if (id !== namesSeq.current) return
          setNames(n)
          setNamesError(null)
        },
        (e) => {
          if (id !== namesSeq.current) return
          setNames([])
          setNamesError(errorText(e))
        }
      )
    }, 250)
    return () => clearTimeout(t)
  }, [req])

  const browseFile = async (): Promise<void> => {
    const r = await api.saveFile({ title: 'Export to file', defaultPath: target || `${defaultName}${ext}`, filters: [...FILE_FILTERS[format], ALL_FILES] })
    if (!r) return
    setFile(r)
    // The save dialog has already asked about replacing an existing file.
    const [n] = await api.previewExportTarget({ ...req, target: r, ifExists: 'overwrite' }).catch(() => [])
    if (n?.exists) set({ ifExists: 'overwrite' })
  }
  const browseFolder = async (): Promise<void> => {
    const r = await api.openFile({ title: 'Choose export folder', directory: true, defaultPath: folder || undefined })
    if (r?.[0]) setFolder(r[0])
  }

  const sample = (): Promise<string[]> =>
    pipeline
      ? api.aggregate(o.connId, o.db, chosen[0], [...pipeline.stages, { $limit: 1000 }], { allowDiskUse: pipeline.allowDiskUse, maxTimeMS: pipeline.maxTimeMS, collation: pipeline.collation ?? undefined }).then((r) => fieldsOf(r.docs))
      : api.sampleFields(o.connId, o.db, chosen[0], 1000)

  const incremental = f.incremental && !dump && !pipeline
  const error = ((): string | null => {
    if (!colls) return 'Loading collections…'
    if (!chosen.length && !more.length && !whole) return 'Select at least one collection'
    if (format === 'csv' && !f.csv.delimiter) return 'Enter a delimiter'
    if (isTabular(format) && f.fields && !f.fields.length) return 'Select at least one field'
    if (dump && !tools.status?.found) return tools.status ? 'MongoDB Database Tools are required' : 'Looking for MongoDB Database Tools…'
    if (incremental && !f.incrementalField.trim()) return 'Choose the field for new documents'
    if (incremental && (q?.skip || q?.limit)) return 'New documents only: not together with skip or limit'
    if (!target.trim()) return toFile ? 'Choose a target file' : 'Choose a target folder'
    if (namesError) return namesError
    return null
  })()
  const taskOnly = incremental ? 'New documents only: save it as a task and run that' : null
  const overwrites = f.ifExists === 'overwrite' && !incremental && names.some((n) => n.exists)

  const saveTask = async (): Promise<void> => {
    const what = o.result?.title ?? (req.collections.length === 1 ? req.collections[0] : req.bson?.wholeServer ? 'whole server' : req.db)
    if (await openSaveTaskDialog({ kind: 'export', request: req }, `Export ${what}`)) close()
  }

  const start = async (): Promise<void> => {
    setStarting(true)
    try {
      const jobId = await api.startExport(req)
      registerJob(jobId, { kind: 'export', connId: o.connId, db: o.db, target: req.target })
      close()
      toast('Export started')
    } catch (e) {
      toast(`Could not start export: ${errorText(e)}`, 'error')
      setStarting(false)
    }
  }

  const addPlaceholder = (name: string): void => {
    if (toFile) setFile(insertPlaceholder(target || `${defaultName}${ext}`, name))
    else if (format === 'bson-folder') setFolder(insertPlaceholder(folder, name))
    else set({ fileName: insertPlaceholder(f.fileName || (format === 'bson-archive' ? '{database}' : '{collection}'), name) })
  }

  return (
    <Modal
      title={
        <>
          Export <span className="faint tr-title-sub">{o.result?.title ?? o.db}</span>
        </>
      }
      icon="export"
      width={720}
      onClose={close}
      footer={<Footer error={error} startError={taskOnly} busy={starting} label="Start export" onCancel={close} onStart={() => void start()} onSave={() => void saveTask()} />}
    >
      <Section n={1} title="Format">
        <FormatCards formats={o.result ? FORMATS.filter((x) => !isDump(x.id)) : FORMATS} value={format} onChange={(x) => set({ format: x })} />
        {format === 'bson' && <div className="trd-hint tr-gap">An exact copy of every document. Indexes and collection options are not part of the file; mongodump saves those too.</div>}
      </Section>

      <Section n={2} title="Source" aside={o.result || whole ? undefined : <AllNone what="collections" items={visible} selected={sel} onChange={setSel} />}>
        {o.result ? (
          <>
            <QueryBox connId={o.connId} q={q} pipeline={pipeline} />
            <div className="trd-hint tr-gap">Runs again on the server and exports every document, also those the result view does not show.</div>
          </>
        ) : whole ? (
          <div className="muted">Every database of the server</div>
        ) : (
          <>
            {collNames.length > 8 && <input className="input tr-filter" aria-label="Filter collections" placeholder="Filter collections…" value={filter} onChange={(e) => setFilter(e.target.value)} />}
            {colls === null && !collNames.length ? (
              <div className="row muted">
                <Spinner /> Loading collections…
              </div>
            ) : (
              <CheckList
                label="Collections"
                items={visible}
                selected={sel}
                onChange={setSel}
                empty={filter ? 'No matching collections' : 'This database has no collections'}
                render={(n) => (
                  <>
                    <Icon name={typeOf(n) === 'view' ? 'view' : 'collection'} size={14} className="faint" />
                    <span className="grow ellipsis">{n}</span>
                    {typeOf(n) && typeOf(n) !== 'collection' && <span className="badge">{typeOf(n)}</span>}
                  </>
                )}
              />
            )}
            {scopesApply && (
              <div className="col tr-gap">
                <Field label="Documents">
                  <Segmented
                    className="tr-scopes"
                    value={scopeId}
                    onChange={setScopeId}
                    options={o.scopes!.map((x) => ({
                      id: x.id,
                      disabled: x.disabled,
                      label: (
                        <>
                          {x.label}
                          {countOf(x) !== null && !x.disabled && <span className="faint"> ({countOf(x)!.toLocaleString()})</span>}
                        </>
                      )
                    }))}
                  />
                </Field>
                {q && scope?.id === 'query' && <QueryBox connId={o.connId} q={q} />}
                {dumpDrops && <div className="faint tr-small">mongodump uses only the filter: projection, sort, skip and limit are not applied. The “BSON file” format applies them.</div>}
              </div>
            )}
            {canAddDatabases && databases.length > 0 && (
              <More title={more.length ? `Further databases (${more.length})` : 'Further databases'}>
                <CheckList label="Further databases" items={databases} selected={f.moreDatabases} onChange={(moreDatabases) => set({ moreDatabases })} grid />
                <div className="trd-hint">With every collection they have when the export runs{format === 'bson-archive' ? ', one archive per database' : ', in a folder per database'}.</div>
              </More>
            )}
          </>
        )}
      </Section>

      <Section n={3} title="Options">
        {format === 'json' && (
          <>
            <SelectField label="JSON flavour" value={f.json.flavor} options={Object.entries(JSON_FLAVOR_LABELS) as [JsonFlavor, string][]} onChange={(flavor) => set({ json: { ...f.json, flavor } })} />
            {(f.json.flavor === 'relaxed' || f.json.flavor === 'pure') && (
              <div className="trd-hint tr-indent">
                {f.json.flavor === 'relaxed' ? 'Small 64-bit integers come back as 32-bit ones. The canonical flavour keeps every type.' : 'Dates, ObjectIds and other types become plain text: an import cannot restore them.'}
              </div>
            )}
            <Field label="Layout">
              <Segmented
                value={f.json.layout}
                onChange={(layout) => set({ json: { ...f.json, layout } })}
                options={[
                  { id: 'array', label: 'JSON array' },
                  { id: 'lines', label: 'One document per line' }
                ]}
              />
            </Field>
            <Check checked={f.json.pretty} onChange={(pretty) => set({ json: { ...f.json, pretty } })}>
              Pretty print
            </Check>
          </>
        )}
        {format === 'csv' && <CsvOptions f={f} set={set} />}
        {format === 'xlsx' && <ExcelOptions f={f} set={set} />}
        {isTabular(format) && <FieldsChooser f={f} set={set} first={first} several={chosen.length > 1 || more.length > 0} sample={sample} />}
        {dump && (
          <>
            <ToolsNotice t={tools} />
            <div className="tr-gap" />
            <DumpOptions f={f} set={set} wholeDb={wholeDb} query={!!q} />
          </>
        )}
        {!dump && !pipeline && (
          <>
            <Check
              checked={f.incremental}
              onChange={(incrementalOn) => set({ incremental: incrementalOn })}
              hint={f.incremental ? 'For a saved task: each run exports the documents after the last exported value and writes a file of its own. The value is kept only when the run succeeded; reset it in the Tasks tab.' : undefined}
            >
              Only new documents
            </Check>
            {f.incremental && (
              <>
                <TextField label="New by field" value={f.incrementalField} onChange={(incrementalField) => set({ incrementalField })} list={fieldsList} mono hint="A date, number or ObjectId that grows, best with an index." />
                <datalist id={fieldsList}>
                  <option value="_id" />
                  {(f.fields ?? []).map((x) => (
                    <option key={x} value={x} />
                  ))}
                </datalist>
                <TextField
                  label="Hold back"
                  value={f.holdBack}
                  onChange={(holdBack) => set({ holdBack })}
                  placeholder="0"
                  numeric
                  hint="minutes. Documents saved late with an earlier value are never exported; leaving the newest ones for the next run avoids that. Changed documents count only if the field changes too."
                />
              </>
            )}
            {!q && !f.incremental && (
              <Check checked={f.resume} onChange={(resume) => set({ resume })} hint="Lets a long export go on after a broken connection. Can be slower for large collections.">
                Read in _id order
              </Check>
            )}
          </>
        )}
      </Section>

      <Section n={4} title="Target">
        {toFile ? (
          <PathField label="Save to file" value={target} onChange={setFile} onBrowse={() => void browseFile()} placeholder={`${defaultName}${ext}`} />
        ) : (
          <>
            <PathField label="Save to folder" value={folder} onChange={setFolder} onBrowse={() => void browseFolder()} placeholder="Choose a folder" />
            {format !== 'bson-folder' && <TextField label="File name" value={f.fileName} onChange={(fileName) => set({ fileName })} placeholder={format === 'bson-archive' ? '{database}' : '{collection}'} mono hint={`${ext} is added.`} />}
          </>
        )}
        <Field label="Placeholders">
          <span className="row trd-placeholders">
            {PLACEHOLDERS.map((x) => (
              <button key={x.name} type="button" className="btn ghost small mono" title={x.label} aria-label={`Insert ${x.name}: ${x.label}`} disabled={!toFile && format === 'bson-folder' && !folder} onClick={() => addPlaceholder(x.name)}>
                {`{${x.name}}`}
              </button>
            ))}
          </span>
        </Field>
        <SelectField
          label={dump && !toFile ? 'If a dump exists' : 'If the file exists'}
          value={incremental && f.ifExists === 'overwrite' ? 'number' : f.ifExists}
          options={
            [
              ['number', 'Add a number to the name'],
              ...(incremental ? [] : [['overwrite', dump && !toFile ? 'Replace its files' : 'Replace it']]),
              ['fail', 'Stop with an error']
            ] as [IfExists, string][]
          }
          onChange={(ifExists) => set({ ifExists })}
          hint={f.ifExists === 'overwrite' && !incremental && !changesPerRun(toFile ? target : `${folder}/${f.fileName}`) ? 'A task replaces the file on every run.' : undefined}
        />
        {names.length > 0 && (
          <Field label={names.length > 1 ? 'Files now' : 'Name now'} top>
            <ul className="trd-preview selectable" aria-live="polite">
              {names.slice(0, 4).map((n) => (
                <li key={n.path}>{n.path}</li>
              ))}
              {names.length > 4 && <li className="faint">and {(names.length - 4).toLocaleString()} more</li>}
            </ul>
          </Field>
        )}
        {overwrites && (
          <div className="notice row" role="status">
            <Icon name="warn" />
            <span>{names.filter((n) => n.exists).length === 1 ? `${names.find((n) => n.exists)!.path} will be replaced.` : `${names.filter((n) => n.exists).length} existing files will be replaced.`}</span>
          </div>
        )}
      </Section>
    </Modal>
  )
}

/** Leaf paths of result documents. */
function fieldsOf(docs: Record<string, unknown>[]): string[] {
  const finder = new FieldFinder()
  for (const d of docs) finder.add(d)
  return finder.fields()
}
