import { shellText } from '@shared/bsonValue'
import type { Doc } from '@shared/api'
import type { ShellSource } from '@shared/shell'
import { formatQuery } from '../../lib/queryText'
import { runQuery, syncTextToVqb } from '../../state/queryActions'
import { dbKey, getTab, openAggregationTab, openCollectionTab, patchTab, toast, useStore } from '../../state/store'

const text = (v?: Doc | null): string => (v && Object.keys(v).length ? formatQuery(v) : '')

/** Query bar texts of the query behind a shell result. */
export function sourceTexts(q: NonNullable<ShellSource['query']>): { queryText: string; projectionText: string; sortText: string; skipText: string; limitText: string; collationText: string } {
  return {
    queryText: text(q.filter),
    projectionText: text(q.projection),
    sortText: text(q.sort),
    skipText: q.skip ? String(q.skip) : '',
    limitText: q.limit ? String(q.limit) : '',
    collationText: q.collation ? shellText(q.collation) : ''
  }
}

/** A tab for a pipeline on the whole database does not exist. */
export const canOpenSource = (s: ShellSource | undefined): s is ShellSource => !!s?.coll && !!(s.query || s.pipeline)

/** Runs the query behind a shell result in a tab of its own, as a table with pages, export and copy. */
export function openSource(connId: string, s: ShellSource): void {
  if (!useStore.getState().live[connId]) return toast('The connection is closed', 'error')
  if (s.pipeline) {
    const stages = s.pipeline.stages.map((x) => `  ${formatQuery(x).replace(/\n/g, '\n  ')}`)
    openAggregationTab(connId, s.db, s.coll, { pipeline: stages.length ? `[\n${stages.join(',\n')}\n]` : '[]', ...(s.pipeline.collation ? { collation: shellText(s.pipeline.collation) } : {}) })
    return
  }
  if (!s.query) return
  const isView = useStore.getState().collections[dbKey(connId, s.db)]?.find((c) => c.name === s.coll)?.type === 'view'
  const id = openCollectionTab(connId, s.db, s.coll, isView)
  // `loading` keeps the tab from loading its saved default query over this one.
  patchTab(id, { ...sourceTexts(s.query), view: 'table', loading: true })
  for (const part of ['query', 'projection', 'sort'] as const) syncTextToVqb(id, part)
  void runQuery(id).finally(() => {
    const t = getTab(id)
    if (t?.loading && !t.docs) patchTab(id, { loading: false })
  })
}
