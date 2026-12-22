import { useEffect, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import type { CollectionInfo } from '@shared/api'
import { countDrop, documentsText } from '@shared/dropCount'
import type { DropCount } from '@shared/dropCount'
import { api } from '../../lib/api'
import { connName, dbKey, errorText, guardWrite, refreshCollections, refreshDatabases, toast, useStore } from '../../state/store'
import { confirmDialog, promptDialog } from '../Modal'

const counter = (connId: string): Parameters<typeof countDrop>[1] => ({
  list: async (db) => (await api.listCollections(connId, db)).filter((c) => c.type !== 'view').map((c) => c.name),
  count: (db, coll) => api.estimatedCount(connId, db, coll)
})

/** Where the drop happens and how much it deletes; the numbers are asked from the server while the dialog is open. */
function DropFacts({ connId, target, children }: { connId: string; target: { dbs: string[] } | { db: string; colls: string[] }; children?: ReactNode }): ReactElement {
  const live = useStore((s) => s.live[connId])
  const [count, setCount] = useState<DropCount>({ documents: 0, unknown: 0, done: false })
  useEffect(() => {
    let gone = false
    void countDrop(target, counter(connId), setCount, () => gone)
    return () => {
      gone = true
    }
    // The dialog is opened for one fixed target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const whole = 'dbs' in target
  return (
    <dl className="drop-facts">
      <dt>Server</dt>
      <dd>
        <span className="conn-dot" style={{ background: live?.color ?? 'var(--leaf)' }} /> <b>{connName(connId)}</b>
      </dd>
      <dt>{whole && target.dbs.length > 1 ? 'Databases' : 'Database'}</dt>
      <dd className="mono">{whole ? target.dbs.join(', ') : target.db}</dd>
      {children}
      {whole && (
        <>
          <dt>Collections</dt>
          <dd>{count.collections?.toLocaleString() ?? (count.done ? 'not known' : 'counting…')}</dd>
        </>
      )}
      {(whole || target.colls.length > 0) && (
        <>
          <dt>Documents</dt>
          <dd aria-live="polite">{documentsText(count)}</dd>
        </>
      )}
    </dl>
  )
}

/** Names in a dialog: the first ones, then how many more. */
function NameList({ names }: { names: string[] }): ReactElement {
  const shown = names.slice(0, 12)
  return (
    <ul className="drop-list mono">
      {shown.map((n) => (
        <li key={n}>{n}</li>
      ))}
      {names.length > shown.length && <li className="faint">and {names.length - shown.length} more</li>}
    </ul>
  )
}

const plural = (n: number, one: string): string => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`

/** Drops collections and views of one database after one confirmation; reports the ones that failed. */
export async function dropCollections(connId: string, db: string, colls: readonly Pick<CollectionInfo, 'name' | 'type'>[]): Promise<void> {
  if (!colls.length || !guardWrite(connId, 'Drops')) return
  const names = colls.map((c) => c.name)
  const tables = colls.filter((c) => c.type !== 'view').map((c) => c.name)
  const what = !tables.length ? 'view' : tables.length < colls.length ? 'collection or view' : 'collection'
  const label = colls.length === 1 ? `Drop ${what}` : `Drop ${colls.length} ${what === 'collection or view' ? 'collections and views' : `${what}s`}`
  const ok = await confirmDialog({
    title: label,
    message: (
      <>
        This permanently deletes {colls.length === 1 ? `the ${what}` : 'them'}
        {tables.length ? ' with all documents and indexes' : ''}. It cannot be undone.
        <DropFacts connId={connId} target={{ db, colls: tables }}>
          <dt>{what === 'view' ? (colls.length === 1 ? 'View' : 'Views') : colls.length === 1 ? 'Collection' : 'Collections'}</dt>
          <dd>{colls.length === 1 ? <span className="mono">{names[0]}</span> : <NameList names={names} />}</dd>
        </DropFacts>
      </>
    ),
    confirmLabel: label,
    danger: true
  })
  if (!ok) return
  const failed: string[] = []
  for (const n of names) {
    try {
      await api.dropCollection(connId, db, n)
    } catch (e) {
      failed.push(`${n}: ${errorText(e)}`)
    }
  }
  useStore.setState({ treeMulti: [] })
  if (useStore.getState().live[connId]) await refreshCollections(connId, db)
  const dropped = names.length - failed.length
  if (dropped) toast(names.length === 1 ? `Dropped ${db}.${names[0]}` : `Dropped ${dropped} of ${names.length} from ${db}`, 'success')
  if (failed.length) toast(`Could not drop ${failed.join('; ')}`, 'error')
}

/** Databases the server needs for itself: users and roles, the replication log, the sharding setup. */
export const SYSTEM_DBS = ['admin', 'local', 'config']

/** Drops whole databases after typing the database name (one) or the connection name (several). */
export async function dropDatabases(connId: string, dbs: string[]): Promise<void> {
  if (!dbs.length || !guardWrite(connId, 'Drops')) return
  const server = connName(connId)
  const word = dbs.length === 1 ? dbs[0] : server
  const label = dbs.length === 1 ? 'Drop database' : `Drop ${dbs.length} databases`
  const typed = await promptDialog({
    title: label,
    message: (
      <>
        This permanently deletes {dbs.length === 1 ? 'the database' : `these ${dbs.length} databases`} with all collections, documents and indexes. It cannot be undone.
        <DropFacts connId={connId} target={{ dbs }} />
      </>
    ),
    label: `Type the ${dbs.length === 1 ? 'database' : 'connection'} name “${word}” to confirm`,
    validate: (v) => (v === word ? null : 'The name does not match'),
    confirmLabel: label,
    danger: true
  })
  if (typed !== word) return
  const failed: string[] = []
  for (const db of dbs) {
    try {
      await api.dropDatabase(connId, db)
      // Its lists would otherwise come back with a new database of the same name.
      useStore.setState((s) => ({ collections: { ...s.collections, [dbKey(connId, db)]: undefined }, expanded: { ...s.expanded, [dbKey(connId, db)]: false } }))
    } catch (e) {
      failed.push(`${db}: ${errorText(e)}`)
    }
  }
  useStore.setState({ treeMulti: [] })
  if (useStore.getState().live[connId]) await refreshDatabases(connId)
  const dropped = dbs.length - failed.length
  if (dropped) toast(dbs.length === 1 ? `Dropped database ${dbs[0]}` : `Dropped ${plural(dropped, 'database')} from ${server}`, 'success')
  if (failed.length) toast(`Could not drop ${failed.join('; ')}`, 'error')
}
