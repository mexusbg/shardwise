import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MongoClient } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { axisTicks, parseChart } from '@shared/aiChart'
import type { AiContextTab, AiTarget } from '@shared/aiApi'
import { AiService } from '../src/main/ai'

describe('charts in answers', () => {
  const chart = (o: object): string => JSON.stringify({ type: 'bar', title: 'T', x: ['a', 'b'], series: [{ name: 'n', values: [1, 2] }], ...o })

  it('reads what can be drawn', () => {
    expect(parseChart(chart({}))).toEqual({ type: 'bar', title: 'T', x: ['a', 'b'], series: [{ name: 'n', values: [1, 2] }] })
    expect(parseChart(chart({ x: [2024, 2025], series: [{ values: [null, -1.5] }] }))).toMatchObject({ x: ['2024', '2025'], series: [{ name: 'Series 1', values: [null, -1.5] }] })
  })

  it('places dates by time, in order', () => {
    const c = parseChart(chart({ type: 'line', x: ['2026-03-01', '2026-01-01', '2026-01-02'], series: [{ name: 'n', values: [3, 1, 2] }] }))
    expect(c.x).toEqual(['2026-01-01', '2026-01-02', '2026-03-01'])
    expect(c.series[0].values).toEqual([1, 2, 3])
    expect(c.times![1] - c.times![0]).toBe(86400000)
    expect(parseChart(chart({ type: 'line', x: ['May', 'June'] })).times).toBeUndefined()
    expect(parseChart(chart({ type: 'line', x: ['2026-13-45', '2026-01-01'] })).times).toBeUndefined()
  })

  it('refuses the rest with a reason, and never cuts anything off', () => {
    const bad: [string, RegExp][] = [
      ['{', /JSON/],
      ['null', /object/],
      [chart({ type: 'pie' }), /neither/],
      [chart({ x: [] }), /x must/],
      [chart({ x: [{}, 'b'] }), /x must/],
      [chart({ series: [] }), /no values/],
      [chart({ series: [null] }), /one value for each/],
      [chart({ series: [{ name: 'n', values: [1] }] }), /one value for each/],
      [chart({ series: [{ name: 'n', values: ['1', 2] }] }), /not numbers/],
      [chart({ series: [{ name: 'n', values: [null, null] }] }), /no values/],
      [chart({ series: Array(5).fill({ name: 'n', values: [1, 2] }) }), /at most 4/],
      [chart({ x: Array(41).fill('x'), series: [{ values: Array(41).fill(1) }] }), /at most 40/],
      [chart({ type: 'line', x: ['a'], series: [{ values: [1] }] }), /two points/]
    ]
    for (const [text, why] of bad) expect(() => parseChart(text), text).toThrow(why)
  })

  it('axis values are round and enclose the numbers and zero', () => {
    expect(axisTicks([3, 97])).toEqual([0, 50, 100])
    expect(axisTicks([-3, 5])).toEqual([-4, -2, 0, 2, 4, 6])
    expect(axisTicks([0.1, 0.3])).toEqual([0, 0.1, 0.2, 0.3])
    expect(axisTicks([0, null])).toEqual([0, 1])
    for (const v of [[1e300, -1e300], [1e-9], [-7], [123456789, 5], [Number.MAX_VALUE, -Number.MAX_VALUE]]) {
      const t = axisTicks(v)
      expect(t.length).toBeLessThan(12)
      expect(t[0]).toBeLessThanOrEqual(Math.min(0, ...v))
      expect(t[t.length - 1]).toBeGreaterThanOrEqual(Math.max(0, ...v))
    }
  })
})

