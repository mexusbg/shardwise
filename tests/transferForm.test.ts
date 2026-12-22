import { describe, expect, it } from 'vitest'
import type { ExportRequest, ImportRequest, TransferFormat } from '@shared/api'
import { collectionFor, columnOptions, detectFormat, EXPORT_DEFAULTS, exportRequest, forCollection, IMPORT_DEFAULTS, importDeletesTargetData, importRequest, insertPlaceholder, positive, readOptions, withEnding } from '@shared/transferForm'
import type { Existing, ExportChoice, ExportForm, ImportChoice, ImportForm } from '@shared/transferForm'
import { convertText } from '@shared/textValues'
import { checkExport } from '../src/main/transfer/exportRun'
import { checkImport } from '../src/main/transfer/importRun'

const FORMATS: TransferFormat[] = ['json', 'csv', 'xlsx', 'bson', 'bson-folder', 'bson-archive']
const from: ExportChoice = { connId: 'c1', db: 'shop', collections: ['items'], target: ' C:/out/items.json ' }
const exp = (f: Partial<ExportForm>, c: Partial<ExportChoice> = {}): ExportRequest => exportRequest({ ...EXPORT_DEFAULTS, ...f }, { ...from, ...c })
const into: ImportChoice = { connId: 'c1', db: ' shop ', files: [{ source: 'C:/in/a.csv', collection: ' items ' }], columns: ['id', 'name'] }
const imp = (f: Partial<ImportForm>, c: Partial<ImportChoice> = {}): ImportRequest => importRequest({ ...IMPORT_DEFAULTS, ...f }, { ...into, ...c })

describe('export request of the dialog', () => {
  it('is accepted for every format with the defaults and never overwrites by itself', () => {
    for (const format of FORMATS) {
      const r = exp({ format })
      expect(() => checkExport(r), format).not.toThrow()
      expect(r).toMatchObject({ target: 'C:/out/items.json', ifExists: 'number', collections: ['items'] })
      for (const k of ['pipeline', 'incremental', 'resume', 'moreDatabases', 'fileName', 'query']) expect(r, format).not.toHaveProperty(k)
    }
  })

  it('carries only the options of its format', () => {
    expect(exp({ format: 'csv' })).not.toHaveProperty('xlsx')
    expect(exp({ format: 'csv', fields: ['a', 'b'], nameColumns: true, headerNames: { a: 'First', b: ' ', c: 'Gone' } }).csv).toMatchObject({ fields: ['a', 'b'], headerNames: { a: 'First' } })
    expect(exp({ format: 'csv', allFields: true }).csv).toMatchObject({ fields: [], allFields: true })
    expect(exp({ format: 'csv', allFields: true, fields: ['a'] }).csv).not.toHaveProperty('allFields')
    const xlsx = { ...EXPORT_DEFAULTS.xlsx, dateFormat: 'dd.mm.yyyy' }
    expect(exp({ format: 'xlsx', xlsx }).xlsx).toEqual({ fields: [], boldHeader: true, dateFormat: 'dd.mm.yyyy' })
    expect(exp({ format: 'xlsx', xlsx: { ...xlsx, width: 'fixed', fixedWidth: '' } }).xlsx?.width).toBe(20)
  })

  it('sends the chosen fields that are shown, and none of another collection', () => {
    const f: ExportForm = { ...EXPORT_DEFAULTS, format: 'csv', known: { of: 'items', fields: ['a', 'b'] }, fields: ['b'], nameColumns: true, headerNames: { b: 'Second' } }
    // What the chooser shows is part of the form, so it is still there after a look at another format.
    expect(forCollection({ ...f, format: 'json' }, 'items')).toMatchObject({ known: { fields: ['a', 'b'] }, fields: ['b'] })
    expect(forCollection(f, 'items')).toBe(f)
    expect(exportRequest(forCollection(f, 'items'), from).csv).toMatchObject({ fields: ['b'], headerNames: { b: 'Second' } })
    for (const other of ['users', undefined]) {
      const r = exportRequest(forCollection(f, other), from).csv!
      expect(r.fields).toEqual([])
      expect(r).not.toHaveProperty('headerNames')
    }
    expect(exportRequest({ ...f, nameColumns: false }, from).csv).not.toHaveProperty('headerNames')
  })

  it('dumps: users only for a whole database, oplog only for the whole server', () => {
    const dump = { gzip: true, usersAndRoles: true, wholeServer: false, oplog: true, parallel: '3' }
    expect(exp({ format: 'bson-folder', dump }).bson).toEqual({ gzip: true, parallel: 3 })
    expect(exp({ format: 'bson-folder', dump }, { wholeDb: true }).bson).toEqual({ gzip: true, usersAndRoles: true, parallel: 3 })
    const whole = exp({ format: 'bson-archive', dump: { ...dump, wholeServer: true }, moreDatabases: ['other'] }, { wholeDb: true, query: { filter: { a: 1 } } })
    expect(whole).toMatchObject({ collections: [], bson: { wholeServer: true, oplog: true } })
    expect(whole).not.toHaveProperty('query')
    expect(whole).not.toHaveProperty('moreDatabases')
    expect(() => checkExport(whole)).not.toThrow()
  })

  it('further databases, file names, new documents only', () => {
    const more = exp({ moreDatabases: ['shop', 'other'], fileName: '{database}-{date}' })
    expect(more).toMatchObject({ moreDatabases: ['other'], fileName: '{database}-{date}' })
    expect(() => checkExport(more)).not.toThrow()
    expect(exp({ fileName: 'x' })).not.toHaveProperty('fileName')
    const inc = exp({ incremental: true, incrementalField: ' at ', holdBack: '5' })
    expect(inc.incremental).toEqual({ field: 'at', holdBackMinutes: 5 })
    expect(() => checkExport(inc, 'task')).not.toThrow()
    expect(() => checkExport(inc)).toThrow(/save it as a task/)
    expect(exp({ resume: true }).resume).toBe(true)
  })

  it('a query result ignores what belongs to whole collections', () => {
    const pipeline = { stages: [{ $match: { a: 1 } }] }
    const r = exp({ resume: true, incremental: true, moreDatabases: ['other'] }, { pipeline })
    expect(r.pipeline).toBe(pipeline)
    for (const k of ['resume', 'incremental', 'moreDatabases']) expect(r).not.toHaveProperty(k)
    expect(() => checkExport(r)).not.toThrow()
  })
})

