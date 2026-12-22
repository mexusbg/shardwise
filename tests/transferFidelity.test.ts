import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import type { Collection } from 'mongodb'
import { Binary, BSONSymbol, Code, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp } from 'bson'
import type { ExportRequest, ImportRequest, JobProgress, JsonFlavor } from '@shared/api'
import { LossNotes } from '@shared/lossNotes'
import { ODate, ODbPointer, ODoc, ORegex } from '@shared/orderedDoc'
import { newConnectionConfig } from '@shared/connection'
import { ConnectionManager } from '../src/main/mongo/manager'
import { writeRaw } from '../src/main/mongo/rawBson'
import { DEFAULT_SETTINGS } from '../src/main/store'
import { decodeBson, encodeBson } from '../src/main/transfer/bsonCodec'
import { formatDoc, parseOrdered } from '../src/main/transfer/jsonFormat'
import { Transfers } from '../src/main/transfer/jobs'

const oid = new ObjectId('650000000000000000000001')
const obj = (...e: [string, unknown][]): ODoc => new ODoc(e)

/** Values JavaScript objects or the usual EJSON libraries change on the way. */
const ODD: [string, ODoc][] = [
  ['integer-like names keep their place', obj(['_id', new Int32(1)], ['b', new Int32(1)], ['10', new Int32(2)], ['2', new Int32(3)], ['a', obj(['z', null], ['1', true], ['0', false])])],
  ['repeated names', obj(['_id', new Int32(2)], ['a', new Int32(1)], ['a', 'second'])],
  ['names JavaScript gives a meaning', obj(['_id', new Int32(3)], ['__proto__', new Int32(1)], ['constructor', 'x'], ['toBSON', 'y'], ['_bsontype', 'ObjectId'], ['toJSON', null], ['nested', obj(['_bsontype', 'Long'], ['toBSON', new Int32(1)])])],
  ['DBRef with further fields', obj(['_id', new Int32(4)], ['r', obj(['$ref', 'c'], ['$id', oid], ['$db', 'd'], ['extra', new Int32(1)])], ['plain', obj(['$ref', 'c'], ['$id', new Int32(1)])], ['order', obj(['$id', new Int32(1)], ['$ref', 'c'])])],
  ['regular expressions', obj(['_id', new Int32(5)], ['a', new ORegex('a/b\\/c"[/]', 'ix')], ['b', new ORegex('', '')], ['c', new ORegex('(?i)x\ny', 'lsu')], ['d', new ORegex('x', 'im')])],
  ['dates', obj(['_id', new Int32(6)], ['far', new ODate(8640000000000001n)], ['min', new ODate(-(2n ** 63n))], ['old', new Date(-62198755200000)], ['y10k', new Date(253402300800000)], ['ms', new Date(1)])],
  ['doubles', obj(['_id', new Int32(7)], ['nan', new Double(NaN)], ['inf', new Double(Infinity)], ['ninf', new Double(-Infinity)], ['nz', new Double(-0)], ['one', new Double(1)], ['big', new Double(1e300)], ['small', new Double(5e-324)], ['third', new Double(1 / 3)])],
  ['integers', obj(['_id', new Int32(8)], ['i', new Int32(-2147483648)], ['l', Long.fromString('9223372036854775807')], ['ll', Long.fromString('-9223372036854775808')], ['big', Long.fromString('9007199254740993')])],
  ['Decimal128', obj(['_id', new Int32(9)], ['a', Decimal128.fromString('1.10')], ['b', Decimal128.fromString('NaN')], ['c', Decimal128.fromString('-0E+3')], ['d', Decimal128.fromString('-Infinity')])],
  ['old types', obj(['_id', new Int32(10)], ['u', undefined], ['s', new BSONSymbol('sym')], ['p', new ODbPointer('db.c', oid)], ['c', new Code('f()')], ['cs', new Code('f(x)', obj(['x', new Int32(1)], ['1', 'y']) as never)], ['min', new MinKey()], ['max', new MaxKey()], ['ts', new Timestamp({ t: 4294967295, i: 4294967295 })])],
  ['binary', obj(['_id', new Int32(11)], ['a', new Binary(Buffer.from('abc'), 0)], ['old', new Binary(Buffer.from('abc'), 2)], ['u3', new Binary(Buffer.alloc(16, 7), 3)], ['u4', new Binary(Buffer.from('0f8fad5bd9cb469fa165708677289a0e', 'hex'), 4)], ['short4', new Binary(Buffer.from([1, 2]), 4)], ['user', new Binary(Buffer.from([255]), 128)], ['empty', new Binary(Buffer.alloc(0), 0)])],
  ['texts', obj(['_id', new Int32(12)], ['ctl', '\0\u0001\u0008\t\n\r\u001f\u2028"\\\'/'], ['emoji', '😀'], ['', 'empty name'], ['a.b', new Int32(1)], ['$x', new Int32(1)], ['with space', 'я'])]
]

