import type { ReactElement } from 'react'
import { AUTH_LABELS, AUTH_WITH_PASSWORD, effectiveAuth, EXTERNAL_AUTH, hostAllowed, OIDC_FLOW_LABELS, OIDC_REDIRECT_DEFAULT, OIDC_TRUSTED_HOSTS } from '@shared/connection'
import type { AuthConfig, AuthMechanism, ConnectionConfig, KerberosHostName, OidcConfig, OidcFlow } from '@shared/connection'
import { Field, FilePicker } from './fields'

const ASKED = 'Asked for every time you connect; never saved.'

const FLOW_HELP: Record<OidcFlow, string> = {
  browser: 'Shardwise opens your browser to sign in. The token stays in memory and is gone when the connection closes. Scheduled tasks and MCP clients can use this connection only while it is open.',
  azure: 'For programs running in Azure with a managed identity. It does not work on an ordinary computer.',
  gcp: 'For programs running in Google Cloud with a service account. It does not work on an ordinary computer.',
  k8s: 'For programs running in a Kubernetes pod with a service account token. It does not work on an ordinary computer.',
  tokenFile: 'The file holds the access token and nothing else. It is read again for every login, so another program can renew it.'
}

/** Database users log in on `admin` again after a mechanism that needs `$external`. */
function withMechanism(a: AuthConfig, mechanism: AuthMechanism): Partial<AuthConfig> {
  const source = EXTERNAL_AUTH.includes(mechanism) ? '$external' : a.authSource === '$external' ? 'admin' : a.authSource
  return { mechanism, authSource: source, ...(mechanism === 'MONGODB-OIDC' && !a.oidc ? { oidc: { flow: 'browser' as const } } : {}) }
}

/** Server names the browser sign-in would refuse to send its token to. */
function untrusted(c: ConnectionConfig, allowed: string[] | undefined): string[] {
  const hosts = c.mode === 'srv' ? [c.srvHost ?? ''] : c.mode === 'standalone' ? c.hosts.slice(0, 1).map((h) => h.host) : c.mode === 'uri' ? [] : c.hosts.map((h) => h.host)
  return hosts.filter((h) => h && !hostAllowed(h, [...OIDC_TRUSTED_HOSTS, ...(allowed ?? [])]))
}

function OidcFields({ c, a, patch }: { c: ConnectionConfig; a: AuthConfig; patch: (p: Partial<OidcConfig>) => void }): ReactElement {
  const o = a.oidc ?? {}
  const flow = o.flow ?? 'browser'
  const raw = c.mode === 'uri'
  const outside = flow === 'browser' ? untrusted(c, o.allowedHosts) : []
  return (
    <>
      <Field label="Sign in with">
        <select className="select grow" value={flow} onChange={(e) => patch({ flow: e.target.value as OidcFlow })}>
          {(Object.keys(OIDC_FLOW_LABELS) as OidcFlow[])
            .filter((f) => !raw || f === flow || f === 'browser' || f === 'tokenFile')
            .map((f) => (
              <option key={f} value={f}>
                {OIDC_FLOW_LABELS[f]}
              </option>
            ))}
        </select>
      </Field>
      {(flow === 'azure' || flow === 'gcp') && !raw && (
        <Field label="Audience">
          <input className="input grow mono" value={o.tokenResource ?? ''} placeholder="The application the token is for (TOKEN_RESOURCE)" onChange={(e) => patch({ tokenResource: e.target.value || undefined })} />
        </Field>
      )}
      {flow === 'tokenFile' && (
        <Field label="Token file">
          <FilePicker value={o.tokenFile} onChange={(v) => patch({ tokenFile: v || undefined })} />
        </Field>
      )}
      {flow === 'browser' && (
        <>
          <Field label="Redirect address">
            <input className="input grow mono" value={o.redirectUri ?? ''} placeholder={OIDC_REDIRECT_DEFAULT} onChange={(e) => patch({ redirectUri: e.target.value.trim() || undefined })} />
          </Field>
          <Field label="Trusted servers" top>
            <div className="col grow">
              <input
                className="input mono"
                value={(o.allowedHosts ?? []).join(', ')}
                placeholder="*.example.com, db.example.org"
                onChange={(e) => {
                  const list = e.target.value.split(',').map((s) => s.trimStart())
                  patch({ allowedHosts: list.some(Boolean) ? list : undefined })
                }}
              />
              <span className="faint conn-help">Servers that may receive your sign-in token, besides MongoDB Atlas and this computer. Add only servers you trust.</span>
              {outside.length > 0 && <span className="conn-warn">{outside.join(', ')} is not trusted yet, so signing in will be refused.</span>}
            </div>
          </Field>
          <Field label="">
            <label className="check" title="For identity providers whose access tokens MongoDB cannot check">
              <input type="checkbox" checked={!!o.useIdToken} onChange={(e) => patch({ useIdToken: e.target.checked || undefined })} />
              Send the ID token instead of the access token
            </label>
          </Field>
        </>
      )}
      <div className="notice">
        {FLOW_HELP[flow]}
        {flow === 'browser' && ' The identity provider must know the redirect address.'}
      </div>
    </>
  )
}

