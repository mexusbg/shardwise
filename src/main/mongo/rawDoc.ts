import { isUtf8 } from 'buffer'
import { createHash } from 'crypto'
import { BSON } from 'mongodb'
import type { Doc } from '@shared/api'
import type { DocIssue } from '@shared/docIssues'
import { asBuffer, topElements, valueLength, wrap } from './rawBson'

/** Documents for showing and editing: decoded from raw BSON, with a list of what a JavaScript object cannot hold. */

export interface RawDoc {
  doc: Doc
  issues: DocIssue[]
}

const OPTIONS = { promoteValues: false, promoteLongs: false, bsonRegExp: true, validation: { utf8: false } } as const
const MAX_DATE = 8_640_000_000_000_000n
const NUMBER_LIKE = /^(0|[1-9]\d{0,9})$/

/** The order JavaScript gives the names: whole numbers first, ascending. */
function keepsOrder(names: string[]): boolean {
  let lastNumber = -1
  let text = false
  for (const n of names) {
    if (NUMBER_LIKE.test(n) && Number(n) < 4294967295) {
      if (text || Number(n) < lastNumber) return false
      lastNumber = Number(n)
    } else text = true
  }
  return true
}

function scan(b: Buffer, from: number, path: string[], array: boolean, out: DocIssue[]): void {
  const end = from + b.readInt32LE(from) - 1
  const names: string[] = []
  const seen = new Set<string>()
  const types: Record<string, number> = {}
  let at = from + 4
  while (at < end) {
    const type = b[at]
    const nameEnd = b.indexOf(0, at + 1)
    const name = array ? String(names.length) : b.toString('utf8', at + 1, nameEnd)
    const value = nameEnd + 1
    const next = value + valueLength(b, type, value)
    const here = [...path, name]
    const add = (kind: DocIssue['kind'], detail?: string): void => void out.push({ path: here, kind, ...(detail ? { detail } : {}) })
    if (!array && !isUtf8(b.subarray(at + 1, nameEnd))) add('text')
    if (seen.has(name)) {
      if (!out.some((i) => i.kind === 'duplicate' && i.path.length === here.length && i.path.every((s, n) => s === here[n]))) add('duplicate')
    } else {
      seen.add(name)
      names.push(name)
    }
    if (name === '__proto__') add('name')
    if (name === '_bsontype') out.push({ path, kind: 'bsontype' })
    types[name] = type
    switch (type) {
      case 0x02:
      case 0x0d:
      case 0x0e:
        if (!isUtf8(b.subarray(value + 4, next - 1))) add('text')
        break
      case 0x03:
        scan(b, value, here, false, out)
        break
      case 0x04:
        scan(b, value, here, true, out)
        break
      case 0x06:
        add('undefined')
        break
      case 0x09: {
        const ms = b.readBigInt64LE(value)
        if (ms > MAX_DATE || ms < -MAX_DATE) add('date', `${ms} ms since 1970`)
        break
      }
      case 0x0b: {
        const optionsAt = b.indexOf(0, value) + 1
        const options = b.toString('latin1', optionsAt, next - 1)
        if (!isUtf8(b.subarray(value, optionsAt - 1))) add('text')
        if ([...options].sort().join('') !== options || /[^ilmsux]/.test(options)) add('regex', `options "${options}"`)
        break
      }
      case 0x0c:
        add('other', 'DBPointer')
        break
      case 0x0f: {
        const codeLength = b.readInt32LE(value + 4)
        // The scope is written back in JavaScript order; the names in it are not shown one by one.
        const inner: DocIssue[] = []
        scan(b, value + 8 + codeLength, here, false, inner)
        if (inner.length || !isUtf8(b.subarray(value + 8, value + 7 + codeLength))) add('other', 'code with an unusual scope')
        break
      }
    }
    at = next
  }
  if (array) return
  if (!keepsOrder(names)) out.push({ path, kind: 'order' })
  // The driver reads { $ref: text, $id: … } as a DBRef and writes $ref, $id, $db and then the other fields.
  const dollar = names.filter((n) => n.startsWith('$'))
  if (types.$ref === 0x02 && '$id' in types && dollar.every((n) => n === '$ref' || n === '$id' || n === '$db') && (types.$db === undefined || types.$db === 0x02)) {
    const first = ['$ref', '$id', ...('$db' in types ? ['$db'] : [])]
    if (first.some((n, i) => names[i] !== n)) out.push({ path, kind: 'dbref' })
  }
}

/** A field at a time, so that one value the driver cannot decode does not hide the document. */
function decodeByField(raw: Buffer, issues: DocIssue[]): Doc {
  const doc: Doc = {}
  for (const { name, element } of topElements(raw)) {
    try {
      Object.assign(doc, BSON.deserialize(wrap(element), OPTIONS))
    } catch (e) {
      issues.splice(0, issues.length, ...issues.filter((i) => i.path[0] !== name), { path: [name], kind: 'unreadable', detail: (e as Error).message })
    }
  }
  return doc
}

export function decodeDoc(bytes: Uint8Array): RawDoc {
  const raw = asBuffer(bytes)
  const issues: DocIssue[] = []
  try {
    scan(raw, 0, [], false, issues)
  } catch (e) {
    issues.push({ path: [], kind: 'unreadable', detail: (e as Error).message })
  }
  try {
    return { doc: BSON.deserialize(raw, OPTIONS), issues }
  } catch {
    return { doc: decodeByField(raw, issues), issues }
  }
}

/** Identifies the exact bytes of a document: another value means that somebody changed it. */
export const docVersion = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('base64url')