describe('BSON codec', () => {
  it('keeps every document byte for byte', () => {
    for (const [name, d] of ODD) {
      const bytes = encodeBson(d)
      expect(encodeBson(decodeBson(bytes)).equals(bytes), name).toBe(true)
    }
  })

  it('counts texts that are not valid UTF-8 and still reads them', () => {
    const bytes = encodeBson(obj(['a', 'xxx']))
    bytes[bytes.indexOf(Buffer.from('xxx'))] = 0xff
    const notes = new LossNotes()
    expect(decodeBson(bytes, notes).get('a')).toBe('\uFFFDxx')
    expect(notes.count('utf8')).toBe(1)
    const fine = new LossNotes()
    decodeBson(encodeBson(obj(['a', '\uFFFD'])), fine)
    expect(fine.lines()).toEqual([])
  })

  it('names what cannot be stored', () => {
    expect(() => encodeBson(obj(['a\0b', 1]))).toThrow(/zero character/)
    expect(() => encodeBson(obj(['d', new Date(NaN)]))).toThrow(/Invalid date/)
    const notes = new LossNotes()
    encodeBson(obj(['a', '\ud800']), notes)
    expect(notes.count('surrogate')).toBe(1)
  })
})

describe('JSON flavours with unusual BSON', () => {
  for (const flavor of ['shell', 'canonical', 'legacyShell'] as JsonFlavor[]) {
    for (const pretty of [false, true]) {
      it(`${flavor}${pretty ? ' (indented)' : ''} reads back exactly`, () => {
        for (const [name, d] of ODD) {
          const text = formatDoc(d, flavor, pretty)
          expect(encodeBson(parseOrdered(text)).toString('hex'), `${name}: ${text}`).toBe(encodeBson(d).toString('hex'))
        }
      })
    }
  }

  it('relaxed EJSON changes only the type of small 64-bit integers', () => {
    for (const [name, d] of ODD) {
      const text = formatDoc(d, 'relaxed')
      expect(encodeBson(parseOrdered(text)).toString('hex'), `${name}: ${text}`).toBe(encodeBson(d).toString('hex'))
    }
    const notes = new LossNotes()
    expect(encodeBson(parseOrdered(formatDoc(obj(['l', Long.fromNumber(5)]), 'relaxed', false, notes)))).toEqual(encodeBson(obj(['l', new Int32(5)])))
    expect(notes.count('relaxedLong')).toBe(1)
  })

  it('canonical and relaxed text is valid JSON', () => {
    for (const [, d] of ODD) for (const f of ['canonical', 'relaxed', 'pure'] as JsonFlavor[]) expect(() => JSON.parse(formatDoc(d, f))).not.toThrow()
  })

  it('pure JSON says what it drops', () => {
    const notes = new LossNotes()
    formatDoc(obj(['_id', oid], ['n', new Double(NaN)], ['u', undefined]), 'pure', false, notes)
    expect(notes.count('pureTypes')).toBeGreaterThan(0)
    expect(notes.count('pureNumbers')).toBe(1)
    expect(notes.count('undefinedNull')).toBe(1)
  })

  it('says when a document looks like a type marker', () => {
    const notes = new LossNotes()
    formatDoc(obj(['a', obj(['$oid', '650000000000000000000001'])]), 'canonical', false, notes)
    expect(notes.count('typeMarker')).toBe(1)
  })
})

