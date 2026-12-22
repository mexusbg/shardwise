import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import ExcelJS from 'exceljs'
import { Binary, Decimal128, Double, EJSON, Int32, Long, ObjectId } from 'bson'
import type { CsvImportOptions, Doc, XlsxImportOptions } from '@shared/api'
import { SPREADSHEET_CLIPBOARD, sniffDelimiter, toDelimited } from '@shared/delimited'
import { changesPerRun, expandNames, numbered, safeFileName } from '@shared/fileNames'
import { LossNotes } from '@shared/lossNotes'
import { ODate, ODoc, toPlainDoc } from '@shared/orderedDoc'
import { autoValue, convertText } from '@shared/textValues'
import type { TextValueOptions } from '@shared/textValues'
import { previewCsv, readCsvDocs } from '../src/main/transfer/csv'
import { createXlsxSink, previewXlsx, readXlsxDocs } from '../src/main/transfer/xlsx'

const canon = (v: unknown): string => EJSON.stringify({ v } as never, { relaxed: false }).slice(5, -1)
let dir: string
beforeAll(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'shardwise-delim-'))
})
afterAll(() => fs.rm(dir, { recursive: true, force: true }))

describe('toDelimited', () => {
  it('finds the columns and writes CSV', () => {
    const docs: Doc[] = [
      { _id: new Int32(1), a: { b: 'x,y' }, d: new Date(0) },
      { _id: new Int32(2), a: { c: 'say "hi"' }, l: [new Int32(1), 'z'], n: null }
    ]
    expect(toDelimited(docs)).toBe('_id,a.b,d,a.c,l,n\n1,"x,y",1970-01-01T00:00:00.000Z,,,\n2,,,"say ""hi""","[1,""z""]",\n')
    expect(toDelimited([])).toBe('')
  })

  it('writes rows spreadsheets paste', () => {
    expect(toDelimited([{ a: 'one\ttwo', b: 'line\nbreak' }, { a: 'x', b: new Double(1.5) }], SPREADSHEET_CLIPBOARD)).toBe('a\tb\r\n"one\ttwo"\t"line\nbreak"\r\nx\t1.5\r\n')
  })

  it('keeps a value next to nested documents of the same name', () => {
    expect(toDelimited([{ a: 'plain' }, { a: { b: new Int32(1) } }])).toBe('a,a.b\nplain,\n,1\n')
  })

  it('follows the options', () => {
    const d = [{ t: "it's", n: null, e: '', m: 'NULL', c: 'a\nb\\' }]
    const fields = ['t', 'n', 'e', 'm', 'c', 'missing']
    expect(toDelimited(d, { fields, header: false, quote: "'", nullText: 'NULL', quoteEmpty: true, escapeControl: true, recordSeparator: '\r\n' })).toBe("'it''s',NULL,'','NULL',a\\nb\\\\,\r\n")
    expect(toDelimited(d, { fields: ['t'], quote: "'", escape: 'backslash', headerNames: { t: 'Text' } })).toBe("Text\n'it\\'s'\n")
    expect(toDelimited([{ a: 'x', b: new Int32(1) }], { quoteAll: true, delimiter: 'tab' })).toBe('"a"\t"b"\n"x"\t"1"\n')
  })

  it('says what the text cannot show', () => {
    const notes = new LossNotes()
    toDelimited([{ a: null, b: '' }], {}, notes)
    toDelimited([{ a: 'x,y' }], { quote: '' }, notes)
    toDelimited([{ a: '=1+1' }], { guardFormulas: true }, notes)
    toDelimited([new ODoc([['a', new ODate(8640000000000001n)]])], {}, notes)
    expect([notes.count('emptyCells'), notes.count('noQualifier'), notes.count('formulaGuard'), notes.count('farDateText')]).toEqual([2, 1, 1, 1])
    expect(toDelimited([{ a: '=1+1', n: new Int32(-1) }], { guardFormulas: true })).toBe("a,n\n'=1+1,-1\n")
  })

  it('guards column names too, and leaves signed numbers alone', () => {
    const notes = new LossNotes()
    expect(toDelimited([{ '=cmd()': 1, '-5': 2 }], { guardFormulas: true }, notes)).toBe("'=cmd(),-5\n1,2\n")
    expect(notes.count('formulaGuard')).toBe(1)
    expect(toDelimited([{ a: 1 }], { guardFormulas: true, headerNames: { a: '@a' } })).toBe("'@a\n1\n")
    for (const v of ['-5', '+1.5', '-1,25', '-1.234,5', '-2e10', '+359881234567', '5-3', 'a=b']) expect(toDelimited([{ v }], { guardFormulas: true, header: false, delimiter: ';' }), v).toBe(`${v}\n`)
    for (const v of ['-1+2', '+a1', '-', '--1', '＝1+1', '＠x']) expect(toDelimited([{ v }], { guardFormulas: true, header: false }), v).toBe(`'${v}\n`)
    expect(toDelimited([{ v: '\n=1' }], { guardFormulas: true, header: false })).toBe(`"'\n=1"\n`)
    expect(toDelimited([{ '=a': '=1' }])).toBe('=a\n=1\n')
  })

  it('a copy for spreadsheets is guarded; numbers and dates stay as they are', () => {
    const doc = { t: '=HYPERLINK("x")', n: new Int32(-5), d: new Double(-1.5), l: Long.fromNumber(-7), m: Decimal128.fromString('-2.50'), w: new Date(Date.UTC(1960, 0, 1)), s: '-5' }
    expect(toDelimited([doc], SPREADSHEET_CLIPBOARD).split('\r\n')[1]).toBe(`"'=HYPERLINK(""x"")"\t-5\t-1.5\t-7\t-2.50\t1960-01-01T00:00:00.000Z\t-5`)
    expect(toDelimited([{ '+a': 1 }], SPREADSHEET_CLIPBOARD)).toBe("'+a\r\n1\r\n")
  })

  it('guesses the delimiter', () => {
    expect(sniffDelimiter('a;b;c\n1,5;2;3\n')).toBe(';')
    expect(sniffDelimiter('a\tb\nx, y\tz\n')).toBe('\t')
    expect(sniffDelimiter('a,b\n"x;y;z",1\n')).toBe(',')
    expect(sniffDelimiter('single\ncolumn\n')).toBe(',')
  })
})

