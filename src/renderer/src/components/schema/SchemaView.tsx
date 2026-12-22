import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { flattenFields, reportJson } from '@shared/schema'
import type { FieldQuery, SchemaReport } from '@shared/schema'
import { readShell } from '@shared/collectionForm'
import { requestText } from '@shared/schemaRun'
import type { SchemaRequest } from '@shared/schemaRun'
import { api } from '../../lib/api'
import { errorText, toast, useStore } from '../../state/store'
import type { Doc } from '@shared/api'
import type { ToolTab } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { showMenuAt } from '../ContextMenu'
import { Icon } from '../Icon'
import { promptDialog } from '../Modal'
import { Message } from '../objects/parts'
import { FieldDetails } from './FieldDetails'
import { FieldTree } from './FieldTree'
import { showJsonSchema } from './JsonSchemaDialog'
import { compareAnalyses, exportDocumentation } from './SchemaDialogs'
import { fmtInt, fmtMs, openFieldQuery } from './schemaUi'
import { SensitiveBar, useSensitive, useShownError } from '../sensitive/Sensitive'
import './schema.css'

const SIZES = [100, 1000, 5000, 10000]

interface Result {
  report: SchemaReport
  total: number | null
  ms: number
  /** Which documents were read, in words. */
  source: string
  stopped: boolean
}

type Pick = SchemaRequest['pick']

/** `init.filter`: shell text of a query whose documents are analysed. */
const initFilter = (init: unknown): string => {
  const f = (init as { filter?: unknown } | null | undefined)?.filter
  return typeof f === 'string' ? f : ''
}

/** Turns the texts of the query row into a request, or says what is wrong. */
function readRequest(pick: Pick, size: number, filter: string, sort: string): { req?: SchemaRequest; error?: string } {
  const errors: string[] = []
  const f = readShell(filter, 'Query', 'document', errors) as Doc | undefined
  const s = pick === 'first' || pick === 'last' ? (readShell(sort, 'Sort', 'document', errors) as Doc | undefined) : undefined
  return errors.length ? { error: errors[0] } : { req: { pick, size, ...(f ? { filter: f } : {}), ...(s ? { sort: s } : {}) } }
}

/** Paths of object fields expanded by default (the first level). */
const defaultExpanded = (r: SchemaReport): Set<string> =>
  new Set(r.fields.filter((f) => f.children.length && (f.children.length <= 30 || r.fields.length <= 3)).map((f) => f.path))

