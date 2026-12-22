import { exportScopes } from '@shared/exportScopes'
import type { QueryTab } from '../../state/store'
import { openModal } from '../Modal'
import { ExportDialog } from './ExportDialog'
import type { ExportOpts } from './ExportDialog'
import { ImportDialog } from './ImportDialog'
import type { ImportOpts } from './ImportDialog'

export { Spinner } from './dialogParts'
export { jobMeta } from './jobMeta'
export type { JobMeta } from './jobMeta'

export function openExportDialog(o: ExportOpts): Promise<void> {
  return openModal<void>((close) => <ExportDialog o={o} close={() => close()} />)
}

/** Export from a collection tab: the query result by default, the selection when several rows are selected. */
export function openTabExport(tab: QueryTab): Promise<void> {
  const scopes = exportScopes({ applied: tab.applied, docs: tab.docs ?? [], selection: tab.selection, page: tab.page, pageSize: tab.pageSize, count: tab.count ?? null })
  const scope = tab.selection.length > 1 && scopes.some((x) => x.id === 'selected' && !x.disabled) ? 'selected' : scopes[0].id
  return openExportDialog({ connId: tab.connId, db: tab.db, collections: [tab.coll], scopes, scope })
}

/** Export of what an aggregation, a SQL statement or a shell cursor returns: give its pipeline or its query. */
export function openExportResult(o: { connId: string; db: string } & NonNullable<ExportOpts['result']>): Promise<void> {
  const { connId, db, ...result } = o
  return openExportDialog({ connId, db, result })
}

export function openImportDialog(o: ImportOpts): Promise<void> {
  return openModal<void>((close) => <ImportDialog o={o} close={() => close()} />)
}
