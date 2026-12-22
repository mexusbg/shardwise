import { describe, expect, it } from 'vitest'
import { countDrop, documentsText } from '@shared/dropCount'
import type { DropCount } from '@shared/dropCount'

const data: Record<string, Record<string, number>> = { shop: { orders: 1200, users: 34 }, logs: { events: 5 } }
const api = {
  list: async (db: string) => (data[db] ? Object.keys(data[db]) : null),
  count: async (db: string, coll: string) => {
    if (coll === 'secret') throw new Error('not authorized')
    return data[db]?.[coll] ?? -1
  }
}

describe('what a drop deletes', () => {
  it('counts the documents of whole databases', async () => {
    const seen: DropCount[] = []
    const c = await countDrop({ dbs: ['shop', 'logs'] }, api, (x) => seen.push(x))
    expect(c).toEqual({ collections: 3, documents: 1239, unknown: 0, done: true })
    expect(seen[0]).toMatchObject({ collections: 3, done: false })
    expect(documentsText(seen[0])).toBe('counting…')
    expect(documentsText(c)).toBe('about 1,239')
  })

  it('never shows a number as complete when something could not be counted', async () => {
    const c = await countDrop({ db: 'shop', colls: ['users', 'secret'] }, api, () => {})
    expect(documentsText(c)).toBe('at least 34 (not everything could be counted)')
    const none = await countDrop({ dbs: ['gone'] }, api, () => {})
    expect(none.collections).toBeUndefined()
    expect(documentsText(none)).toBe('not known (could not be counted)')
    expect(documentsText({ documents: 0, unknown: 0, done: true })).toBe('none')
  })

  it('stops reporting when the dialog is gone', async () => {
    const seen: DropCount[] = []
    await countDrop({ dbs: ['shop'] }, api, (x) => seen.push(x), () => true)
    expect(seen).toEqual([])
  })
})
