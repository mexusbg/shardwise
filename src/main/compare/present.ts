import type { Db } from 'mongodb'
import { isAccessError } from '../copy/errors'
import type { CompareState, Side } from './state'

/**
 * The server answers a query on a collection that does not exist like one on an empty collection. Diff & Sync looks
 * the collections up instead: "nothing there" must never read as "delete everything on the other side".
 */

/** `unknown`: this user may not even list the names of the collections it can read. */
export type Present = { type: string; uuid?: string; /** Has a collation of its own. */ collated?: boolean } | 'unknown' | null

async function lookUp(db: Db, name: string): Promise<Present> {
  try {
    const c = (await db.listCollections({ name }).toArray())[0] as { type?: string; options?: { collation?: { locale?: string } }; info?: { uuid?: unknown } } | undefined
    if (!c) return null
    const locale = c.options?.collation?.locale
    return { type: c.type ?? 'collection', ...(c.info?.uuid ? { uuid: String(c.info.uuid) } : {}), ...(locale && locale !== 'simple' ? { collated: true } : {}) }
  } catch (e) {
    if (!isAccessError(e as Error)) throw e
  }
  try {
    const c = (await db.listCollections({ name }, { nameOnly: true, authorizedCollections: true }).toArray())[0]
    return c ? { type: c.type ?? 'collection' } : null
  } catch (e) {
    if (!isAccessError(e as Error)) throw e
    return 'unknown'
  }
}

export const nameOf = (st: CompareState, which: Side): string => `${st.side(which).db}.${st.side(which).coll}`

const both = async (st: CompareState): Promise<Record<Side, Present>> => {
  const one = (which: Side): Promise<Present> => lookUp(st.client(which).db(st.side(which).db), st.side(which).coll)
  const [source, target] = await Promise.all([one('source'), one('target')])
  return { source, target }
}

/** Before a comparison: both collections must exist. */
export async function findBoth(st: CompareState): Promise<void> {
  const now = await both(st)
  for (const which of ['source', 'target'] as const) if (!now[which]) throw new Error(`The ${which} collection ${nameOf(st, which)} does not exist`)
  st.present = now
}

/** After a comparison and before a sync: are these still the same two collections? */
export async function stillThere(st: CompareState): Promise<void> {
  const now = await both(st)
  for (const which of ['source', 'target'] as const) {
    const [a, b] = [st.present?.[which], now[which]]
    if (!b) throw new Error(`The ${which} collection ${nameOf(st, which)} no longer exists. Nothing was written`)
    if (!a || a === 'unknown' || b === 'unknown') continue
    if (a.type !== b.type || (a.uuid && b.uuid && a.uuid !== b.uuid)) throw new Error(`The ${which} collection ${nameOf(st, which)} was replaced by another one of this name after it was compared. Nothing was written; compare again`)
  }
}