export function SchemaView({ tab }: { tab: ToolTab }): ReactElement {
  const { connId, db } = tab
  const coll = tab.coll ?? ''
  const { hidden } = useSensitive(connId, tab.id)
  const shownError = useShownError(connId, tab.id)
  const [size, setSize] = useState(1000)
  const [result, setResult] = useState<Result | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [mixedOnly, setMixedOnly] = useState(false)
  const [pick, setPick] = useState<Pick>('random')
  const [query, setQuery] = useState(() => initFilter(tab.init))
  const [sort, setSort] = useState('')
  const [showQuery, setShowQuery] = useState(() => !!initFilter(tab.init))
  const [progress, setProgress] = useState<{ read: number; total: number | null } | null>(null)
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [current, setCurrent] = useState<string | null>(null)
  const runId = useRef(0)
  const analysed = useRef(false)

  const request = useMemo(() => readRequest(pick, size, showQuery ? query : '', showQuery ? sort : ''), [pick, size, showQuery, query, sort])

  const analyze = useCallback(async () => {
    if (!request.req) return
    const id = ++runId.current
    const key = `${tab.id}-${id}-${Date.now()}`
    const filtered = !!request.req.filter && Object.keys(request.req.filter).length > 0
    setLoading(true)
    setError(null)
    setCurrent(key)
    setProgress({ read: 0, total: null })
    const t0 = performance.now()
    let total: number | null = null
    void api.estimatedCount(connId, db, coll).then(
      (n) => {
        total = n >= 0 ? n : null
      },
      () => {}
    )
    const goal = (): number | null => (request.req!.pick === 'all' ? (filtered ? null : total) : request.req!.size)
    const timer = setInterval(() => {
      void api.schemaProgress(key).then((read) => id === runId.current && read !== null && setProgress({ read, total: goal() }), () => {})
    }, 300)
    try {
      const { report, stopped } = await api.schemaRun(connId, db, coll, request.req, key)
      if (id !== runId.current) return
      const all = flattenFields(report.fields)
      if (!analysed.current) setExpanded(defaultExpanded(report))
      analysed.current = true
      setResult({ report, total: filtered ? null : total, ms: performance.now() - t0, stopped, source: `${requestText(request.req, showQuery ? query : '')}${stopped ? ', stopped early' : ''}` })
      setSelected((s) => (s && all.some((f) => f.path === s) ? s : (report.fields[0]?.path ?? null)))
    } catch (e) {
      if (id === runId.current) setError(errorText(e))
    } finally {
      clearInterval(timer)
      if (id === runId.current) {
        setLoading(false)
        setProgress(null)
        setCurrent(null)
      }
    }
  }, [connId, db, coll, request, tab.id, showQuery, query])

  // A closed tab does not keep reading.
  const running = useRef<string | null>(null)
  running.current = current
  useEffect(() => () => void (running.current && api.schemaStop(running.current).catch(() => {})), [])

  useEffect(() => {
    api.fieldNotes(connId, db, coll).then(setNotes, () => {})
  }, [connId, db, coll])

  const saveNote = (path: string, note: string): void => {
    api.setFieldNote(connId, db, coll, path, note).then(
      () =>
        setNotes((n) => {
          const next = { ...n }
          if (note) next[path] = note
          else delete next[path]
          return next
        }),
      (e) => toast(`Note not saved: ${errorText(e)}`, 'error')
    )
  }

  /** Query of an open tab of the same collection, most recent first. */
  const openQuery = useStore((st) => {
    for (const id of st.recentTabs) {
      const t = st.tabs.find((x) => x.id === id)
      if (t?.kind === 'query' && t.connId === connId && t.db === db && t.coll === coll && t.queryText.trim() && t.queryText.trim() !== '{}') return t.queryText
    }
    return null
  })

  useEffect(() => {
    void analyze()
    // Analyse once when the tab opens; later runs are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const report = result?.report
  const byPath = useMemo(() => new Map(report ? flattenFields(report.fields).map((f) => [f.path, f]) : []), [report])
  const field = selected ? byPath.get(selected) : undefined

  const toggle = (path: string, open?: boolean): void =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (open ?? !next.has(path)) next.add(path)
      else next.delete(path)
      return next
    })

  const onQuery = (q: FieldQuery): void => {
    if (field) void openFieldQuery(connId, db, coll, field, q).catch((e) => toast(errorText(e), 'error'))
  }

  const copyReport = (): void => {
    if (!report) return
    api
      .copyText(reportJson(report))
      .then(() => toast('Report copied', 'success'))
      .catch((e) => toast(errorText(e), 'error'))
  }

  const sampledText = (r: Result): string => {
    const n = fmtInt(r.report.docCount)
    const of = r.total != null ? ` of ${fmtInt(Math.max(r.total, r.report.docCount))}` : ''
    return `${r.stopped ? 'Stopped: ' : ''}${n}${of} documents read`
  }

  const saveAnalysis = async (): Promise<void> => {
    if (!result) return
    const name = await promptDialog({ title: 'Save this analysis', label: 'Name', initial: 'Schema', confirmLabel: 'Save', validate: (v) => (v.trim() ? null : 'Enter a name'), message: 'Shardwise keeps the fields, their types and shares, but no values from your documents.' })
    if (!name) return
    try {
      await api.schemaSaveSnapshot(connId, db, coll, name.trim(), result.source, result.report)
      toast(`Saved “${name.trim()}”. Compare a later analysis with it.`, 'success')
    } catch (e) {
      toast(errorText(e), 'error')
    }
  }

  const target = { connId, db, coll }
  const openExport = (el: Element): void => {
    if (!result) return
    const r = el.getBoundingClientRect()
    showMenuAt(r.left, r.bottom + 4, [
      { label: 'Documentation…', icon: 'export', onClick: () => void exportDocumentation(target, result.report, result.source, notes) },
      { label: 'JSON Schema…', icon: 'schema', onClick: () => showJsonSchema(result.report, coll) },
      { label: 'Copy report as JSON', icon: 'copy', onClick: copyReport }
    ], true)
  }

  return (
    <div className="sx">
      {loading && <div className="loading-bar" />}
      <div className="sx-toolbar">
        <Icon name="schema" />
        <span className="sx-title ellipsis" title={`${db}.${coll}`}>
          <span className="faint">{db}.</span>
          {coll}
        </span>
        <span className="sx-sep" />
        <select className="select small" aria-label="Documents to read" value={pick} onChange={(e) => setPick(e.target.value as Pick)}>
          <option value="random">Random sample</option>
          <option value="first">First documents</option>
          <option value="last">Last documents</option>
          <option value="all">All documents</option>
        </select>
        {pick !== 'all' && (
          <select className="select small" aria-label="Number of documents" value={size} onChange={(e) => setSize(Number(e.target.value))}>
            {SIZES.map((n) => (
              <option key={n} value={n}>
                {fmtInt(n)}
              </option>
            ))}
          </select>
        )}
        <button className="btn small" aria-expanded={showQuery} onClick={() => setShowQuery((v) => !v)}>
          <Icon name="filter" size={13} /> Query
        </button>
        {loading ? (
          <button className="btn small" disabled={!current} onClick={() => current && void api.schemaStop(current)}>
            Stop
          </button>
        ) : (
          <button className="btn primary small" onClick={() => void analyze()} disabled={!request.req}>
            <Icon name={result ? 'refresh' : 'play'} size={13} /> Analyze
          </button>
        )}
        <span className="sx-meta ellipsis" role="status">
          {loading
            ? `Reading… ${progress ? `${fmtInt(progress.read)}${progress.total ? ` of ${fmtInt(progress.total)}` : ''}` : ''}`
            : result
              ? `${sampledText(result)} · ${fmtMs(result.ms)}`
              : ''}
        </span>
        <span className="spacer" />
        <button className="btn small" disabled={!report?.docCount} onClick={() => void saveAnalysis()}>
          Save analysis…
        </button>
        <button className="btn small" disabled={!report?.docCount} onClick={() => result && void compareAnalyses(target, result.report, result.source)}>
          <Icon name="compare" size={13} /> Compare…
        </button>
        <button className="btn small" aria-haspopup="menu" disabled={!report?.docCount} onClick={(e) => openExport(e.currentTarget)}>
          <Icon name="export" size={13} /> Export <Icon name="chevronDown" size={11} />
        </button>
      </div>
      {showQuery && (
        <div className="sx-query">
          <CodeEditor label="Query" value={query} placeholder="Only documents matching, for example { status: 'paid' }" onChange={setQuery} onSubmit={() => void analyze()} enterSubmits invalid={!!request.error?.startsWith('Query')} />
          {(pick === 'first' || pick === 'last') && (
            <CodeEditor label="Sort" value={sort} placeholder="Sort: { _id: 1 }" onChange={setSort} onSubmit={() => void analyze()} enterSubmits invalid={!!request.error?.startsWith('Sort')} />
          )}
          {openQuery && openQuery !== query && (
            <button className="btn small" onClick={() => setQuery(openQuery)}>
              Use query of open tab
            </button>
          )}
        </div>
      )}
      {request.error && <Message kind="error">{request.error}</Message>}

      {error && <div className="notice error sx-error selectable">{shownError(error)}</div>}

      {!!report?.docCount && <SensitiveBar connId={connId} scope={tab.id} />}
      {!report ? (
        <div className="result-empty">{loading ? 'Reading documents…' : 'Choose which documents to read and click Analyze.'}</div>
      ) : report.docCount === 0 ? (
        <div className="result-empty">No documents were found, so there is nothing to describe.</div>
      ) : (
        <div className="sx-body">
          <div className="sx-left">
            <div className="sx-filterbar">
              <div className="sx-search">
                <Icon name="search" size={13} />
                <input className="input" placeholder="Filter fields" aria-label="Filter fields" value={filter} onChange={(e) => setFilter(e.target.value)} />
              </div>
              {report.mixedCount > 0 && (
                <button
                  className={`btn small sx-mixed-btn${mixedOnly ? ' active' : ''}`}
                  aria-pressed={mixedOnly}
                  onClick={() => setMixedOnly((v) => !v)}
                  title="Show only fields with mixed types"
                >
                  <Icon name="warn" size={12} /> {report.mixedCount} mixed
                </button>
              )}
              <button className="btn ghost icon small" title="Expand all" aria-label="Expand all" onClick={() => setExpanded(new Set(byPath.keys()))}>
                <Icon name="plus" size={13} />
              </button>
              <button className="btn ghost icon small" title="Collapse all" aria-label="Collapse all" onClick={() => setExpanded(new Set())}>
                <Icon name="minus" size={13} />
              </button>
            </div>
            <div className="sx-cols">
              <span>Field</span>
              <span>Type</span>
              <span className="r">Present</span>
              <span>Types</span>
            </div>
            <FieldTree
              fields={report.fields}
              selected={selected}
              onSelect={setSelected}
              expanded={expanded}
              onToggle={toggle}
              filter={filter}
              mixedOnly={mixedOnly}
            />
            <div className="sx-foot faint">
              {fmtInt(report.fieldCount)} fields · {fmtInt(report.docCount)} documents · analysed in {fmtMs(report.ms)}
            </div>
          </div>
          <div className="sx-right">
            {field ? (
              <FieldDetails hidden={hidden} field={field} sampled={report.docCount} onQuery={field.dynamic ? undefined : onQuery} note={notes[field.path] ?? ''} onNote={(n) => saveNote(field.path, n)} />
            ) : (
              <div className="result-empty">Select a field to see its details.</div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
