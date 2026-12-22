import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { cellText, shellText } from '@shared/bsonValue'
import { HIDDEN_VALUE } from '@shared/sensitive'
import { runErrorText } from '@shared/queryRuns'
import { looksLikeRef, parseRefMap, REFERRER_MAX, referrerFilter, refKey, refPath, refValue, suggestTargets, withRef } from '@shared/references'
import type { Referrer, ReferrerReport, RefFindResult, RefHit, RefPlace } from '@shared/references'
import { api } from '../../lib/api'
import { formatQuery } from '../../lib/queryText'
import { uuidOrderOf } from '../../lib/uuidOrder'
import { connName, dbKey, errorText, getTab, openCollectionTab, patchTab, toast, useStore } from '../../state/store'
import type { QueryTab } from '../../state/store'
import { runQuery, syncTextToVqb } from '../../state/queryActions'
import type { MenuItem } from '../ContextMenu'
import { Icon } from '../Icon'
import { Modal, openModal } from '../Modal'
import { useSensitive } from '../sensitive/Sensitive'
import './references.css'

type Doc = Record<string, unknown>

// ---- what the user chose, kept in this window's localStorage ------------------

const KEY = 'shardwise.references'

function remembered(tab: QueryTab, path: string): RefPlace | undefined {
  const configId = useStore.getState().live[tab.connId]?.configId
  try {
    return configId ? parseRefMap(localStorage.getItem(KEY))[refKey(configId, tab.db, tab.coll, path)] : undefined
  } catch {
    return undefined
  }
}

function remember(tab: QueryTab, path: string, place: RefPlace | null): void {
  const configId = useStore.getState().live[tab.connId]?.configId
  if (!configId) return
  try {
    localStorage.setItem(KEY, JSON.stringify(withRef(parseRefMap(localStorage.getItem(KEY)), refKey(configId, tab.db, tab.coll, path), place)))
  } catch {
    // Storage full or unavailable: the target is looked for again next time.
  }
}

// ---- opening ------------------------------------------------------------------

/** Opens a collection with this filter in a new tab. */
function openWith(connId: string, db: string, coll: string, filter: Doc): void {
  const isView = useStore.getState().collections[dbKey(connId, db)]?.find((c) => c.name === coll)?.type === 'view'
  const id = openCollectionTab(connId, db, coll, isView)
  // `loading` keeps the tab from loading its default query over this one; a collation would keep an _id search off its index.
  patchTab(id, { queryText: formatQuery(filter), projectionText: '', sortText: '', skipText: '', limitText: '', collationText: '', hintText: '', loading: true })
  syncTextToVqb(id, 'query')
  void runQuery(id).finally(() => {
    const t = getTab(id)
    if (t?.loading && !t.docs) patchTab(id, { loading: false })
  })
}

const openHit = (connId: string, h: RefHit): void => openWith(connId, h.db, h.coll, { _id: h.ids.length === 1 ? h.ids[0] : { $in: h.ids } })

/** Collections with an index on _id: views have none. */
async function collectionsOf(connId: string, db: string): Promise<string[]> {
  const list = useStore.getState().collections[dbKey(connId, db)] ?? (await api.listCollections(connId, db))
  return list.filter((c) => c.type !== 'view' && !c.name.startsWith('system.')).map((c) => c.name)
}

const knownCollections = (tab: QueryTab): string[] => (useStore.getState().collections[dbKey(tab.connId, tab.db)] ?? []).map((c) => c.name)

// ---- follow -------------------------------------------------------------------

/**
 * Opens the document a value refers to. The place comes from the DBRef, from what was chosen before or from the name
 * of the field, and only counts once the id is found there; otherwise every collection is searched in a dialog.
 */
export async function followReference(tab: QueryTab, path: string, value: unknown, choose = false): Promise<void> {
  const ref = refValue(value)
  if (!ref) return
  const field = refPath(path)
  try {
    const kept = remembered(tab, path)
    const names = await collectionsOf(tab.connId, tab.db)
    const likely: RefPlace[] = ref.coll
      ? [{ db: ref.db ?? tab.db, coll: ref.coll }]
      : kept
        ? [kept]
        : suggestTargets(path, names)
            .slice(0, 5)
            .map((coll) => ({ db: tab.db, coll }))
    if (!choose && likely.length) {
      const { hits } = await api.findReference(tab.connId, { ids: ref.ids, places: likely })
      if (hits.length === 1) {
        openHit(tab.connId, hits[0])
        if (!kept && !ref.coll) {
          remember(tab, path, hits[0])
          toast(`“${field}” opens ${hits[0].coll} from now on`, 'info', { label: 'Choose another', onClick: () => void followReference(tab, path, value, true) })
        }
        return
      }
    }
    const missing = !choose && (ref.coll || kept) ? `Not found in ${likely[0].db}.${likely[0].coll}.` : undefined
    const hit = await openModal<RefHit | null>((close) => <FollowDialog tab={tab} field={field} ids={ref.ids} db={ref.db ?? tab.db} choose={choose} note={missing} close={close} />)
    if (!hit) return
    openHit(tab.connId, hit)
    if (!ref.coll) remember(tab, path, hit)
  } catch (e) {
    toast(errorText(e), 'error')
  }
}