describe('typed values from text', () => {
  const t = (s: string, type: Parameters<typeof convertText>[1], o?: TextValueOptions): string => canon(convertText(s, type, o))

  it('reads every number type and refuses what does not fit', () => {
    expect(t('5', 'int32')).toBe(canon(new Int32(5)))
    expect(t('5.0', 'int32')).toBe(canon(new Int32(5)))
    expect(() => convertText('2147483648', 'int32')).toThrow(/does not fit into Int32/)
    expect(() => convertText('1.5', 'long')).toThrow(/not a whole number/)
    expect(t('9223372036854775807', 'long')).toBe('{"$numberLong":"9223372036854775807"}')
    expect(() => convertText('9223372036854775808', 'long')).toThrow(/Int64/)
    expect(t('1', 'double')).toBe('{"$numberDouble":"1.0"}')
    expect(t('NaN', 'double')).toBe('{"$numberDouble":"NaN"}')
    expect(t('1.10', 'decimal')).toBe(canon(Decimal128.fromString('1.10')))
    expect(t('1.234.567,25', 'decimal', { decimalComma: true })).toBe(canon(Decimal128.fromString('1234567.25')))
    expect(t('1 234,5', 'double', { decimalComma: true })).toBe('{"$numberDouble":"1234.5"}')
    expect(() => convertText('1,5', 'number')).toThrow(/not a number/)
    expect(() => convertText('0x10', 'number')).toThrow(/not a number/)
    expect(t('123456789012', 'number')).toBe('{"$numberLong":"123456789012"}')
  })

  it('reads UUIDs', () => {
    const want = canon(new Binary(Buffer.from('0f8fad5bd9cb469fa165708677289a0e', 'hex'), 4))
    for (const s of ['0f8fad5b-d9cb-469f-a165-708677289a0e', '{0F8FAD5B-D9CB-469F-A165-708677289A0E}', '0f8fad5bd9cb469fa165708677289a0e']) expect(t(s, 'uuid')).toBe(want)
    expect(() => convertText('0f8fad5b', 'uuid')).toThrow(/not a UUID/)
  })

  it('reads dates in the chosen order and refuses days that do not exist', () => {
    const iso = (s: string, o: TextValueOptions): string => (convertText(s, 'date', o) as Date).toISOString()
    const dmy: TextValueOptions = { dateOrder: 'dmy', zone: 'utc' }
    expect(iso('03.04.2026', dmy)).toBe('2026-04-03T00:00:00.000Z')
    expect(iso('03/04/2026', { dateOrder: 'mdy', zone: 'utc' })).toBe('2026-03-04T00:00:00.000Z')
    expect(iso('2026/4/3', { dateOrder: 'ymd', zone: 'utc' })).toBe('2026-04-03T00:00:00.000Z')
    expect(iso('3.4.26 г. 7:05', dmy)).toBe('2026-04-03T07:05:00.000Z')
    expect(iso('03/04/2026 12:30:15.5 PM', dmy)).toBe('2026-04-03T12:30:15.500Z')
    expect(iso('03/04/2026 12:30 am', dmy)).toBe('2026-04-03T00:30:00.000Z')
    expect(iso('03.04.2026 10:00 +02:00', dmy)).toBe('2026-04-03T08:00:00.000Z')
    expect(iso('2026-04-03', dmy)).toBe('2026-04-03T00:00:00.000Z')
    expect(convertText('03.04.2026 10:00', 'date', { dateOrder: 'dmy', zone: 'local' })).toEqual(new Date(2026, 3, 3, 10))
    for (const s of ['31.02.2026', '13/13/2026', '29.02.2025', '1.2.2026 25:00', 'x']) expect(() => convertText(s, 'date', dmy), s).toThrow(/not a date/)
    expect(() => convertText('2026-02-31', 'date')).toThrow(/not a date/)
    expect((convertText('2026-04-03T10:00', 'date', { zone: 'utc' }) as Date).toISOString()).toBe('2026-04-03T10:00:00.000Z')
  })

  it('automatic values never change what the text says', () => {
    for (const s of ['+359881234567', '007', '1e5', '123456789012345678901234567890', '1.', '0123456789', 'Infinity', '2026-02-31', '1,5']) expect(autoValue(s), s).toBe(s)
    expect(canon(autoValue('-12'))).toBe('{"$numberInt":"-12"}')
    expect(canon(autoValue('3000000000'))).toBe('{"$numberLong":"3000000000"}')
    expect(canon(autoValue('0.1'))).toBe('{"$numberDouble":"0.1"}')
    expect(canon(autoValue('1.5e+300'))).toBe('{"$numberDouble":"1.5e+300"}')
    expect(canon(autoValue('1,5', { decimalComma: true }))).toBe('{"$numberDouble":"1.5"}')
    // With a decimal comma, dots and spaces group digits only where a comma shows it.
    for (const s of ['192.168.100.200', '888 123 456', '1.234', '1.234.567', '12 345']) expect(autoValue(s, { decimalComma: true }), s).toBe(s)
    expect(canon(autoValue('1.234,56', { decimalComma: true }))).toBe('{"$numberDouble":"1234.56"}')
    expect(canon(autoValue('1 234,5', { decimalComma: true }))).toBe('{"$numberDouble":"1234.5"}')
    expect(canon(autoValue('-1234', { decimalComma: true }))).toBe('{"$numberInt":"-1234"}')
    expect(canon(convertText('1.234', 'number', { decimalComma: true }))).toBe('{"$numberInt":"1234"}')
    expect(autoValue('03.04.2026', { dateOrder: 'dmy', zone: 'utc' })).toEqual(new Date(Date.UTC(2026, 3, 3)))
  })
})

