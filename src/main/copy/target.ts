import type { Collection, Db, MongoClient } from 'mongodb'
import type { Doc } from '@shared/api'
import type { CopyConflict } from '@shared/copyApi'
import { fmt, plural } from '../sql/job'
import type { Job } from '../sql/job'
import { collectionInfo, createWith, optionsLeftBehind, tryCreate } from './collections'
import type { SourceInfo } from './collections'
import { isAccessError, reason } from './errors'
import { stopped } from './resume'
import { isMongos, keyText, readSharding, restoreZones, shardLike } from './sharding'
import type { Sharding } from './sharding'

/** Getting one target collection ready for documents, and checking afterwards that they are there. */

export interface TargetRequest {
  job: Job
  client: MongoClient
  db: Db
  name: string
  /** What is there now, if anything. */
  existing?: SourceInfo
  conflict: CopyConflict
  /** Options of a new collection (`creationOptions`). */
  options: Doc
  /** Type of a new collection. */
  type: SourceInfo['type']
  /** Fails when the source cannot be read; asked before anything is deleted. */
  readable: () => Promise<unknown>
  /**
   * Throws when the source is not the collection it was when the copy was planned: it would be read as empty. Asked
   * again right before anything is deleted; the copy may have waited for long.
   */
  sourceThere: () => Promise<void>
  /** Aborted when the job was cancelled or another collection ended it: nothing is deleted any more. */
  stop: AbortSignal
}

export interface PreparedTarget {
  /** Created by this copy (new, or dropped before). */
  fresh: boolean
  emptied: boolean
  type: SourceInfo['type']
  capped: boolean
  /** The collection has a default collation. */
  collation: boolean
  uuid?: string
  /** Documents before the copy; -1 = unknown. */
  before: number
}

export const estimate = (c: Collection): Promise<number> => c.estimatedDocumentCount({ readPreference: 'primary' } as never).catch(() => -1)

/** Something that concerns one collection only; the others go on. */
export class CollectionFailed extends Error {}

/** A server refusal concerns this collection, a missing right all of them: the copy stops. */
const refusal = (what: string, e: unknown): Error => {
  const text = `${what}: ${reason(e)}`
  return isAccessError(e as Error) ? new Error(text) : new CollectionFailed(text)
}

const hasCollation = (o: Doc): boolean => !!o.collation && (o.collation as Doc).locale !== 'simple'