/** The id that is looked for; not shown while the tab hides its values. */
function HiddenId({ connId, scope, children }: { connId: string; scope: string; children: ReactNode }): ReactElement {
  const { hidden } = useSensitive(connId, scope)
  return <span className="mono ref-value selectable">{hidden ? HIDDEN_VALUE : children}</span>
}

function FollowDialog({ tab, field, ids, db: first, choose, note, close }: { tab: QueryTab; field: string; ids: unknown[]; db: string; choose: boolean; note?: string; close: (h: RefHit | null) => void }): ReactElement {
  const [db, setDb] = useState(first)
  const [state, setState] = useState<{ total?: number; result?: RefFindResult; error?: string }>({})
  const databases = useStore((s) => s.live[tab.connId]?.databases)
  const list = useRef<HTMLUListElement>(null)
  const { connId } = tab

  useEffect(() => {
    let alive = true
    const id = crypto.randomUUID()
    setState({})
    void (async () => {
      try {
        const names = await collectionsOf(connId, db)
        if (!alive) return
        setState({ total: names.length })
        const likely = suggestTargets(field, names)
        const places = [...likely, ...names.filter((n) => !likely.includes(n))].map((coll) => ({ db, coll }))
        const result = await api.findReference(connId, { ids, places }, { id })
        if (!alive) return
        // One answer needs no question, unless the user came to choose or some collections did not answer.
        if (!choose && db === first && result.hits.length === 1 && !result.failed.length) return close(result.hits[0])
        setState({ total: names.length, result })
        setTimeout(() => list.current?.querySelector('button')?.focus(), 0)
      } catch (e) {
        if (alive) setState({ error: runErrorText(e) })
      }
    })()
    return () => {
      alive = false
      void api.stopRun(id).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, db])

  const { total, result, error } = state
  const many = ids.length > 1
  return (
    <Modal
      title="Follow Reference"
      icon="link"
      width={540}
      onClose={() => close(null)}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={() => close(null)}>
            Cancel
          </button>
        </>
      }
    >
      <div>
        <b>{field}</b> is{' '}
        <HiddenId connId={connId} scope={tab.id}>
          {cellText(ids[0], uuidOrderOf(connId))}
          {many && ` and ${(ids.length - 1).toLocaleString()} more`}
        </HiddenId>
      </div>
      {note && <div className="ref-note">{note}</div>}
      <div role="status">
        {!result && !error && <div className="ref-note">{total === undefined ? 'Reading the list of collections…' : `Looking in ${total.toLocaleString()} collections of ${db}…`}</div>}
        {result && result.hits.length > 0 && <div className="ref-note">Found in {result.hits.length === 1 ? 'one collection' : `${result.hits.length} collections`}. Your choice is remembered for this field.</div>}
        {result && !result.hits.length && (
          <div className="notice">
            No document with {many ? 'one of these ids' : 'this _id'} in the {total?.toLocaleString()} collections of <b>{db}</b>. It may have been deleted, or be in another database.
          </div>
        )}
      </div>
      {error && (
        <div className="notice error selectable" role="alert">
          {error}
        </div>
      )}
      {result && (
        <ul className="ref-list" ref={list}>
          {result.hits.map((h) => (
            <li key={h.coll}>
              <button className="ref-hit" onClick={() => close(h)}>
                <Icon name="collection" size={14} />
                <span className="grow">{h.coll}</span>
                <span className="ref-note">{many ? `${h.ids.length.toLocaleString()} of ${ids.length.toLocaleString()} found` : 'Open'}</span>
                <Icon name="chevronRight" size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {result && result.failed.length > 0 && <Failed failed={result.failed} />}
      {databases && databases.length > 1 && (
        <label className="edit-row">
          Database
          <select className="select" value={db} onChange={(e) => setDb(e.target.value)}>
            {(databases.some((d) => d.name === db) ? databases.map((d) => d.name) : [db, ...databases.map((d) => d.name)]).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      )}
    </Modal>
  )
}

const Failed = ({ failed }: { failed: { coll: string; error: string }[] }): ReactElement => (
  <div className="notice selectable">
    Could not search {failed.length === 1 ? 'one collection' : `${failed.length} collections`}:{' '}
    {failed
      .slice(0, 3)
      .map((f) => `${f.coll} (${f.error})`)
      .join('; ')}
    {failed.length > 3 && ` and ${failed.length - 3} more`}
  </div>
)

// ---- documents that refer to this one ------------------------------------------

export function findReferrersDialog(tab: QueryTab, id: unknown): void {
  void openModal<void>((close) => <ReferrersDialog tab={tab} id={id} close={() => close()} />)
}

function ReferrersDialog({ tab, id, close }: { tab: QueryTab; id: unknown; close: () => void }): ReactElement {
  const { connId, db, coll } = tab
  const [report, setReport] = useState<ReferrerReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    const run = crypto.randomUUID()
    void collectionsOf(connId, db)
      .then((names) => (alive ? api.findReferrers(connId, db, coll, id, names, { id: run }) : null))
      .then(
        (r) => alive && r && setReport(r),
        (e) => alive && setError(runErrorText(e))
      )
    return () => {
      alive = false
      void api.stopRun(run).catch(() => {})
    }
  }, [connId, db, coll, id])
  const open = (r: Referrer): void => {
    close()
    openWith(connId, db, r.coll, referrerFilter(r))
  }
  const rows = report?.fields.filter((r) => r.count !== 0 || r.error) ?? []
  return (
    <Modal
      title="Documents That Refer to This One"
      icon="link"
      width={680}
      onClose={close}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={close}>
            Close
          </button>
        </>
      }
    >
      <div>
        <HiddenId connId={connId} scope={tab.id}>{shellText(id)}</HiddenId> of <b>{coll}</b>, looked for in <b>{db}</b> on {connName(connId)}
      </div>
      <div role="status">
        {!report && !error && <div className="ref-note">Looking for fields that hold it…</div>}
        {report && !rows.length && <div className="notice">No field that refers to this document was found in {report.searched.toLocaleString()} collections.</div>}
      </div>
      {error && (
        <div className="notice error selectable" role="alert">
          {error}
        </div>
      )}
      {rows.length > 0 && (
        <table className="ref-table">
          <thead>
            <tr>
              <th scope="col">Collection</th>
              <th scope="col">Field</th>
              <th scope="col" className="num">
                Documents
              </th>
              <th scope="col" aria-label="Action" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <ReferrerRow key={`${r.coll}|${r.field}`} connId={connId} db={db} row={r} open={() => open(r)} />
            ))}
          </tbody>
        </table>
      )}
      {report && report.failed.length > 0 && <Failed failed={report.failed} />}
      {report && <div className="ref-note">Fields are taken from the first and last documents of each collection, so a rare field can be missing here.</div>}
    </Modal>
  )
}

