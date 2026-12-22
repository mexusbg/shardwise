import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { Doc } from '@shared/api'
import { readShell } from '@shared/collectionForm'
import { formatValue, MAX_RESULT_DOCS } from '@shared/pipeline'
import { isStopped, runErrorText } from '@shared/queryRuns'
import { MAP_REDUCE_START } from '@shared/serverCode'
import type { MapReduceConversion, MapReduceOut, MapReduceRequest, MapReduceResult } from '@shared/serverCode'
import { api } from '../../lib/api'
import { useKeepInit } from '../../state/keepInit'
import { errorText, guardWrite, openAggregationTab, refreshCollections, toast, useStore } from '../../state/store'
import type { ToolTab, ViewMode } from '../../state/store'
import { DocsView, docsTab, ViewSwitch } from '../aggregation/AggResults'
import { CodeEditor } from '../CodeEditor'
import { Icon } from '../Icon'
import { confirmDialog, Modal, openModal } from '../Modal'
import { SensitiveBar, useShownError } from '../sensitive/Sensitive'
import { Empty, FormRow, Message, TargetFacts, ToolHead } from './parts'

interface Form {
  map: string
  reduce: string
  finalize: string
  query: string
  sort: string
  limit: string
  out: MapReduceOut['kind']
  coll: string
}

const START: Form = { ...MAP_REDUCE_START, finalize: '', query: '', sort: '', limit: '', out: 'inline', coll: '' }

/** The form as it was when the tab was closed or saved. */
function kept(init: unknown): Form {
  const v = ((init ?? {}) as { form?: Partial<Form> }).form ?? {}
  return Object.fromEntries(Object.entries(START).map(([k, d]) => [k, typeof v[k as keyof Form] === 'string' ? v[k as keyof Form] : d])) as unknown as Form
}

const OUTPUTS: [MapReduceOut['kind'], string][] = [
  ['inline', 'Show it here'],
  ['replace', 'Collection, replacing its documents'],
  ['merge', 'Collection, overwriting equal keys'],
  ['reduce', 'Collection, reducing with equal keys']
]

function ConversionBody({ c, close }: { c: Extract<MapReduceConversion, { pipeline: Doc[] }>; close: (open: boolean) => void }): ReactElement {
  return (
    <Modal
      title="Same result as a pipeline"
      icon="aggregate"
      width={680}
      onClose={() => close(false)}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={() => close(false)}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => close(true)}>
            Open in pipeline editor
          </button>
        </>
      }
    >
      <div className="obj-form">
        <CodeEditor full readOnly label="Pipeline" value={formatValue(c.pipeline)} minHeight={160} maxHeight={320} />
        {c.notes.map((n) => (
          <Message key={n} kind="warn">
            {n}
          </Message>
        ))}
      </div>
    </Modal>
  )
}

