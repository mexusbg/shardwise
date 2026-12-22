import type { Document, MongoClient } from 'mongodb'
import type { Doc, Privilege, RoleInfo, RoleRef, UserInfo } from '@shared/api'
import { eachLimited } from '@shared/listLoader'
import { copiedRoles, mergePrivileges, roleHolders } from '@shared/roleGraph'
import type { CopyMode, RoleHolders, UserRef, UserRights } from '@shared/roleGraph'

const roleRefs = (v: unknown): RoleRef[] =>
  Array.isArray(v) ? v.map((r) => ({ role: String((r as Doc).role), db: String((r as Doc).db) })) : []

const privileges = (v: unknown): Privilege[] =>
  Array.isArray(v)
    ? v.map((p) => ({ resource: { ...((p as Doc).resource as Doc) }, actions: ((p as Doc).actions as unknown[] | undefined ?? []).map(String) }))
    : []

/** Rewrites authorization failures into something actionable; never echoes command arguments. */
async function run(client: MongoClient, db: string, cmd: Document): Promise<Document> {
  try {
    return await client.db(db).command(cmd)
  } catch (e) {
    const err = e as { code?: number; codeName?: string; message?: string }
    if (err.code === 13 || err.codeName === 'Unauthorized' || /not authorized|requires authentication/i.test(err.message ?? '')) {
      throw new Error(
        `Not authorized on "${db}": the connected user needs the userAdmin role on this database (or userAdminAnyDatabase / root on admin) to manage users and roles. (${err.message ?? 'Unauthorized'})`
      )
    }
    throw e
  }
}

export async function listUsers(client: MongoClient, db: string): Promise<UserInfo[]> {
  const r = await run(client, db, { usersInfo: 1, showCredentials: false, showCustomData: true })
  return ((r.users ?? []) as Doc[])
    .map((u) => {
      const out: UserInfo = { user: String(u.user), db: String(u.db), roles: roleRefs(u.roles) }
      if (Array.isArray(u.mechanisms)) out.mechanisms = u.mechanisms.map(String)
      if (u.customData && typeof u.customData === 'object') out.customData = u.customData as Doc
      return out
    })
    .sort((a, b) => a.user.localeCompare(b.user))
}

export async function listRoles(client: MongoClient, db: string, showBuiltin: boolean): Promise<RoleInfo[]> {
  const r = await run(client, db, { rolesInfo: 1, showPrivileges: true, showBuiltinRoles: showBuiltin })
  return ((r.roles ?? []) as Doc[])
    .map((x) => ({
      role: String(x.role),
      db: String(x.db),
      isBuiltin: !!x.isBuiltin,
      roles: roleRefs(x.roles),
      privileges: privileges(x.privileges),
      inheritedRoles: roleRefs(x.inheritedRoles)
    }))
    .sort((a, b) => Number(a.isBuiltin) - Number(b.isBuiltin) || a.role.localeCompare(b.role))
}

export async function createUser(client: MongoClient, db: string, user: string, password: string, roles: RoleRef[], customData?: Doc): Promise<void> {
  const cmd: Document = { createUser: user, pwd: password, roles: roles.map(({ role, db }) => ({ role, db })) }
  if (customData) cmd.customData = customData
  await run(client, db, cmd)
}

export async function updateUser(client: MongoClient, db: string, user: string, changes: { password?: string; roles?: RoleRef[]; customData?: Doc }): Promise<void> {
  const cmd: Document = { updateUser: user }
  if (changes.password) cmd.pwd = changes.password
  if (changes.roles) cmd.roles = changes.roles.map(({ role, db }) => ({ role, db }))
  if (changes.customData) cmd.customData = changes.customData
  if (Object.keys(cmd).length === 1) return
  await run(client, db, cmd)
}

export async function dropUser(client: MongoClient, db: string, user: string): Promise<void> {
  await run(client, db, { dropUser: user })
}

const privilegeDocs = (list: Privilege[]): Document[] => list.map((p) => ({ resource: p.resource, actions: p.actions }))

export async function createRole(client: MongoClient, db: string, role: string, privs: Privilege[], roles: RoleRef[]): Promise<void> {
  await run(client, db, { createRole: role, privileges: privilegeDocs(privs), roles: roles.map(({ role, db }) => ({ role, db })) })
}

export async function updateRole(client: MongoClient, db: string, role: string, privs: Privilege[], roles: RoleRef[]): Promise<void> {
  await run(client, db, { updateRole: role, privileges: privilegeDocs(privs), roles: roles.map(({ role, db }) => ({ role, db })) })
}

