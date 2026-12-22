import type { FieldPair } from '@shared/compareApi'
import { array, docVal, document, element, elementBytes, fieldsOf, T } from './raw'
import type { Val } from './raw'
import { splitPath } from './walk'

/** New name per old name, for one document level; `next` holds the levels below by *source* name. */
interface Level {
  toSource: Map<string, string>
  toTarget: Map<string, string>
  next: Map<string, Level>
}
const level = (): Level => ({ toSource: new Map(), toTarget: new Map(), next: new Map() })

/**
 * Different field names per side. The target's documents are compared, shown and merged with the source's names,
 * and get their own names back before writing.
 */
export class Names {
  private root = level()
  readonly any: boolean

  constructor(pairs: FieldPair[] = []) {
    const used = { source: new Set<string>(), target: new Set<string>() }
    let any = false
    for (const p of pairs) {
      const s = splitPath(p.source)
      const t = splitPath(p.target)
      if (s.some((x) => !x) || t.some((x) => !x)) throw new Error('Enter both field names of a renamed field')
      if (p.source.trim() === p.target.trim()) continue
      if (s.length !== t.length || s.slice(0, -1).join('.') !== t.slice(0, -1).join('.'))
        throw new Error(`"${p.source}" and "${p.target}" are in different places; only the name of a field can differ, not the document it is in`)
      if (s[0] === '_id') throw new Error('_id has the same name on both sides')
      if (t[0] === '_id') throw new Error('_id has the same name on both sides')
      if (used.source.has(s.join('.')) || used.target.has(t.join('.'))) throw new Error(`"${used.source.has(s.join('.')) ? p.source : p.target}" is named twice in the list of renamed fields`)
      used.source.add(s.join('.'))
      used.target.add(t.join('.'))
      let l = this.root
      for (const seg of s.slice(0, -1)) {
        if (!l.next.has(seg)) l.next.set(seg, level())
        l = l.next.get(seg)!
      }
      l.toSource.set(t[t.length - 1], s[s.length - 1])
      l.toTarget.set(s[s.length - 1], t[t.length - 1])
      any = true
    }
    this.any = any
    close(this.root)
  }

  toSource = (doc: Buffer): Buffer => (this.any ? rename(docVal(doc), this.root, 'toSource') : doc)
  toTarget = (doc: Buffer): Buffer => (this.any ? rename(docVal(doc), this.root, 'toTarget') : doc)

  /** A path written with source names, as the target has it. */
  targetPath(path: string): string {
    let l: Level | undefined = this.root
    return splitPath(path)
      .map((seg) => {
        const name: string = l?.toTarget.get(seg) ?? seg
        l = l?.next.get(seg)
        return name
      })
      .join('.')
  }

  /** Target name of a field, given the source names of the documents around it. */
  targetName(parents: string[], name: string): string {
    let l: Level | undefined = this.root
    for (const p of parents) if (!/^\d+$/.test(p) || l?.next.has(p)) l = l?.next.get(p)
    return l?.toTarget.get(name) ?? name
  }
}

/**
 * A target may hold an unrelated field with the name of a renamed source field. It gets the free name at the end
 * of the chain, so that renaming can be undone and two fields never fall together.
 */
function close(l: Level): void {
  for (const s of [...l.toTarget.keys()]) {
    if (l.toSource.has(s)) continue
    let t = l.toTarget.get(s)!
    while (l.toTarget.has(t)) t = l.toTarget.get(t)!
    l.toSource.set(s, t)
  }
  for (const [t, s] of l.toSource) if (!l.toTarget.has(s)) l.toTarget.set(s, t)
  for (const n of l.next.values()) close(n)
}

function rename(v: Val, l: Level, way: 'toSource' | 'toTarget'): Buffer {
  return document(
    fieldsOf(v).map((e) => {
      const source = way === 'toSource' ? (l.toSource.get(e.name) ?? e.name) : e.name
      const name = way === 'toSource' ? source : (l.toTarget.get(e.name) ?? e.name)
      const next = l.next.get(source)
      const val = next && e.type === T.doc ? docVal(rename(e, next, way)) : next && e.type === T.array ? renameItems(e, next, way) : e
      return name === e.name && val === e ? elementBytes(e) : element(name, val)
    })
  )
}

function renameItems(v: Val, l: Level, way: 'toSource' | 'toTarget'): Val {
  const buf = array(fieldsOf(v).map((e) => (e.type === T.doc ? docVal(rename(e, l, way)) : e.type === T.array ? renameItems(e, l, way) : e)))
  return { type: T.array, buf, at: 0, end: buf.length }
}