describe('reading JSON', () => {
  const hex = (d: ODoc): string => encodeBson(d).toString('hex')
  const same = (text: string, d: ODoc): void => expect(hex(parseOrdered(text)), text).toBe(hex(d))

  it('keeps the number types a text shows', () => {
    same('{"a": 1.0, "b": 1, "c": 2147483648, "d": 9007199254740993, "e": -0, "f": 1e3}', obj(['a', new Double(1)], ['b', new Int32(1)], ['c', Long.fromNumber(2147483648)], ['d', Long.fromString('9007199254740993')], ['e', new Double(-0)], ['f', new Double(1000)]))
    const notes = new LossNotes()
    parseOrdered('{"a": 123456789012345678901234567890}', notes)
    expect(notes.count('bigNumber')).toBe(1)
  })

  it('refuses numbers that do not fit instead of wrapping them', () => {
    expect(() => parseOrdered('{a: NumberInt(5000000000)}')).toThrow(/32-bit/)
    expect(() => parseOrdered('{a: NumberLong("9223372036854775808")}')).toThrow(/64 bits/)
    expect(() => parseOrdered('{a: ISODate("2023-02-31")}')).toThrow(/Invalid date/)
  })

  it('leaves malformed markers as documents', () => {
    same('{"a": {"$oid": "xyz"}, "b": {"$date": "nonsense"}, "c": {"$numberInt": 5}, "d": {"$oid": "650000000000000000000001", "x": 1}}', obj(['a', obj(['$oid', 'xyz'])], ['b', obj(['$date', 'nonsense'])], ['c', obj(['$numberInt', new Int32(5)])], ['d', obj(['$oid', '650000000000000000000001'], ['x', new Int32(1)])]))
  })

  it('reads the older marker spellings', () => {
    same('{"b": {"$binary": "YWJj", "$type": "00"}, "r": {"$regex": "x", "$options": "i"}, "d": {"$date": 5}, "u": {"$uuid": "0f8fad5b-d9cb-469f-a165-708677289a0e"}}', obj(['b', new Binary(Buffer.from('abc'), 0)], ['r', new ORegex('x', 'i')], ['d', new Date(5)], ['u', new Binary(Buffer.from('0f8fad5bd9cb469fa165708677289a0e', 'hex'), 4)]))
  })
})

