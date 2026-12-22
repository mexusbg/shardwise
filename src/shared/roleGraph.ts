import type { Privilege, RoleInfo, RoleRef } from './api'

export interface UserRef {
  user: string
  db: string
}

export interface RoleHolder extends UserRef {
  /** Granted to the user itself. */
  direct: boolean
  /** Roles between the user and the role, starting with the user's own; empty when only granted directly. */
  via: RoleRef[]
}

export interface RoleHolders {
  users: RoleHolder[]
  /** Roles that contain it, directly or through others. */
  roles: (RoleRef & { direct: boolean })[]
  /** What could not be read, in words. */
  missing: string[]
}

/** What a user may do, with everything that comes from its roles. */
export interface UserRights extends UserRef {
  roles: RoleRef[]
  inheritedRoles: RoleRef[]
  privileges: Privilege[]
}

const key = (r: RoleRef): string => JSON.stringify([r.db, r.role])

/** Who has the role: directly, or through roles that contain it. The shortest way is given. */
export function roleHolders(target: RoleRef, users: readonly (UserRef & { roles: RoleRef[] })[], roles: readonly Pick<RoleInfo, 'role' | 'db' | 'roles'>[]): Omit<RoleHolders, 'missing'> {
  const inside = new Map(roles.map((r) => [key(r), r.roles]))
  const goal = key(target)
  // Next role on the shortest way from each role to the target.
  const next = new Map<string, RoleRef | null>([[goal, null]])
  for (let level = [goal]; level.length; ) {
    const found: string[] = []
    for (const [k, list] of inside) {
      if (next.has(k)) continue
      const step = list.find((r) => level.includes(key(r)))
      if (step) {
        next.set(k, step)
        found.push(k)
      }
    }
    level = found
  }
  const wayFrom = (r: RoleRef): RoleRef[] => {
    const out = [r]
    for (let n = next.get(key(r)); n && key(n) !== goal; n = next.get(key(n))) out.push(n)
    return out
  }
  const holders: RoleHolder[] = []
  for (const u of users) {
    const direct = u.roles.some((r) => key(r) === goal)
    const ways = u.roles.filter((r) => key(r) !== goal && next.has(key(r))).map(wayFrom)
    if (!direct && !ways.length) continue
    holders.push({ user: u.user, db: u.db, direct, via: ways.sort((a, b) => a.length - b.length)[0] ?? [] })
  }
  return {
    users: holders.sort((a, b) => Number(b.direct) - Number(a.direct) || a.user.localeCompare(b.user) || a.db.localeCompare(b.db)),
    roles: roles.filter((r) => key(r) !== goal && next.has(key(r))).map((r) => ({ role: r.role, db: r.db, direct: r.roles.some((x) => key(x) === goal) }))
  }
}

/** One entry per resource with all its actions; the widest resources first. */
export function mergePrivileges(list: readonly Privilege[]): Privilege[] {
  const by = new Map<string, Privilege>()
  for (const p of list) {
    const k = JSON.stringify(Object.entries(p.resource).sort(([a], [b]) => a.localeCompare(b)))
    const e = by.get(k)
    if (e) e.actions = [...new Set([...e.actions, ...p.actions])]
    else by.set(k, { resource: p.resource, actions: [...new Set(p.actions)] })
  }
  const width = (r: Privilege['resource']): number => (r.anyResource ? 0 : r.cluster ? 1 : r.db === '' && r.collection === '' ? 2 : r.db === '' ? 3 : r.collection === '' ? 4 : 5)
  return [...by.values()]
    .map((p) => ({ ...p, actions: p.actions.sort() }))
    .sort((a, b) => width(a.resource) - width(b.resource) || JSON.stringify(a.resource).localeCompare(JSON.stringify(b.resource)))
}

/** Databases that the "all databases" of a privilege leaves out. */
const OWN_DBS = ['local', 'config']

/** Actions allowed on a collection. An empty collection means the ones that hold for every normal collection. */
export function actionsOn(list: readonly Privilege[], db: string, coll: string): string[] {
  const system = coll.startsWith('system.')
  const out = new Set<string>()
  for (const { resource: r, actions } of list) {
    if (r.anyResource !== true) {
      if (typeof r.db !== 'string' || typeof r.collection !== 'string') continue
      if (r.db === '' ? OWN_DBS.includes(db) : r.db !== db) continue
      // "All collections" never means the system ones: those have to be named.
      if (r.collection === '' ? system : r.collection !== coll) continue
    }
    for (const a of actions) out.add(a)
  }
  return [...out].sort()
}

export type CopyMode = 'add' | 'replace'

/** Roles of a user after another user's roles were copied to it. */
export function copiedRoles(from: readonly RoleRef[], to: readonly RoleRef[], mode: CopyMode): { result: RoleRef[]; added: RoleRef[]; removed: RoleRef[] } {
  const has = (list: readonly RoleRef[], r: RoleRef): boolean => list.some((x) => key(x) === key(r))
  const added = from.filter((r) => !has(to, r))
  const removed = mode === 'replace' ? to.filter((r) => !has(from, r)) : []
  return { result: [...to.filter((r) => !has(removed, r)), ...added], added, removed }
}