export async function dropRole(client: MongoClient, db: string, role: string): Promise<void> {
  await run(client, db, { dropRole: role })
}

const userOf = (u: Doc): UserInfo => ({ user: String(u.user), db: String(u.db), roles: roleRefs(u.roles) })

/** Users of every database, also of `$external`. */
export async function listAllUsers(client: MongoClient): Promise<UserInfo[]> {
  const r = await run(client, 'admin', { usersInfo: { forAllDBs: true }, showCredentials: false })
  return ((r.users ?? []) as Doc[]).map(userOf).sort((a, b) => a.db.localeCompare(b.db) || a.user.localeCompare(b.user))
}

/** Who has a role. Reads all users and roles the connected user may see, and says what it could not read. */
export async function whoHasRole(client: MongoClient, target: RoleRef): Promise<RoleHolders> {
  const missing: string[] = []
  let users: UserInfo[] = []
  try {
    users = await listAllUsers(client)
  } catch {
    missing.push(`Only users of ${target.db} are listed: your user may not see those of other databases.`)
    users = await listUsers(client, target.db)
  }
  const known = new Map<string, RoleInfo>()
  const keyOf = (r: RoleRef): string => JSON.stringify([r.db, r.role])
  const infoOf = (x: Doc): RoleInfo => ({ role: String(x.role), db: String(x.db), isBuiltin: !!x.isBuiltin, roles: roleRefs(x.roles) })
  // Roles nobody has yet are found per database, the others by following the roles of the users.
  const dbs = await client
    .db('admin')
    .admin()
    .listDatabases({ nameOnly: true })
    .then((l) => l.databases.map((d) => d.name), () => [])
  const hidden: string[] = []
  await eachLimited([...new Set(['admin', target.db, ...dbs])].filter((d) => d !== '$external'), 4, async (db) => {
    try {
      const r = await client.db(db).command({ rolesInfo: 1 })
      for (const x of (r.roles ?? []) as Doc[]) known.set(keyOf(infoOf(x)), infoOf(x))
    } catch {
      hidden.push(db)
    }
  })
  if (hidden.length) missing.push(`Roles defined in ${hidden.sort().join(', ')} could not be read.`)
  const asked = new Set<string>()
  for (;;) {
    const open = [...users.flatMap((u) => u.roles), ...[...known.values()].flatMap((r) => r.roles)].filter((r) => !known.has(keyOf(r)) && !asked.has(keyOf(r)))
    const list = [...new Map(open.map((r) => [keyOf(r), r])).values()]
    if (!list.length) break
    for (const r of list) asked.add(keyOf(r))
    try {
      const r = await client.db('admin').command({ rolesInfo: list.map(({ role, db }) => ({ role, db })) })
      for (const x of (r.roles ?? []) as Doc[]) known.set(keyOf(infoOf(x)), infoOf(x))
    } catch {
      missing.push('Some roles could not be read, so users who have the role through them may be missing.')
      break
    }
  }
  return { ...roleHolders(target, users, [...known.values()]), missing }
}

/** Everything a user may do, resolved by the server. */
export async function userRights(client: MongoClient, db: string, user: string): Promise<UserRights> {
  const r = await run(client, db, { usersInfo: { user, db }, showPrivileges: true })
  const u = ((r.users ?? []) as Doc[])[0]
  if (!u) throw new Error(`User ${user} was not found in ${db}`)
  return { user, db, roles: roleRefs(u.roles), inheritedRoles: roleRefs(u.inheritedRoles), privileges: mergePrivileges(privileges(u.inheritedPrivileges)) }
}

/** Gives the roles of one user to another, as they are on the server now. */
export async function copyRoles(client: MongoClient, from: UserRef, to: UserRef, mode: CopyMode): Promise<RoleRef[]> {
  const rolesOf = async (u: UserRef): Promise<RoleRef[]> => {
    const r = await run(client, u.db, { usersInfo: { user: u.user, db: u.db } })
    const found = ((r.users ?? []) as Doc[])[0]
    if (!found) throw new Error(`User ${u.user} was not found in ${u.db}`)
    return roleRefs(found.roles)
  }
  const { result, added, removed } = copiedRoles(await rolesOf(from), await rolesOf(to), mode)
  if (mode === 'add') {
    // Only adds: a role granted by someone else in the meantime stays.
    if (added.length) await run(client, to.db, { grantRolesToUser: to.user, roles: added })
  } else if (added.length || removed.length) await run(client, to.db, { updateUser: to.user, roles: result })
  return result
}