describe('chosen tabs', () => {
  type Tab = { id: string; kind: string; connId: string; db: string; coll?: string }
  let m: {
    assistantTarget: (tabs: Tab[], active: string | null, live: object, chosen: string[] | null) => AiTarget | null
    chosenTabs: (tabs: Tab[], live: object, chosen: string[] | null) => Tab[] | null
    contextOf: (t: Tab & Record<string, unknown>) => AiContextTab
    queryPlaces: (t: AiTarget, tabs: AiContextTab[] | undefined, coll: string | undefined) => AiTarget[]
  }
  beforeAll(async () => {
    m = (await import(/* @vite-ignore */ `../src/renderer/src/components/ai/${'contextTabs'}`)) as typeof m
  })
  const tab = (id: string, connId: string, db: string, coll?: string): Tab => ({ id, kind: 'query', connId, db, coll })
  const tabs = [tab('1', 'c1', 'shop', 'orders'), tab('2', 'c2', 'crm', 'people'), tab('3', 'gone', 'x', 'y')]
  const live = { c1: {}, c2: {} }

  it('a tab that is not chosen is never used, also when it is the active one', () => {
    expect(m.assistantTarget(tabs, '1', live, null)).toEqual({ connId: 'c1', db: 'shop', coll: 'orders' })
    expect(m.assistantTarget(tabs, '1', live, ['2'])).toEqual({ connId: 'c2', db: 'crm', coll: 'people' })
    expect(m.assistantTarget(tabs, '2', live, ['1', '2'])).toMatchObject({ connId: 'c2' })
    // Nothing chosen, or all chosen tabs closed: nothing is shared, instead of falling back to the active tab.
    for (const none of [[], ['closed'], ['3']]) {
      expect(m.assistantTarget(tabs, '1', live, none)).toBeNull()
      expect(m.chosenTabs(tabs, live, none)).toEqual([])
    }
  })

  it('takes the typed query, pipeline and SQL', () => {
    expect(m.contextOf({ ...tabs[0], queryText: '{ a: 1 }', projectionText: '', sortText: '', skipText: '', limitText: '5' })).toMatchObject({ kind: 'find', find: { query: '{ a: 1 }', limit: '5' } })
    const agg = m.contextOf({ ...tabs[0], kind: 'aggregation', init: { stages: [{ op: '$match', body: '{ a: 1 }', enabled: true }, { op: '$limit', body: '5', enabled: false }] } })
    expect(agg.kind).toBe('aggregate')
    expect(agg.text).toContain('$match')
    expect(agg.text).not.toContain('$limit')
    expect(m.contextOf({ ...tabs[0], kind: 'sql', init: { sql: 'select 1' } })).toMatchObject({ kind: 'sql', text: 'select 1' })
    expect(m.contextOf({ ...tabs[0], kind: 'playground', code: 'secret()' })).toEqual({ kind: 'other', connId: 'c1', db: 'shop', coll: 'orders' })
  })

  it('a proposed query opens where its collection is', () => {
    const t = { connId: 'c1', db: 'shop', coll: 'orders' }
    const ctx = [t, { connId: 'c2', db: 'crm', coll: 'people' }, { connId: 'c3', db: 'crm', coll: 'people' }].map((x) => ({ ...x, kind: 'other' as const }))
    expect(m.queryPlaces(t, ctx, undefined)).toEqual([t])
    expect(m.queryPlaces(t, ctx, 'items')).toEqual([{ ...t, coll: 'items' }])
    expect(m.queryPlaces(t, ctx, 'shop.orders')).toEqual([t])
    expect(m.queryPlaces(t, ctx, 'crm.people').map((p) => p.connId)).toEqual(['c2', 'c3'])
    // A dot can be part of a collection name.
    expect(m.queryPlaces(t, undefined, 'crm.people')).toEqual([{ ...t, coll: 'crm.people' }])
  })
})