describe('import request of the dialog', () => {
  it('is accepted for every format with the defaults and deletes nothing', () => {
    for (const format of FORMATS) {
      const r = imp({ format })
      expect(() => checkImport(r), format).not.toThrow()
      expect(r).toMatchObject({ db: 'shop', collection: 'items', mode: 'insert', dropFirst: false })
      for (const k of ['clearFirst', 'bypassValidation', 'files']) expect(r, format).not.toHaveProperty(k)
    }
  })

  it('says which requests delete', () => {
    expect(['keep', 'clear', 'drop'].map((existing) => importDeletesTargetData(imp({ existing: existing as Existing })))).toEqual([false, true, true])
    // Tasks saved before "Delete them" existed.
    expect(importDeletesTargetData({ dropFirst: false })).toBe(false)
  })

  it('deleting documents and dropping are separate', () => {
    expect(imp({ existing: 'clear' })).toMatchObject({ clearFirst: true, dropFirst: false })
    expect(imp({ existing: 'drop' })).toMatchObject({ dropFirst: true })
    expect(imp({ existing: 'drop' })).not.toHaveProperty('clearFirst')
    expect(imp({ existing: 'clear', format: 'bson-folder' })).toMatchObject({ clearFirst: true, dropFirst: false })
  })

  it('several files', () => {
    const files = [
      { source: 'a.csv', collection: 'a' },
      { source: 'b.csv', collection: ' b ' }
    ]
    const r = imp({ format: 'csv', names: { id: '_id' } }, { files })
    expect(r.files).toEqual([
      { source: 'a.csv', collection: 'a' },
      { source: 'b.csv', collection: 'b' }
    ])
    // Names go by position: not for files that have their own header.
    expect(r.csv).not.toHaveProperty('columns')
    expect(imp({ format: 'csv', header: false, names: { id: '_id' } }, { files }).csv?.columns).toEqual(['_id', 'name'])
  })

  it('types follow a renamed column', () => {
    const f = { ...IMPORT_DEFAULTS, names: { id: ' _id ', name: '' }, types: { id: 'long' as const, name: 'auto' as const, gone: 'date' as const } }
    expect(columnOptions(f, ['id', 'name'])).toEqual({ columnTypes: { _id: 'long' }, columns: ['_id', 'name'] })
    expect(columnOptions({ ...f, names: {} }, ['id', 'name'])).toEqual({ columnTypes: { id: 'long' } })
  })

  it('reading options leave defaults out and dates explicit', () => {
    expect(readOptions(IMPORT_DEFAULTS).csv).toEqual({ delimiter: ',', columnTypes: {}, quote: '"', escape: 'double', empty: 'omit', dateOrder: 'iso', zone: 'utc' })
    expect(readOptions({ ...IMPORT_DEFAULTS, header: false, skipLines: '2', nullText: 'NULL', decimalComma: true }).xlsx).toMatchObject({ header: false, skipLines: 2, decimalComma: true })
  })

  it('a date that can be read in two ways needs an order', () => {
    expect(() => convertText('03/04/2026', 'date', { dateOrder: 'iso', zone: 'utc' })).toThrow(/order of day and month/)
    expect(convertText('03/04/2026', 'date', { dateOrder: 'dmy', zone: 'utc' })).toEqual(new Date('2026-04-03T00:00:00Z'))
    expect(convertText('2026-04-03', 'date', { dateOrder: 'iso', zone: 'utc' })).toEqual(new Date('2026-04-03T00:00:00Z'))
    // Tasks saved before the option read it as they always did.
    expect(convertText('03/04/2026', 'date', {})).toEqual(new Date('03/04/2026'))
  })

  it('restore options', () => {
    const dump = { gzip: true, usersAndRoles: false, oplogReplay: false, parallel: '2', noIndexes: true, noOptions: false, keepOrder: true, preserveUUID: true }
    expect(imp({ format: 'bson-folder', dump }).bson).toEqual({ gzip: true, parallel: 2, noIndexes: true, keepOrder: true })
    expect(imp({ format: 'bson-folder', dump, existing: 'drop' }, { nsInclude: ['a.b'] }).bson).toMatchObject({ preserveUUID: true, nsInclude: ['a.b'] })
  })
})

