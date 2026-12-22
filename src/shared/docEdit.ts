import { isPlainDoc, parseShellValue } from './bsonValue'
import type { Doc } from './api'
import { issueHit, issueText } from './docIssues'
import type { DocIssue } from './docIssues'
import { docText } from './docText'
import { encodeIpc } from './ipcCodec'
import { restoreNumberTypes } from './plainNumbers'
import { hasOwnBsonType } from './shellSyntax'
import type { UuidOrder } from './uuid'

/**
 * Editing a document as text without touching what was not edited: the text is compared with what the same text
 * meant before the edit, and only the differences are written ($set / $unset). A value the text cannot express
 * exactly therefore never reaches the server by accident.
 */

export interface EditBase {
  text: string
  /** What `text` reads as; differs from the stored document where the text cannot express it. */
  value: Doc
  /** The document as read, for the types of bare numbers. */
  doc: Doc
}

export function editBase(doc: Doc, numbers: 'plain' | 'typed', uuids: UuidOrder = 'stored'): EditBase {
  const text = docText(doc, 'shell', 2, numbers, uuids)
  return { text, doc, value: restoreNumberTypes(parseShellValue(text), doc) as Doc }
}

/** The document the edited text describes; throws with a readable message when it is not one. */
export function readEdited(text: string, base: EditBase): Doc {
  const v = parseShellValue(text.trim() || '{}')
  if (!isPlainDoc(v)) throw new Error('Enter exactly one document { … }')
  return restoreNumberTypes(v, base.doc) as Doc
}

export const sameValue = (a: unknown, b: unknown): boolean => encodeIpc({ v: a }) === encodeIpc({ v: b })

export type WritePlan =
  | { kind: 'none' }
  | {
      kind: 'update'
      set: { path: string[]; value: unknown }[]
      unset: string[][]
      /** New fields that were typed between others but are stored at the end. */
      appended: string[][]
    }
  | { kind: 'replace'; doc: Doc }

export class LossyWriteError extends Error {}

/** Names an update can address with a dot path. */
const addressable = (k: string): boolean => k !== '' && !k.includes('.') && !k.startsWith('$')
/** JavaScript puts these first, so their position says nothing about what the user typed. */
const numberLike = (k: string): boolean => /^(0|[1-9]\d{0,9})$/.test(k)

/** Throws for a value the driver would refuse, with a message that names the place. */
export function assertWritable(v: unknown, path: string[] = []): void {
  if (Array.isArray(v)) return v.forEach((x, i) => assertWritable(x, [...path, String(i)]))
  if (!isPlainDoc(v)) return
  if (hasOwnBsonType(v)) throw new LossyWriteError(`Not saved: ${path.join('.') || 'the document'} would contain a field named _bsontype, which the MongoDB driver cannot write.`)
  for (const [k, x] of Object.entries(v)) assertWritable(x, [...path, k])
}

/**
 * The smallest write that turns `base` into `next`. `path` places both inside the document (a cell or a nested
 * value). Throws LossyWriteError when part of the document that cannot be written back exactly would be rewritten.
 */
export function planWrite(base: unknown, next: unknown, issues: readonly DocIssue[] = [], path: string[] = []): WritePlan {
  const set: { path: string[]; value: unknown }[] = []
  const unset: string[][] = []
  const appended: string[][] = []
  let whole = false

  const put = (at: string[], value: unknown): void => {
    const hit = issueHit(issues, at)
    if (hit) {
      const where = at.length ? `"${at.join('.')}"` : 'the whole document'
      throw new LossyWriteError(`Not saved: this change rewrites ${where}, and part of it cannot be written back exactly. ${issueText(hit)}`)
    }
    assertWritable(value, at)
    if (at.length) set.push({ path: at, value })
    else whole = true
  }

  const compare = (a: unknown, b: unknown, at: string[]): void => {
    if (sameValue(a, b)) return
    if (isPlainDoc(a) && isPlainDoc(b)) return fields(a, b, at)
    if (Array.isArray(a) && Array.isArray(b)) return elements(a, b, at)
    put(at, b)
  }

  const fields = (a: Doc, b: Doc, at: string[]): void => {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    const has = (o: Doc, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)
    const changed = kb.filter((k) => !has(a, k) || !sameValue(a[k], b[k]))
    const removed = ka.filter((k) => !has(b, k))
    // Names with dots or dollar signs cannot be addressed: their container is written as a whole.
    if ([...changed, ...removed].some((k) => !addressable(k))) return put(at, b)
    const order = (keys: string[]): string => JSON.stringify(keys.filter((k) => !numberLike(k)))
    if (order(ka.filter((k) => has(b, k))) !== order(kb.filter((k) => has(a, k)))) return put(at, b)
    const added = changed.filter((k) => !has(a, k) && !numberLike(k))
    const names = kb.filter((k) => !numberLike(k))
    if (added.length && order(names.slice(-added.length)) !== order(added)) {
      // Typed between other fields: that needs the container rewritten, unless something in it does not allow it.
      if (!issueHit(issues, at)) return put(at, b)
      appended.push(...added.map((k) => [...at, k]))
    }
    for (const k of removed) {
      const p = [...at, k]
      if (issues.some((i) => i.kind === 'duplicate' && i.path.join('\0') === p.join('\0'))) put(p, null)
      unset.push(p)
    }
    for (const k of changed) has(a, k) ? compare(a[k], b[k], [...at, k]) : put([...at, k], b[k])
  }

  const elements = (a: unknown[], b: unknown[], at: string[]): void => {
    const grows = b.length > a.length && a.every((x, i) => sameValue(x, b[i]))
    if (a.length !== b.length && !grows) return put(at, b)
    b.forEach((x, i) => (i < a.length ? compare(a[i], x, [...at, String(i)]) : put([...at, String(i)], x)))
  }

  compare(base, next, path)
  if (whole) return { kind: 'replace', doc: next as Doc }
  return set.length || unset.length ? { kind: 'update', set, unset, appended } : { kind: 'none' }
}
