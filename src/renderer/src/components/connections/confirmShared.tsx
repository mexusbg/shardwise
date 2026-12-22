import type { ReactElement } from 'react'
import type { ConnectionConfig } from '@shared/connection'
import { connectionRoute } from '@shared/sharedConnection'
import { confirmDialog } from '../Modal'

/** Where a connection leads, and what makes it risky. */
export function ConnectionRoute({ config }: { config: ConnectionConfig }): ReactElement {
  const r = connectionRoute(config)
  return (
    <>
      <ul className="conn-hosts selectable">
        {r.servers.map((s) => (
          <li key={s} className="mono">
            {s}
          </li>
        ))}
      </ul>
      {r.via.map((v) => (
        <div key={v} className="selectable">
          Through {v}
        </div>
      ))}
      {r.warnings.map((w) => (
        <div key={w} className="notice" style={{ marginTop: 8 }}>
          {w}
        </div>
      ))}
    </>
  )
}

/** Before the first connect of a connection from the shared folder: its servers, which anyone with access to the folder can set. */
export function confirmServers(c: ConnectionConfig): Promise<boolean> {
  return confirmDialog({
    title: 'First Connect',
    message: (
      <>
        <p>
          <b>{c.name}</b> came from the shared folder. Connect only if you know these servers; your sign-in is sent to them.
        </p>
        <ConnectionRoute config={c} />
      </>
    ),
    confirmLabel: 'Connect'
  })
}
