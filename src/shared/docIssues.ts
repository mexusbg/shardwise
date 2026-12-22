/**
 * What makes a stored document impossible to show or write back exactly as a JavaScript object. Found in the raw
 * BSON by the main process (src/main/mongo/rawDoc.ts); a save never rewrites a part of the document that has one.
 */
export type DocIssueKind =
  /** The same field name more than once: only the last value is visible. */
  | 'duplicate'
  /** Number-like field names: JavaScript lists them first. */
  | 'order'
  | 'undefined'
  /** A date outside the range of JavaScript. */
  | 'date'
  /** A regular expression with options in an unusual order, or unknown ones. */
  | 'regex'
  /** `$ref`, `$id` and `$db` in another order than the driver writes them. */
  | 'dbref'
  /** A plain object with a `_bsontype` field, which the driver refuses to write. */
  | 'bsontype'
  | 'text'
  | 'name'
  | 'other'
  /** The value could not be decoded at all and is left out. */
  | 'unreadable'

export interface DocIssue {
  /** Field names from the top of the document (array positions as numbers in text); [] = the document itself. */
  path: string[]
  kind: DocIssueKind
  /** The stored value in words, where it helps. */
  detail?: string
}

const TEXT: Record<DocIssueKind, string> = {
  duplicate: 'is stored more than once; only the last value is shown',
  order: 'has number-like field names, shown in another order than stored',
  undefined: 'has the old type Undefined and is not shown',
  date: 'is a date too far away to be shown',
  regex: 'is a regular expression with unusual options',
  dbref: 'is a DBRef with its fields in an unusual order',
  bsontype: 'is an object with a field named _bsontype, which the MongoDB driver cannot write',
  text: 'has bytes that are not valid text',
  name: 'has a name that JavaScript objects cannot hold',
  other: 'has an old type that is shown as another one',
  unreadable: 'could not be read and is not shown'
}

/** "Field a.b is stored more than once; only the last value is shown." */
export function issueText(i: DocIssue): string {
  return `${i.path.length ? `Field ${i.path.join('.')}` : 'The document'} ${TEXT[i.kind]}${i.detail ? ` (${i.detail})` : ''}.`
}

/** Issues the user should know about while looking at the document; an unusual order alone is not worth a warning. */
export const visibleIssues = (issues: DocIssue[] | undefined): DocIssue[] => (issues ?? []).filter((i) => i.kind !== 'order')

const starts = (path: readonly string[], prefix: readonly string[]): boolean => prefix.length <= path.length && prefix.every((s, i) => s === path[i])

/** Kinds that are part of the container's own bytes: writing the container itself, not only something above it, changes them. */
const OWN_BYTES = new Set<DocIssueKind>(['order', 'dbref', 'bsontype', 'name'])

/** The first issue a value written at `path` would destroy, or undefined when the write is exact. */
export function issueHit(issues: readonly DocIssue[] | undefined, path: readonly string[]): DocIssue | undefined {
  return issues?.find((i) => {
    // Which of the two fields an update changes is up to the server.
    if (i.kind === 'duplicate') return starts(i.path, path) || starts(path, i.path)
    return starts(i.path, path) && (i.path.length > path.length || OWN_BYTES.has(i.kind))
  })
}
