// Each test states the right behaviour, so it fails while the defect is there.
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// A disk that is full after `room` bytes, for the file of the SQL export only.
const disk = { room: Infinity }
vi.mock('fs', async (orig) => {
  const real = (await orig()) as typeof import('fs')
  const createWriteStream = ((path: string, o: object) => {
    if (!String(path).endsWith('.sql')) return real.createWriteStream(path, o as never)
    let used = 0
    const write = (fd: number, b: Buffer, off: number, len: number, pos: number | null, cb: (e: Error | null, n?: number, b?: Buffer) => void): void => {
      used += len
      if (used > disk.room) return void setImmediate(() => cb(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })))
      real.write(fd, b, off, len, pos, cb as never)
    }
    return real.createWriteStream(path, { ...(o as object), fs: { open: real.open, close: real.close, write } } as never)
  }) as typeof real.createWriteStream
  return { ...real, createWriteStream, default: { ...real, createWriteStream } }
})

import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import { parseUri } from '@shared/connection'
import { ConnectionManager } from '../src/main/mongo/manager'
import { Migrations } from '../src/main/sql/migrations'
import { JobWatcher } from '../src/main/tasks/jobWatcher'

let server: MongoMemoryServer, client: MongoClient, mgr: ConnectionManager, dir: string, m: Migrations, connId: string
const watcher = new JobWatcher()
beforeAll(async () => {
  server = await MongoMemoryServer.create()
  client = await MongoClient.connect(server.getUri())
  mgr = new ConnectionManager()
  connId = (await mgr.connect({ ...parseUri(server.getUri()), id: 'c', name: 'c' } as never)).connId
  dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-sqlfile-'))
  m = new Migrations(mgr, { encrypt: async (x: string) => x, decrypt: async (x: string) => x }, dir, watcher.feed)
  await client.db('d').collection('few').insertMany(Array.from({ length: 20 }, (_, i) => ({ _id: i as never, t: 'x'.repeat(50) })))
  await client.db('d').collection('many').insertMany(Array.from({ length: 5000 }, (_, i) => ({ _id: i as never, t: 'x'.repeat(200) })))
})
afterAll(async () => {
  await mgr?.closeAll(); await client?.close(); await server?.stop()
  await fs.rm(dir, { recursive: true, force: true })
})
const run = async (coll: string, path: string) => {
  const collections = await m.inferToSql(connId, 'd', [coll], 100)
  return m.startToSql({ connId, db: 'd', collections, target: { kind: 'file', path, dialect: 'sqlite' }, mode: 'dropCreate', batchSize: 100 } as never)
}
const within = <T,>(p: Promise<T>, ms: number): Promise<T | 'still running'> => Promise.race([p, new Promise<'still running'>((r) => setTimeout(() => r('still running'), ms))])

it('a SQL file whose last write fails is not reported as written', async () => {
  disk.room = 300
  const path = join(dir, 'few.sql')
  const p = await within(watcher.wait(await run('few', path)), 15000)
  expect(p).toMatchObject({ state: 'error', error: expect.stringContaining('ENOSPC') })
})

it('a SQL file export ends when the disk is full in the middle, and can be cancelled', async () => {
  disk.room = 200_000
  const id = await run('many', join(dir, 'many.sql'))
  const p = await within(watcher.wait(id), 10000)
  m.cancel(id)
  const q = await within(watcher.wait(id), 5000)
  expect(p).toMatchObject({ state: 'error' })
  expect(q).toMatchObject({ state: 'error' })
})