describe('CSV import options', () => {
  const load = async (text: string, o: Partial<CsvImportOptions> = {}): Promise<{ docs: Doc[]; errors: string[]; remarks: string[] }> => {
    const p = join(dir, 'in.csv')
    await fs.writeFile(p, text)
    const src = readCsvDocs(p, { delimiter: ',', columnTypes: {}, ...o })
    const docs: Doc[] = []
    const errors: string[] = []
    for await (const i of src) i.doc ? docs.push(EJSON.deserialize(EJSON.serialize(toPlainDoc(i.doc)) as Doc) as Doc) : errors.push(i.error!)
    return { docs, errors, remarks: src.remarks?.() ?? [] }
  }

  it('skips lines, takes files without a header, and names columns', async () => {
    expect((await load('Report\r\n\r\na,b\r\n1,2\r\n', { skipLines: 2 })).docs).toEqual([{ a: 1, b: 2 }])
    expect((await load('1,2\n3,4,5\n', { header: false })).docs).toEqual([{ field1: 1, field2: 2 }, { field1: 3, field2: 4, field3: 5 }])
    expect((await load('1,2\n', { header: false, columns: ['x', 'y.z'] })).docs).toEqual([{ x: 1, y: { z: 2 } }])
    expect((await load('a,b\n1,2\n', { columns: ['x'] })).docs).toEqual([{ x: 1, b: 2 }])
  })

  it('does not lose columns with the same name or cells without one', async () => {
    const r = await load('a,a\n1,2,3\n')
    expect(r.docs).toEqual([{ a: 1, a_2: 2 }])
    expect(r.remarks.join('\n')).toMatch(/also called "a".*"a_2"[\s\S]*more cells than the header/)
  })

  it('tells empty cells, empty texts and null apart when asked to', async () => {
    const text = 'a,b,c,d\n,"",NULL,"NULL"\n'
    expect((await load(text)).docs).toEqual([{ c: 'NULL', d: 'NULL' }])
    expect((await load(text, { empty: 'omit', nullText: 'NULL' })).docs).toEqual([{ b: '', c: null, d: 'NULL' }])
    expect((await load(text, { empty: 'null' })).docs).toEqual([{ a: null, b: '', c: 'NULL', d: 'NULL' }])
    expect((await load(text, { empty: 'string' })).docs).toEqual([{ a: '', b: '', c: 'NULL', d: 'NULL' }])
  })

  it('reads other qualifiers, escapes and separators', async () => {
    expect((await load("a|b\r'x|y'|'it\\'s'\r", { delimiter: '|', quote: "'", escape: 'backslash', recordSeparator: '\r' })).docs).toEqual([{ a: 'x|y', b: "it's" }])
    expect((await load('a\n5" tube\n', { quote: '' })).docs).toEqual([{ a: '5" tube' }])
    expect((await load('a\nx\\ny\\\\n\n', { escapeControl: true })).docs).toEqual([{ a: 'x\ny\\n' }])
  })

  it('reads back what toDelimited writes', async () => {
    const docs: Doc[] = [{ a: 'x\ny\t"z"\\', b: null, c: '' }, { a: 'NULL', b: 'q' }]
    for (const o of [{ quote: '"' as const }, { quote: "'" as const, escape: 'backslash' as const }, { quote: '"' as const, escapeControl: true, recordSeparator: '\r\n' as const }]) {
      const text = toDelimited(docs, { ...o, fields: ['a', 'b', 'c'], nullText: 'NULL', quoteEmpty: true })
      expect((await load(text, { ...o, nullText: 'NULL', empty: 'omit' })).docs, text).toEqual(docs)
    }
  })

  it('names the row and column of values that do not convert', async () => {
    const r = await load('n\n1\nx\n', { columnTypes: { n: 'int32' } })
    expect(r.docs).toHaveLength(1)
    expect(r.errors).toEqual(["Row 3: column 'n': 'x' is not a number"])
    const p = await previewCsv(join(dir, 'in.csv'), { delimiter: ',', columnTypes: { n: 'int32' } })
    expect(p.errors).toHaveLength(1)
  })
})

