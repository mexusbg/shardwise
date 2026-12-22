import type { ConnectionConfig } from '@shared/connection'
import type { ExportRequest } from '@shared/api'
import type { CompareRequest, SyncDirection } from '@shared/compareApi'
import type { CopyRequest, CopyResultRequest } from '@shared/copyApi'
import type { ToSqlRequest } from '@shared/migrationApi'
import type { MaskRequest } from '@shared/maskingApi'
import { sensitiveMessage } from '@shared/sensitive'
import type { DataOrigin } from '@shared/sensitive'

/**
 * Sensitive-data mode, enforced where data leaves the app: job starters (from the UI and from tasks), clipboard,
 * files, the AI assistant and MCP. Copies are allowed only between connections that both have the mode, otherwise
 * the copy could be exported from the other side.
 */

export class SensitiveError extends Error {
  readonly code = 'SENSITIVE'
  constructor(connName: string, action?: string) {
    super(sensitiveMessage(connName, action))
    this.name = 'SensitiveError'
  }
}

type Config = Pick<ConnectionConfig, 'name' | 'sensitive'>

/** Jobs that take data out of a connection. */
export type ReadJob =
  | { kind: 'export'; request: ExportRequest }
  | { kind: 'sqlExport'; request: ToSqlRequest }
  | { kind: 'mask'; request: MaskRequest }
  | { kind: 'copy'; request: CopyRequest | CopyResultRequest }
  | { kind: 'compareSync'; request: { compare: Pick<CompareRequest, 'source' | 'target'>; sync: { direction: SyncDirection } } }
  | { kind: 'compareExport'; request: Pick<CompareRequest, 'source' | 'target'> }
  | { kind: 'gridfs'; request: { connId: string } }

const between = (a: string, b: string, action: string): { from: string; to: string; action: string }[] => [{ from: a, to: b, action }]

/** What a job takes from where. `to` missing: out of the app. */
export function dataFlows(j: ReadJob): { from: string; to?: string; action: string }[] {
  switch (j.kind) {
    case 'export':
      return [{ from: j.request.connId, action: 'exporting to a file' }]
    case 'sqlExport':
      return [{ from: j.request.connId, action: 'migrating to SQL' }]
    case 'gridfs':
      return [{ from: j.request.connId, action: 'downloading files' }]
    case 'copy':
      return between(j.request.source.connId, j.request.target.connId, 'copying to a connection without "Sensitive data"')
    case 'mask': {
      const { source, target: t } = j.request
      if (t.kind === 'inPlace') return []
      return t.kind === 'file' ? [{ from: source.connId, action: 'writing documents to a file' }] : between(source.connId, t.connId, 'copying to a connection without "Sensitive data"')
    }
    case 'compareSync': {
      const { source: s, target: t } = j.request.compare
      const action = 'syncing into a connection without "Sensitive data"'
      return j.request.sync.direction === 'sourceToTarget' ? between(s.connId, t.connId, action) : between(t.connId, s.connId, action)
    }
    case 'compareExport':
      return [j.request.source, j.request.target].map((x) => ({ from: x.connId, action: 'exporting differences to a file' }))
  }
}

/** Throws SensitiveError when the job would take data out of a connection in sensitive-data mode. */
export function assertDataStays(j: ReadJob, config: (connId: string) => Config): void {
  for (const f of dataFlows(j)) {
    const from = config(f.from)
    if (from.sensitive && !(f.to && config(f.to).sensitive)) throw new SensitiveError(from.name, f.action)
  }
}

/**
 * Text for the clipboard or a file. The window says where it comes from; without that nobody can tell, so it is
 * refused while a connection with the mode is open.
 */
export function assertTextMayLeave(origin: DataOrigin | undefined, open: (Config & { connId: string })[], action: string): void {
  if (origin === 'app') return
  const hit = open.find((c) => c.sensitive && (!origin || origin.connIds.includes(c.connId)))
  if (hit) throw new SensitiveError(hit.name, action)
}
