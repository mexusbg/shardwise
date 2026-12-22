import { BSON } from 'mongodb'
import type { CompareStructure, IndexDiff } from '@shared/compareApi'
import type { Doc, IndexInfo } from '@shared/api'
import { shellText } from '@shared/bsonValue'
import { createIndexShell, logicalKeys, specOptions } from '@shared/indexForm'
import type { CompareState, Side } from './state'

/** Text that is equal for equal definitions, whatever the order of the options or the number type of a direction. */
function stable(v: unknown, sort: boolean): string {
  if (Array.isArray(v)) return `[${v.map((x) => stable(x, false)).join()}]`
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const e = Object.entries(v as Doc).map(([k, x]) => `${JSON.stringify(k)}:${stable(x, false)}`)
    return `{${(sort ? e.sort() : e).join()}}`
  }
  return BSON.EJSON.stringify({ v }, { relaxed: true })
}

interface Index {
  name: string
  keys: Doc
  options: Doc
  /** Definition without the name. */
  same: string
  keyText: string
}

function read(spec: Doc): Index {
  const keys = Object.fromEntries(logicalKeys(spec as unknown as IndexInfo & Doc)) as Doc
  const options = specOptions(spec)
  const { name: _, ...rest } = options
  return { name: String(spec.name), keys, options, same: `${stable(keys, false)} ${stable(rest, true)}`, keyText: stable(keys, false) }
}

const describe = (i: Index): string => {
  const { name: _, ...rest } = i.options
  return `${shellText(i.keys)}${Object.keys(rest).length ? ` ${shellText(rest)}` : ''}`
}

export async function compareStructure(st: CompareState): Promise<CompareStructure> {
  const notes: string[] = []
  const load = async (which: Side): Promise<{ indexes: Index[] | null; options: Doc | null }> => {
    const c = st.collection(which)
    const s = st.side(which)
    const fail =
      (what: string) =>
      (e: unknown): null => {
        notes.push(`The ${what} of ${s.db}.${s.coll} in the ${which} could not be read: ${(e as Error)?.message ?? e}`)
        return null
      }
    const info = (await st.client(which).db(s.db).listCollections({ name: s.coll }).toArray().catch(fail('options'))) as { type?: string; options?: Doc }[] | null
    if (info?.[0]?.type === 'view') {
      notes.push(`${s.db}.${s.coll} in the ${which} is a view: it has no indexes of its own`)
      return { indexes: null, options: info[0].options ?? {} }
    }
    const list = (await c.listIndexes().toArray().catch(fail('indexes'))) as Doc[] | null
    return { indexes: list && list.filter((i) => i.name !== '_id_' && !i.clustered).map(read), options: info && (info[0]?.options ?? {}) }
  }
  const [a, b] = await Promise.all([load('source'), load('target')])

  const indexes: IndexDiff[] = []
  let equalIndexes = 0
  if (a.indexes && b.indexes) {
    const left = [...b.indexes]
    const takeOut = (test: (i: Index) => boolean): Index | undefined => {
      const at = left.findIndex(test)
      return at < 0 ? undefined : left.splice(at, 1)[0]
    }
    const rest = a.indexes.filter((i) => {
      if (!takeOut((j) => j.same === i.same)) return true
      equalIndexes++
      return false
    })
    const create = (which: Side, i: Index): string => createIndexShell(st.side(which).coll, i.keys, i.options)
    for (const i of rest) {
      const j = takeOut((x) => x.name === i.name) ?? takeOut((x) => x.keyText === i.keyText)
      if (j) indexes.push({ name: i.name === j.name ? i.name : `${i.name} / ${j.name}`, kind: 'different', source: describe(i), target: describe(j), createOnTarget: create('target', i), createOnSource: create('source', j) })
      else indexes.push({ name: i.name, kind: 'onlySource', source: describe(i), createOnTarget: create('target', i) })
    }
    for (const j of left) indexes.push({ name: j.name, kind: 'onlyTarget', target: describe(j), createOnSource: create('source', j) })
  }

  const options: CompareStructure['options'] = []
  if (a.options && b.options)
    for (const name of [...new Set([...Object.keys(a.options), ...Object.keys(b.options)])].sort()) {
      const [x, y] = [a.options[name], b.options[name]]
      if (x !== undefined && y !== undefined && stable(x, false) === stable(y, false)) continue
      options.push({ name, ...(x !== undefined && { source: shellText(x) }), ...(y !== undefined && { target: shellText(y) }) })
    }
  return { indexes, equalIndexes, options, notes }
}
