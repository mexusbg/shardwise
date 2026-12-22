import { isPlainDoc, parseShellValue, shellText } from './bsonValue'
import { versionAtLeast } from './serverVersion'

type Doc = Record<string, unknown>

/** What the "Add collection" dialog can create, and the options of `create` it turns into. */
export type CollectionKind = 'normal' | 'capped' | 'timeseries' | 'clustered'
export type SizeUnit = 'KB' | 'MB' | 'GB'
export type Granularity = 'seconds' | 'minutes' | 'hours' | 'custom'
export type Compression = '' | 'none' | 'snappy' | 'zlib' | 'zstd'

export interface CollectionForm {
  name: string
  kind: CollectionKind
  size: string
  sizeUnit: SizeUnit
  maxDocs: string
  timeField: string
  metaField: string
  granularity: Granularity
  bucketSeconds: string
  /** Documents of time-series and clustered collections are deleted after this many seconds; empty = never. */
  expireAfter: string
  /** Shell syntax; empty = none. */
  collation: string
  validator: string
  validationLevel: 'strict' | 'moderate'
  validationAction: 'error' | 'warn'
  prePostImages: boolean
  compression: Compression
}

export const emptyCollectionForm = (): CollectionForm => ({
  name: '',
  kind: 'normal',
  size: '100',
  sizeUnit: 'MB',
  maxDocs: '',
  timeField: 'timestamp',
  metaField: '',
  granularity: 'seconds',
  bucketSeconds: '3600',
  expireAfter: '',
  collation: '',
  validator: '',
  validationLevel: 'strict',
  validationAction: 'error',
  prePostImages: false,
  compression: ''
})

export type CollectionFeature = 'timeseries' | 'clustered' | 'prePostImages' | 'customBuckets' | 'zstd'

const SINCE: Record<CollectionFeature, [number, number]> = { timeseries: [5, 0], clustered: [5, 3], prePostImages: [6, 0], customBuckets: [6, 3], zstd: [4, 2] }

/** Why the server cannot do this, or null. */
export function featureProblem(feature: CollectionFeature, version: string | undefined): string | null {
  const [major, minor] = SINCE[feature]
  return versionAtLeast(version, major, minor) ? null : `Needs MongoDB ${major}.${minor} or newer${version ? `, this server has ${version}` : ''}`
}

export function collectionNameProblem(name: string, existing: ReadonlySet<string> = new Set()): string | null {
  const n = name.trim()
  if (!n) return 'Name is required'
  if (/[$\0]/.test(n)) return 'Name cannot contain $ or null characters'
  if (n.startsWith('system.')) return 'Names starting with "system." belong to the server'
  if (n.startsWith('.') || n.endsWith('.')) return 'Name cannot start or end with a dot'
  if (existing.has(n)) return `${n} already exists`
  return null
}

const UNIT: Record<SizeUnit, number> = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }
/** Largest expireAfterSeconds the server takes. */
const MAX_EXPIRE = 2_147_483_647
const MAX_BUCKET = 31_536_000

/** Reads a document or an array typed in shell syntax. Empty text gives undefined. */
export function readShell(text: string, what: string, kind: 'document' | 'array', errors: string[]): unknown {
  if (!text.trim()) return undefined
  let v: unknown
  try {
    v = parseShellValue(text)
  } catch (e) {
    errors.push(`${what}: ${(e as Error).message.replace(/\s+in\s*\([\s\S]*\)\s*$/, '').trim()}`)
    return undefined
  }
  if (kind === 'array' ? Array.isArray(v) : isPlainDoc(v)) return v
  errors.push(`${what} must be ${kind === 'array' ? 'an array' : 'a document'}`)
  return undefined
}

function whole(text: string, what: string, min: number, max: number, errors: string[]): number | undefined {
  const n = Number(text.trim())
  if (text.trim() && Number.isInteger(n) && n >= min && n <= max) return n
  errors.push(`${what} must be a whole number from ${min.toLocaleString('en-US')} to ${max.toLocaleString('en-US')}`)
  return undefined
}

