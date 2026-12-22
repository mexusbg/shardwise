import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { Decimal128, Int32 } from 'bson'
import { HIDDEN_VALUE, hideValues, textWithoutValues, withoutKeyValues, withoutQuotedValues } from '@shared/sensitive'
import { AiService } from '../src/main/ai'
import { assistantTools, runTool, TOOL_NAMES } from '../src/main/ai/tools'
import { assertDataStays, assertTextMayLeave, SensitiveError } from '../src/main/sensitive'
import type { ReadJob } from '../src/main/sensitive'

const SECRET = 'hunter2-secret-value'

describe('hiding values', () => {
  it('keeps names and structure and nothing of the values', () => {
    const d = { _id: new ObjectId(), name: SECRET, n: new Int32(5), list: [1, { x: SECRET }], nested: { price: Decimal128.fromString('1.5'), none: null } }
    const h = hideValues(d)
    expect(h).toEqual({ _id: HIDDEN_VALUE, name: HIDDEN_VALUE, n: HIDDEN_VALUE, list: [HIDDEN_VALUE, { x: HIDDEN_VALUE }], nested: { price: HIDDEN_VALUE, none: HIDDEN_VALUE } })
    expect(d.name).toBe(SECRET)
  })

  it('takes the values out of queries and pipelines', () => {
const q = textWithoutValues(`{ email: '${SECRET}', paid: true, n: { $gt: 5 } }`, { flags: false })!
    expect(q.replace(/\s+/g, ' ')).toBe("{ email: '<String>', paid: '<Boolean>', n: { $gt: '<Int32>' } }")
    const p = textWithoutValues(`[{ $match: { a: '${SECRET}', b: true } }, { $group: { _id: '$city', n: { $sum: 1 } } }, { $limit: 5 }]`, { flags: true })!
    expect(p).not.toContain(SECRET)
    expect(p).not.toContain('true')
    expect(p).toContain("'$city'")
    expect(p).toMatch(/\$sum: 1/)
    expect(p).toMatch(/\$limit: 5/)
    expect(textWithoutValues('{ broken', { flags: false })).toBeNull()
    expect(textWithoutValues(' ', { flags: false })).toBe('')
  })

  it('takes key values out of server messages', () => {
    expect(withoutKeyValues(`E11000 duplicate key error collection: a.b index: email_1 dup key: { email: "${SECRET}" }`)).not.toContain(SECRET)
    expect(withoutKeyValues('Export finished')).toBe('Export finished')
  })

  it('takes everything quoted out of messages on screen, and leaves the rest readable', () => {
    expect(withoutQuotedValues(`E11000 dup key: { email: "${SECRET}", in: { x: 1 } }`)).toBe('E11000 dup key: { ••• }')
    expect(withoutQuotedValues(`Failed to parse number '${SECRET}' in $convert`)).toBe("Failed to parse number '•••' in $convert")
    expect(withoutQuotedValues('No document 650000000000000000000001')).toBe('No document •••')
    expect(withoutQuotedValues("The server didn't answer, it isn't running")).toBe("The server didn't answer, it isn't running")
    const own = '"Private" keeps its data private: copying it is not allowed'
    expect(withoutQuotedValues(own)).toBe(own)
  })
})

