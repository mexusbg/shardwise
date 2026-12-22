import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { actionsOn, copiedRoles, mergePrivileges, roleHolders } from '@shared/roleGraph'
import * as users from '../src/main/mongo/users'
import { readOnlyClient } from '../src/main/mongo/readOnly'

const ref = (role: string, db = 'shop'): { role: string; db: string } => ({ role, db })

describe('who has a role', () => {
  it('finds the shortest way and survives circles', () => {
    const roles = [
      { ...ref('a'), roles: [ref('b')] },
      { ...ref('b'), roles: [ref('goal'), ref('a')] },
      { ...ref('c'), roles: [ref('c')] }
    ]
    const r = roleHolders(ref('goal'), [
      { user: 'long', db: 'x', roles: [ref('a')] },
      { user: 'both', db: 'x', roles: [ref('goal'), ref('b')] },
      { user: 'no', db: 'x', roles: [ref('c'), ref('goal', 'other')] }
    ], roles)
    expect(r.users).toEqual([
      { user: 'both', db: 'x', direct: true, via: [ref('b')] },
      { user: 'long', db: 'x', direct: false, via: [ref('a'), ref('b')] }
    ])
    expect(r.roles).toEqual([{ ...ref('a'), direct: false }, { ...ref('b'), direct: true }])
  })
})

describe('rights', () => {
  const list = [
    { resource: { db: 'shop', collection: '' }, actions: ['find', 'insert'] },
    { resource: { collection: '', db: 'shop' }, actions: ['remove', 'find'] },
    { resource: { db: 'shop', collection: 'secret' }, actions: ['dropCollection'] },
    { resource: { db: '', collection: '' }, actions: ['listIndexes'] },
    { resource: { cluster: true }, actions: ['serverStatus'] }
  ]
  it('merges and orders resources', () => {
    expect(mergePrivileges(list).map((p) => p.actions)).toEqual([['serverStatus'], ['listIndexes'], ['find', 'insert', 'remove'], ['dropCollection']])
  })
  it('answers for one collection', () => {
    expect(actionsOn(list, 'shop', 'orders')).toEqual(['find', 'insert', 'listIndexes', 'remove'])
    expect(actionsOn(list, 'shop', 'secret')).toContain('dropCollection')
    expect(actionsOn(list, 'shop', 'system.views')).toEqual([])
    expect(actionsOn(list, 'config', 'x')).toEqual([])
    expect(actionsOn([{ resource: { anyResource: true }, actions: ['anyAction'] }], 'local', 'system.x')).toEqual(['anyAction'])
  })
  it('adds or replaces roles', () => {
    const [a, b, c] = [ref('a'), ref('b'), ref('c')]
    expect(copiedRoles([a, b], [b, c], 'add')).toEqual({ result: [b, c, a], added: [a], removed: [] })
    expect(copiedRoles([a, b], [b, c], 'replace')).toEqual({ result: [b, a], added: [a], removed: [c] })
  })
})

describe('on a server', () => {
  let mongod: MongoMemoryServer
  let root: MongoClient
  let shopAdmin: MongoClient
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create({ auth: { enable: true, customRootName: 'root', customRootPwd: 'test-only' } })
    root = await MongoClient.connect(mongod.getUri(), { auth: { username: 'root', password: 'test-only' } })
    await root.db('shop').collection('orders').insertOne({ a: 1 })
    await users.createRole(root, 'shop', 'orderReader', [{ resource: { db: 'shop', collection: 'orders' }, actions: ['find'] }], [])
    await users.createRole(root, 'shop', 'clerk', [{ resource: { db: 'shop', collection: 'orders' }, actions: ['insert'] }], [ref('orderReader')])
    await users.createRole(root, 'admin', 'boss', [], [ref('clerk')])
    await users.createUser(root, 'shop', 'ann', 'test-only', [ref('orderReader')])
    await users.createUser(root, 'admin', 'bea', 'test-only', [ref('boss', 'admin')])
    await users.createUser(root, 'shop', 'cid', 'test-only', [ref('read')])
    await users.createUser(root, 'shop', 'dot', 'test-only', [ref('userAdmin')])
    shopAdmin = await MongoClient.connect(mongod.getUri(), { auth: { username: 'dot', password: 'test-only' }, authSource: 'shop' })
  }, 120_000)
  afterAll(async () => {
    await shopAdmin?.close()
    await root?.close()
    await mongod?.stop()
  })

  it('lists holders across databases', async () => {
    const r = await users.whoHasRole(root, ref('orderReader'))
    expect(r).toEqual({
      users: [{ user: 'ann', db: 'shop', direct: true, via: [] }, { user: 'bea', db: 'admin', direct: false, via: [ref('boss', 'admin'), ref('clerk')] }],
      roles: expect.arrayContaining([{ ...ref('clerk'), direct: true }, { ...ref('boss', 'admin'), direct: false }]),
      missing: []
    })
    // Built-in roles contain others too.
    expect((await users.whoHasRole(root, ref('read'))).users.map((u) => u.user)).toContain('cid')
  })
  it('says what a user with fewer rights cannot see', async () => {
    const r = await users.whoHasRole(shopAdmin, ref('orderReader'))
    expect(r.users.map((u) => u.user)).toEqual(['ann'])
    expect(r.missing.join(' ')).toMatch(/Only users of shop.*admin/)
  })
  it('resolves rights through roles', async () => {
    const r = await users.userRights(root, 'admin', 'bea')
    expect(r.inheritedRoles).toEqual(expect.arrayContaining([ref('orderReader'), ref('clerk')]))
    expect(actionsOn(r.privileges, 'shop', 'orders')).toEqual(['find', 'insert'])
    await expect(users.userRights(root, 'shop', 'nobody')).rejects.toThrow(/not found/)
  })
  it('copies roles', async () => {
    const [ann, cid] = [{ user: 'ann', db: 'shop' }, { user: 'cid', db: 'shop' }]
    await expect(users.copyRoles(readOnlyClient(root, () => 'prod'), ann, cid, 'add')).rejects.toThrow(/read-only/)
    await expect(users.copyRoles(readOnlyClient(root, () => 'prod'), ann, cid, 'replace')).rejects.toThrow(/read-only/)
    await users.copyRoles(root, ann, cid, 'add')
    const rolesOf = async (): Promise<string[]> => (await users.listUsers(root, 'shop')).find((u) => u.user === 'cid')!.roles.map((r) => r.role).sort()
    expect(await rolesOf()).toEqual(['orderReader', 'read'])
    expect(await users.copyRoles(root, ann, cid, 'replace')).toEqual([ref('orderReader')])
    expect(await rolesOf()).toEqual(['orderReader'])
  })
})