/** Runs map-reduce on one collection, and turns common forms of it into a pipeline. */
export function MapReduceView({ tab }: { tab: ToolTab }): ReactElement {
  const { connId, db } = tab
  const shownError = useShownError(connId, tab.id)
  const coll = tab.coll ?? ''
  const connected = useStore((s) => !!s.live[connId])
  const readOnly = useStore((s) => !!s.live[connId]?.readOnly)
  const [form, setForm] = useState<Form>(() => kept(tab.init))
  const patch = (p: Partial<Form>): void => setForm((f) => ({ ...f, ...p }))
  const [result, setResult] = useState<MapReduceResult | null>(null)
  const [message, setMessage] = useState<{ kind: 'error' | 'info'; text: string } | null>(null)
  const [view, setView] = useState<ViewMode>('table')
  const [running, setRunning] = useState(false)
  const active = useRef<{ id: string; writes: boolean } | null>(null)
  useKeepInit(tab.id, { form })
  useEffect(() => () => void (active.current && !active.current.writes && api.stopRun(active.current.id).catch(() => {})), [])

  const { req, problems } = useMemo(() => {
    const out: string[] = []
    const query = form.query.trim() ? (readShell(form.query, 'Query', 'document', out) as Doc) : null
    const sort = form.sort.trim() ? (readShell(form.sort, 'Sort', 'document', out) as Doc) : null
    if (form.out !== 'inline' && !form.coll.trim()) out.push('Name the collection for the result')
    const r: MapReduceRequest = {
      map: form.map,
      reduce: form.reduce,
      finalize: form.finalize.trim() || undefined,
      query,
      sort,
      limit: Number(form.limit) || 0,
      out: form.out === 'inline' ? { kind: 'inline' } : { kind: form.out, coll: form.coll.trim() }
    }
    return { req: r, problems: out }
  }, [form])
  const writes = form.out !== 'inline'

  const confirmed = async (): Promise<boolean> => {
    if (req.out.kind === 'inline') return true
    if (!guardWrite(connId)) return false
    const target = req.out.coll
    const count = await api.estimatedCount(connId, db, target).catch(() => null)
    return confirmDialog({
      title: `Write the result to ${target}?`,
      danger: true,
      confirmLabel: 'Run and write',
      message: (
        <>
          <div>
            {req.out.kind === 'replace' ? 'All documents of the collection are replaced by the result.' : req.out.kind === 'merge' ? 'Documents with the same key are overwritten, the others stay.' : 'Documents with the same key are reduced together with the result, the others stay.'}
          </div>
          <TargetFacts connId={connId} db={db} coll={target}>
            <dt>Documents now</dt>
            <dd>{count === null ? 'unknown' : count.toLocaleString()}</dd>
          </TargetFacts>
        </>
      )
    })
  }

  const run = async (): Promise<void> => {
    if (problems.length || active.current) return
    // Taken before the question, so a second start meanwhile does nothing.
    const mine = (active.current = { id: crypto.randomUUID(), writes })
    try {
      if (!(await confirmed())) return
      setRunning(true)
      setMessage(null)
      const r = await api.mapReduce(connId, db, coll, req, { id: mine.id })
      if (req.out.kind === 'inline') setResult(r)
      else {
        setResult(null)
        setMessage({ kind: 'info', text: `Result written to ${db}.${req.out.coll} in ${r.ms.toLocaleString()} ms.` })
        void refreshCollections(connId, db)
      }
    } catch (e) {
      const stopped = isStopped(e)
      setMessage(stopped ? { kind: 'info', text: writes ? `Stopped. Check ${form.coll}: part of the result may be there.` : 'Stopped.' } : { kind: 'error', text: runErrorText(e) })
    } finally {
      active.current = null
      setRunning(false)
    }
  }

  const convert = async (): Promise<void> => {
    if (problems.length) return
    try {
      const c = await api.mapReduceConvert(req)
      if ('why' in c) setMessage({ kind: 'info', text: `This code cannot be converted for certain (${c.why}). Write the pipeline by hand.` })
      else if (await openModal<boolean>((close) => <ConversionBody c={c} close={close} />)) openAggregationTab(connId, db, coll, { pipeline: formatValue(c.pipeline) })
    } catch (e) {
      setMessage({ kind: 'error', text: errorText(e) })
    }
  }

  const shown = useMemo(() => (result ? docsTab(`${tab.id}:results`, connId, db, result.docs, view, { why: 'This is a result of map-reduce, not a stored document.' }) : null), [result, view, tab.id, connId, db])
  if (!connected) return <Empty icon="unplug" title="Disconnected">Connect again to run map-reduce on {coll}.</Empty>

  return (
    <div className="obj-view">
      <ToolHead icon="code" title={`${db}.${coll}`}>
        <span className="spacer" />
        <button className="btn small" disabled={problems.length > 0} onClick={() => void convert()}>
          <Icon name="aggregate" size={13} /> Convert to pipeline…
        </button>
        {running ? (
          <button className="btn small" onClick={() => active.current && void api.stopRun(active.current.id).catch((e) => toast(errorText(e), 'error'))}>
            <Icon name="close" size={13} /> Stop
          </button>
        ) : (
          <button className="btn small primary" disabled={problems.length > 0 || (writes && readOnly)} title={writes && readOnly ? 'Read-only connection' : undefined} onClick={() => void run()}>
            <Icon name="play" size={12} /> Run
          </button>
        )}
      </ToolHead>
      <Message kind="warn">MongoDB 5.0 and later deprecate map-reduce. A pipeline does the same and is faster.</Message>
      <div className="obj-scroll">
        <div className="obj-form mr-form">
          <div className="mr-code">
            {(['map', 'reduce'] as const).map((k) => (
              <FormRow key={k} label={k === 'map' ? 'Map' : 'Reduce'} top>
                <CodeEditor full label={k === 'map' ? 'Map' : 'Reduce'} value={form[k]} minHeight={110} maxHeight={260} onChange={(v) => patch({ [k]: v })} onSubmit={() => void run()} />
              </FormRow>
            ))}
          </div>
          <FormRow label="Finalize" top>
            <CodeEditor full label="Finalize" value={form.finalize} placeholder="Optional: function (key, value) { return value }" minHeight={34} maxHeight={200} onChange={(finalize) => patch({ finalize })} onSubmit={() => void run()} />
          </FormRow>
          <FormRow label="Query">
            <input className="input mono" spellCheck={false} placeholder="{ }" value={form.query} onChange={(e) => patch({ query: e.target.value })} />
          </FormRow>
          <FormRow label="Sort and limit">
            <input className="input mono" aria-label="Sort" spellCheck={false} placeholder="{ }" value={form.sort} onChange={(e) => patch({ sort: e.target.value })} />
            <input className="input obj-num" aria-label="Limit" inputMode="numeric" placeholder="No limit" value={form.limit} onChange={(e) => patch({ limit: e.target.value.replace(/\D/g, '') })} />
          </FormRow>
          <FormRow label="Result">
            <select className="select" aria-label="Result" value={form.out} onChange={(e) => patch({ out: e.target.value as Form['out'] })}>
              {OUTPUTS.map(([k, label]) => (
                <option key={k} value={k} disabled={readOnly && k !== 'inline'}>
                  {label}
                </option>
              ))}
            </select>
            {writes && <input className="input mono" aria-label="Collection for the result" placeholder="collection" spellCheck={false} value={form.coll} onChange={(e) => patch({ coll: e.target.value })} />}
          </FormRow>
          {problems.map((p) => (
            <Message key={p} kind="error">
              {p}
            </Message>
          ))}
          {message && <Message kind={message.kind}>{shownError(message.text)}</Message>}
        </div>
        {running && <div className="loading-bar" />}
        {result && shown && (
          <section className="mr-result" aria-label="Result">
            <div className="result-toolbar">
              <span role="status">
                {result.truncated ? `First ${MAX_RESULT_DOCS.toLocaleString()} results` : `${result.docs.length.toLocaleString()} ${result.docs.length === 1 ? 'result' : 'results'}`} in {result.ms.toLocaleString()} ms
              </span>
              <span className="spacer" />
              <ViewSwitch value={view} onChange={setView} />
            </div>
            <SensitiveBar connId={connId} scope={tab.id} />
            <div className="result-area">
              <DocsView key={`${result.ms}/${result.docs.length}`} tab={shown} scope={tab.id} />
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
