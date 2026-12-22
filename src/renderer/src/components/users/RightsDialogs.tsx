import { useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import type { RoleRef, UserInfo } from '@shared/api'
import { actionsOn, copiedRoles } from '@shared/roleGraph'
import type { CopyMode, RoleHolders, UserRef, UserRights } from '@shared/roleGraph'
import { api } from '../../lib/api'
import { errorText, toast, useStore } from '../../state/store'
import { Modal, openModal } from '../Modal'
import { FormRow, Message, TargetFacts } from '../objects/parts'
import { refKey, resourceLabel, RoleChip } from './common'

/** Result of a call made when the dialog opens. */
function useLoaded<T>(load: () => Promise<T>): { value: T | null; error: string | null } {
  const [state, setState] = useState<{ value: T | null; error: string | null }>({ value: null, error: null })
  useEffect(() => {
    let gone = false
    load().then(
      (value) => !gone && setState({ value, error: null }),
      (e) => !gone && setState({ value: null, error: errorText(e) })
    )
    return () => {
      gone = true
    }
    // The dialog is opened for one fixed target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return state
}

const closeOnly = (close: () => void): ReactElement => (
  <>
    <span className="spacer" />
    <button className="btn primary" onClick={close}>
      Close
    </button>
  </>
)

function HoldersBody({ connId, role, close }: { connId: string; role: RoleRef; close: () => void }): ReactElement {
  const { value, error } = useLoaded<RoleHolders>(() => api.roleHolders(connId, role))
  return (
    <Modal title={`Who has ${refKey(role)}`} icon="users" width={640} onClose={close} footer={closeOnly(close)}>
      <div className="obj-form">
        {error && <Message kind="error">{error}</Message>}
        {!value && !error && <div role="status">Reading users and roles…</div>}
        {value?.missing.map((m) => (
          <Message key={m} kind="warn">
            {m}
          </Message>
        ))}
        {value && !value.users.length && <div>No user has this role.</div>}
        {value && value.users.length > 0 && (
          <table className="obj-table">
            <thead>
              <tr>
                <th>User</th>
                <th>Database</th>
                <th>How</th>
              </tr>
            </thead>
            <tbody>
              {value.users.map((u) => (
                <tr key={`${u.db}/${u.user}`}>
                  <td className="mono selectable">{u.user}</td>
                  <td className="mono">{u.db}</td>
                  <td>
                    <div className="ur-chips">
                      {u.direct && <span>Granted directly</span>}
                      {u.via.length > 0 && (
                        <>
                          <span>{u.direct ? 'and through' : 'Through'}</span>
                          {u.via.map((r) => (
                            <RoleChip key={refKey(r)} r={r} current={role.db} />
                          ))}
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {value && value.roles.length > 0 && (
          <FormRow label="Roles with it" top>
            <div className="ur-chips">
              {value.roles.map((r) => (
                <RoleChip key={refKey(r)} r={r} />
              ))}
            </div>
          </FormRow>
        )}
      </div>
    </Modal>
  )
}

export const showRoleHolders = (connId: string, role: RoleRef): Promise<void> => openModal<void>((close) => <HoldersBody connId={connId} role={role} close={() => close()} />)

function Actions({ list }: { list: string[] }): ReactElement {
  return (
    <div className="ur-chips selectable">
      {list.map((a) => (
        <span key={a} className="ur-action">
          {a}
        </span>
      ))}
    </div>
  )
}

function RightsBody({ connId, user, dbs, close }: { connId: string; user: UserRef; dbs: string[]; close: () => void }): ReactElement {
  const { value, error } = useLoaded<UserRights>(() => api.userRights(connId, user.db, user.user))
  const [db, setDb] = useState(() => (user.db === 'admin' || user.db === '$external' ? (dbs.find((d) => !['admin', 'config', 'local'].includes(d)) ?? 'admin') : user.db))
  const [coll, setColl] = useState('')
  const [filter, setFilter] = useState('')
  const here = useMemo(() => (value ? actionsOn(value.privileges, db, coll.trim()) : []), [value, db, coll])
  const q = filter.trim().toLowerCase()
  const shown = useMemo(
    () => (value?.privileges ?? []).flatMap((p) => (!q || resourceLabel(p.resource).toLowerCase().includes(q) ? [p] : p.actions.some((a) => a.toLowerCase().includes(q)) ? [{ ...p, actions: p.actions.filter((a) => a.toLowerCase().includes(q)) }] : [])),
    [value, q]
  )
  return (
    <Modal title={`Rights of ${user.user}`} icon="shield" width={760} onClose={close} footer={closeOnly(close)}>
      <div className="obj-form">
        {error && <Message kind="error">{error}</Message>}
        {!value && !error && <div role="status">Reading rights…</div>}
        {value && (
          <>
            <FormRow label="Own roles" top>
              <div className="ur-chips">{value.roles.length ? value.roles.map((r) => <RoleChip key={refKey(r)} r={r} />) : 'none'}</div>
            </FormRow>
            {value.inheritedRoles.length > value.roles.length && (
              <FormRow label="With all inside" top>
                <div className="ur-chips">
                  {value.inheritedRoles.map((r) => (
                    <RoleChip key={refKey(r)} r={r} />
                  ))}
                </div>
              </FormRow>
            )}
            <FormRow label="Allowed on" top>
              <select className="select" aria-label="Database" value={db} onChange={(e) => setDb(e.target.value)}>
                {[...new Set([db, ...dbs])].filter((d) => d !== '$external').map((d) => (
                  <option key={d}>{d}</option>
                ))}
              </select>
              <input className="input mono" aria-label="Collection" placeholder="any collection" spellCheck={false} value={coll} onChange={(e) => setColl(e.target.value)} />
              <div className="obj-hint" role="status">
                {here.length ? <Actions list={here} /> : `Nothing on ${coll.trim() ? `${db}.${coll.trim()}` : `every collection of ${db}`}.`}
              </div>
            </FormRow>
            <FormRow label="All rights">
              <input className="input" type="search" aria-label="Filter rights" placeholder="Filter by collection or action" value={filter} onChange={(e) => setFilter(e.target.value)} />
            </FormRow>
            <div className="ur-rights" tabIndex={0} role="region" aria-label="All rights">
              {shown.length ? (
                <table className="obj-table">
                  <thead>
                    <tr>
                      <th>On</th>
                      <th>Allowed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((p) => (
                      <tr key={JSON.stringify(p.resource)}>
                        <td className="mono selectable">{resourceLabel(p.resource)}</td>
                        <td>
                          <Actions list={p.actions} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="muted">{q ? 'Nothing matches the filter.' : 'This user has no rights.'}</div>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}

export const showUserRights = (connId: string, user: UserRef, dbs: string[]): Promise<void> => openModal<void>((close) => <RightsBody connId={connId} user={user} dbs={dbs} close={() => close()} />)

function CopyBody({ connId, from, local, me, close }: { connId: string; from: UserInfo; local: UserInfo[]; me: UserRef | null; close: (done: boolean) => void }): ReactElement {
  const all = useLoaded<UserInfo[]>(() => api.allUsers(connId))
  // Without the right to see every user, the ones of this database remain.
  const users = (all.value ?? local).filter((u) => u.user !== from.user || u.db !== from.db)
  const readOnly = useStore((s) => !!s.live[connId]?.readOnly)
  const [chosen, setChosen] = useState('')
  const [mode, setMode] = useState<CopyMode>('add')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const idOf = (u: UserRef): string => JSON.stringify([u.db, u.user])
  const to = users.find((u) => idOf(u) === chosen)
  const plan = to && copiedRoles(from.roles, to.roles, mode)
  const nothing = !!plan && !plan.added.length && !plan.removed.length
  const self = !!to && !!me && to.user === me.user && to.db === me.db

  const run = async (): Promise<void> => {
    if (!to || busy) return
    setBusy(true)
    setError(null)
    try {
      await api.copyRoles(connId, { user: from.user, db: from.db }, { user: to.user, db: to.db }, mode)
      toast(`${to.user} has the roles of ${from.user} now`, 'success')
      close(true)
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={`Copy the roles of ${from.user}`}
      icon="users"
      width={560}
      onClose={() => close(false)}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={() => close(false)}>
            Cancel
          </button>
          <button className={`btn ${plan?.removed.length ? 'danger solid' : 'primary'}`} disabled={!to || nothing || busy || readOnly} onClick={() => void run()}>
            {mode === 'replace' ? 'Replace roles' : 'Add roles'}
          </button>
        </>
      }
    >
      <div className="obj-form">
        <TargetFacts connId={connId} db={to?.db ?? from.db} />
        {all.error && <Message kind="warn">Only the users of {from.db} are listed: your user may not see the others.</Message>}
        <FormRow label="To user">
          <select className="select" value={chosen} onChange={(e) => setChosen(e.target.value)}>
            <option value="" disabled>
              Choose a user
            </option>
            {users.map((u) => (
              <option key={idOf(u)} value={idOf(u)}>
                {u.user} @ {u.db}
              </option>
            ))}
          </select>
        </FormRow>
        <FormRow label="Existing roles">
          <select className="select" value={mode} onChange={(e) => setMode(e.target.value as CopyMode)}>
            <option value="add">Keep them and add the copied ones</option>
            <option value="replace">Replace them with the copied ones</option>
          </select>
        </FormRow>
        {plan && plan.added.length > 0 && (
          <FormRow label="Gets" top>
            <div className="ur-chips">{plan.added.map((r) => <RoleChip key={refKey(r)} r={r} />)}</div>
          </FormRow>
        )}
        {plan && plan.removed.length > 0 && (
          <FormRow label="Loses" top>
            <div className="ur-chips">{plan.removed.map((r) => <RoleChip key={refKey(r)} r={r} />)}</div>
          </FormRow>
        )}
        {nothing && <Message kind="info">{to!.user} already has {mode === 'replace' ? 'exactly these' : 'all of these'} roles.</Message>}
        {self && plan!.removed.length > 0 && <Message kind="warn">You are connected as this user. Without these roles you may lose access.</Message>}
        {error && <Message kind="error">Not copied: {error}</Message>}
      </div>
    </Modal>
  )
}

/** Resolves true when roles were copied. */
export const copyRolesDialog = (o: { connId: string; from: UserInfo; local: UserInfo[]; me: UserRef | null }): Promise<boolean> => openModal<boolean>((close) => <CopyBody {...o} close={close} />)