describe('names and paths', () => {
  it('formats, endings and collections', () => {
    expect(['a.JSONL', 'b.tsv', 'c.xlsx', 'd.bson', 'd.bson.gz', 'e.archive.gz', 'f.gz', 'g.dat'].map((p) => detectFormat(p, 'csv'))).toEqual(['json', 'csv', 'xlsx', 'bson', 'bson', 'bson-archive', 'bson-archive', 'csv'])
    expect(withEnding('C:/x/a.json', '.csv')).toBe('C:/x/a.csv')
    expect(withEnding('C:/x/a.dat', '.csv')).toBe('C:/x/a.dat')
    expect(collectionFor('C:\\in\\orders.2026.json')).toBe('orders.2026')
    expect(collectionFor('/in/a$b.bson.gz')).toBe('a_b')
  })

  it('puts a placeholder before the ending', () => {
    expect(insertPlaceholder('C:/out/items.json', 'date')).toBe('C:/out/items-{date}.json')
    expect(insertPlaceholder('C:/out/a.archive.gz', 'time')).toBe('C:/out/a-{time}.archive.gz')
    expect(insertPlaceholder('{collection}', 'date')).toBe('{collection}-{date}')
    expect(insertPlaceholder('C:/out/', 'database')).toBe('C:/out/{database}')
    expect(insertPlaceholder('', 'database')).toBe('{database}')
  })

  it('whole numbers', () => {
    expect(['5', ' 7 ', '', '0', '1.5', 'x'].map(positive)).toEqual([5, 7, undefined, undefined, undefined, undefined])
  })
})
