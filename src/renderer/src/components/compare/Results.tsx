import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactElement } from 'react'
import type { CompareCategory, CompareEntry, CompareListFilter, CompareSummary, SyncCategory } from '@shared/compareApi'
import { filterChanged, isTicked, NO_TICKS, NONE, retick, tick, tickAll, tickedCount, totalTicked } from '@shared/compareSelection'
import { optionsText } from '@shared/compareSetup'
import { errorText, toast } from '../../state/store'
import { Icon } from '../Icon'
import { compareApi } from './compareClient'
import { DiffPanel } from './DiffPanel'
import { openExportDialog } from './ExportDialog'
import { JobNotice } from './JobNotice'
import { CATEGORIES, count, fmt, keyText, moveInGroup } from './parts'
import { StructurePanel } from './StructurePanel'
import { openSyncDialog } from './SyncDialog'
import { SensitiveCover, useShownError } from '../sensitive/Sensitive'

const PAGE = 100
type View = CompareCategory | 'structure'
const syncable = (v: View): v is SyncCategory => v === 'onlySource' || v === 'onlyTarget' || v === 'different'

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

const rowNote = (e: CompareEntry): string | undefined => (e.settled ? 'done' : e.outsideFilter ? 'hidden by filter' : e.idOnly ? 'only _id' : undefined)

interface Props {
  summary: CompareSummary
  /** The tab whose "Show values" counts. */
  scope: string
  /** Read the summary again (after a sync or an edit). */
  onChanged: () => void
  onAgain?: () => void
  /** A sync was started. */
  onSync: (jobId: string) => void
}

