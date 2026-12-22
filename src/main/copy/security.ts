import type { Document, MongoClient } from 'mongodb'
import type { Privilege, RoleRef } from '@shared/api'
import type { CopySecurity, CopySecurityPlan } from '@shared/copyApi'
import { listRoles, listUsers } from '../mongo/users'
import type { Job } from '../sql/job'
import { reason } from './errors'

/**
 * Users and custom roles of one database. What names the source database (privileges, roles) names the target
 * database in the copy. Existing users and roles of the target are left as they are.
 */

export async function securityPlan(src: MongoClient, sdb: string, tgt: MongoClient, tdb: string): Promise<CopySecurityPlan> {
  const [roles, users] = await Promise.all([listRoles(src, sdb, false), listUsers(src, sdb)])
  const [tRoles, tUsers] = await Promise.all([listRoles(tgt, tdb, false), listUsers(tgt, tdb)])
  const hasRole = new Set(tRoles.map((r) => r.role))
  const hasUser = new Set(tUsers.map((u) => u.user))
  return {
    roles: roles.map((r) => ({ role: r.role, exists: hasRole.has(r.role) })),
    users: users.map((u) => ({ user: u.user, roles: u.roles.map((r) => (r.db === sdb ? r.role : `${r.role}@${r.db}`)).join(', '), exists: hasUser.has(u.user) }))
  }
}

export interface SecurityCounts {
  roles: number
  users: number
  existing: number
  failed: number
}

type RoleDoc = Document & { role: string; privileges?: Privilege[]; roles?: RoleRef[]; authenticationRestrictions?: unknown[] }

/** Roles after the roles they inherit from. */
function byInheritance(roles: RoleDoc[], db: string): RoleDoc[] {
  const byName = new Map(roles.map((r) => [r.role, r]))
  const out: RoleDoc[] = []
  const seen = new Set<string>()
  const visit = (r: RoleDoc): void => {
    if (seen.has(r.role)) return
    seen.add(r.role)
    for (const p of r.roles ?? []) if (p.db === db && byName.has(p.role)) visit(byName.get(p.role)!)
    out.push(r)
  }
  roles.forEach(visit)
  return out
}

const restrictions = (v: unknown): unknown[] => (Array.isArray(v) ? v.flat() : [])

export async function copySecurity(job: Job, src: MongoClient, sdb: string, tgt: MongoClient, tdb: string, want: CopySecurity): Promise<SecurityCounts> {
  const n: SecurityCounts = { roles: 0, users: 0, existing: 0, failed: 0 }
  const plan = await securityPlan(src, sdb, tgt, tdb)
  const refs = (list?: RoleRef[]): RoleRef[] => (list ?? []).map(({ role, db }) => ({ role, db: db === sdb ? tdb : db }))
  const attempt = async (what: string, cmd: Document): Promise<boolean> => {
    job.check()
    try {
      await tgt.db(tdb).command(cmd)
      job.addLog(`Created ${what}`)
      return true
    } catch (e) {
      n.failed++
      const line = `${what} not created: ${reason(e)}`
      job.noteProblem(line)
      job.addLog(line)
      return false
    }
  }
  if (want.roles) {
    const existing = new Set(plan.roles.filter((r) => r.exists).map((r) => r.role))
    const all = ((await src.db(sdb).command({ rolesInfo: 1, showPrivileges: true, showAuthenticationRestrictions: true })).roles ?? []) as RoleDoc[]
    for (const r of byInheritance(all, sdb)) {
      if (existing.has(r.role)) {
        n.existing++
        job.addLog(`Role ${r.role} exists in ${tdb}; left as it is`)
        continue
      }
      const cmd: Document = {
        createRole: r.role,
        privileges: (r.privileges ?? []).map((p) => ({ resource: p.resource.db === sdb ? { ...p.resource, db: tdb } : p.resource, actions: p.actions })),
        roles: refs(r.roles)
      }
      const limits = restrictions(r.authenticationRestrictions)
      if (limits.length) cmd.authenticationRestrictions = limits
      if (await attempt(`role ${r.role}`, cmd)) n.roles++
    }
  }
  const existing = new Set(plan.users.filter((u) => u.exists).map((u) => u.user))
  for (const w of want.users) {
    if (existing.has(w.user)) {
      n.existing++
      job.addLog(`User ${w.user} exists in ${tdb}; left as it is`)
      continue
    }
    // Asked for one user at a time: only then the server tells from where they may sign in.
    const u = (await src.db(sdb).command({ usersInfo: { user: w.user, db: sdb }, showAuthenticationRestrictions: true })).users?.[0] as Document | undefined
    if (!u) {
      n.failed++
      const line = `user ${w.user} not created: no longer in ${sdb}`
      job.noteProblem(line)
      job.addLog(line)
      continue
    }
    const cmd: Document = { createUser: w.user, pwd: w.password, roles: refs(u.roles as RoleRef[]) }
    if (u.customData) cmd.customData = u.customData
    const limits = restrictions(u.authenticationRestrictions)
    if (limits.length) cmd.authenticationRestrictions = limits
    const scram = ((u.mechanisms ?? []) as string[]).filter((m) => m.startsWith('SCRAM-'))
    if (scram.length) cmd.mechanisms = scram
    if (await attempt(`user ${w.user}`, cmd)) n.users++
  }
  const left = plan.users.filter((u) => !u.exists && !want.users.some((w) => w.user === u.user)).map((u) => u.user)
  if (left.length) job.addLog(`Users without a new password were not copied: ${left.join(', ')}`)
  return n
}