/** Options for the `create` command, and what is wrong with the form. */
export function buildCollection(f: CollectionForm, o: { version?: string; existing?: ReadonlySet<string> } = {}): { options: Doc; errors: string[] } {
  const errors: string[] = []
  const options: Doc = {}
  const need = (feature: CollectionFeature): void => {
    const p = featureProblem(feature, o.version)
    if (p) errors.push(p)
  }
  const name = collectionNameProblem(f.name, o.existing)
  if (name) errors.push(name)

  if (f.kind === 'capped') {
    const n = Number(f.size.trim().replace(',', '.'))
    if (!f.size.trim() || !Number.isFinite(n) || n <= 0) errors.push('Size must be a number above 0')
    else {
      options.capped = true
      options.size = Math.round(n * UNIT[f.sizeUnit])
      if (f.maxDocs.trim()) options.max = whole(f.maxDocs, 'Most documents', 1, MAX_EXPIRE - 1, errors)
    }
  }
  if (f.kind === 'timeseries') {
    need('timeseries')
    const time = f.timeField.trim()
    const meta = f.metaField.trim()
    if (!time) errors.push('Time field is required')
    for (const [field, what] of [[time, 'Time field'], [meta, 'Meta field']]) if (field.startsWith('$') || field.includes('.')) errors.push(`${what} must be a top-level field without $ and dots`)
    if (meta === '_id') errors.push('Meta field cannot be _id')
    if (time && meta === time) errors.push('Meta field must differ from the time field')
    const ts: Doc = { timeField: time }
    if (meta) ts.metaField = meta
    if (f.granularity === 'custom') {
      need('customBuckets')
      const s = whole(f.bucketSeconds, 'Bucket length', 1, MAX_BUCKET, errors)
      ts.bucketMaxSpanSeconds = s
      ts.bucketRoundingSeconds = s
    } else ts.granularity = f.granularity
    options.timeseries = ts
  }
  if (f.kind === 'clustered') {
    need('clustered')
    options.clusteredIndex = { key: { _id: 1 }, unique: true }
  }
  if ((f.kind === 'timeseries' || f.kind === 'clustered') && f.expireAfter.trim()) options.expireAfterSeconds = whole(f.expireAfter, 'Delete after', 0, MAX_EXPIRE, errors)

  const collation = readShell(f.collation, 'Collation', 'document', errors) as Doc | undefined
  if (collation) {
    if (typeof collation.locale !== 'string') errors.push('Collation needs a locale, for example { locale: "en" }')
    options.collation = collation
  }
  // The server refuses these two on time-series collections; the dialog hides them there.
  if (f.kind !== 'timeseries') {
    const validator = readShell(f.validator, 'Validator', 'document', errors) as Doc | undefined
    if (validator && Object.keys(validator).length) {
      options.validator = validator
      options.validationLevel = f.validationLevel
      options.validationAction = f.validationAction
    }
    if (f.prePostImages) {
      need('prePostImages')
      options.changeStreamPreAndPostImages = { enabled: true }
    }
  }
  if (f.compression) {
    if (f.compression === 'zstd') need('zstd')
    options.storageEngine = { wiredTiger: { configString: `block_compressor=${f.compression}` } }
  }
  return { options, errors }
}

/** The same in mongosh. */
export const createCollectionShell = (name: string, options: Doc): string =>
  `db.createCollection(${JSON.stringify(name)}${Object.keys(options).length ? `, ${shellText(options, 2)}` : ''})`

export const createViewShell = (name: string, source: string, pipeline: unknown[], collation?: Doc): string =>
  `db.createView(${[JSON.stringify(name), JSON.stringify(source), shellText(pipeline, 2), ...(collation ? [shellText({ collation }, 2)] : [])].join(', ')})`
