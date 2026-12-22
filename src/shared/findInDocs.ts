import { bsonTypeOf, cellText, isPlainDoc } from './bsonValue'
import { joinPath } from './docPaths'
import type { UuidOrder } from './uuid'

/** A value of a shown document that contains the text. */
export interface DocMatch {
  /** Position of the document in the page. */
  row: number
  /** Field names (and array positions) from the document to the value. */
  segs: string[]
}

export const FIND_MAX = 10_000

/** Values that contain `text`, in the order of the documents, as the table and list show them; at most FIND_MAX. */
export function findInDocs(docs: readonly unknown[], text: string, o: { matchCase?: boolean; uuids?: UuidOrder } = {}): DocMatch[] {
  const needle = o.matchCase ? text : text.toLowerCase()
  const out: DocMatch[] = []
  if (!needle) return out
  const walk = (v: unknown, row: number, segs: string[]): void => {
    if (out.length >= FIND_MAX) return
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, row, [...segs, String(i)]))
    if (isPlainDoc(v)) {
      for (const [k, x] of Object.entries(v)) walk(x, row, [...segs, k])
      return
    }
    const t = bsonTypeOf(v)
    // A date is also found by its exact UTC text, whatever zone and format it is shown in.
    const shown = t === 'date' && !isNaN((v as Date).getTime()) ? `${cellText(v)}\n${(v as Date).toISOString()}` : cellText(v, o.uuids)
    if ((o.matchCase ? shown : shown.toLowerCase()).includes(needle)) out.push({ row, segs })
  }
  docs.forEach((d, i) => walk(d, i, []))
  return out
}

/** Path of the match as the views name it. */
export const matchPath = (m: DocMatch): string => m.segs.reduce<string>((p, s) => joinPath(p, s), '')

/** Next match, starting over at the end. */
export const stepMatch = (at: number, count: number, dir: 1 | -1): number => (count ? (at + dir + count) % count : 0)
