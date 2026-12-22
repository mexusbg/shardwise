import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { parseUri } from '@shared/connection'
import { withMark } from '@shared/marks'
import { ConnectionManager } from '../src/main/mongo/manager'
import { QueryRuns } from '../src/main/mongo/runs'
import { Objects } from '../src/main/objects/service'

const MARK = { configId: 'a', db: 'shop', coll: 'orders', color: '#d1242f', note: ' Do not touch ' }

describe('colours and notes', () => {
  it('replaces, clears and refuses unknown colours', () => {
    const one = withMark([], MARK)
    expect(one).toEqual([{ ...MARK, note: 'Do not touch' }])
    expect(withMark(one, { configId: 'a', db: 'shop', color: '#1f6feb' })).toHaveLength(2)
    expect(withMark(one, { ...MARK, color: undefined, note: '  ' })).toEqual([])
    expect(withMark([], { configId: 'a', db: 'x', color: 'url(evil)' })).toEqual([])
  })
})

describe('service', () => {
  let dir: string
  let set: MongoMemoryReplSet
  let mgr: ConnectionManager
  let objects: Objects
  let runs: QueryRuns
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'marks-'))
    set = await MongoMemoryReplSet.create({ replSet: { count: 2 } })
    mgr = new ConnectionManager()
    objects = new Objects(mgr, dir)
    runs = new QueryRuns((id) => mgr.unguarded(id))
  }, 120_000)
  afterAll(async () => {
    await mgr?.closeAll()
    await set?.stop()
    await rm(dir, { recursive: true, force: true })
  })

  it('keeps marks in a file, follows a rename and forgets a deleted connection', async () => {
    const h = objects.handlers(runs)
    await h.setMark(MARK)
    await h.setMark({ configId: 'b', db: 'shop', note: 'other' })
    expect(await h.renameMark({ configId: 'a', db: 'shop', coll: 'orders' }, 'orders2')).toContainEqual({ ...MARK, coll: 'orders2', note: 'Do not touch' })
    expect(JSON.parse(await readFile(join(dir, 'marks.json'), 'utf8')).marks).toHaveLength(2)
    await objects.forgetConnection('a')
    expect(await new Objects(mgr, dir).handlers(runs).marks()).toEqual([{ configId: 'b', db: 'shop', note: 'other' }])
  })

  it('opens one member, with the settings of the connection', async () => {
    const h = objects.handlers(runs)
    const { connId } = await mgr.connect({ ...parseUri(set.getUri()), id: 'saved', name: 'Prod', readOnly: true })
    const members = await h.replicaMembers(connId)
    expect(members).toHaveLength(2)
    const seen = new Set<string>()
    for (const m of members) {
      const one = await h.connectMember(connId, m)
      expect(mgr.config(one.connId)).toMatchObject({ id: 'saved', name: `Prod · ${m}`, directConnection: true })
      seen.add(String((await mgr.get(one.connId).db('admin').command({ hello: 1 })).me))
      expect(await mgr.get(one.connId).db('shop').collection('x').countDocuments()).toBe(0)
      await expect(mgr.get(one.connId).db('shop').collection('x').insertOne({})).rejects.toThrow(/read-only/)
    }
    // Tasks and other callers that look for the saved connection never get a single member.
    expect(mgr.liveConnections()).toEqual([{ connId, configId: 'saved' }])
    mgr.applySaved({ ...mgr.config(connId), name: 'New name' })
    const one = await h.connectMember(connId, members[0])
    expect(mgr.config(one.connId)).toMatchObject({ name: `New name · ${members[0]}`, directConnection: true })
    expect([...seen].sort()).toEqual([...members].sort())
    // Asking every member how its indexes are used only reads, too.
    await mgr.unguarded(connId).db('shop').collection('x').insertOne({ a: 1 }, { writeConcern: { w: 2 } })
    expect((await h.indexUsage(connId, 'shop', 'x')).members).toHaveLength(2)
    await expect(h.connectMember(connId, 'elsewhere.example:27017')).rejects.toThrow(/not a member/)
  }, 60_000)
})
