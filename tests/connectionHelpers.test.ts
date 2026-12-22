import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server'
import { buildUri, newConnectionConfig } from '@shared/connection'
import type { ConnectionConfig } from '@shared/connection'
import { membersOf, parseHostPort, srvCandidates, toSrv, toStandard, withMembers } from '@shared/connectionHelpers'
import { findMembers, srvFind, srvLookup } from '../src/main/mongo/topology'
import type { DnsLookup } from '../src/main/mongo/topology'

const cfg = (p: Partial<ConnectionConfig> = {}): ConnectionConfig => ({ ...newConnectionConfig(), ...p })
const dnsError = (code: string): Error => Object.assign(new Error(code), { code })

const zone = (srv: Record<string, [string, number][]>, txt: Record<string, string[][]> = {}): DnsLookup => ({
  srv: async (n) => {
    const r = srv[n]
    if (!r) throw dnsError('ENOTFOUND')
    return r.map(([name, port]) => ({ name, port }))
  },
  txt: async (n) => {
    if (!txt[n]) throw dnsError('ENODATA')
    return txt[n]
  }
})

const atlas = zone(
  { '_mongodb._tcp.shop.abc.example.net': [['shop-shard-00-01.abc.example.net', 27017], ['shop-shard-00-00.abc.example.net', 27017]] },
  { 'shop.abc.example.net': [['authSource=admin&repl', 'icaSet=rs-shop']] }
)

describe('SRV address and standard address', () => {
  it('writes the servers of an SRV address out, with the options of its TXT record', async () => {
    const l = await srvLookup('mongodb+srv://ann@Shop.abc.example.net./db', atlas)
    expect(l).toEqual({
      srvHost: 'shop.abc.example.net',
      hosts: [
        { host: 'shop-shard-00-00.abc.example.net', port: 27017 },
        { host: 'shop-shard-00-01.abc.example.net', port: 27017 }
      ],
      replicaSet: 'rs-shop',
      authSource: 'admin'
    })
    const c = toStandard(cfg({ mode: 'srv', srvHost: l.srvHost, tls: { enabled: true }, auth: { mechanism: 'DEFAULT', username: 'ann' } }), l)
    expect(buildUri(c)).toBe('mongodb://ann@shop-shard-00-00.abc.example.net:27017,shop-shard-00-01.abc.example.net:27017/?replicaSet=rs-shop&authSource=admin&tls=true')
    expect(buildUri(toSrv(c, l.srvHost))).toContain('mongodb+srv://ann@shop.abc.example.net/')
  })

  it('finds the SRV address of a server list, or compares one that is typed', async () => {
    const hosts = [parseHostPort('shop-shard-00-00.abc.example.net:27017'), parseHostPort('shop-shard-00-01.abc.example.net')]
    expect(srvCandidates(hosts)).toEqual(['shop.abc.example.net'])
    expect(await srvFind(hosts, undefined, atlas)).toEqual({ srvHost: 'shop.abc.example.net', missing: [], extra: [] })
    expect((await srvFind(hosts.slice(0, 1), 'shop.abc.example.net', atlas))!.extra).toEqual([hosts[1]])
    expect(await srvFind([parseHostPort('db1.example.com')], undefined, atlas)).toBeNull()
    expect(await srvFind(hosts, undefined, zone({}))).toBeNull()
  })

  it('explains what is wrong with an address', async () => {
    await expect(srvLookup('nope.example.com', zone({}))).rejects.toThrow('No servers found for nope.example.com: there is no such name.')
    await expect(srvLookup('', atlas)).rejects.toThrow(/Enter the SRV address/)
    await expect(srvLookup('a.example.com:27017', atlas)).rejects.toThrow(/without a port/)
    await expect(srvLookup('a.example.com', zone({ '_mongodb._tcp.a.example.com': [['db.evil.org', 1]] }))).rejects.toThrow(/outside its own domain/)
    // example.com.evil.org must not pass as "example.com".
    await expect(srvLookup('a.example.com', zone({ '_mongodb._tcp.a.example.com': [['dbexample.com', 1]] }))).rejects.toThrow(/outside its own domain/)
    const slow: DnsLookup = { srv: async () => [{ name: 'x.example.com', port: 1 }], txt: async () => { throw dnsError('ETIMEOUT') } }
    await expect(srvLookup('a.example.com', slow)).rejects.toThrow(/TXT record.*did not answer/)
  })
})

describe('members of a replica set', () => {
  it('reads roles from hello and leaves arbiters out of the form', () => {
    const f = membersOf({ setName: 'rs0', hosts: ['a:1', 'b:2'], passives: ['c:3'], arbiters: ['d:4'], primary: 'b:2' }, 'a:1')
    expect(f.members.map((m) => `${m.host}:${m.port} ${m.role}`)).toEqual(['a:1 secondary', 'b:2 primary', 'c:3 passive', 'd:4 arbiter'])
    expect(withMembers(cfg({ directConnection: true }), f)).toMatchObject({ mode: 'replicaSet', replicaSet: 'rs0', directConnection: undefined, hosts: [{ host: 'a', port: 1 }, { host: 'b', port: 2 }, { host: 'c', port: 3 }] })
    expect(membersOf({ msg: 'isdbgrid' }, 'a').kind).toBe('mongos')
    expect(membersOf({}, 'a').kind).toBe('standalone')
    expect(parseHostPort('[::1]:27018')).toEqual({ host: '[::1]', port: 27018 })
  })

  describe('from a real server', () => {
    let rs: MongoMemoryReplSet
    let alone: MongoMemoryServer
    beforeAll(async () => {
      ;[rs, alone] = await Promise.all([MongoMemoryReplSet.create({ replSet: { count: 2, name: 'team' } }), MongoMemoryServer.create()])
    }, 120_000)
    afterAll(async () => {
      await Promise.all([rs?.stop(), alone?.stop()])
    })

    it('one host is enough; the login is not used', async () => {
      const one = parseHostPort(new URL(rs.servers[0].getUri()).host)
      // A wrong password must not matter: the question needs no login.
      const f = await findMembers(cfg({ hosts: [one], auth: { mechanism: 'DEFAULT', username: 'x', password: 'wrong' } }))
      expect(f).toMatchObject({ kind: 'replicaSet', replicaSet: 'team' })
      expect(f.members).toHaveLength(2)
      expect(f.members.filter((m) => m.role === 'primary')).toHaveLength(1)
    }, 30_000)

    it('says so when the server stands alone or no host is given', async () => {
      expect((await findMembers(cfg({ hosts: [parseHostPort(new URL(alone.getUri()).host)] }))).kind).toBe('standalone')
      await expect(findMembers(cfg({ hosts: [{ host: '', port: 1 }] }))).rejects.toThrow(/host name of one server/)
    }, 30_000)
  })
})
