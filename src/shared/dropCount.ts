import { eachLimited } from './listLoader'

/** What a drop will delete, filled in while it is being counted. */
export interface DropCount {
  /** Collections (not views) found, once known. */
  collections?: number
  /** Documents counted so far. */
  documents: number
  /** Collections whose documents could not be counted. */
  unknown: number
  done: boolean
}

export interface DropCounter {
  /** Collections without views; null when they cannot be listed. */
  list: (db: string) => Promise<string[] | null>
  /** Number of documents; negative or a rejection = not known. */
  count: (db: string, coll: string) => Promise<number>
}

/** Counts whole databases, or the given collections of one, a few at a time. */
export async function countDrop(
  target: { dbs: readonly string[] } | { db: string; colls: readonly string[] },
  api: DropCounter,
  report: (c: DropCount) => void,
  cancelled: () => boolean = () => false
): Promise<DropCount> {
  const c: DropCount = { documents: 0, unknown: 0, done: false }
  const tell = (): void => {
    if (!cancelled()) report({ ...c })
  }
  const all: [string, string][] = []
  if ('colls' in target) all.push(...target.colls.map((x): [string, string] => [target.db, x]))
  else {
    let listed = true
    await eachLimited(target.dbs, 4, async (db) => {
      const names = await api.list(db).catch(() => null)
      if (names) all.push(...names.map((x): [string, string] => [db, x]))
      else listed = false
    }, cancelled)
    if (!listed) c.unknown++
  }
  c.collections = 'colls' in target || !c.unknown ? all.length : undefined
  tell()
  await eachLimited(all, 6, async ([db, coll]) => {
    const n = await api.count(db, coll).catch(() => -1)
    if (n >= 0) c.documents += n
    else c.unknown++
  }, cancelled)
  c.done = true
  tell()
  return c
}

/** "about 12,345", "counting…", "at least 200 (2 collections could not be counted)", "not known". */
export function documentsText(c: DropCount): string {
  const n = c.documents.toLocaleString('en-US')
  if (!c.done) return 'counting…'
  if (!c.unknown) return c.documents ? `about ${n}` : 'none'
  return c.documents ? `at least ${n} (not everything could be counted)` : 'not known (could not be counted)'
}