function ReferrerRow({ connId, db, row, open }: { connId: string; db: string; row: Referrer; open: () => void }): ReactElement {
  const [found, setFound] = useState<{ count?: number; error?: string; running?: boolean }>({ count: row.count, error: row.error })
  const run = useRef<string | null>(null)
  const stop = useCallback(() => {
    if (run.current) void api.stopRun(run.current).catch(() => {})
    run.current = null
  }, [])
  useEffect(() => {
    return stop
  }, [stop])
  const search = async (): Promise<void> => {
    const id = (run.current = crypto.randomUUID())
    setFound({ running: true })
    try {
      const count = await api.count(connId, db, row.coll, referrerFilter(row), null, null, { id })
      if (run.current === id) setFound({ count })
    } catch (e) {
      if (run.current === id) setFound({ error: runErrorText(e) })
    }
  }
  const { count, error, running } = found
  const what = `${row.coll}, ${row.field}`
  return (
    <tr>
      <td>{row.coll}</td>
      <td className="mono">{row.field}</td>
      <td className="num" aria-live="polite">
        {running ? 'Searching…' : error ? <span className="error-text">{error}</span> : count !== undefined ? `${count.toLocaleString()}${count === REFERRER_MAX && row.count === REFERRER_MAX ? ' or more' : ''}` : <span title="The field has no index, so the whole collection has to be read">not searched, no index</span>}
      </td>
      <td className="num">
        {running ? (
          <button
            className="btn small"
            aria-label={`Stop searching ${what}`}
            onClick={() => {
              stop()
              setFound({})
            }}
          >
            Stop
          </button>
        ) : count === undefined ? (
          <button className="btn small" aria-label={`Search ${what}`} title={`Reads all ${row.size.toLocaleString()} documents of ${row.coll}`} onClick={() => void search()}>
            Search
          </button>
        ) : (
          <button className="btn small" aria-label={`Open ${what}`} disabled={!count} onClick={open}>
            Open
          </button>
        )}
      </td>
    </tr>
  )
}

// ---- menu -----------------------------------------------------------------------

/** Items for a value and its document in the menus of the table and the list. */
export function referenceMenu(tab: QueryTab, doc: Doc, path: string, value: unknown): MenuItem[] {
  const items: MenuItem[] = []
  if (looksLikeRef(path, value, knownCollections(tab)) || (path && remembered(tab, path) && refValue(value))) {
    const kept = refValue(value)?.coll ?? remembered(tab, path)?.coll
    items.push({ label: kept ? `Open in ${kept}` : 'Follow Reference', icon: 'link', onClick: () => void followReference(tab, path, value) })
    if (!refValue(value)?.coll) items.push({ label: 'Follow Reference to Another Collection…', onClick: () => void followReference(tab, path, value, true) })
  }
  const id = doc._id
  if (id !== undefined && id !== null) items.push({ label: 'Find Documents That Refer to This One…', onClick: () => findReferrersDialog(tab, id) })
  return items.length ? [...items, { separator: true }] : []
}
