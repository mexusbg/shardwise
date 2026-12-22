import { describe, expect, it } from 'vitest'
import { Long, ObjectId } from 'bson'
import { tableText } from '@shared/copyTable'
import type { TableCopy } from '@shared/copyTable'
import { legacyUuid, uuidBytes } from '@shared/uuid'

const v = (x: unknown): { v: unknown; missing: boolean } => ({ v: x, missing: x === undefined })
const t = (p: Partial<TableCopy>): TableCopy => ({ names: ['_id', 'text'], rows: [], headers: true, jsonText: (x) => JSON.stringify(x), ...p })

describe('copy table rows', () => {
  const id = new ObjectId('650a0b0c0d0e0f1011121314')
  const rows = [
    [v(id), v('a,"b"\nc\td')],
    [v(Long.fromString('9007199254740993')), v(undefined)]
  ]

  it('writes CSV with and without a header', () => {
    expect(tableText(t({ rows }), 'csv')).toBe('_id,text\n650a0b0c0d0e0f1011121314,"a,""b""\nc\td"\n9007199254740993,\n')
    expect(tableText(t({ rows, headers: false }), 'csv')).toBe('650a0b0c0d0e0f1011121314,"a,""b""\nc\td"\n9007199254740993,\n')
  })

  it('writes tab-separated text for Excel', () => {
    expect(tableText(t({ rows }), 'excel')).toBe('_id\ttext\r\n650a0b0c0d0e0f1011121314\t"a,""b""\nc\td"\r\n9007199254740993\t\r\n')
  })

  it('writes JSON objects, rows or a plain list', () => {
    const r = [
      [v(1), v('x')],
      [v(2), v(undefined)]
    ]
    expect(tableText(t({ rows: r }), 'json')).toBe('[{"_id":1,"text":"x"},{"_id":2}]')
    expect(tableText(t({ rows: r, headers: false }), 'json')).toBe('[[1,"x"],[2,null]]')
    expect(tableText(t({ names: ['text'], rows: [[v('x')], [v('y')]], headers: false }), 'json')).toBe('["x","y"]')
  })

  it('writes old UUIDs in the byte order of the connection', () => {
    const text = '00112233-4455-6677-8899-aabbccddeeff'
    const u = legacyUuid(uuidBytes(text)!, 'csharp')
    expect(tableText(t({ names: ['id'], rows: [[v(u)]], headers: false, uuids: 'csharp' }), 'csv')).toBe(`${text}\n`)
  })
})
