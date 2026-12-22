import type { ConnectionConfig } from './connection'

export interface HostPort {
  host: string
  port: number
}

/** `db1.example.com:27018`, `[::1]:27017` or a bare host name. */
export function parseHostPort(text: string): HostPort {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(text.trim())
  return m ? { host: m[1], port: Number(m[2] ?? 27017) } : { host: text.trim(), port: 27017 }
}

export const hostKey = (h: HostPort): string => `${h.host.toLowerCase().replace(/\.$/, '')}:${h.port || 27017}`

/** What DNS holds for an SRV address. */
export interface SrvLookup {
  srvHost: string
  hosts: HostPort[]
  /** Options from the TXT record. */
  replicaSet?: string
  authSource?: string
  loadBalanced?: boolean
}

/** The same connection with the servers written out. SRV addresses use TLS unless the connection says otherwise. */
export function toStandard(c: ConnectionConfig, l: SrvLookup): ConnectionConfig {
  const auth = c.auth.mechanism !== 'none' && !c.auth.authSource && l.authSource ? { ...c.auth, authSource: l.authSource } : c.auth
  return {
    ...c,
    mode: 'replicaSet',
    hosts: l.hosts,
    replicaSet: l.replicaSet ?? c.replicaSet,
    auth,
    options: l.loadBalanced ? { ...c.options, loadBalanced: true } : c.options
  }
}

/** The same connection by its SRV address. */
export const toSrv = (c: ConnectionConfig, srvHost: string): ConnectionConfig => ({ ...c, mode: 'srv', srvHost, directConnection: undefined })

/**
 * SRV names a list of servers may belong to. Only the `name-shard-00-00.domain` naming of hosted clusters gives the
 * name away; everything else has to be typed.
 */
export function srvCandidates(hosts: HostPort[]): string[] {
  const names = hosts.map((h) => /^(.+)-shard-\d+-\d+\.(.+)$/i.exec(h.host.toLowerCase()))
  const first = names[0]
  return first && names.every((m) => m && m[1] === first[1] && m[2] === first[2]) ? [`${first[1]}.${first[2]}`] : []
}

/** An SRV address compared with the servers of the form. */
export interface SrvMatch {
  srvHost: string
  /** Servers of the form the address does not lead to, and the other way round. */
  missing: HostPort[]
  extra: HostPort[]
}

export function compareSrv(hosts: HostPort[], l: SrvLookup): SrvMatch {
  const mine = new Set(hosts.map(hostKey))
  const theirs = new Set(l.hosts.map(hostKey))
  return { srvHost: l.srvHost, missing: hosts.filter((h) => !theirs.has(hostKey(h))), extra: l.hosts.filter((h) => !mine.has(hostKey(h))) }
}

export type MemberRole = 'primary' | 'secondary' | 'passive' | 'arbiter'

export interface FoundMembers {
  /** The server that was asked. */
  asked: string
  kind: 'replicaSet' | 'mongos' | 'standalone'
  replicaSet?: string
  members: (HostPort & { role: MemberRole })[]
}

/** Reads a server's `hello` answer. Hidden members are not listed there, and clients must not use them anyway. */
export function membersOf(hello: Record<string, unknown>, asked: string): FoundMembers {
  if (hello.msg === 'isdbgrid') return { asked, kind: 'mongos', members: [] }
  if (typeof hello.setName !== 'string') return { asked, kind: 'standalone', members: [] }
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : [])
  const primary = typeof hello.primary === 'string' ? hello.primary : ''
  const as = (role: MemberRole) => (h: string) => ({ ...parseHostPort(h), role: h === primary ? ('primary' as const) : role })
  return { asked, kind: 'replicaSet', replicaSet: hello.setName, members: [...list(hello.hosts).map(as('secondary')), ...list(hello.passives).map(as('passive')), ...list(hello.arbiters).map(as('arbiter'))] }
}

/** The connection with the found members filled in. Arbiters hold no data, so they are left out. */
export const withMembers = (c: ConnectionConfig, f: FoundMembers): ConnectionConfig => ({
  ...c,
  mode: 'replicaSet',
  hosts: f.members.filter((m) => m.role !== 'arbiter').map(({ host, port }) => ({ host, port })),
  replicaSet: f.replicaSet,
  directConnection: undefined
})

/** Renderer-callable helpers of the connection editor. */
export interface ConnectionHelpersApi {
  /** DNS records of the connection's SRV address. */
  srvLookup(srvHost: string): SrvLookup
  /** SRV address of the servers in the form: the given one, or the ones their names suggest. */
  srvFind(hosts: HostPort[], srvHost?: string): SrvMatch | null
  /** Asks the first server of the form which replica set it belongs to (no login needed). */
  findMembers(c: ConnectionConfig): FoundMembers
}
