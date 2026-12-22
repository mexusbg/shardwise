import * as dns from 'dns'
import type { ConnectionConfig } from '@shared/connection'
import { compareSrv, hostKey, membersOf, srvCandidates } from '@shared/connectionHelpers'
import type { ConnectionHelpersApi, FoundMembers, HostPort, SrvLookup, SrvMatch } from '@shared/connectionHelpers'
import { formatHostPort } from '@shared/proxy'
import { refreshDnsServers } from '../net/dns'
import { openClient, seedHosts } from './manager'

/** The two DNS queries behind an SRV address. */
export interface DnsLookup {
  srv(name: string): Promise<{ name: string; port: number }[]>
  txt(name: string): Promise<string[][]>
}

const systemDns: DnsLookup = { srv: (n) => dns.promises.resolveSrv(n), txt: (n) => dns.promises.resolveTxt(n) }

const DNS_TEXT: Record<string, string> = {
  ENOTFOUND: 'there is no such name',
  ENODATA: 'the name has no SRV record',
  ETIMEOUT: 'the DNS server did not answer',
  ECONNREFUSED: 'the DNS server refused the question',
  ESERVFAIL: 'the DNS server failed'
}

const dnsReason = (e: unknown): string => DNS_TEXT[(e as NodeJS.ErrnoException).code ?? ''] ?? (e as Error).message

/** Looks up an SRV address the way the driver does, with the same safety rule for the servers it names. */
export async function srvLookup(input: string, d: DnsLookup = systemDns): Promise<SrvLookup> {
  const srvHost = input.trim().replace(/^mongodb\+srv:\/\//i, '').replace(/^[^@/]*@/, '').replace(/[/?].*$/, '').replace(/\.$/, '').toLowerCase()
  if (!srvHost) throw new Error('Enter the SRV address first.')
  if (srvHost.includes(':') || srvHost.includes(',')) throw new Error('An SRV address is one host name without a port.')
  if (d === systemDns) refreshDnsServers()
  let records: { name: string; port: number }[]
  try {
    records = await d.srv(`_mongodb._tcp.${srvHost}`)
  } catch (e) {
    throw new Error(`No servers found for ${srvHost}: ${dnsReason(e)}.`)
  }
  if (!records.length) throw new Error(`No servers found for ${srvHost}: the name has no SRV record.`)
  const hosts = records.map((r) => ({ host: r.name.toLowerCase().replace(/\.$/, ''), port: r.port })).sort((a, b) => hostKey(a).localeCompare(hostKey(b)))
  // A record that leads to another domain could send the login anywhere: drivers refuse it, so it is refused here too.
  const parts = srvHost.split('.')
  const parent = `.${(parts.length > 2 ? parts.slice(1) : parts).join('.')}`
  const foreign = hosts.find((h) => !h.host.endsWith(parent))
  if (foreign) throw new Error(`${srvHost} leads to ${foreign.host}, which is outside its own domain. MongoDB drivers refuse such an address.`)
  let txt: string[][] = []
  try {
    txt = await d.txt(srvHost)
  } catch (e) {
    // Having no TXT record is normal; anything else would hide options the driver needs.
    if (!['ENODATA', 'ENOTFOUND'].includes((e as NodeJS.ErrnoException).code ?? '')) throw new Error(`The options (TXT record) of ${srvHost} could not be read: ${dnsReason(e)}.`)
  }
  if (txt.length > 1) throw new Error(`${srvHost} has several TXT records; MongoDB drivers accept one.`)
  const q = new URLSearchParams((txt[0] ?? []).join(''))
  return {
    srvHost,
    hosts,
    ...(q.get('replicaSet') ? { replicaSet: q.get('replicaSet')! } : {}),
    ...(q.get('authSource') ? { authSource: q.get('authSource')! } : {}),
    ...(q.get('loadBalanced') === 'true' ? { loadBalanced: true } : {})
  }
}

export async function srvFind(hosts: HostPort[], srvHost?: string, d: DnsLookup = systemDns): Promise<SrvMatch | null> {
  if (srvHost?.trim()) return compareSrv(hosts, await srvLookup(srvHost, d))
  for (const name of srvCandidates(hosts)) {
    try {
      const m = compareSrv(hosts, await srvLookup(name, d))
      if (!m.missing.length) return m
    } catch {
      // A guess that leads nowhere is no answer.
    }
  }
  return null
}

/** Asks one server for its replica set, over the connection's own TLS, SSH and proxy settings. `hello` needs no login. */
export async function findMembers(cfg: ConnectionConfig): Promise<FoundMembers> {
  const [first] = seedHosts(cfg)
  if (!first?.host || first.srv) throw new Error('Enter the host name of one server first.')
  const { client, tunnel } = await openClient({
    ...cfg,
    mode: 'standalone',
    hosts: [cfg.hosts[0]],
    replicaSet: undefined,
    directConnection: true,
    auth: { mechanism: 'none' },
    options: { ...cfg.options, loadBalanced: undefined, extra: undefined, serverSelectionTimeoutMS: Math.min(cfg.options.serverSelectionTimeoutMS || 8000, 8000) }
  })
  try {
    const hello = await client
      .db('admin')
      .command({ hello: 1 })
      .catch(() => client.db('admin').command({ isMaster: 1 }))
    return membersOf(hello, formatHostPort(first.host, first.port))
  } finally {
    await client.close().catch(() => {})
    await tunnel?.close()
  }
}

type Handlers = { [K in keyof ConnectionHelpersApi]: (...args: Parameters<ConnectionHelpersApi[K]>) => Promise<ReturnType<ConnectionHelpersApi[K]>> }

export const connectionHelpersHandlers = (): Handlers => ({
  srvLookup: (h) => srvLookup(h),
  srvFind: (hosts, h) => srvFind(hosts, h),
  findMembers: (c) => findMembers(c)
})