/** Authentication tab of the connection editor. */
export function AuthTab({ c, patch }: { c: ConnectionConfig; patch: (p: Partial<AuthConfig>) => void }): ReactElement {
  const raw = c.mode === 'uri'
  const a = raw ? effectiveAuth(c) : c.auth
  const m = a.mechanism
  const patchOidc = (p: Partial<OidcConfig>): void => patch({ mechanism: m, oidc: { ...a.oidc, ...p } })

  if (raw) {
    return (
      <>
        <div className="notice">The login comes from the connection string on the Server tab: {AUTH_LABELS[m] ?? m}.</div>
        {m === 'MONGODB-OIDC' && <OidcFields c={c} a={a} patch={patchOidc} />}
      </>
    )
  }

  const needsPassword = AUTH_WITH_PASSWORD.includes(m)
  const oidcUser = m === 'MONGODB-OIDC' && ['browser', 'azure'].includes(a.oidc?.flow ?? 'browser')
  const awsKeys = m === 'MONGODB-AWS' && !a.awsProfile
  const showUser = m !== 'none' && (m === 'MONGODB-AWS' ? awsKeys : m === 'MONGODB-OIDC' ? oidcUser : true)
  const userLabel = m === 'MONGODB-AWS' ? 'Access key ID' : m === 'GSSAPI' ? 'Principal' : m === 'MONGODB-OIDC' && a.oidc?.flow === 'azure' ? 'Client ID' : 'Username'

  return (
    <>
      <Field label="Mechanism">
        <select className="select grow" value={m} onChange={(e) => patch(withMechanism(a, e.target.value as AuthMechanism))}>
          {(Object.keys(AUTH_LABELS) as AuthMechanism[]).map((x) => (
            <option key={x} value={x}>
              {AUTH_LABELS[x]}
            </option>
          ))}
        </select>
      </Field>
      {m === 'MONGODB-AWS' && (
        <Field label="AWS profile">
          <input className="input grow" value={a.awsProfile ?? ''} placeholder="optional, from your AWS config files (SSO, assumed role…)" onChange={(e) => patch({ awsProfile: e.target.value || undefined })} />
        </Field>
      )}
      {showUser && (
        <Field label={userLabel}>
          <input
            className="input grow"
            value={a.username ?? ''}
            placeholder={['MONGODB-X509', 'MONGODB-AWS', 'MONGODB-OIDC'].includes(m) ? 'optional' : m === 'GSSAPI' ? 'user@REALM' : ''}
            onChange={(e) => patch({ username: e.target.value || undefined })}
          />
        </Field>
      )}
      {awsKeys && (
        <Field label="Secret access key">
          <input className="input grow" type="password" value={a.password ?? ''} onChange={(e) => patch({ password: e.target.value || undefined })} />
        </Field>
      )}
      {needsPassword && (
        <Field label="Password">
          {a.askPassword ? (
            <span className="faint grow">{ASKED}</span>
          ) : (
            <input
              className="input grow"
              type="password"
              value={a.password ?? ''}
              placeholder={m === 'GSSAPI' ? 'optional when you already have a ticket' : ''}
              onChange={(e) => patch({ password: e.target.value || undefined })}
            />
          )}
        </Field>
      )}
      {needsPassword && (
        <Field label="">
          <label className="check" title="The password is not stored; Shardwise asks for it on every connect, including when a session is restored">
            <input type="checkbox" checked={!!a.askPassword} onChange={(e) => patch(e.target.checked ? { askPassword: true, password: undefined } : { askPassword: undefined })} />
            Ask for the password each time I connect
          </label>
        </Field>
      )}
      {awsKeys && (
        <Field label="Session token">
          <input className="input grow" type="password" value={a.awsSessionToken ?? ''} placeholder="optional" onChange={(e) => patch({ awsSessionToken: e.target.value || undefined })} />
        </Field>
      )}
      {m === 'GSSAPI' && (
        <>
          <Field label="Service name">
            <input className="input grow" value={a.gssapiServiceName ?? ''} placeholder="mongodb" onChange={(e) => patch({ gssapiServiceName: e.target.value || undefined })} />
          </Field>
          <Field label="Service realm">
            <input className="input grow" value={a.gssapiServiceRealm ?? ''} placeholder="only when it differs from yours" onChange={(e) => patch({ gssapiServiceRealm: e.target.value || undefined })} />
          </Field>
          <Field label="Service host">
            <input className="input grow mono" value={a.gssapiServiceHost ?? ''} placeholder="only when it differs from the server address" onChange={(e) => patch({ gssapiServiceHost: e.target.value || undefined })} />
          </Field>
          <Field label="Server name">
            <select className="select grow" value={a.gssapiHostName ?? 'none'} onChange={(e) => patch({ gssapiHostName: e.target.value === 'none' ? undefined : (e.target.value as KerberosHostName) })}>
              <option value="none">Use as entered</option>
              <option value="forward">Look up its full name in DNS</option>
              <option value="forwardAndReverse">Look up its address, then the name of that address</option>
            </select>
          </Field>
        </>
      )}
      {m === 'MONGODB-OIDC' && <OidcFields c={c} a={a} patch={patchOidc} />}
      {m !== 'none' && !EXTERNAL_AUTH.includes(m) && (
        <Field label="Authentication DB">
          <input className="input grow" value={a.authSource ?? ''} placeholder="admin" onChange={(e) => patch({ authSource: e.target.value || undefined })} />
        </Field>
      )}
      {m === 'MONGODB-X509' && (
        <div className="notice">
          {c.tls.enabled && c.tls.certKeyFile ? 'The client certificate from the SSL / TLS tab is the login.' : 'X.509 needs a client certificate: turn on SSL / TLS on its tab and choose the certificate and key file.'}
        </div>
      )}
      {m === 'MONGODB-AWS' && (
        <div className="notice">{a.awsProfile ? 'If the profile uses SSO, sign in with the AWS command line first (aws sso login).' : 'Leave everything empty to use the credentials of this computer: environment variables, the default AWS profile or the instance role.'}</div>
      )}
      {m === 'PLAIN' && !c.tls.enabled && <div className="notice">LDAP sends your password readable to the server. Turn on SSL / TLS so that nobody on the network can see it.</div>}
    </>
  )
}
