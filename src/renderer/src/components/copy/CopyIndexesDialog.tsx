import { useState } from 'react'
import type { ReactElement } from 'react'
import type { IndexDetail } from '@shared/api'
import { shellText } from '@shared/bsonValue'
import { collNameProblem, dbNameProblem, targetInfos } from '@shared/copyTargets'
import { connName, errorText, useStore } from '../../state/store'
import { Icon } from '../Icon'
import { Modal, openModal } from '../Modal'
import { CheckStatus, defaultTarget, SourceLine, TargetFields, useTargetCheck, watchCopy } from './common'
import type { TargetPlace } from './common'
import { copyApi } from './copyClient'

interface Props {
  source: TargetPlace
  indexes: Pick<IndexDetail, 'name' | 'key'>[]
  /** Chosen at the start. */
  chosen: string[]
  close: (jobId: string | null) => void
}

function CopyIndexesDialog({ source, indexes, chosen, close }: Props): ReactElement {
  const live = useStore((s) => s.live)
  const [target, setTarget] = useState(() => defaultTarget(source))
  const [names, setNames] = useState(() => new Set(chosen))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const db = target.db.trim()
  const coll = target.coll.trim()
  const connection = !live[source.connId]
    ? 'The source connection is closed.'
    : !live[target.connId]
      ? 'The target connection is closed.'
      : live[target.connId].readOnly
        ? `${connName(target.connId)} is a read-only connection. Choose another one.`
        : null
  const dbProblem = dbNameProblem(db)
  const checked = useTargetCheck(source, connection || dbProblem ? null : { connId: target.connId, db }, coll ? [coll] : [])
  const info = checked.state === 'ready' ? targetInfos(checked.check).get(coll) : undefined
  const self = source.db === db && source.coll === coll && (source.connId === target.connId || checked.check?.sameServer === 'same')
  const problem =
    connection ??
    dbProblem ??
    collNameProblem(coll) ??
    (self ? 'This is the collection the indexes come from. Choose another target.' : null) ??
    (info?.type === 'view' ? `${coll} is a view; it cannot have indexes.` : null) ??
    (names.size ? null : 'Choose at least one index.')

  const start = async (): Promise<void> => {
    if (problem || busy || checked.state !== 'ready') return
    setBusy(true)
    setError(null)
    try {
      const jobId = await copyApi.copyIndexesStart({ source, names: indexes.map((i) => i.name).filter((n) => names.has(n)), target: { connId: target.connId, db, coll } })
      watchCopy(jobId, { connId: target.connId, db }, 'Copying indexes')
      close(jobId)
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Copy indexes to a collection"
      icon="copy"
      width={600}
      onClose={() => close(null)}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button className="btn primary" disabled={!!problem || busy || checked.state !== 'ready'} onClick={() => void start()}>
            <Icon name="copy" size={13} /> Copy {names.size === 1 ? '1 index' : `${names.size} indexes`}
          </button>
        </>
      }
    >
      <div className="cp">
        <section>
          <h3 className="cp-label">From</h3>
          <SourceLine connId={source.connId}>
            <div className="mono ellipsis">
              {source.db}.{source.coll}
            </div>
          </SourceLine>
          <div className="cp-indexes" role="group" aria-label="Indexes to copy">
            {indexes.map((ix) => (
              <label key={ix.name} className="check">
                <input
                  type="checkbox"
                  checked={names.has(ix.name)}
                  onChange={(e) =>
                    setNames((s) => {
                      const next = new Set(s)
                      if (e.target.checked) next.add(ix.name)
                      else next.delete(ix.name)
                      return next
                    })
                  }
                />
                <b className="mono ellipsis">{ix.name}</b>
                <span className="mono muted ellipsis">{shellText(ix.key)}</span>
              </label>
            ))}
          </div>
        </section>
        <section>
          <h3 className="cp-label">To</h3>
          <TargetFields value={target} onChange={setTarget} names={checked.check?.names ?? []} disabled={busy} />
        </section>
        <CheckStatus target={checked} />
        {!problem && checked.state === 'ready' && (
          <div className="cp-hint">
            {info
              ? 'Indexes with the same name and definition are left as they are. Existing indexes are never changed or dropped.'
              : `${coll} does not exist in ${db} yet; it is created with these indexes.`}
          </div>
        )}
        {problem && <div className="error-text cp-msg">{problem}</div>}
        {error && (
          <div className="notice error cp-msg selectable" role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  )
}

/** The _id index is not offered: every collection has its own. */
export function openCopyIndexesDialog(source: TargetPlace, indexes: Props['indexes'], chosen: string[]): Promise<string | null> {
  const list = indexes.filter((i) => i.name !== '_id_')
  return openModal<string | null>((close) => <CopyIndexesDialog source={source} indexes={list} chosen={chosen} close={close} />)
}