describe('Excel options', () => {
  const path = (): string => join(dir, `${Math.random().toString(36).slice(2)}.xlsx`)

  it('writes formats, widths and a bold header, and goes on in a further sheet', async () => {
    const p = path()
    const sheets: string[] = []
    const docs: Doc[] = [{ a: new Double(1.5), i: new Int32(1000), d: new Date(Date.UTC(2026, 0, 2)), s: 'a long text here' }, { a: 'x' }, { a: 'y' }]
    const sink = createXlsxSink(p, ['a', 'i', 'd', 's'], 'data', { headerNames: { a: 'Amount' }, numberFormat: '#,##0.00', integerFormat: '#,##0', dateFormat: 'dd.mm.yyyy', width: 'auto', sample: docs, maxRows: 3, onSheet: (n) => sheets.push(n) })
    for (const d of docs) await sink.write(d)
    await sink.close()
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(p)
    expect(wb.worksheets.map((w) => [w.name, w.rowCount])).toEqual([['data', 3], ['data (2)', 2]])
    expect(sheets).toEqual(['data (2)'])
    const ws = wb.worksheets[0]
    expect(ws.getCell('A1').value).toBe('Amount')
    expect(ws.getCell('A1').font?.bold).toBe(true)
    expect([ws.getCell('A2').numFmt, ws.getCell('B2').numFmt, ws.getCell('C2').numFmt]).toEqual(['#,##0.00', '#,##0', 'dd.mm.yyyy'])
    expect(ws.getColumn(4).width).toBe(18)
  })

  it('shows the time of dates by default and says what does not fit', async () => {
    const p = path()
    const notes = new LossNotes()
    const sink = createXlsxSink(p, ['d', 'o', 't', 'c'], 's', {}, notes)
    await sink.write({ d: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)), o: new Date(Date.UTC(1850, 0, 1)), t: 'x'.repeat(40000), c: 'a\u0001b' })
    await sink.close()
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(p)
    expect(wb.worksheets[0].getCell('A2').numFmt).toMatch(/hh:mm:ss/)
    expect(wb.worksheets[0].getCell('B2').value).toBe('1850-01-01T00:00:00.000Z')
    expect(wb.worksheets[0].getCell('D2').value).toBe('ab')
    expect([notes.count('xlsxDateText'), notes.count('xlsxCut'), notes.count('xlsxControl')]).toEqual([1, 1, 1])
    expect(() => createXlsxSink(p, Array.from({ length: 16385 }, (_, i) => `f${i}`), 's')).toThrow(/16,384 columns/)
  })

  it('imports with skipped lines, no header and typed columns', async () => {
    const p = path()
    const wb = new ExcelJS.Workbook()
    wb.addWorksheet('one').addRows([['Report'], ['id', 'when', 'n'], ['650000000000000000000001', '03.04.2026', 5], [null, null, 7]])
    wb.addWorksheet('two').addRow(['x'])
    await wb.xlsx.writeFile(p)
    const o: XlsxImportOptions = { skipLines: 1, columnTypes: { id: 'objectId', when: 'date', n: 'long' }, dateOrder: 'dmy', zone: 'utc', empty: 'null' }
    const src = readXlsxDocs(p, o)
    const docs: string[] = []
    for await (const i of src) docs.push(canon(i.doc ? toPlainDoc(i.doc) : i.error))
    expect(docs[0]).toBe(canon({ id: new ObjectId('650000000000000000000001'), when: new Date(Date.UTC(2026, 3, 3)), n: Long.fromNumber(5) }))
    expect(docs[1]).toBe(canon({ id: null, when: null, n: Long.fromNumber(7) }))
    expect(src.remarks?.()).toEqual(['The workbook has 2 sheets: only "one" is imported'])
    expect((await previewXlsx(p, { columnTypes: {}, header: false, sheet: 'two' })).sample).toEqual([{ field1: 'x' }])
  })
})

describe('file names', () => {
  it('makes names every system accepts', () => {
    expect(['a:b/c', 'nul', 'COM1.x', 'x. ', '', 'Ок'].map(safeFileName)).toEqual(['a_b_c', '_nul', '_COM1.x', 'x_', '_', 'Ок'])
  })

  it('expands placeholders in local time', () => {
    const c = { now: new Date(2026, 11, 5, 7, 8, 9), connection: 'a/b', database: 'd', collection: 'c' }
    expect(expandNames('{connection}_{database}.{collection} {date} {time} {counter} {other}', c)).toBe('a_b_d.c 2026-12-05 07-08-09 {counter} {other}')
    expect([changesPerRun('{date}'), changesPerRun('{time}'), changesPerRun('x{counter}')]).toEqual([false, true, true])
  })

  it('numbers names before the ending', () => {
    expect(['C:\\a.b\\x.json', '/t/x.archive.gz', '/t.d/x', '.hidden'].map((p) => numbered(p, 2))).toEqual(['C:\\a.b\\x (2).json', '/t/x (2).archive.gz', '/t.d/x (2)', '.hidden (2)'])
  })
})
