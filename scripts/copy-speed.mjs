// Measures the copy engine (src/main/copy) between two local mongodb-memory-server instances: small documents in one
// collection, several collections, and very large documents (peak memory). Starts no browser and no Electron.
//   node scripts/copy-speed.mjs [--src <folder with another src/main>] [--docs 400000] [--runs 3] [--only small,many,large]
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MongoClient } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { build } from 'vite'

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]
}
const root = resolve(import.meta.dirname, '..')
const src = resolve(arg('src', join(root, 'src')))
const DOCS = Number(arg('docs', 400_000))
const RUNS = Number(arg('runs', 3))
const only = arg('only', 'small,many,large').split(',')
const extra = JSON.parse(arg('options', '{}'))

const outDir = join(root, '.e2e', 'copy-speed')
mkdirSync(outDir, { recursive: true })
const file = `copy-${process.pid}.mjs`
await build({
  configFile: false,
  logLevel: 'error',
  resolve: { alias: { '@shared': join(src, 'shared') } },
  build: { ssr: join(src, 'main', 'copy', 'copy.ts'), outDir, emptyOutDir: false, minify: false, rollupOptions: { output: { entryFileNames: file } } }
})
const { Copies } = await import(pathToFileURL(join(outDir, file)).href)

const [sa, sb] = await Promise.all([MongoMemoryServer.create(), MongoMemoryServer.create()])
const [a, b] = await Promise.all([MongoClient.connect(sa.getUri()), MongoClient.connect(sb.getUri())])
const OPTS = { documents: true, indexes: true, collectionOptions: true, views: true, conflict: 'abort', batchSize: 1000, ...extra }

async function run(db) {
  let done
  const end = new Promise((r) => (done = r))
  const copies = new Copies({ get: (id) => (id === 'a' ? a : b) }, (p) => p.state !== 'running' && done(p))
  let peak = 0
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20)
  const t0 = performance.now()
  await copies.start({ source: { connId: 'a', db }, target: { connId: 'b', db }, options: OPTS })
  const p = await end
  const ms = performance.now() - t0
  clearInterval(timer)
  if (p.state !== 'done' || p.problems) throw new Error(`${p.error ?? p.message}\n${p.log.join('\n')}`)
  for (const c of await a.db(db).listCollections().toArray()) {
    const [x, y] = await Promise.all([a.db(db).collection(c.name).countDocuments(), b.db(db).collection(c.name).countDocuments()])
    if (x !== y) throw new Error(`${c.name}: ${x} documents in the source, ${y} in the target`)
  }
  await b.db(db).dropDatabase()
  return { ms, peak }
}

const small = (i) => ({ _id: i, name: `customer ${i}`, email: `c${i}@example.com`, age: i % 90, vip: i % 7 === 0, createdAt: new Date(1.6e12 + i * 1000), tags: ['a', 'b'] })
async function seed(db, coll, n, make) {
  for (let i = 0; i < n; i += 20_000) await a.db(db).collection(coll).insertMany(Array.from({ length: Math.min(20_000, n - i) }, (_, k) => make(i + k)), { ordered: false })
}
async function report(title, db, runs) {
  const times = []
  let peak = 0
  for (let i = 0; i < runs; i++) {
    const r = await run(db)
    times.push(r.ms)
    peak = Math.max(peak, r.peak)
  }
  console.log(`${title}: ${times.map((t) => (t / 1000).toFixed(2)).join(' / ')} s, peak memory ${Math.round(peak / 1048576)} MB`)
}

try {
  if (only.includes('small')) {
    await seed('small', 'c', DOCS, small)
    await report(`${DOCS.toLocaleString('en-US')} small documents in one collection`, 'small', RUNS)
  }
  if (only.includes('many')) {
    for (let k = 0; k < 8; k++) await seed('many', `c${k}`, DOCS / 8, small)
    await report(`${DOCS.toLocaleString('en-US')} small documents in 8 collections`, 'many', RUNS)
  }
  if (only.includes('large')) {
    const pad = Buffer.alloc(16 * 1024 * 1024 - 200, 1)
    for (let i = 0; i < 40; i++) await a.db('large').collection(`c${i % 4}`).insertOne({ _id: i, pad })
    await report('40 documents of 16 MB in 4 collections', 'large', 1)
  }
} finally {
  await Promise.all([a.close(), b.close()])
  await Promise.all([sa.stop(), sb.stop()])
}
