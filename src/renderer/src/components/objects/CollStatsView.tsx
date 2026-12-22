import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { sortStats, STATS_COLUMNS, statsCsv, statsValue, totalStats } from '@shared/collStats'
import type { CollStats, StatsColumn } from '@shared/collStats'
import { humanBytes } from '@shared/indexForm'
import { eachLimited } from '@shared/listLoader'
import { api } from '../../lib/api'
import { errorText, openCollectionTab, openCollstatsTab, openIndexesTab, toast, useStore } from '../../state/store'
import type { ToolTab } from '../../state/store'
import { Icon } from '../Icon'
import { Empty, Message, SortHead, ToolHead } from './parts'

const plain = (n: number | undefined): string => (n === undefined ? '—' : n.toLocaleString())
const KIND: Record<CollStats['kind'], string> = { collection: '', timeseries: 'time series', capped: 'capped' }

const cellText = (r: CollStats, c: (typeof STATS_COLUMNS)[number]): string => {
  const v = statsValue(r, c.id)
  if (v === undefined) return '—'
  if (typeof v === 'string') return v
  return c.size ? humanBytes(v) : `${r.estimated && c.id === 'documents' ? 'about ' : ''}${v.toLocaleString()}`
}

/** Everything known about one collection. */
function Details({ connId, db, s }: { connId: string; db: string; s: CollStats }): ReactElement {
  const facts: [string, string][] = [
    ['Documents', s.documents === undefined ? 'not known' : `${s.estimated ? 'about ' : ''}${plain(s.documents)}`],
    ['Average size', humanBytes(s.avgSize)],
    ['Data', humanBytes(s.dataSize)],
    ['On disk', humanBytes(s.storageSize)],
    ['Free on disk', s.freeSize === undefined ? '—' : `${humanBytes(s.freeSize)}${s.storageSize ? ` (${Math.round((s.freeSize / s.storageSize) * 100)} %)` : ''}`],
    ['All indexes', humanBytes(s.indexSize)],
    ...(s.compression ? [['Compression', s.compression] as [string, string]] : []),
    ...(s.buckets !== undefined ? [['Buckets', plain(s.buckets)] as [string, string]] : []),
    ...(s.capped ? [['Capped at', `${humanBytes(s.capped.size)}${s.capped.max ? `, ${plain(s.capped.max)} documents` : ''}`] as [string, string]] : [])
  ]
  const total = s.shards?.reduce((n, x) => n + x.dataSize, 0) || 1
  return (
    <div className="cst-details">
      <h3 className="mono">{s.name}</h3>
      {s.missing && <Message kind="warn">{s.missing}</Message>}
      <dl>
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <div className="row">
        <button className="btn small" onClick={() => openCollectionTab(connId, db, s.name)}>
          Open collection
        </button>
        <button className="btn small" onClick={() => openIndexesTab(connId, db, s.name)}>
          Open indexes
        </button>
      </div>
      {!!s.indexes?.length && (
        <>
          <h4>Indexes</h4>
          <table className="obj-table">
            <thead>
              <tr>
                <th>Name</th>
                <th className="num">Size</th>
              </tr>
            </thead>
            <tbody>
              {s.indexes.map((i) => (
                <tr key={i.name}>
                  <td className="mono selectable">{i.name}</td>
                  <td className="num">{humanBytes(i.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {s.shards && (
        <>
          <h4>Shards</h4>
          <div className="muted">{s.shardKey ? <>Shard key <span className="mono">{JSON.stringify(s.shardKey)}</span></> : 'Not sharded: all documents are on one shard.'}</div>
          <table className="obj-table">
            <thead>
              <tr>
                <th>Shard</th>
                <th className="num">Documents</th>
                <th className="num">Data</th>
                <th className="num">Share</th>
              </tr>
            </thead>
            <tbody>
              {s.shards.map((x) => (
                <tr key={x.shard}>
                  <td className="mono">{x.shard}</td>
                  <td className="num">{plain(x.documents)}</td>
                  <td className="num">{humanBytes(x.dataSize)}</td>
                  <td className="num">{Math.round((x.dataSize / total) * 100)} %</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}

/** Sizes of one collection, or a table of all collections of a database. */
export function CollStatsView({ tab }: { tab: ToolTab }): ReactElement {
  const { connId, db, coll } = tab
  const connected = useStore((s) => !!s.live[connId])
  const [rows, setRows] = useState<CollStats[]>([])
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [stopped, setStopped] = useState(false)
  const [sort, setSort] = useState<{ by: StatsColumn; desc: boolean }>({ by: 'storageSize', desc: true })
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const run = useRef(0)

  const load = useCallback(async () => {
    const my = ++run.current
    const gone = (): boolean => my !== run.current
    setError(null)
    setStopped(false)
    setProgress({ done: 0, total: 0 })
    try {
      const names = coll ? [coll] : (await api.listCollections(connId, db)).filter((c) => c.type !== 'view').map((c) => c.name)
      if (gone()) return
      setProgress({ done: 0, total: names.length })
      const found: CollStats[] = []
      let shown = 0
      await eachLimited(names, 4, async (name) => {
        found.push(await api.collectionStats(connId, db, name).catch((e): CollStats => ({ name, kind: 'collection', missing: errorText(e) })))
        // A database with hundreds of collections does not redraw for each of them.
        if (gone() || (found.length < names.length && Date.now() - shown < 150)) return
        shown = Date.now()
        setRows([...found])
        setProgress({ done: found.length, total: names.length })
      }, gone)
      if (gone()) return
      setRows([...found])
    } catch (e) {
      if (!gone()) setError(errorText(e))
    } finally {
      if (!gone()) setProgress(null)
    }
  }, [connId, db, coll])

  useEffect(() => {
    if (connected) void load()
    return () => void run.current++
  }, [load, connected])

  const stop = (): void => {
    run.current++
    setProgress(null)
    setStopped(true)
  }

  const shown = useMemo(() => sortStats(filter.trim() ? rows.filter((r) => r.name.toLowerCase().includes(filter.trim().toLowerCase())) : rows, sort.by, sort.desc), [rows, filter, sort])
  const total = useMemo(() => totalStats(shown), [shown])
  const missing = rows.filter((r) => r.missing)
  const current = coll ? rows[0] : rows.find((r) => r.name === selected)

  const exportCsv = async (): Promise<void> => {
    try {
      const path = await api.saveFile({ title: 'Export collection statistics', defaultPath: `${db}${coll ? `.${coll}` : ''}-statistics.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] })
      if (!path) return
      await api.writeTextFile(path, statsCsv(db, shown))
      toast(`Saved ${path}`, 'success')
    } catch (e) {
      toast(errorText(e), 'error')
    }
  }

  if (!connected) return <Empty icon="unplug" title="Disconnected">Connect again to see the numbers of {db}.</Empty>

  return (
    <div className="obj-view">
      <ToolHead icon="count" title={coll ? `${db}.${coll}` : db}>
        {!coll && <input className="input" type="search" aria-label="Filter collections" placeholder="Filter collections" value={filter} onChange={(e) => setFilter(e.target.value)} />}
        <span className="muted" role="status">
          {progress ? `Reading ${progress.total ? `${progress.done} of ${progress.total}` : '…'}` : stopped ? `Stopped after ${rows.length}` : !coll && rows.length ? `${rows.length} collections` : ''}
        </span>
        <span className="spacer" />
        {coll && (
          <button className="btn small" onClick={() => openCollstatsTab(connId, db)}>
            All collections
          </button>
        )}
        <button className="btn small" disabled={!rows.length || !!progress} onClick={() => void exportCsv()}>
          <Icon name="export" size={13} /> Export CSV…
        </button>
        {progress ? (
          <button className="btn small" onClick={stop}>
            Stop
          </button>
        ) : (
          <button className="btn small" onClick={() => void load()}>
            <Icon name="refresh" size={13} /> Refresh
          </button>
        )}
      </ToolHead>
      {error && <Message kind="error">Could not read the collections: {error}</Message>}
      {!coll && missing.length > 0 && (
        <Message kind="warn">
          Some numbers are missing for {missing.length === rows.length ? 'all' : missing.length} collections. {missing[0].missing}
          {missing.some((m) => m.missing !== missing[0].missing) && ' Select a collection to see its own reason.'}
        </Message>
      )}
      <div className="cst-body">
        {!coll && (
          <div className="cst-list">
            {rows.length === 0 && !progress && !error ? (
              <Empty icon="collection" title="No collections">{db} has no collections with data of their own.</Empty>
            ) : (
              <table className="obj-table">
                <thead>
                  <tr>
                    {STATS_COLUMNS.map((c) => (
                      <SortHead key={c.id} label={c.label} title={c.title} num={c.id !== 'name'} dir={sort.by === c.id ? (sort.desc ? 'desc' : 'asc') : null} onSort={() => setSort((s) => ({ by: c.id, desc: s.by === c.id ? !s.desc : c.id !== 'name' }))} />
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.name} className={r.name === selected ? 'sel' : ''} onClick={() => setSelected(r.name)}>
                      {STATS_COLUMNS.map((c) =>
                        c.id === 'name' ? (
                          <td key={c.id}>
                            <button className="obj-link mono" aria-pressed={r.name === selected} onClick={() => setSelected(r.name)}>
                              {r.name}
                            </button>
                            {(KIND[r.kind] || r.sharded) && <span className="faint"> {[KIND[r.kind], r.sharded && 'sharded'].filter(Boolean).join(', ')}</span>}
                          </td>
                        ) : (
                          <td key={c.id} className="num" title={statsValue(r, c.id) === undefined ? r.missing : c.size ? `${plain(statsValue(r, c.id) as number)} bytes` : undefined}>
                            {cellText(r, c)}
                          </td>
                        )
                      )}
                    </tr>
                  ))}
                </tbody>
                {shown.length > 1 && (
                  <tfoot>
                    <tr>
                      <td>Total</td>
                      <td className="num">{plain(total.documents)}</td>
                      <td />
                      <td className="num">{humanBytes(total.dataSize)}</td>
                      <td className="num">{humanBytes(total.storageSize)}</td>
                      <td className="num">{humanBytes(total.freeSize)}</td>
                      <td className="num">{plain(total.indexCount)}</td>
                      <td className="num">{humanBytes(total.indexSize)}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            )}
          </div>
        )}
        {current && <Details connId={connId} db={db} s={current} />}
      </div>
    </div>
  )
}
