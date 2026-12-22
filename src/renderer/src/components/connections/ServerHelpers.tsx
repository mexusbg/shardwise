import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { buildUri } from '@shared/connection'
import type { ConnectionConfig } from '@shared/connection'
import { hostKey, toSrv, toStandard, withMembers } from '@shared/connectionHelpers'
import type { FoundMembers, HostPort, SrvLookup, SrvMatch } from '@shared/connectionHelpers'
import { api } from '../../lib/api'
import { errorText, toast } from '../../state/store'
import { Icon } from '../Icon'

type Result = { kind: 'srv'; lookup: SrvLookup } | { kind: 'members'; found: FoundMembers } | { kind: 'match'; match: SrvMatch | null; typed: boolean }

const ROLES = { primary: 'primary', secondary: 'secondary', passive: 'never primary', arbiter: 'arbiter, holds no data' }

const copy = (text: string): void => void api.copyText(text, 'app').then(() => toast('Copied', 'success'), (e) => toast(errorText(e), 'error'))

function HostList({ hosts }: { hosts: (HostPort & { note?: string })[] }): ReactElement {
  return (
    <ul className="conn-hosts selectable">
      {hosts.map((h) => (
        <li key={hostKey(h)}>
          <span className="mono">{hostKey(h)}</span>
          {h.note && <span className="faint"> {h.note}</span>}
        </li>
      ))}
    </ul>
  )
}

/** Looks things up for the Server tab: the servers behind an SRV address, the SRV address of servers, replica set members. */
export function ServerHelpers({ c, onUse }: { c: ConnectionConfig; onUse: (c: ConnectionConfig) => void }): ReactElement | null {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [name, setName] = useState('')
  const run = useRef(0)
  // A result belongs to the address it was looked up for.
  const address = JSON.stringify([c.mode, c.srvHost, c.hosts])
  useEffect(() => {
    run.current++
    setBusy(false)
    setError(null)
    setResult(null)
  }, [address])

  const look = async (fn: () => Promise<Result>): Promise<void> => {
    const id = ++run.current
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const r = await fn()
      if (run.current === id) setResult(r)
    } catch (e) {
      if (run.current === id) setError(errorText(e))
    } finally {
      if (run.current === id) setBusy(false)
    }
  }
  const findSrv = (typed: string): Promise<void> => look(async () => ({ kind: 'match', match: await api.srvFind(c.hosts, typed || undefined), typed: !!typed }))

  if (c.mode === 'uri') return null
  const hasHost = !!c.hosts[0]?.host
  return (
    <div className="conn-lookup">
      <div className="row conn-lookup-actions">
        {c.mode === 'srv' ? (
          <button className="btn small" disabled={busy || !c.srvHost?.trim()} onClick={() => void look(async () => ({ kind: 'srv', lookup: await api.srvLookup(c.srvHost ?? '') }))}>
            <Icon name="search" size={12} /> Show its servers
          </button>
        ) : (
          <>
            <button className="btn small" disabled={busy || !hasHost} title="Asks the first server for the members of its replica set. No login needed." onClick={() => void look(async () => ({ kind: 'members', found: await api.findMembers(c) }))}>
              <Icon name="search" size={12} /> Find replica set members
            </button>
            <button className="btn small" disabled={busy || !hasHost} title="Looks for the mongodb+srv address that leads to these servers" onClick={() => void findSrv('')}>
              <Icon name="search" size={12} /> Find the SRV address
            </button>
          </>
        )}
        {busy && (
          <span className="faint" role="status">
            Looking…
          </span>
        )}
      </div>
      {error && (
        <div className="notice error selectable" role="alert">
          {error}
        </div>
      )}
      {result?.kind === 'srv' && (
        <div className="conn-lookup-result" role="status">
          <HostList hosts={result.lookup.hosts} />
          <div className="faint conn-help">
            {result.lookup.replicaSet ? `Replica set ${result.lookup.replicaSet}. ` : ''}The SRV address follows changes of the cluster on its own; a written-out list does not.
          </div>
          <div className="row">
            <button className="btn small" onClick={() => copy(buildUri(toStandard(c, result.lookup)))}>
              <Icon name="copy" size={12} /> Copy as standard address
            </button>
            <button className="btn small" onClick={() => onUse(toStandard(c, result.lookup))}>
              Use these servers
            </button>
          </div>
        </div>
      )}
      {result?.kind === 'members' && (
        <div className="conn-lookup-result" role="status">
          {result.found.kind === 'standalone' && <div>{result.found.asked} stands alone: it is not a member of a replica set.</div>}
          {result.found.kind === 'mongos' && <div>{result.found.asked} is a router (mongos) of a sharded cluster. Enter further routers by hand if there are any.</div>}
          {result.found.kind === 'replicaSet' && (
            <>
              <div>
                Replica set <b>{result.found.replicaSet}</b>
              </div>
              <HostList hosts={result.found.members.map((m) => ({ ...m, note: ROLES[m.role] }))} />
              <div className="row">
                <button className="btn small" onClick={() => onUse(withMembers(c, result.found))}>
                  Use these members
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {result?.kind === 'match' && (
        <div className="conn-lookup-result" role="status">
          {result.match && !result.match.missing.length && !result.match.extra.length && (
            <div>
              <span className="mono">{result.match.srvHost}</span> leads to exactly these servers.
            </div>
          )}
          {result.match && (result.match.missing.length > 0 || result.match.extra.length > 0) && (
            <>
              <div>
                <span className="mono">{result.match.srvHost}</span> does not match the servers entered here.
              </div>
              <HostList hosts={[...result.match.missing.map((h) => ({ ...h, note: 'only entered here' })), ...result.match.extra.map((h) => ({ ...h, note: 'only behind the SRV address' }))]} />
            </>
          )}
          {!result.match && <div>The server names do not give an SRV address away. If you know it, enter it to compare:</div>}
          <div className="row">
            <input className="input grow mono" aria-label="SRV address to compare" value={name} placeholder="cluster0.abcde.mongodb.net" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && name.trim() && void findSrv(name)} />
            <button className="btn small" disabled={busy || !name.trim()} onClick={() => void findSrv(name)}>
              Compare
            </button>
            {result.match && !result.match.missing.length && (
              <button className="btn small" onClick={() => onUse(toSrv(c, result.match!.srvHost))}>
                Use the SRV address
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