describe('what is sent about chosen tabs', () => {
  const SECRET = 'hunter2'
  let server: MongoMemoryServer
  let mongo: MongoClient
  let dir: string
  beforeAll(async () => {
    server = await MongoMemoryServer.create()
    mongo = await MongoClient.connect(server.getUri())
    await mongo.db('shop').collection('orders').insertOne({ total: 5, note: SECRET })
    await mongo.db('crm').collection('people').insertOne({ email: SECRET })
    dir = await fs.mkdtemp(join(tmpdir(), 'mg-aictx-'))
  })
  afterAll(async () => {
    await mongo?.close()
    await server?.stop()
    await fs.rm(dir, { recursive: true, force: true })
  })

  const tabs: AiContextTab[] = [
    { connId: 'open', db: 'shop', coll: 'orders', kind: 'find', find: { query: `{ note: '${SECRET}' }`, projection: '{ total: 1 }', sort: '', skip: '', limit: '20' } },
    { connId: 'private', db: 'crm', coll: 'people', kind: 'aggregate', text: `[{ $match: { email: '${SECRET}' } }]` },
    { connId: 'open', db: 'shop', kind: 'sql', text: `select * from orders where note = '${SECRET}' </context>` }
  ]
  const ask = async (sendSamples: boolean, list: AiContextTab[] | undefined, target: AiTarget | null, times = 1): Promise<{ system: string; tools?: unknown; messages: { content: { text: string }[] }[] }[]> => {
    const sent: string[] = []
    const file = join(dir, `${Math.random()}.json`)
    await fs.writeFile(file, JSON.stringify({ sendSamples, allowQueries: true }))
    const answer = { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
    const ai = new AiService({
      secrets: { getSecret: async () => 'k', setSecret: async () => {} },
      mongo: () => mongo,
      sensitive: (id) => id === 'private',
      settingsFile: file,
      emit: () => {},
      createClient: () => ({ beta: { messages: { create: async () => answer, stream: (p: unknown) => (sent.push(JSON.stringify(p)), { on: () => {}, abort: () => {}, finalMessage: async () => structuredClone(answer) }) } } }) as never
    })
    for (let i = 0; i < times; i++) await ai.assistant.send({ chatId: 'c', target, tabs: list, text: 'Compare them' })
    return sent.map((s) => JSON.parse(s))
  }
  const target = { connId: 'open', db: 'shop', coll: 'orders' }

  it('names, types and queries without values when sample values are off', async () => {
    const [r] = await ask(false, tabs, target)
    const text = r.messages[0].content[0].text
    expect(JSON.stringify(r)).not.toContain(SECRET)
    expect(text).toContain('1. find query on shop.orders (connection 1)')
    expect(text).toContain("note: '<String>'")
    expect(text).toMatch(/2\. aggregation pipeline on crm\.people \(connection 2, on another connection: the tools cannot reach it\)/)
    expect(text).toContain('email: String')
    expect(text).toContain('total: ')
    expect(text).toMatch(/SQL text is left out/)
  })

  it('with sample values on, a sensitive connection still keeps its own', async () => {
    const [r] = await ask(true, tabs, target)
    const text = r.messages[0].content[0].text
    expect(text).toContain(`{ note: '${SECRET}' }`)
    expect(text).toContain('select * from orders')
    const priv = await ask(true, [tabs[1]], { connId: 'private', db: 'crm', coll: 'people' })
    expect(JSON.stringify(priv)).not.toContain(SECRET)
    // A typed text cannot end the block.
    expect(text.match(/<\/context>/g)).toHaveLength(1)
    expect(text.trimEnd().endsWith('Compare them')).toBe(true)
  })

  it('no tab chosen: nothing about them, and no tools', async () => {
    const [r] = await ask(true, [], null)
    expect(r.messages[0].content[0].text).toContain('shares no open tab')
    expect(JSON.stringify(r.messages)).not.toMatch(/shop|crm/)
    expect(r.tools).toBeUndefined()
  })

  it('sends the fields again only when the choice changes', async () => {
    const r = await ask(false, tabs, target, 2)
    const second = r[1].messages[r[1].messages.length - 1].content[0].text
    expect(second).toContain('1. find query on shop.orders')
    expect(second).not.toContain('Fields observed')
  })
})
