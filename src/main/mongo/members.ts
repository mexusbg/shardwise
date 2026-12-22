import type { Document, MongoClient } from 'mongodb'
import type { ConnectionConfig } from '@shared/connection'
import { parseUri } from '@shared/connection'
import { openClient } from './manager'
import type { OpenOptions } from './manager'

/** `host:port` as MongoDB writes it, also for IPv6 (`[::1]:27017`). */
export function parseHostPort(text: string): { host: string; port: number } {
  const m = /^(?:\[([^\]]*)\]|([^:]*))(?::(\d+))?$/.exec(text)
  return { host: m?.[1] ?? m?.[2] ?? text, port: Number(m?.[3]) || 27017 }
}

/** URI options that are about finding the other servers. */
const GROUP_OPTIONS = /^(replicaSet|directConnection|loadBalanced|srvMaxHosts|srvServiceName|readPreference|readPreferenceTags|maxStalenessSeconds)$/i

/** The same connection to one server only: its user, TLS, SSH and proxy settings stay, its host list does not. */
export function memberConfig(cfg: ConnectionConfig, member: string): ConnectionConfig {
  const base = cfg.mode === 'uri' ? parseUri(cfg.uri ?? '', cfg) : cfg
  const extra = new URLSearchParams((base.options.extra ?? '').replace(/^[?&]/, ''))
  for (const k of new Set(extra.keys())) if (GROUP_OPTIONS.test(k)) extra.delete(k)
  // The DNS entry of an SRV address names the database to log in to; a plain address would use the default database.
  const auth = base.mode === 'srv' && !base.auth.authSource && ['DEFAULT', 'SCRAM-SHA-1', 'SCRAM-SHA-256'].includes(base.auth.mechanism) ? { ...base.auth, authSource: 'admin' } : base.auth
  return {
    ...base,
    mode: 'standalone',
    uri: undefined,
    srvHost: undefined,
    replicaSet: undefined,
    hosts: [parseHostPort(member)],
    directConnection: true,
    auth,
    // A secondary answers reads only when asked for it.
    options: { ...base.options, extra: extra.toString() || undefined, readPreference: 'primaryPreferred', readPreferenceTags: undefined }
  }
}

/** Members of the replica set that hold data (no arbiters), from `hello`; empty when it is not a replica set. */
export function dataMembers(hello: Document): string[] {
  return hello.setName ? [...((hello.hosts as string[] | undefined) ?? []), ...((hello.passives as string[] | undefined) ?? [])] : []
}

/** `hello`, or its older name on servers before 5.0. */
export const hello = (client: MongoClient): Promise<Document> => {
  const admin = client.db('admin')
  return admin.command({ hello: 1 }).catch(() => admin.command({ isMaster: 1 }))
}

export type ReadMember = <T>(host: string, read: (client: MongoClient) => Promise<T>) => Promise<T>

/** Reads from one member over a connection of its own, which is closed afterwards. `token`: of the open connection, when it signed in with the browser. */
export function memberReader(cfg: ConnectionConfig, token?: OpenOptions['token']): ReadMember {
  return async (host, read) => {
    const one = memberConfig(cfg, host)
    const { client, tunnel } = await openClient({ ...one, options: { ...one.options, serverSelectionTimeoutMS: 4000, maxPoolSize: 2 } }, undefined, { token })
    try {
      return await read(client)
    } finally {
      await client.close().catch(() => {})
      await tunnel?.close()
    }
  }
}
