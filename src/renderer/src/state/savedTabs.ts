import type { SavedTab } from '@shared/api'
import { isToolTab } from './store'
import type { AnyTab } from './store'

/** Plain-JSON copy of a tab, for the saved session and for "Reopen closed tab". */
export function saveTab(t: AnyTab, configId: string): SavedTab {
  const label = t.label ? { label: t.label } : {}
  if (t.kind === 'query') {
    return {
      kind: 'query',
      configId,
      db: t.db,
      coll: t.coll,
      isView: t.isView,
      query: { query: t.queryText, projection: t.projectionText, sort: t.sortText, skip: t.skipText, limit: t.limitText, collation: t.collationText, ...(t.hintText ? { hint: t.hintText } : {}) },
      view: t.view === 'explain' ? 'table' : t.view,
      pageSize: t.pageSize,
      ...(t.readOnly ? { readOnly: true } : {}),
      ...label
    }
  }
  if (t.kind === 'playground') return { kind: 'playground', configId, db: t.db, title: t.title, code: t.code, language: t.language, filePath: t.filePath, ...(t.dirty ? { dirty: true } : {}), ...label }
  if (t.kind === 'profiler') return { kind: 'profiler', configId, db: t.db, ...label }
  // Tool tabs reopen empty; `init` payloads (pipelines etc.) are kept when they are plain JSON.
  let init: unknown
  try {
    init = isToolTab(t) && t.init !== undefined ? JSON.parse(JSON.stringify(t.init)) : undefined
  } catch {
    init = undefined
  }
  return { kind: 'tool', tool: t.kind, configId, db: t.db, coll: t.coll, title: t.title, icon: t.icon, init, ...label }
}