/** Lists, details, sync and export of one finished comparison. */
export function Results({ summary, scope, onChanged, onAgain, onSync }: Props): ReactElement {
  const { jobId } = summary
  const { source, target } = summary.request
  const connIds = useMemo(() => [source.connId, target.connId], [source.connId, target.connId])
  const shownError = useShownError(connIds, scope)
  const [view, setView] = useState<View>(() => CATEGORIES.find((c) => summary[c.id] > 0)?.id ?? 'different')
  const [page, setPage] = useState(0)
  // Each list has its own filter: ticks of "all that match" belong to it.
  const [filters, setFilters] = useState<Partial<Record<View, CompareListFilter>>>({})
  const [texts, setTexts] = useState<Partial<Record<View, string>>>({})
  const [entries, setEntries] = useState<{ view: View; list: CompareEntry[]; matched: number } | null>(null)
  const [active, setActive] = useState(0)
  const [shown, setShown] = useState<CompareEntry | null>(null)
  const [{ ticked, dropped }, setTicks] = useState(NO_TICKS)
  const [syncJob, setSyncJob] = useState<string | null>(null)
  const [exportJob, setExportJob] = useState<string | null>(null)
  const [version, setVersion] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const last = useRef(0)
  /** Row to go to once the next page is there. */
  const land = useRef<'first' | 'last'>('first')

  const filter = filters[view]
  const text = texts[view] ?? ''
  const changeFilter = (field: string | undefined, find: string | undefined): void => {
    setFilters((all) => ({ ...all, [view]: field || find ? { ...(field && { field }), ...(find && { text: find }) } : undefined }))
    setPage(0)
    if (syncable(view)) setTicks((t) => filterChanged(t, view))
  }
  useEffect(() => {
    const find = text.trim()
    if (find === (filter?.text ?? '')) return
    const t = setTimeout(() => changeFilter(filter?.field, find), 250)
    return () => clearTimeout(t)
  }, [text, filter, view])

  useEffect(() => {
    if (view === 'structure') return
    let alive = true
    compareApi
      .compareResult(jobId, view, page * PAGE, PAGE, filter)
      .then((r) => {
        if (!alive) return
        setEntries({ view, list: r.entries, matched: r.matched })
        // Shift+click starts from the marked row, not from a row number of the list before.
        last.current = land.current === 'last' ? Math.max(0, r.entries.length - 1) : 0
        setActive(last.current)
        land.current = 'first'
      })
      .catch((e) => alive && toast(errorText(e), 'error'))
    return () => {
      alive = false
    }
  }, [jobId, view, page, filter, version])

  const list = entries?.view === view ? entries.list : []
  const matched = entries?.view === view ? entries.matched : 0
  const entry = list[active]
  // Holding an arrow key down does not load every document on the way.
  useEffect(() => {
    const t = setTimeout(() => setShown(entry ?? null), 90)
    return () => clearTimeout(t)
  }, [entry])
  useEffect(() => {
    listRef.current?.querySelector('.cmp-row.sel')?.scrollIntoView({ block: 'nearest' })
  }, [active, entries])

  const choose = (v: View): void => {
    if (v === view) return
    setView(v)
    setPage(0)
    setEntries(null)
  }

  const pages = Math.max(1, Math.ceil(matched / PAGE))
  const goPage = (p: number, to: 'first' | 'last' = 'first'): void => {
    if (p < 0 || p >= pages) return
    land.current = to
    setPage(p)
  }

  const sel = syncable(view) ? (ticked[view] ?? NONE) : NONE
  const setSel = (s: typeof sel): void => {
    if (syncable(view)) setTicks((t) => retick(t, view, s))
  }
  const toggle = (at: number, range: boolean): void => {
    if (!syncable(view) || !list[at]) return
    const on = !isTicked(sel, list[at].index)
    const [a, b] = range ? [Math.min(last.current, at), Math.max(last.current, at)] : [at, at]
    last.current = at
    setSel(tick(sel, list.slice(a, b + 1).map((e) => e.index), on))
  }
  const all = tickedCount(sel) > 0 && sel.kind === 'all' && !sel.except.size
  const toggleAll = (): void => setSel(all ? NONE : tickAll(filter ?? {}, matched))

  const onKey = (e: ReactKeyboardEvent): void => {
    if (!list.length) return
    const go = (to: number): void => {
      e.preventDefault()
      if (to < 0 && page > 0) goPage(page - 1, 'last')
      else if (to >= list.length && page < pages - 1) goPage(page + 1)
      else setActive(Math.max(0, Math.min(list.length - 1, to)))
    }
    switch (e.key) {
      case 'ArrowDown':
        return go(active + 1)
      case 'ArrowUp':
        return go(active - 1)
      case 'PageDown':
        return go(active === list.length - 1 ? list.length : Math.min(list.length - 1, active + 10))
      case 'PageUp':
        return go(active === 0 ? -1 : Math.max(0, active - 10))
      case 'Home':
        return go(0)
      case 'End':
        return go(list.length - 1)
      case ' ':
        e.preventDefault()
        return toggle(active, e.shiftKey)
      case 'a':
        if ((e.ctrlKey || e.metaKey) && syncable(view)) {
          e.preventDefault()
          setSel(tickAll(filter ?? {}, matched))
        }
    }
  }
  const onRow = (e: ReactMouseEvent, i: number): void => {
    setActive(i)
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      e.preventDefault()
      toggle(i, e.shiftKey)
    } else last.current = i
  }

  const onEntry = useCallback(
    (next: CompareEntry): void => {
      setEntries((s) => s && { ...s, list: s.list.map((e) => (e.category === next.category && e.index === next.index ? next : e)) })
      onChanged()
    },
    [onChanged]
  )

  const n = totalTicked(ticked)
  const differences = summary.onlySource + summary.onlyTarget + summary.different
  const cannot = summary.sameCollection ? 'Source and target are the same collection' : summary.state !== 'done' ? 'The comparison did not finish' : !differences ? 'There are no differences to sync' : undefined
  const sync = async (): Promise<void> => {
    const id = await openSyncDialog(summary, scope, ticked, Object.values(dropped).reduce((a, b) => a + b, 0))
    if (!id) return
    setSyncJob(id)
    onSync(id)
  }
  const doExport = async (): Promise<void> => {
    const id = await openExportDialog(summary, filter)
    if (id) setExportJob(id)
  }
  const loose = optionsText(summary.request.options)
  const syncRunning = !!syncJob

  return (
    <>
      <div className="cmp-line-top">
        <span>
          {fmt(summary.sourceCount)} source and {count(summary.targetCount, 'target document')} in {duration(summary.ms)}
        </span>
        {loose.length > 0 && (
          <span className="muted ellipsis" title={loose.join(', ')}>
            Loose: {loose.join(', ')}
          </span>
        )}
        <span className="spacer" />
        <button className="btn small" onClick={() => void doExport()} disabled={summary.state === 'running'}>
          <Icon name="export" size={13} /> Export…
        </button>
        <button className="btn small" onClick={() => void sync()} disabled={!!cannot} title={cannot ?? 'Insert, overwrite or delete documents'}>
          <Icon name="refresh" size={13} /> Sync{n ? ` ${fmt(n)} ticked` : ''}…
        </button>
      </div>

      <div className="cmp-notices">
        {summary.state === 'error' && <div className="notice error">Comparison failed: {shownError(summary.error ?? '')}</div>}
        {summary.state === 'cancelled' && <div className="notice">Cancelled. The lists hold what was compared until then.</div>}
        {summary.sameCollection && <div className="notice">Source and target are the same collection, reached through two connections. Syncing is off.</div>}
        {!!summary.notFound?.length &&
          (summary.notCompared !== undefined ? (
            <div className="notice error">
              <b>Nothing was compared.</b> No document has the {summary.notFound.length > 1 ? 'fields' : 'field'} {summary.notFound.join(', ')}.{summary.notCompared > 0 ? ` ${count(summary.notCompared, 'pair')} of documents may differ.` : ''} Check the names under “Compare fields”.
            </div>
          ) : (
            <div className="notice">
              Not found in any document, so not compared: <b>{summary.notFound.join(', ')}</b>. Check the names under “Compare fields”.
            </div>
          ))}
        {summary.sampled && <div className="notice">Sample: the first {count(summary.request.sample, 'source document')} and the target documents in the same range.</div>}
        {summary.different > 0 && summary.orderOnly === summary.different && <div className="notice">All {fmt(summary.different)} different documents have the same fields in another order. To count them as equal, tick “Fields in another order” under More options.</div>}
        {syncJob && (
          <JobNotice
            key={syncJob}
            jobId={syncJob}
            connIds={connIds}
            scope={scope}
            sync
            onEnd={() => {
              setTicks(NO_TICKS)
              setVersion((v) => v + 1)
              onChanged()
            }}
            onAgain={onAgain}
            onClose={() => setSyncJob(null)}
          />
        )}
        {exportJob && <JobNotice key={exportJob} jobId={exportJob} connIds={connIds} scope={scope} sync={false} onClose={() => setExportJob(null)} />}
        {!syncRunning && summary.stale && <div className="notice">Documents were synced or edited after this comparison. Compare again for fresh counts.</div>}
      </div>

      <div className="cmp-tabs" role="tablist" aria-label="Result" onKeyDown={moveInGroup}>
        {CATEGORIES.filter((c) => c.id !== 'unpaired' || summary.unpaired > 0).map((c) => (
          <button key={c.id} role="tab" aria-selected={view === c.id} tabIndex={view === c.id ? 0 : -1} title={c.hint} className={`cmp-tab k-${c.id} ${view === c.id ? 'on' : ''}`} onClick={() => choose(c.id)}>
            {c.label} <span className="cmp-tab-count">{fmt(summary[c.id])}</span>
          </button>
        ))}
        <button role="tab" aria-selected={view === 'structure'} tabIndex={view === 'structure' ? 0 : -1} className={`cmp-tab ${view === 'structure' ? 'on' : ''}`} onClick={() => choose('structure')}>
          Indexes and options
        </button>
      </div>

      <SensitiveCover connId={connIds} scope={scope}>
      {view === 'structure' ? (
        <StructurePanel jobId={jobId} />
      ) : (
        <div className="cmp-results">
          <div className="cmp-list-col">
            <div className="cmp-list-tools">
              {syncable(view) && <input type="checkbox" aria-label={filter ? 'Tick all that match the filter' : 'Tick all'} title={filter ? 'Tick all that match the filter' : 'Tick all'} checked={all} disabled={!matched} onChange={toggleAll} />}
              <input className="input small grow" type="search" aria-label="Find in match values" placeholder="Find in match values" value={text} onChange={(e) => setTexts((all) => ({ ...all, [view]: e.target.value }))} />
              {view === 'different' && summary.changedFields.length > 0 && (
                <select className="select small cmp-field" aria-label="Changed field" value={filter?.field ?? ''} onChange={(e) => changeFilter(e.target.value, filter?.text)}>
                  <option value="">Any field</option>
                  {summary.changedFields.map((f) => (
                    <option key={f.path} value={f.path}>
                      {f.path} ({fmt(f.docs)})
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div
              className="cmp-list"
              ref={listRef}
              tabIndex={0}
              role="listbox"
              aria-multiselectable={syncable(view) || undefined}
              aria-label={`${CATEGORIES.find((c) => c.id === view)!.label}: arrow keys to move, Space to tick`}
              aria-activedescendant={entry ? `cmp-${jobId}-${entry.index}` : undefined}
              onKeyDown={onKey}
            >
              {list.map((e, i) => {
                const on = isTicked(sel, e.index)
                const note = rowNote(e)
                return (
                  <div
                    key={e.index}
                    id={`cmp-${jobId}-${e.index}`}
                    role="option"
                    aria-selected={syncable(view) ? on : i === active}
                    className={`cmp-row ${i === active ? 'sel' : ''} ${e.settled ? 'settled' : ''}`}
                    onMouseDown={(ev) => onRow(ev, i)}
                  >
                    {syncable(view) && (
                      <input type="checkbox" tabIndex={-1} aria-hidden checked={on} onMouseDown={(ev) => ev.stopPropagation()} onClick={(ev) => toggle(i, ev.shiftKey)} onChange={() => {}} />
                    )}
                    <span className="mono ellipsis grow cmp-row-key" title={keyText(e.key)}>
                      {keyText(e.key)}
                    </span>
                    {note && <span className="cmp-row-note">{note}</span>}
                    {e.unpaired && (
                      <span className="cmp-row-note">
                        {fmt(e.unpaired.source)} : {fmt(e.unpaired.target)}
                      </span>
                    )}
                    {!note && e.paths.length > 0 && (
                      <span className="cmp-row-diffs ellipsis" title={e.paths.join(', ')}>
                        {e.paths.slice(0, 3).join(', ')}
                        {e.paths.length > 3 ? '…' : ''}
                      </span>
                    )}
                    {e.total > 0 && !e.settled && (
                      <span className="badge" title={count(e.total, 'difference')}>
                        {fmt(e.total)}
                      </span>
                    )}
                  </div>
                )
              })}
              {entries?.view === view && !list.length && <div className="cmp-list-empty muted">{filter ? 'Nothing matches the filter' : 'No documents here'}</div>}
            </div>
            <div className="cmp-pager">
              <button className="btn ghost icon small" disabled={page === 0} onClick={() => goPage(page - 1)} title="Previous page" aria-label="Previous page">
                <Icon name="chevronLeft" size={13} />
              </button>
              <span className="muted cmp-small grow" role="status">
                {matched ? `${fmt(page * PAGE + 1)}–${fmt(Math.min(matched, (page + 1) * PAGE))} of ${fmt(matched)}` : ''}
                {view === 'identical' && summary.identical > matched && matched >= summary.identicalCap ? ` listed, ${fmt(summary.identical)} in total` : ''}
                {tickedCount(sel) ? ` · ${fmt(tickedCount(sel))} ticked` : ''}
              </span>
              <button className="btn ghost icon small" disabled={page >= pages - 1} onClick={() => goPage(page + 1)} title="Next page" aria-label="Next page">
                <Icon name="chevronRight" size={13} />
              </button>
            </div>
          </div>
          <div className="cmp-detail-col">
            {shown && shown.category === view ? (
              <DiffPanel key={`${shown.category}-${shown.index}-${version}`} summary={summary} entry={list.find((e) => e.index === shown.index) ?? shown} onEntry={onEntry} />
            ) : (
              <div className="cmp-placeholder">{entries ? 'Nothing to show' : 'Loading…'}</div>
            )}
          </div>
        </div>
      )}
      </SensitiveCover>
    </>
  )
}
