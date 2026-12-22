import type { CollectionPair, CompareOptions, ComparePairRow, CompareRequest, FieldMode, FieldPair } from './compareApi'

/** The form of Diff & Sync as typed, and the request it stands for. */

export interface CompareSetup {
  /** Match fields, "email, country". */
  keys: string
  duplicates: 'report' | 'byId'
  fieldMode: FieldMode
  fieldPaths: string
  ignore: string
  /** "email = mail, address.zip = address.postcode" (source = target). */
  rename: string
  sampleOn: boolean
  sample: number
  numbers: boolean
  toleranceOn: boolean
  tolerance: string
  missingIsNull: boolean
  ignoreArrayOrder: boolean
  ignoreFieldOrder: boolean
}

export const NEW_SETUP: CompareSetup = {
  keys: '_id',
  duplicates: 'report',
  fieldMode: 'all',
  fieldPaths: '',
  ignore: '',
  rename: '',
  sampleOn: false,
  sample: 1000,
  numbers: false,
  toleranceOn: false,
  tolerance: '0.001',
  missingIsNull: false,
  ignoreArrayOrder: false,
  ignoreFieldOrder: false
}

/** Field names separated by commas or line breaks; without any, by spaces. */
export function splitPaths(s: string): string[] {
  const parts = /[,\n]/.test(s) ? s.split(/[,\n]+/) : s.split(/\s+/)
  return [...new Set(parts.map((p) => p.trim()).filter(Boolean))]
}

export function parseRename(s: string): { pairs: FieldPair[]; error?: string } {
  const pairs: FieldPair[] = []
  for (const part of s.split(/[,\n]+/).map((p) => p.trim()).filter(Boolean)) {
    const sides = part.split('=').map((x) => x.trim())
    if (sides.length !== 2 || !sides[0] || !sides[1]) return { pairs: [], error: `Write different names as "source = target", not "${part}"` }
    const [source, target] = sides
    const parent = (p: string): string => p.split('.').slice(0, -1).join('.')
    if (parent(source) !== parent(target)) return { pairs: [], error: `"${source}" and "${target}" are in different places; only the last name can differ` }
    if (source.split('.')[0] === '_id' || target.split('.')[0] === '_id') return { pairs: [], error: '_id has the same name on both sides' }
    if (pairs.some((p) => p.source === source || p.target === target)) return { pairs: [], error: `A field is named twice in "${part}"` }
    if (source !== target) pairs.push({ source, target })
  }
  return { pairs }
}

export const optionsOf = (s: CompareSetup): CompareOptions => ({
  ...(s.numbers && { numbers: true }),
  ...(s.toleranceOn && Number(s.tolerance) > 0 && { tolerance: Number(s.tolerance) }),
  ...(s.missingIsNull && { missingIsNull: true }),
  ...(s.ignoreArrayOrder && { ignoreArrayOrder: true }),
  ...(s.ignoreFieldOrder && { ignoreFieldOrder: true })
})

/** What is wrong with the form, or null. */
export function setupProblem(s: CompareSetup): string | null {
  if (s.fieldMode !== 'all' && !splitPaths(s.fieldPaths).length) return s.fieldMode === 'include' ? 'List the fields to compare' : 'List the fields to leave out'
  const r = parseRename(s.rename)
  if (r.error) return r.error
  if (s.toleranceOn && !(Number.isFinite(Number(s.tolerance)) && Number(s.tolerance) > 0)) return 'The tolerance must be a number above 0'
  if (s.sampleOn && !(s.sample >= 1)) return 'The sample needs at least 1 document'
  return null
}

export function baseOf(s: CompareSetup): Omit<CompareRequest, 'source' | 'target'> {
  const keys = splitPaths(s.keys)
  const rename = parseRename(s.rename).pairs
  return {
    key: keys[0] ?? '_id',
    ...(keys.length > 1 && { keys }),
    fields: { mode: s.fieldMode, paths: s.fieldMode === 'all' ? [] : splitPaths(s.fieldPaths) },
    ignore: splitPaths(s.ignore),
    sample: s.sampleOn ? Math.max(1, Math.floor(s.sample)) : 0,
    ...(rename.length && { rename }),
    options: optionsOf(s),
    ...(s.duplicates === 'byId' && { duplicates: 'byId' as const })
  }
}

/** How two values may differ and still be equal, for the result's header. */
export function optionsText(o: CompareOptions | undefined): string[] {
  const x = o ?? { ignoreFieldOrder: true }
  return [
    ...(x.numbers ? ['number types equal'] : []),
    ...(x.tolerance ? [`numbers within ${x.tolerance}`] : []),
    ...(x.missingIsNull ? ['missing = null'] : []),
    ...(x.ignoreArrayOrder ? ['any list order'] : []),
    ...(x.ignoreFieldOrder ? ['any field order'] : [])
  ]
}

export interface PairChoice {
  source: string
  /** Empty = not chosen yet. */
  target: string
  on: boolean
}

/** Source collections with the target of the same name; ticked when there is one. */
export const suggestPairs = (source: string[], target: string[]): PairChoice[] =>
  [...source].sort((a, b) => a.localeCompare(b, 'en')).map((s) => ({ source: s, target: target.includes(s) ? s : '', on: target.includes(s) }))

/** Pairs to compare, or what is wrong with the choice. */
export function chosenPairs(list: PairChoice[]): { pairs: CollectionPair[]; error?: string } {
  const on = list.filter((p) => p.on)
  if (!on.length) return { pairs: [], error: 'Tick at least one pair of collections' }
  const open = on.find((p) => !p.target)
  if (open) return { pairs: [], error: `Choose a target for ${open.source}` }
  const twice = on.find((p, i) => on.findIndex((q) => q.target === p.target) !== i)
  if (twice) return { pairs: [], error: `The target ${twice.target} is chosen twice` }
  return { pairs: on.map(({ source, target }) => ({ source, target })) }
}

const STATES: Record<ComparePairRow['state'], string> = { waiting: 'Waiting', running: 'Comparing…', done: '', error: 'Failed', cancelled: 'Cancelled', source: 'Only in source', target: 'Only in target', skipped: 'Not compared' }

/** Differing documents (and groups that could not be paired) of a pair. */
export const differs = (r: ComparePairRow): number => (r.counts ? r.counts.different + r.counts.onlySource + r.counts.onlyTarget + r.counts.unpaired : 0)

/** Is there anything to look at in this pair? */
export const hasFindings = (r: ComparePairRow): boolean => r.state !== 'done' || differs(r) > 0 || !!r.indexes || !!r.options || !!r.counts?.notFound?.length

/** What the overview of several collections says about a pair. */
export function pairState(r: ComparePairRow): string {
  let head = STATES[r.state]
  const lost = r.counts?.notFound?.length ? `Not found in any document: ${r.counts.notFound.join(', ')}` : ''
  if (r.state === 'done' && r.counts?.stale) head = 'Synced or edited since'
  else if (r.state === 'done' && r.counts?.notCompared) head = 'Nothing compared'
  // "Equal" is for pairs that are equal in everything; with a note, indexes or options could not be read.
  else if (r.state === 'done' && r.counts && !differs(r)) head = r.indexes || r.options || r.note || lost ? 'Documents equal' : 'Equal'
  if (r.documents !== undefined) head += `, about ${r.documents.toLocaleString()} document${r.documents === 1 ? '' : 's'}. Use Copy to bring it over`
  if (r.error) head += `${head ? ': ' : ''}${r.error}`
  return [head, r.note, lost].filter(Boolean).join('. ')
}
