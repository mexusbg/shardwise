import { describe, expect, it } from 'vitest'
import type { CollectionInfo } from '@shared/api'
import { filterMatches, isTreeRow, selectableSiblings, treeKey, treeRows } from '@shared/treeKeys'
import type { TreeInput, TreeRow } from '@shared/treeKeys'

const colls = (...names: string[]): CollectionInfo[] => names.map((name) => ({ name, type: name.startsWith('v_') ? 'view' : 'collection' }) as CollectionInfo)

const input = (o: Partial<TreeInput> = {}): TreeInput => ({
  conns: [
    { connId: 'c1', name: 'Local', databases: [{ name: 'admin' }, { name: 'shop' }, { name: 'empty' }] },
    { connId: 'c2', name: 'Remote', databases: [{ name: 'logs' }] }
  ],
  expanded: { c1: true, 'c1/shop': true },
  lists: { 'c1/shop': colls('orders', 'users', 'v_top'), 'c1/empty': [], 'c2/logs': colls('orders_log') },
  filter: '',
  ...o
})

const rows = (o: Partial<TreeInput> = {}): TreeRow[] => treeRows(input(o)).filter(isTreeRow)
const keys = (o: Partial<TreeInput> = {}): string[] => treeRows(input(o)).map((r) => r.key)

describe('visible tree rows', () => {
  it('lists open branches from top to bottom with level and position', () => {
    expect(keys()).toEqual(['c1', 'c1/admin', 'c1/shop', 'c1/shop/orders', 'c1/shop/users', 'c1/shop/v_top', 'c1/empty', 'c2'])
    const r = rows().find((x) => x.key === 'c1/shop/users')!
    expect(r).toMatchObject({ kind: 'coll', level: 3, pos: 2, size: 3, parent: 'c1/shop', connId: 'c1', db: 'shop', view: false })
    expect(rows().find((x) => x.key === 'c1/shop/v_top')?.view).toBe(true)
  })

  it('says when a database is empty, still loading, or the connection has an error', () => {
    expect(keys({ expanded: { c1: true, 'c1/empty': true, 'c1/admin': true } })).toEqual(['c1', 'c1/admin', 'c1/admin!loading', 'c1/shop', 'c1/empty', 'c1/empty!empty', 'c2'])
    const err = treeRows(input({ conns: [{ connId: 'c1', name: 'Local', error: 'not authorized' }] }))
    expect(err[1]).toMatchObject({ kind: 'note', error: true, text: 'not authorized' })
  })

  it('opens every database with a match, also one that was never opened in the tree', () => {
    expect(keys({ expanded: { c1: true }, filter: 'Order' })).toEqual(['c1', 'c1/shop', 'c1/shop/orders', 'c2', 'c2/logs', 'c2/logs/orders_log'])
  })

  it('keeps a database whose own name matches, with all its collections', () => {
    expect(keys({ filter: 'shop' })).toEqual(['c1', 'c1/shop', 'c1/shop/orders', 'c1/shop/users', 'c1/shop/v_top', 'c2'])
    expect(keys({ filter: 'zzz' })).toEqual(['c1', 'c2'])
  })

  it('understands "db.collection"', () => {
    expect(filterMatches('shop', 'orders', 'shop.ord')).toBe(true)
    expect(filterMatches('shop', 'orders', 'log.ord')).toBe(false)
    expect(filterMatches('shop', 'orders', ' ')).toBe(true)
  })
})

describe('tree keys', () => {
  const r = rows()
  it('arrows, Home, End and Page keys select the row they reach and stop at the ends', () => {
    expect(treeKey(r, 'c1', { key: 'ArrowDown' })).toEqual({ do: 'select', key: 'c1/admin' })
    expect(treeKey(r, 'c1', { key: 'ArrowUp' })).toEqual({ do: 'select', key: 'c1' })
    expect(treeKey(r, 'c1/shop/users', { key: 'Home' })).toEqual({ do: 'select', key: 'c1' })
    expect(treeKey(r, 'c1', { key: 'End' })).toEqual({ do: 'select', key: 'c2' })
    expect(treeKey(r, 'c1/admin', { key: 'PageDown' })).toEqual({ do: 'select', key: 'c2' })
    expect(treeKey(r, null, { key: 'ArrowDown' })).toEqual({ do: 'select', key: 'c1' })
    expect(treeKey(r, 'gone', { key: 'ArrowUp' })).toEqual({ do: 'select', key: 'c2' })
    expect(treeKey([], null, { key: 'ArrowDown' })).toBeNull()
  })

  it('Right opens, then goes in; Left closes, then goes out', () => {
    expect(treeKey(r, 'c1/admin', { key: 'ArrowRight' })).toEqual({ do: 'expand', key: 'c1/admin', open: true })
    expect(treeKey(r, 'c1/shop', { key: 'ArrowRight' })).toEqual({ do: 'select', key: 'c1/shop/orders' })
    expect(treeKey(r, 'c1/shop/orders', { key: 'ArrowRight' })).toBeNull()
    expect(treeKey(r, 'c1/shop/users', { key: 'ArrowLeft' })).toEqual({ do: 'select', key: 'c1/shop' })
    expect(treeKey(r, 'c1/shop', { key: 'ArrowLeft' })).toEqual({ do: 'expand', key: 'c1/shop', open: false })
    expect(treeKey(r, 'c1/admin', { key: 'ArrowLeft' })).toEqual({ do: 'select', key: 'c1' })
    expect(treeKey(r, 'c2', { key: 'ArrowLeft' })).toBeNull()
  })

  it('Enter opens; Ctrl moves without selecting, Space picks, Shift extends', () => {
    expect(treeKey(r, 'c1/shop/users', { key: 'Enter' })).toEqual({ do: 'open', key: 'c1/shop/users' })
    expect(treeKey(r, 'c1/shop/orders', { key: 'ArrowDown', ctrl: true })).toEqual({ do: 'cursor', key: 'c1/shop/users' })
    expect(treeKey(r, 'c1/shop/users', { key: ' ' })).toEqual({ do: 'pick', key: 'c1/shop/users' })
    expect(treeKey(r, 'c1/shop/users', { key: ' ', ctrl: true })).toEqual({ do: 'pick', key: 'c1/shop/users' })
    expect(treeKey(r, 'c1/shop/orders', { key: 'ArrowDown', shift: true })).toEqual({ do: 'range', key: 'c1/shop/users' })
  })

  it('leaves other keys and shortcuts alone', () => {
    expect(treeKey(r, 'c1', { key: 'Enter', ctrl: true })).toBeNull()
    expect(treeKey(r, 'c1', { key: 'F2' })).toBeNull()
  })

  it('selects together only rows of one database or one connection', () => {
    expect(selectableSiblings(r, 'c1/shop/users')).toEqual(['c1/shop/orders', 'c1/shop/users', 'c1/shop/v_top'])
    expect(selectableSiblings(r, 'c1/shop')).toEqual(['c1/admin', 'c1/shop', 'c1/empty'])
    expect(selectableSiblings(r, 'c1')).toEqual([])
  })
})
