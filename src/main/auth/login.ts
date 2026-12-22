import { readFile } from 'fs/promises'
import type { AuthMechanismProperties, MongoClientOptions } from 'mongodb'
import { buildUri, effectiveAuth, mechanismProperties, OIDC_TRUSTED_HOSTS } from '@shared/connection'
import type { ConnectionConfig } from '@shared/connection'
import type { OidcAnswer, OidcRequest } from './oidc'

/**
 * A login that needs a function in the driver options. Functions cannot be sent to a worker thread, so this
 * description travels instead and each thread builds the function from it.
 */
export type LoginHelper =
  | { kind: 'browser'; properties: Record<string, string>; allowedHosts: string[] }
  | { kind: 'tokenFile'; file: string }
  | { kind: 'awsProfile'; profile: string }
  | { kind: 'awsKeys'; accessKeyId: string; secretAccessKey: string; sessionToken?: string }

/**
 * The connection string for the driver, with the password. AWS keys are left out: the driver takes them from a
 * credential provider only and refuses them in the string (see `awsKeys`).
 */
export function driverUri(cfg: ConnectionConfig): string {
  if (effectiveAuth(cfg).mechanism !== 'MONGODB-AWS') return buildUri(cfg, true)
  if (cfg.mode !== 'uri') return buildUri({ ...cfg, auth: { mechanism: 'MONGODB-AWS' } }, true)
  const bare = (cfg.uri ?? '').trim().replace(/^(mongodb(?:\+srv)?:\/\/)[^@/]*@/, '$1')
  const i = bare.indexOf('?')
  if (i < 0) return bare
  const kept = bare
    .slice(i + 1)
    .split('&')
    .filter((p) => !/^authMechanismProperties=/i.test(p))
  return `${bare.slice(0, i)}${kept.length ? `?${kept.join('&')}` : ''}`
}

export function loginHelper(cfg: ConnectionConfig): LoginHelper | undefined {
  const a = effectiveAuth(cfg)
  if (a.mechanism === 'MONGODB-AWS' && a.awsProfile) return { kind: 'awsProfile', profile: a.awsProfile }
  if (a.mechanism === 'MONGODB-AWS' && a.username) {
    return { kind: 'awsKeys', accessKeyId: a.username, secretAccessKey: a.password ?? '', ...(a.awsSessionToken ? { sessionToken: a.awsSessionToken } : {}) }
  }
  if (a.mechanism !== 'MONGODB-OIDC') return undefined
  const flow = a.oidc?.flow ?? 'browser'
  if (flow === 'tokenFile') return { kind: 'tokenFile', file: a.oidc?.tokenFile?.trim() ?? '' }
  if (flow !== 'browser') return undefined
  const extra = (a.oidc?.allowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean)
  return { kind: 'browser', properties: mechanismProperties(a), allowedHosts: [...OIDC_TRUSTED_HOSTS, ...extra] }
}

/** The token in a file, read for every login: the file is replaced when the token is renewed. */
export async function readTokenFile(file: string): Promise<OidcAnswer> {
  if (!file) throw new Error('Choose the file that holds the token (connection settings → Authentication).')
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (e) {
    throw new Error(`The token file cannot be read: ${(e as Error).message}`)
  }
  const accessToken = text.trim()
  if (!accessToken) throw new Error(`The token file ${file} is empty.`)
  return { accessToken }
}

export type TokenCallback = (req: OidcRequest, signal?: AbortSignal) => Promise<OidcAnswer>

/** Driver options with the login's function in place. `token` answers browser sign-ins. */
export function withLogin(options: MongoClientOptions, login: LoginHelper | undefined, token?: TokenCallback): MongoClientOptions {
  if (!login) return options
  const properties: AuthMechanismProperties = { ...options.authMechanismProperties }
  if (login.kind === 'awsProfile') {
    let provider: (() => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string }>) | undefined
    properties.AWS_CREDENTIAL_PROVIDER = async () => {
      const aws = await import('@aws-sdk/credential-providers')
      provider ??= aws.fromNodeProviderChain({ profile: login.profile })
      return provider()
    }
  } else if (login.kind === 'awsKeys') {
    const { kind: _, ...keys } = login
    properties.AWS_CREDENTIAL_PROVIDER = async () => keys
  } else if (login.kind === 'tokenFile') {
    properties.OIDC_CALLBACK = () => readTokenFile(login.file)
  } else {
    if (!token) throw new Error('This connection signs in with the browser, which is not possible here.')
    Object.assign(properties, login.properties)
    properties.ALLOWED_HOSTS = login.allowedHosts
    properties.OIDC_HUMAN_CALLBACK = ({ idpInfo, username, refreshToken, timeoutContext }) => token({ idpInfo, username, refreshToken }, timeoutContext)
  }
  return { ...options, authMechanismProperties: properties }
}

/** The driver's message for a host outside the trusted list, in words that say what to do. */
export function explainLoginError(e: unknown): Error {
  const err = e instanceof Error ? e : new Error(String(e))
  const m = /^Host '([^']+)' is not valid for OIDC authentication/.exec(err.message)
  if (!m) return err
  return new Error(`${m[1]} is not on the list of servers this sign-in may send its token to. If you trust it, add it in the connection settings under Authentication → Trusted servers.`, { cause: err })
}