describe('what may leave', () => {
  const conf = (id: string): { name: string; sensitive?: boolean } => ({ name: id, sensitive: id.startsWith('s') || undefined })
  const may = (j: unknown): boolean => {
    try {
      assertDataStays(j as ReadJob, conf)
      return true
    } catch (e) {
      expect(e).toBeInstanceOf(SensitiveError)
      return false
    }
  }
  const pair = (a: string, b: string): object => ({ source: { connId: a }, target: { connId: b } })

  it('files, SQL and downloads are refused', () => {
    for (const [id, ok] of [['s1', false], ['n1', true]] as const) {
      expect(may({ kind: 'export', request: { connId: id } })).toBe(ok)
      expect(may({ kind: 'sqlExport', request: { connId: id } })).toBe(ok)
      expect(may({ kind: 'gridfs', request: { connId: id } })).toBe(ok)
      expect(may({ kind: 'mask', request: { source: { connId: id }, target: { kind: 'file', path: 'x' } } })).toBe(ok)
      expect(may({ kind: 'mask', request: { source: { connId: id }, target: { kind: 'inPlace' } } })).toBe(true)
      expect(may({ kind: 'compareExport', request: pair('n2', id) })).toBe(ok)
    }
  })

  it('copies stay on connections with the mode', () => {
    expect(may({ kind: 'copy', request: pair('s1', 'n1') })).toBe(false)
    expect(may({ kind: 'copy', request: pair('s1', 's2') })).toBe(true)
    expect(may({ kind: 'copy', request: pair('n1', 's1') })).toBe(true)
    expect(may({ kind: 'mask', request: { source: { connId: 's1' }, target: { kind: 'collection', connId: 'n1' } } })).toBe(false)
    const sync = (a: string, b: string, direction: string): boolean => may({ kind: 'compareSync', request: { compare: pair(a, b), sync: { direction } } })
    expect(sync('s1', 'n1', 'sourceToTarget')).toBe(false)
    expect(sync('s1', 'n1', 'targetToSource')).toBe(true)
    expect(sync('n1', 's1', 'targetToSource')).toBe(false)
  })

  it('text: by its connection, and refused when nobody knows where it is from', () => {
    const open = [{ connId: 's1', ...conf('s1') }, { connId: 'n1', ...conf('n1') }]
    const copy = (o: Parameters<typeof assertTextMayLeave>[0], list = open) => () => assertTextMayLeave(o, list, 'copying it')
    expect(copy({ connIds: ['s1'] })).toThrow('keeps its data private: copying it is not allowed')
    expect(copy({ connIds: ['n1', 's1'] })).toThrow(SensitiveError)
    expect(copy(undefined)).toThrow(SensitiveError)
    expect(copy({ connIds: ['n1'] })).not.toThrow()
    expect(copy('app')).not.toThrow()
    expect(copy(undefined, [open[1]])).not.toThrow()
  })
})

