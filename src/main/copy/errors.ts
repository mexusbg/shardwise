/** Reading and wording server errors of a copy. */

/** The user may not do this on the server (MongoDB "Unauthorized", Atlas "not allowed to do action"). */
export function isAccessError(e: { code?: unknown; codeName?: unknown; message?: unknown; errmsg?: unknown }): boolean {
  if (e.code === 13 || e.codeName === 'Unauthorized') return true
  return /\bnot authorized\b|\bnot allowed to do action\b/i.test(String(e.errmsg ?? e.message ?? ''))
}

/** A duplicate key error on `_id` ("… index: _id_ dup key …"; clustered collections name no index). */
export function isDuplicateId(errmsg: string | undefined): boolean {
  const index = / index: (\S+)/.exec(errmsg ?? '')?.[1]
  return index === undefined || index === '_id_'
}

/** A server error without the command the driver appends ("… to execute command { create: …, lsid: … }"). */
export const reason = (e: unknown): string => String((e as Error)?.message ?? e).replace(/ to execute command \{[\s\S]*$/, '')

/** A value for the log, cut to `max` characters (filters, _ids). */
export const brief = (v: unknown, max = 160): string => {
  let t: string
  try {
    t = JSON.stringify(v) ?? String(v)
  } catch {
    t = String(v)
  }
  return t.length > max ? `${t.slice(0, max)}…` : t
}
