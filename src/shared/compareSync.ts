import type { SyncConfirmed, SyncOptions, SyncPlace, SyncPlan } from './compareApi'

/** Keeps a sync to what was shown and confirmed. */

export const confirmedOf = (o: SyncOptions, p: Pick<SyncPlan, 'from' | 'into' | 'fromEmpty' | 'inserts' | 'updates' | 'deletes'>): SyncConfirmed => ({
  direction: o.direction,
  from: p.from,
  into: p.into,
  fromEmpty: p.fromEmpty,
  insertMissing: o.insertMissing,
  deleteExtra: o.deleteExtra,
  overwrite: o.overwrite,
  bypassValidation: !!o.bypassValidation,
  inserts: p.inserts,
  updates: p.updates,
  deletes: p.deletes
})

const samePlace = (a: SyncPlace, b: SyncPlace): boolean => a.connId === b.connId && a.db === b.db && a.coll === b.coll

/** Is this request about something else than what was confirmed (direction, place, kinds of writes)? */
export const otherSync = (o: SyncOptions, from: SyncPlace, into: SyncPlace, c: SyncConfirmed): boolean =>
  o.direction !== c.direction ||
  !samePlace(from, c.from) ||
  !samePlace(into, c.into) ||
  o.insertMissing !== c.insertMissing ||
  o.deleteExtra !== c.deleteExtra ||
  o.overwrite !== c.overwrite ||
  !!o.bypassValidation !== c.bypassValidation

const KINDS = [
  { key: 'inserts', verb: 'insert' },
  { key: 'updates', verb: 'overwrite' },
  { key: 'deletes', verb: 'delete' }
] as const

/** What differs from the confirmed numbers; null = nothing. */
export function otherCounts(now: Pick<SyncPlan, 'inserts' | 'updates' | 'deletes'>, c: SyncConfirmed): string | null {
  const k = KINDS.find((x) => now[x.key] !== c[x.key])
  if (!k) return null
  const n = now[k.key]
  return `It would ${k.verb} ${n.toLocaleString('en-US')} document${n === 1 ? '' : 's'}, ${c[k.key].toLocaleString('en-US')} ${c[k.key] === 1 ? 'was' : 'were'} confirmed`
}

/** A plan with the request it was made for, so that it is never shown or confirmed for another one. */
export interface HeldPlan<R> {
  request: R
  plans: SyncPlan[]
}
export const planFor = <R>(held: HeldPlan<R> | null, request: R): HeldPlan<R> | null => (held && JSON.stringify(held.request) === JSON.stringify(request) ? held : null)