describe('AI features on a sensitive connection', () => {
  let server: MongoMemoryServer
  let mongo: MongoClient
  let dir: string
  /** Everything that was sent to the service. */
  let sent: string[]
  let answers: object[]

  beforeAll(async () => {
    server = await MongoMemoryServer.create()
    mongo = await MongoClient.connect(server.getUri())
    await mongo.db('shop').collection('people').insertMany(Array.from({ length: 5 }, (_, i) => ({ email: `${SECRET}-${i}`, n: i })) as never[])
    dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-sensitive-'))
  })
  afterAll(async () => {
    await mongo?.close()
    await server?.stop()
    await fs.rm(dir, { recursive: true, force: true })
  })

  const message = (content: object[], stop_reason = 'end_turn'): object => ({ id: 'm', type: 'message', role: 'assistant', model: 'x', content, stop_reason, usage: { input_tokens: 1, output_tokens: 1 } })
  const service = async (script: object[]): Promise<AiService> => {
    sent = []
    answers = [...script]
    const file = join(dir, `${Math.random()}.json`)
    // The user's own setting says "send samples": the mode wins.
    await fs.writeFile(file, JSON.stringify({ sendSamples: true, allowQueries: true }))
    const next = (p: unknown): object => {
      sent.push(JSON.stringify(p))
      return answers.shift()!
    }
    return new AiService({
      secrets: { getSecret: async () => 'k', setSecret: async () => {} },
      mongo: () => mongo,
      sensitive: (id) => id === 'private',
      settingsFile: file,
      emit: () => {},
      createClient: () => ({ beta: { messages: { create: async (p: unknown) => next(p), stream: (p: unknown) => ({ on: () => {}, abort: () => {}, finalMessage: async () => next(p) }) } } }) as never
    })
  }

  it('the assistant gets names and types, never values, whatever the model asks for', async () => {
    const use = (id: string, name: string, input: object): object => ({ type: 'tool_use', id, name, input })
    const script = (): object[] => [
      message(
        [
          use('1', 'find', { db: 'shop', collection: 'people', filter: '{}', projection: '', sort: '', limit: 5 }),
          use('2', 'aggregate', { db: 'shop', collection: 'people', pipeline: '[]' }),
          use('3', 'collection_schema', { db: 'shop', collection: 'people' }),
          use('4', 'count', { db: 'shop', collection: 'people', filter: '{}' }),
          use('5', 'count', { db: 'shop', collection: 'people', filter: '{ email: /^h/ }' })
        ],
        'tool_use'
      ),
      message([{ type: 'text', text: 'done' }])
    ]
    const ask = async (connId: string): Promise<string> => {
      const ai = await service(script())
      await ai.assistant.send({ chatId: 'c', target: { connId, db: 'shop', coll: 'people' }, text: 'Who is in there?' })
      return sent.join('\n')
    }
    const all = await ask('private')
    expect(all).not.toContain(SECRET)
    expect(all).toContain('email: String')
    expect(all).toMatch(/Only all documents can be counted/)
    expect(JSON.parse(sent[0]).tools.map((t: { name: string }) => t.name)).toEqual(assistantTools(true).map((t) => t.name))
    // The same questions on another connection do send them (so the test can fail).
    expect(await ask('open')).toContain(SECRET)
  })

  it('plans carry no values and no match counts', async () => {
    const env = { client: () => mongo, db: 'shop', coll: 'people', maxDocs: 5, sensitive: true }
    const r = await runTool('explain', { db: '', collection: '', filter: `{ email: '${SECRET}-1' }`, sort: '', projection: '', pipeline: '' }, env)
    expect(r.ok).toBe(true)
    expect(r.content).toContain('COLLSCAN')
    expect(r.content).not.toContain(SECRET)
    expect(r.content).not.toMatch(/returned/)
    for (const name of TOOL_NAMES.filter((n) => !assistantTools(true).some((t) => t.name === n))) expect((await runTool(name, {}, env)).ok).toBe(false)
  })

  it('one-shot actions leave the values out', async () => {
    const { aiHandlers } = await import('../src/main/ai')
    const text = [message([{ type: 'text', text: '{"kind":"find","query":"","projection":"","sort":"","limit":"","pipeline":"","explanation":""}' }])]
    const at = { connId: 'private', db: 'shop', coll: 'people' }
    const query = { query: `{ email: '${SECRET}-1' }`, projection: '', sort: '{ n: -1 }', skip: '', limit: '5' }
    const run = async (fn: (h: ReturnType<typeof aiHandlers>) => unknown): Promise<string> => {
      const ai = await service(text)
      await fn(aiHandlers(ai))
      expect(sent.length).toBe(1)
      return sent[0]
    }
    const seen = [
      await run((h) => h.aiExplainQuery({ ...at, query })),
      await run((h) => h.aiSuggest({ ...at, prompt: 'newest', includeSamples: true, current: query })),
      await run((h) => h.aiGeneratePipeline({ ...at, prompt: 'group', current: `[{ $match: { email: '${SECRET}' } }]` })),
      await run((h) => h.aiExplainStage({ ...at, pipeline: `[{ $match: { email: '${SECRET}' } }]`, index: 0 })),
      await run((h) => h.aiExplainPlan({ ...at, label: query.query, explain: { queryPlanner: { winningPlan: { stage: 'COLLSCAN', filter: { email: { $eq: SECRET } } } } } }))
    ]
    for (const s of seen) expect(s).not.toContain(SECRET)
    expect(seen[0]).toContain('email')
    const ai = await service(text)
    expect(() => aiHandlers(ai).aiFixQuery({ ...at, query, error: { part: 'query', message: SECRET } })).toThrow(/not sent/)
    expect(sent).toEqual([])
  })
})
