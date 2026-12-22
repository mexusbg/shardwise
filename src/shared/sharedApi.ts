import type { PlaygroundLanguage, QueryPayload } from './api'
import type { ConnectionConfig } from './connection'

/**
 * Sharing in a team through a folder everyone can reach (network drive, synced folder, git working copy). Nothing is
 * merged by itself: an item is put there by its owner, and taken by whoever wants it. The files are plain text:
 *
 *   queries/<group>/<name>.json    scripts/<group>/<name>.js|.ts    connections/<group>/<name>.json
 *
 * What comes from the folder is untrusted: it is checked, never run by itself, and the servers of a connection are
 * shown before the first connect.
 */

export type SharedKind = 'query' | 'script' | 'connection'

export interface SharedItem {
  kind: SharedKind
  /** Path inside the folder, with `/`. Identifies the item. */
  path: string
  name: string
  group?: string
  /** Fingerprint of the file's content. */
  rev: string
  modifiedAt: Date
  query?: { db: string; coll: string; payload: QueryPayload }
  script?: { language: PlaygroundLanguage; code: string }
  /** Without secrets, and without anything a file must not decide (see sharedConnection.ts). */
  connection?: ConnectionConfig
}

export interface SharedListing {
  /** '' = sharing is off. */
  folder: string
  items: SharedItem[]
  /** Files that cannot be used: damaged, too large, left behind by a conflict of git or a sync program. */
  problems: { path: string; message: string }[]
  /** The folder cannot be read (network drive away…). */
  error?: string
}

export type SharedInput =
  | { kind: 'query'; name: string; group?: string; configId?: string; db: string; coll: string; payload: QueryPayload }
  | { kind: 'script'; name: string; group?: string; connId?: string; language: PlaygroundLanguage; code: string }
  | { kind: 'connection'; group?: string; configId: string }

export type SharedPutResult =
  | { state: 'saved'; path: string; rev: string; /** Settings that were not written because they are or may hold secrets. */ leftOut: string[] }
  /** The folder already has exactly this. */
  | { state: 'same'; path: string }
  /** Another version is there; nothing was written. `rev` allows replacing exactly that version. */
  | { state: 'conflict'; path: string; rev: string; modifiedAt: Date; mine: string; theirs: string }

/** Renderer-callable methods; implemented by `sharedHandlers()` in src/main/shared/folder.ts. */
export interface SharedApi {
  sharedList(): SharedListing
  /** `replace`: revision of the version the user agreed to overwrite. */
  sharedPut(item: SharedInput, replace?: string): SharedPutResult
  /** False when the file changed since `rev`: nothing is deleted then. */
  sharedDelete(path: string, rev: string): boolean
  /** Adds a shared connection to the user's own; returns its id. */
  sharedAddConnection(path: string, rev: string): string
  /** The user has seen the servers of a connection that came from the folder and agrees to connect. */
  connectionTrust(configId: string): void
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/** A name as a file name that works on Windows, macOS and Linux and cannot leave its folder. */
export function safeFileName(name: string): string {
  const s = name
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '_')
    .replace(/^[.\s]+/, '')
    .slice(0, 80)
    .replace(/[.\s]+$/, '')
  if (!s) return 'untitled'
  return RESERVED.test(s.split('.')[0]) ? `_${s}` : s
}

const FOLDERS: Record<string, SharedKind> = { queries: 'query', scripts: 'script', connections: 'connection' }
export const SHARED_FOLDERS: Record<SharedKind, string> = { query: 'queries', script: 'scripts', connection: 'connections' }

/** Kind, group and name of a path inside the folder, or null when it is not one the app would write. */
export function sharedPath(path: string): { kind: SharedKind; group?: string; name: string; ext: string } | null {
  const parts = path.split('/')
  const kind = Object.hasOwn(FOLDERS, parts[0]) ? FOLDERS[parts[0]] : undefined
  if (!kind || parts.length < 2 || parts.length > 3 || parts.some((p) => safeFileName(p) !== p)) return null
  const file = /^(.+)\.(json|js|ts)$/i.exec(parts[parts.length - 1])
  if (!file || (file[2].toLowerCase() === 'json') === (kind === 'script')) return null
  return { kind, group: parts.length === 3 ? parts[1] : undefined, name: file[1], ext: file[2].toLowerCase() }
}
