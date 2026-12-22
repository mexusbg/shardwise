import { useState } from 'react'
import type { ReactElement } from 'react'
import { shellText } from '@shared/bsonValue'
import { hintText } from '@shared/hint'
import { isDestructive } from '@shared/copyApi'
import type { CopyConflict, CopyResultRequest, CopyResultSource } from '@shared/copyApi'
import { collNameProblem, conflictProblem, dbNameProblem, impactOf, targetInfos } from '@shared/copyTargets'
import { connName, errorText, useStore } from '../../state/store'
import { Icon } from '../Icon'
import { Modal, openModal } from '../Modal'
import { CheckStatus, confirmDeletion, ConflictPicker, defaultTarget, ImpactNotice, SourceLine, TargetFields, useTargetCheck, watchCopy } from './common'
import type { TargetPlace } from './common'
import { copyApi } from './copyClient'
import { SensitiveCover, useDialogScope, useShownError } from '../sensitive/Sensitive'

const HINTS: Partial<Record<CopyConflict, string>> = {
  drop: 'Deletes the target collection with all its documents and indexes, then creates it again without options.',
  newIds: 'Adds every document of the result under a new _id; all other fields stay as they are. Needed when several documents of the result share an _id, for example after $unwind.'
}

/** The parts of the query that were given, one per line. */
function sourceText(s: CopyResultSource): string {
  if (s.kind === 'aggregate') return shellText(s.pipeline, 2)
  const has = (d?: object | null): boolean => !!d && Object.keys(d).length > 0
  const lines = [`filter: ${shellText(s.filter ?? {})}`]
  if (has(s.projection)) lines.push(`projection: ${shellText(s.projection)}`)
  if (has(s.sort)) lines.push(`sort: ${shellText(s.sort)}`)
  if (s.skip) lines.push(`skip: ${s.skip}`)
  if (s.limit) lines.push(`limit: ${s.limit}`)
  if (s.hint) lines.push(`index hint: ${hintText(s.hint)}`)
  if (has(s.collation)) lines.push(`collation: ${shellText(s.collation)}`)
  return lines.join('\n')
}

export interface CopyResultProps {
  /** The query or pipeline; it runs again, in full, when the copy starts. */
  source: CopyResultSource
  /** Called with the job id once the copy runs, or null when the dialog was closed. */
  close: (jobId: string | null) => void
}

/** Copies the result of a query or pipeline into a collection, also on another connection. */
export function CopyResultDialog({ source, close }: CopyResultProps): ReactElement {
  const live = useStore((s) => s.live)
  const [target, setTarget] = useState<TargetPlace>(() => {
    const t = defaultTarget(source)
    return t.connId === source.connId ? { ...t, coll: `${t.coll}_result` } : t
  })
  const [conflict, setConflict] = useState<CopyConflict>('abort')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scope = useDialogScope()
  const shownError = useShownError(source.connId, scope)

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
  const isNew = checked.state === 'ready' && !info
  const plan = { target: coll, type: 'collection' as const, count: -1, conflict }
  const self = source.db === db && source.coll === coll && (source.connId === target.connId || checked.check?.sameServer === 'same')
  const problem =
    connection ??
    dbProblem ??
    collNameProblem(coll) ??
    (self ? 'The result would be copied into the collection it comes from. Choose another target.' : null) ??
    conflictProblem(plan, info) ??
    (info && conflict === 'abort' ? `${coll} already exists in ${db}. Rename the target or choose what to do with it.` : null)
  const impact = impactOf([plan], new Map(info ? [[coll, info]] : []))
  const deletes = !!info && isDestructive(conflict)

  const start = async (): Promise<void> => {
    if (problem || busy || checked.state !== 'ready') return
    if (!(await confirmDeletion(impact, { connId: target.connId, db }, 'copy'))) return
    setBusy(true)
    setError(null)
    try {
      // A collection somebody creates in the meantime was not agreed to be deleted.
      const request: CopyResultRequest = { source, target: { connId: target.connId, db, coll }, conflict: info || conflict === 'newIds' ? conflict : 'abort' }
      const jobId = await copyApi.copyResultStart(request)
      watchCopy(jobId, { connId: target.connId, db })
      close(jobId)
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Copy result to a collection"
      icon="paste"
      width={640}
      onClose={() => close(null)}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button className={`btn ${deletes ? 'danger solid' : 'primary'}`} disabled={!!problem || busy || checked.state !== 'ready'} onClick={() => void start()}>
            <Icon name="paste" size={13} /> {deletes ? 'Copy…' : 'Copy'}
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
            <SensitiveCover connId={source.connId} scope={scope}>
              <pre className="cp-query mono selectable" tabIndex={0} aria-label={source.kind === 'find' ? 'Query' : 'Pipeline'}>
                {sourceText(source)}
              </pre>
            </SensitiveCover>
          </SourceLine>
          <div className="cp-hint">Every document of the result is copied, not only the ones loaded in the tab.</div>
        </section>
        <section>
          <h3 className="cp-label">To</h3>
          <TargetFields value={target} onChange={setTarget} names={checked.check?.names ?? []} disabled={busy} />
        </section>
        <CheckStatus target={checked} />
        {isNew ? (
          <div>
            <div className="cp-hint">
              {db}.{coll} does not exist yet and is created without indexes other than _id.
            </div>
            <label className="check">
              <input type="checkbox" checked={conflict === 'newIds'} onChange={(e) => setConflict(e.target.checked ? 'newIds' : 'abort')} /> Give every document a new _id
            </label>
            <div className="cp-hint">Needed when several documents of the result share an _id, for example after $unwind.</div>
          </div>
        ) : (
          <ConflictPicker legend="If the collection exists" value={conflict} onChange={setConflict} hints={HINTS} />
        )}
        <ImpactNotice impact={impact} db={db} />
        {problem && <div className="error-text cp-msg">{problem}</div>}
        {error && (
          <div className="notice error cp-msg selectable" role="alert">
            {shownError(error)}
          </div>
        )}
      </div>
    </Modal>
  )
}

export function openCopyResultDialog(source: CopyResultSource): Promise<string | null> {
  return openModal<string | null>((close) => <CopyResultDialog source={source} close={close} />)
}