describe('through a server', () => {
  let server: MongoMemoryServer
  let client: MongoClient
  let mgr: ConnectionManager
  let transfers: Transfers
  let connId: string
  let dir: string
  const waiters = new Map<string, (p: JobProgress) => void>()
  const finals = new Map<string, JobProgress>()
  const DB = 'fid'

  beforeAll(async () => {
    server = await MongoMemoryServer.create()
    dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-fid-'))
    mgr = new ConnectionManager(async () => ({ ...DEFAULT_SETTINGS }))
    connId = (await mgr.connect({ ...newConnectionConfig(), name: 'fid', mode: 'uri', uri: server.getUri() })).connId
    client = mgr.get(connId)
    transfers = new Transfers(mgr, { getSettings: async () => ({ ...DEFAULT_SETTINGS }) }, join(dir, 'data'), (p) => {
      if (p.state === 'running') return
      finals.set(p.jobId, p)
      waiters.get(p.jobId)?.(p)
    })
    await writeRaw(client.db(DB).collection('odd'), ODD.map(([, d]) => encodeBson(d)), { mode: 'insert', bypassDocumentValidation: false })
  })
  afterAll(async () => {
    transfers.cleanupSync()
    await mgr.disconnect(connId)
    await server.stop()
    await fs.rm(dir, { recursive: true, force: true })
  })

  const wait = (id: string): Promise<JobProgress> => new Promise((res) => (finals.has(id) ? res(finals.get(id)!) : waiters.set(id, res)))
  const exp = (r: Partial<ExportRequest>): Promise<JobProgress> => wait(transfers.startExport({ connId, db: DB, collections: ['odd'], format: 'json', target: '', ...r }))
  const imp = (r: Partial<ImportRequest>): Promise<JobProgress> => wait(transfers.startImport({ connId, db: DB, collection: 'x', format: 'json', source: '', mode: 'insert', dropFirst: false, stopOnError: false, ...r }))
  const raw = async (c: string): Promise<string[]> => ((await (client.db(DB).collection(c) as Collection).find({}, { raw: true, sort: { _id: 1 } }).toArray()) as unknown as Buffer[]).map((b) => Buffer.from(b).toString('hex'))

  for (const f of ['shell', 'canonical', 'relaxed', 'legacyShell'] as JsonFlavor[]) {
    it(`exports and imports odd documents as ${f} JSON`, async () => {
      const target = join(dir, `odd-${f}.json`)
      const e = await exp({ target, json: { flavor: f, layout: f === 'shell' ? 'array' : 'lines', pretty: f === 'shell' } })
      expect(e.message).toBe(`Exported ${ODD.length} documents`)
      const i = await imp({ source: target, collection: `odd_${f}` })
      expect(i.message).toBe(`Imported into ${DB}.odd_${f}: ${ODD.length} inserted`)
      expect(await raw(`odd_${f}`)).toEqual(await raw('odd'))
    })
  }

  it('exports and imports .bson files byte for byte', async () => {
    const target = join(dir, 'odd.bson')
    expect((await exp({ format: 'bson', target })).state).toBe('done')
    expect((await imp({ format: 'bson', source: target, collection: 'odd_bson' })).message).toContain(`${ODD.length} inserted`)
    expect(await raw('odd_bson')).toEqual(await raw('odd'))
    const cut = await fs.readFile(target)
    await fs.writeFile(join(dir, 'cut.bson'), cut.subarray(0, cut.length - 3))
    const p = await imp({ format: 'bson', source: join(dir, 'cut.bson'), collection: 'odd_cut' })
    expect(p.state).toBe('error')
    expect(p.error).toMatch(/ends in the middle of document/)
  })

  it('exports odd documents to CSV and Excel without stopping, and says what they cannot show', async () => {
    for (const format of ['csv', 'xlsx'] as const) {
      const target = join(dir, `odd.${format}`)
      const e = await exp({ format, target })
      expect(e.message).toBe(`Exported ${ODD.length} documents`)
      expect(e.log!.join('\n')).toMatch(/written as an empty cell/)
      const i = await imp({ format, source: target, collection: `odd_${format}` })
      expect(i.state, i.error).toBe('done')
      expect(await client.db(DB).collection(`odd_${format}`).countDocuments()).toBe(ODD.length)
    }
  })

  it('invalid UTF-8 does not stop an export and is reported', async () => {
    const bytes = encodeBson(obj(['_id', new Int32(1)], ['t', 'xxx']))
    bytes[bytes.indexOf(Buffer.from('xxx')) + 1] = 0xfe
    await writeRaw(client.db(DB).collection('utf'), [bytes, encodeBson(obj(['_id', new Int32(2)]))], { mode: 'insert', bypassDocumentValidation: true })
    const target = join(dir, 'utf.json')
    const e = await exp({ collections: ['utf'], target })
    expect(e.message).toBe('Exported 2 documents')
    expect(e.problems).toBe(1)
    expect(e.log!.join('\n')).toMatch(/not valid UTF-8.*first: _id 1/)
  })
})
