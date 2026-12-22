import { EJSON, serialize } from 'bson'
import { isPlainDoc } from '@shared/bsonValue'
import type { Doc } from '@shared/api'

/** Field-level diff of two decoded documents, for Change History. Diff & Sync compares the bytes (see walk.ts). */

export interface DocDiff {
  segs: string[]
  /** `added` = only in the target, `removed` = only in the source. */
  kind: 'added' | 'removed' | 'changed'
  source?: unknown
  target?: unknown
}

type Shape = 'array' | 'doc' | 'leaf'
const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)
const canonical = (v: unknown): string => EJSON.stringify({ v } as Doc, { relaxed: false })
const shape = (v: unknown): Shape => (Array.isArray(v) ? 'array' : isPlainDoc(v) ? 'doc' : 'leaf')

function sameBytes(a: Doc, b: Doc): boolean {
  try {
    return Buffer.from(serialize(a)).equals(Buffer.from(serialize(b)))
  } catch {
    return false
  }
}

/**
 * Field-level diff from `a` (source) to `b` (target): objects by field name (field order is ignored),
 * arrays element by element, leaves by canonical EJSON (so the BSON type matters). At most `max` diffs are
 * returned; `total` counts all of them.
 */
export function diffDocs(a: Doc, b: Doc, max = Infinity): { diffs: DocDiff[]; total: number } {
  const diffs: DocDiff[] = []
  let total = 0
  if (sameBytes(a, b)) return { diffs, total }
  const push = (d: DocDiff): void => {
    total++
    if (diffs.length < max) diffs.push(d)
  }
  const walk = (x: unknown, y: unknown, segs: string[]): void => {
    const sx = shape(x)
    const sy = shape(y)
    if (sx === 'doc' && sy === 'doc') {
      const dx = x as Doc
      const dy = y as Doc
      for (const k of Object.keys(dx)) {
        if (has(dy, k)) walk(dx[k], dy[k], [...segs, k])
        else push({ segs: [...segs, k], kind: 'removed', source: dx[k] })
      }
      for (const k of Object.keys(dy)) if (!has(dx, k)) push({ segs: [...segs, k], kind: 'added', target: dy[k] })
    } else if (sx === 'array' && sy === 'array') {
      const ax = x as unknown[]
      const ay = y as unknown[]
      for (let i = 0; i < Math.max(ax.length, ay.length); i++) {
        const s = [...segs, String(i)]
        if (i >= ay.length) push({ segs: s, kind: 'removed', source: ax[i] })
        else if (i >= ax.length) push({ segs: s, kind: 'added', target: ay[i] })
        else walk(ax[i], ay[i], s)
      }
    } else if (canonical(x) !== canonical(y)) push({ segs, kind: 'changed', source: x, target: y })
  }
  walk(a, b, [])
  return { diffs, total }
}
