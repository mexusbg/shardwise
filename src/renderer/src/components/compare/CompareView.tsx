import { useEffect, useId, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import type { CollectionInfo, DatabaseInfo, Doc } from '@shared/api'
import type { CompareSetSummary, CompareSummary } from '@shared/compareApi'
import { baseOf, chosenPairs, NEW_SETUP, setupProblem, suggestPairs } from '@shared/compareSetup'
import type { CompareSetup, PairChoice } from '@shared/compareSetup'
import { workOfTabs } from '@shared/tabWork'
import { api } from '../../lib/api'
import { tryParse } from '../../lib/queryText'
import { connName, useStore } from '../../state/store'
import { TOOL_NAMES } from '@shared/toolNames'
import type { ToolTab } from '../../state/store'
import { noteWork, useTabWork } from '../../state/tabWork'
import { Icon } from '../Icon'
import { compareApi } from './compareClient'
import { Choice, FilterInput, useList } from './parts'
import { Results } from './Results'
import { SetupOptions } from './SetupOptions'
import { PairPicker, SetView } from './SetView'
import { useCompareJob } from './useCompareJob'
import './compare.css'

type Mode = 'one' | 'several'
const isPlain = (c: CollectionInfo): boolean => !c.name.startsWith('system.')

/** Compare a collection with another one, or a database with another one (any live connection), and sync the differences. */
export function CompareView({ tab }: { tab: ToolTab }): ReactElement {
  const { connId, db } = tab
  const coll = tab.coll ?? ''
  const id = useId()
  const live = useStore((s) => s.live)
  const connected = !!live[connId]
  const [mode, setMode] = useState<Mode>(coll ? 'one' : 'several')
  const [setup, setSetup] = useState<CompareSetup>(NEW_SETUP)
  const [target, setTarget] = useState({ connId, db: '', coll: '' })
  const [filters, setFilters] = useState({ source: '', target: '', same: true })
  const [pairs, setPairs] = useState<PairChoice[] | null>(null)
  const [showSetup, setShowSetup] = useState(true)
  const one = useCompareJob<CompareSummary>((x) => compareApi.compareSummary(x))
  const several = useCompareJob<CompareSetSummary>((x) => compareApi.compareSetSummary(x))
  const run = mode === 'one' ? one : several
  const work = useTabWork((s) => s.work)
  const syncing = useStore((s) => workOfTabs(work, s.jobs, [tab.id]).length > 0)
  const onSync = (jobId: string): void => {
    const r = run.data?.request
    if (r) noteWork({ tabId: tab.id, jobId, connIds: [r.source.connId, r.target.connId] })
  }

  // The target connection may go away: fall back to the source connection.
  useEffect(() => {
    if (!live[target.connId] && live[connId]) setTarget({ connId, db: '', coll: '' })
  }, [live, target.connId, connId])

  const tLive = !!live[target.connId]
  const dbs = useList<DatabaseInfo>(tLive ? () => api.listDatabases(target.connId) : null, [target.connId, tLive])
  const colls = useList<CollectionInfo>(tLive && target.db ? () => api.listCollections(target.connId, target.db) : null, [target.connId, target.db, tLive])
  const own = useList<CollectionInfo>(connected && mode === 'several' ? () => api.listCollections(connId, db) : null, [connId, db, connected, mode])
  const fields = useList<string>(connected && coll ? () => api.sampleFields(connId, db, coll, 200) : null, [connId, db, coll, connected])
  const fieldList = fields.list ?? []
  const sameNs = target.connId === connId && target.db === db

  // The collection of the same name is the likely target.
  useEffect(() => {
    if (colls.list && !target.coll && !sameNs && colls.list.some((c) => c.name === coll)) setTarget((t) => ({ ...t, coll }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colls.list])
  useEffect(() => {
    if (!own.list || !colls.list) return setPairs(null)
    const names = (l: CollectionInfo[]): string[] => l.filter((c) => isPlain(c) && c.type === 'collection').map((c) => c.name)
    setPairs(sameNs ? names(own.list).map((source) => ({ source, target: '', on: false })) : suggestPairs(names(own.list), names(colls.list)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [own.list, colls.list])

  const parsed = useMemo(() => {
    const source = tryParse('query', filters.source)
    return { source, target: filters.same ? source : tryParse('query', filters.target) }
  }, [filters])
  const choice = useMemo(() => chosenPairs(pairs ?? []), [pairs])
  /** Every pair of equal names and nothing else: the whole database, one-sided collections included. */
  const whole = !!pairs && !sameNs && pairs.every((p) => (p.on ? p.target === p.source : !p.target))

  const problem = !connected
    ? 'The source connection is closed'
    : !target.db
      ? 'Choose a target database'
      : mode === 'one'
        ? !target.coll
          ? 'Choose a target collection'
          : parsed.source === undefined
            ? 'The source filter is not valid'
            : parsed.target === undefined
              ? 'The target filter is not valid'
              : setupProblem(setup)
        : !pairs
          ? 'Reading the collections…'
          : (!whole && choice.error) || setupProblem(setup)

  const start = async (): Promise<void> => {
    if (problem || syncing || run.running || run.starting) return
    const base = baseOf(setup)
    const ok =
      mode === 'one'
        ? await one.start(() =>
            compareApi.compareStart({ ...base, source: { connId, db, coll, filter: (parsed.source ?? {}) as Doc }, target: { ...target, filter: (parsed.target ?? {}) as Doc } })
          )
        : await several.start(() => compareApi.compareSetStart({ source: { connId, db }, target: { connId: target.connId, db: target.db }, base, ...(!whole && { pairs: choice.pairs }) }))
    if (ok) setShowSetup(false)
  }

  const progress = useStore((s) => (run.data ? s.jobs[run.data.jobId] : undefined))
  const setupOpen = showSetup || (!run.data && !run.running)
  const title = mode === 'one' ? `${db}.${coll}` : db
  const request = run.data?.request
  const versus = request && ('base' in request ? `${connName(request.target.connId)} · ${request.target.db}` : `${connName(request.target.connId)} · ${request.target.db}.${request.target.coll}`)

  if (!connected && !run.data)
    return (
      <div className="cmp">
        <div className="cmp-empty">
          <Icon name="unplug" size={36} />
          <h3>Disconnected</h3>
          <p className="muted">Reconnect to compare {title}.</p>
        </div>
      </div>
    )

  return (
    <div className="cmp">
      <div className="cmp-head">
        <span className="cmp-title ellipsis" title={title}>
          {TOOL_NAMES.compare} <span className="mono">{title}</span>
        </span>
        {versus && !setupOpen && (
          <span className="cmp-head-vs ellipsis muted" title={versus}>
            with {versus}
          </span>
        )}
        <span className="spacer" />
        {run.data && (
          <button className="btn small ghost" aria-expanded={setupOpen} onClick={() => setShowSetup((v) => !v)}>
            <Icon name={setupOpen ? 'chevronDown' : 'chevronRight'} size={13} /> Setup
          </button>
        )}
        {run.running ? (
          <button className="btn small" onClick={run.cancel}>
            Cancel
          </button>
        ) : (
          <button className="btn small primary" onClick={() => void start()} disabled={!!problem || syncing || run.starting} title={syncing ? 'A sync of this tab is still running' : (problem ?? undefined)}>
            <Icon name="play" size={13} /> {run.data ? 'Compare again' : 'Compare'}
          </button>
        )}
      </div>

      {setupOpen && (
        <div className="cmp-setup">
          {coll && (
            <Choice
              label="What to compare"
              value={mode}
              options={[
                { id: 'one', label: 'One collection' },
                { id: 'several', label: 'Several collections' }
              ]}
              onChange={setMode}
            />
          )}
          <div className="cmp-sides">
            <section className="cmp-side" aria-label="Source">
              <b>Source</b>
              <div className="cmp-side-ns">
                <span className="cmp-conn-chip" style={live[connId]?.color ? { borderColor: live[connId]!.color } : undefined}>
                  {connName(connId)}
                </span>
                <span className="mono ellipsis" title={title}>
                  {title}
                </span>
              </div>
              {mode === 'one' && (
                <>
                  <span className="cmp-label">Filter</span>
                  <FilterInput label="Source filter" value={filters.source} onChange={(source) => setFilters((f) => ({ ...f, source }))} fields={fieldList} onSubmit={() => void start()} />
                </>
              )}
            </section>
            <section className="cmp-side" aria-label="Target">
              <b>Target</b>
              <div className={`cmp-target-pick ${mode}`}>
                <select className="select small" aria-label="Target connection" value={target.connId} onChange={(e) => setTarget({ connId: e.target.value, db: '', coll: '' })}>
                  {Object.values(live).map((l) => (
                    <option key={l.connId} value={l.connId}>
                      {l.name}
                    </option>
                  ))}
                </select>
                <select className="select small" aria-label="Target database" value={target.db} onChange={(e) => setTarget((t) => ({ ...t, db: e.target.value, coll: '' }))}>
                  <option value="" disabled>
                    {dbs.list ? 'Database…' : 'Loading…'}
                  </option>
                  {(dbs.list ?? []).map((d) => (
                    <option key={d.name} value={d.name}>
                      {d.name}
                    </option>
                  ))}
                </select>
                {mode === 'one' && (
                  <select className="select small" aria-label="Target collection" value={target.coll} disabled={!target.db} onChange={(e) => setTarget((t) => ({ ...t, coll: e.target.value }))}>
                    <option value="" disabled>
                      {colls.list || !target.db ? 'Collection…' : 'Loading…'}
                    </option>
                    {(colls.list ?? []).filter(isPlain).map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name}
                        {c.type !== 'collection' ? ` (${c.type})` : ''}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              {(dbs.error || colls.error) && <div className="error-text cmp-small">{dbs.error ?? colls.error}</div>}
              {mode === 'one' && (
                <>
                  <span className="cmp-label row">
                    Filter
                    <span className="spacer" />
                    <label className="check">
                      <input type="checkbox" checked={filters.same} onChange={(e) => setFilters((f) => ({ ...f, same: e.target.checked }))} /> Same as source
                    </label>
                  </span>
                  <FilterInput
                    label="Target filter"
                    value={filters.same ? filters.source : filters.target}
                    onChange={(t) => setFilters((f) => ({ ...f, target: t }))}
                    fields={fieldList}
                    disabled={filters.same}
                    onSubmit={() => void start()}
                  />
                </>
              )}
            </section>
          </div>
          {mode === 'several' && own.error && <div className="error-text cmp-small">{own.error}</div>}
          {mode === 'several' && pairs && <PairPicker pairs={pairs} targets={(colls.list ?? []).filter((c) => isPlain(c) && c.type === 'collection').map((c) => c.name)} onChange={setPairs} />}
          <SetupOptions setup={setup} patch={(p) => setSetup((s) => ({ ...s, ...p }))} fields={fieldList} />
          {problem && (
            <div className="muted cmp-small cmp-problem" id={`${id}p`} role="status">
              {problem}
            </div>
          )}
        </div>
      )}

      {run.running && (
        <div className="cmp-progress" role="status">
          <div className={`progress ${progress?.total ? '' : 'indeterminate'}`}>
            <div style={{ width: `${progress?.total ? Math.min(100, (progress.done / progress.total) * 100) : 0}%` }} />
          </div>
          <span className="muted cmp-small ellipsis">{progress?.message ?? 'Starting…'}</span>
        </div>
      )}

      {!run.data && !run.running && (
        <div className="cmp-intro">
          <p className="muted">
            Documents are paired by the match fields and compared field by field, byte for byte unless you choose otherwise. Nothing is written until you confirm a sync.
          </p>
        </div>
      )}
      {mode === 'one' && one.data && one.data.state !== 'running' && <Results key={one.data.jobId} summary={one.data} scope={tab.id} onChanged={one.refresh} onSync={onSync} onAgain={() => void start()} />}
      {mode === 'several' && several.data && <SetView key={several.data.jobId} set={several.data} scope={tab.id} onChanged={several.refresh} onSync={onSync} onAgain={() => void start()} />}
    </div>
  )
}
