import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import type { Doc } from '@shared/api'
import { encodeIpc } from '@shared/ipcCodec'
import { runErrorText } from '@shared/queryRuns'
import { idsFilter } from '@shared/updateDocuments'
import { api } from '../../lib/api'
import { formatQuery } from '../../lib/queryText'
import { selectedIds } from '../../state/queryActions'
import type { QueryTab } from '../../state/store'
import { CodeEditor } from '../CodeEditor'

/** Where the editable query of the Update / Delete Documents dialogs starts from. */
export type QueryPreset = 'all' | 'query' | 'selected'

export function presetText(tab: QueryTab, p: QueryPreset): string {
  if (p === 'all') return '{}'
  if (p === 'query') return formatQuery(tab.applied?.filter ?? {}) || '{}'
  const ids = selectedIds(tab)
  return ids.length ? formatQuery(idsFilter(ids)) : '{}'
}

export const defaultPreset = (tab: QueryTab): QueryPreset => (selectedIds(tab).length ? 'selected' : 'query')

/** The tab's collation applies to "the query from the tab" only, as in the tab itself. */
export const presetCollation = (tab: QueryTab, p: QueryPreset): Doc | null => (p === 'query' ? (tab.applied?.collation ?? null) : null)

export interface MatchCount {
  /** null = not known (yet). */
  n: number | null
  error?: string
}

/** Documents matching `filter`, counted while typing; a count nobody waits for any more is ended on the server. */
export function useMatchCount(tab: QueryTab, filter: Doc | null | undefined, collation: Doc | null): MatchCount {
  const [state, setState] = useState<MatchCount>({ n: null })
  const key = filter ? encodeIpc([filter, collation]) : ''
  useEffect(() => {
    setState({ n: null })
    if (!filter) return
    let alive = true
    const run = { id: crypto.randomUUID() }
    const t = setTimeout(() => {
      api.count(tab.connId, tab.db, tab.coll, filter, collation, null, run).then(
        (n) => alive && setState({ n }),
        (e) => alive && setState({ n: null, error: runErrorText(e) })
      )
    }, 300)
    return () => {
      alive = false
      clearTimeout(t)
      void api.stopRun(run.id).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return state
}

interface Props {
  tab: QueryTab
  label: string
  /** Verb in front of the preset buttons: "Delete:" / "Update:". */
  action: string
  preset: QueryPreset
  onPreset: (p: QueryPreset) => void
  text: string
  onText: (t: string) => void
  invalid: boolean
  fields: string[]
  onSubmit: () => void
  autoFocus?: boolean
}

/** Query editor with preset buttons ("Delete: All documents | The tab's query | Selected documents"). */
export function QueryScopeEditor(p: Props): ReactElement {
  const selected = selectedIds(p.tab).length
  return (
    <div className="ud-pane">
      <div className="ud-label">{p.label}</div>
      <CodeEditor label="Query" value={p.text} onChange={p.onText} fields={p.fields} full minHeight={150} maxHeight={260} invalid={p.invalid} onSubmit={p.onSubmit} autoFocus={p.autoFocus} />
      <div className="row ud-row">
        <span className="faint">{p.action}:</span>
        <div className="segmented small" role="group" aria-label={`${p.action} which documents`}>
          <button className={p.preset === 'all' ? 'on' : ''} aria-pressed={p.preset === 'all'} onClick={() => p.onPreset('all')}>
            All documents
          </button>
          <button className={p.preset === 'query' ? 'on' : ''} aria-pressed={p.preset === 'query'} onClick={() => p.onPreset('query')} title="The query currently run in the collection tab">
            The tab's query
          </button>
          <button className={p.preset === 'selected' ? 'on' : ''} aria-pressed={p.preset === 'selected'} disabled={!selected} onClick={() => p.onPreset('selected')}>
            Selected documents ({selected})
          </button>
        </div>
      </div>
    </div>
  )
}