export async function prepareTarget(t: TargetRequest): Promise<PreparedTarget> {
  const { job, db, name, existing, conflict } = t
  const label = `${db.databaseName}.${name}`
  if (existing?.type === 'view' && conflict !== 'drop') throw new CollectionFailed(`${label} is a view; it cannot receive documents`)
  // Free when the copy was started; nobody agreed to add to it.
  if (existing && conflict === 'abort') throw new CollectionFailed(`${label} exists by now; it was created by something else`)
  /** The last thing before a deletion. */
  const mayDelete = async (kept: string): Promise<void> => {
    await t.sourceThere().catch((e) => {
      throw e instanceof CollectionFailed ? e : new Error(`Cannot read the source, ${kept}: ${reason(e)}`)
    })
    if (t.stop.aborted) throw stopped(t.stop)
  }
  let { options } = t
  let sharding: Sharding | null = null
  if (existing && conflict === 'drop') {
    const kept = 'the target was not dropped'
    await t.readable().catch((e) => {
      throw new Error(`Cannot read the source, ${kept}: ${reason(e)}`)
    })
    if (existing.type !== 'view' && (await isMongos(t.client))) {
      const s = await readSharding(t.client, db.databaseName, name, existing.options)
      if (s === 'unreadable')
        throw new CollectionFailed(`${label} may be sharded and its shard key cannot be read, so it could not be sharded again; ${kept}. Choose "Empty the target" to keep its sharding`)
      sharding = s
    }
    try {
      const tried = await tryCreate(db, name, options, async (tmp) => {
        if (sharding) await shardLike(t.client, db.databaseName, tmp, sharding, hasCollation(options))
      })
      options = tried.options
      if (tried.without) noteStorage(job, label, tried.without)
    } catch (e) {
      throw refusal(`Cannot create ${label} on the target, so ${kept}`, e)
    }
    const lost = await estimate(db.collection(name))
    await mayDelete(kept)
    try {
      await db.collection(name).drop()
    } catch (e) {
      throw refusal(`Cannot drop ${label} on the target`, e)
    }
    job.addLog(`Dropped ${label}${existing.type === 'view' || lost < 0 ? '' : ` (${plural(lost, 'document')})`}`)
  }
  if (!existing || conflict === 'drop') {
    try {
      const made = await createWith(db, name, options)
      if (made.without) noteStorage(job, label, made.without)
      options = made.options
    } catch (e) {
      throw refusal(`Cannot create ${label} on the target`, e)
    }
    const kinds = Object.keys(options)
    job.addLog(`Created ${label}${kinds.length ? ` (${kinds.join(', ')})` : ''}`)
    if (sharding) {
      try {
        await shardLike(t.client, db.databaseName, name, sharding, hasCollation(options))
        job.addLog(`Sharded ${label} again by ${keyText(sharding.key)}${sharding.unique ? ', unique' : ''}`)
      } catch (e) {
        throw refusal(`${label} was dropped and created again, but could not be sharded; it is empty now`, e)
      }
      try {
        await restoreZones(t.client, db.databaseName, name, sharding)
      } catch (e) {
        sharding.notes.push(`its zones could not be set again (${reason(e)})`)
      }
      for (const n of sharding.notes) job.addLog(`${label}: ${n}; not carried over`)
    }
    const now = await collectionInfo(db, name).catch(() => null)
    return { fresh: true, emptied: false, type: now?.type ?? t.type, capped: !!options.capped, collation: hasCollation(options), uuid: now?.uuid, before: 0 }
  }
  const target = db.collection(name)
  const kept: PreparedTarget = {
    fresh: false,
    emptied: conflict === 'empty',
    type: existing.type,
    capped: !!existing.options.capped,
    collation: hasCollation(existing.options),
    uuid: existing.uuid,
    before: 0
  }
  if (conflict === 'empty') {
    await t.readable().catch((e) => {
      throw new Error(`Cannot read the source, the target was not emptied: ${reason(e)}`)
    })
    job.update({ message: `Emptying ${label}…` })
    await mayDelete('the target was not emptied')
    try {
      const { deletedCount } = await target.deleteMany({})
      job.addLog(`Emptied ${label} (${plural(deletedCount, 'document')} deleted); its indexes and options stay`)
    } catch (e) {
      throw refusal(`Cannot empty ${label} on the target`, e)
    }
    return kept
  }
  kept.before = await estimate(target)
  return kept
}

const noteStorage = (job: Job, label: string, without: string): void => job.addLog(`${label}: created without storage settings the target does not take (${without})`)

/** Log line naming source options that were left out. */
export function noteOptionsLeft(job: Job, source: string, options: Doc): void {
  const left = optionsLeftBehind(options)
  if (left.length) job.addLog(`${source}: not copied: ${left.join(', ')}`)
}

/**
 * Compares the target with what was written. Returns what is wrong, or null; a difference that needs no attention
 * is only logged.
 */
export async function checkCount(job: Job, target: Collection, p: PreparedTarget, inserted: number): Promise<string | null> {
  if (p.before < 0) return null
  const label = `${target.dbName}.${target.collectionName}`
  const expected = p.before + inserted
  let now = await estimate(target)
  if (now === expected) return null
  // The quick count can be off after a crash or on a sharded cluster.
  now = await target.countDocuments({}, { readPreference: 'primary', maxTimeMS: 120_000 } as never).catch(() => -1)
  if (now < 0 || now === expected) return null
  if (p.capped && now > 0 && now < expected) {
    job.addLog(`${label} is capped: it holds the newest ${plural(now, 'document')} of ${fmt(expected)}`)
    return null
  }
  const text = `${label} holds ${plural(now, 'document')}, expected ${fmt(expected)}: `
  if (now > expected) {
    if (p.fresh || p.emptied) return `${text}something else wrote to it during the copy`
    job.addLog(`${text}something else wrote to it during the copy`)
    return null
  }
  return `${text}something else deleted documents during the copy (another user, or a TTL index)`
}

/** Was the collection dropped (and perhaps created again, bare, by the next insert) while it was being filled? */
export async function checkIdentity(db: Db, name: string, p: PreparedTarget): Promise<string | null> {
  if (!p.uuid) return null
  let now: SourceInfo | null
  try {
    now = await collectionInfo(db, name)
  } catch {
    return null
  }
  const label = `${db.databaseName}.${name}`
  if (!now) return `${label} was dropped by something else during the copy`
  return now.uuid && now.uuid !== p.uuid ? `${label} was dropped or replaced by something else during the copy; documents, indexes or options may be missing` : null
}
