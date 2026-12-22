import { useState } from 'react'
import type { ReactElement } from 'react'
import type { CompareCategory, CompareListFilter, CompareSummary } from '@shared/compareApi'
import { api } from '../../lib/api'
import { errorText } from '../../state/store'
import { Modal, openModal } from '../Modal'
import { compareApi } from './compareClient'
import { CATEGORIES, Choice, fmt } from './parts'

function ExportBody({ summary, filter, close }: { summary: CompareSummary; filter?: CompareListFilter; close: (jobId: string | null) => void }): ReactElement {
  const [format, setFormat] = useState<'csv' | 'jsonl'>('csv')
  const [on, setOn] = useState<CompareCategory[]>(() => CATEGORIES.filter((c) => c.id !== 'identical' && summary[c.id] > 0).map((c) => c.id))
  const [filtered, setFiltered] = useState(!!filter)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const path = await api.saveFile({
        title: 'Export differences',
        defaultPath: `${summary.request.source.coll}-differences.${format}`,
        filters: [format === 'csv' ? { name: 'CSV', extensions: ['csv'] } : { name: 'JSON Lines', extensions: ['jsonl'] }]
      })
      if (path) close(await compareApi.compareExport({ jobId: summary.jobId, path, format, categories: on, ...(filtered && filter && { filter }) }))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title="Export differences"
      icon="export"
      width={460}
      onClose={() => close(null)}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !on.length} onClick={() => void run()}>
            Export…
          </button>
        </>
      }
    >
      <div className="col cmp-export">
        <Choice
          label="Format"
          value={format}
          options={[
            { id: 'csv', label: 'CSV' },
            { id: 'jsonl', label: 'JSON Lines' }
          ]}
          onChange={setFormat}
        />
        <div className="muted">{format === 'csv' ? 'One line per changed field.' : 'One line per document, values as Extended JSON.'} Documents are read again while exporting.</div>
        <fieldset className="cmp-checks col">
          <legend className="cmp-label">Include</legend>
          {CATEGORIES.map((c) => (
            <label key={c.id} className="check">
              <input type="checkbox" checked={on.includes(c.id)} disabled={!summary[c.id]} onChange={(e) => setOn(e.target.checked ? [...on, c.id] : on.filter((x) => x !== c.id))} /> {c.label} ({fmt(summary[c.id])})
            </label>
          ))}
        </fieldset>
        {on.includes('identical') && summary.identical > summary.identicalCap && <div className="muted">Only the first {fmt(summary.identicalCap)} identical documents are listed.</div>}
        {filter && (
          <label className="check">
            <input type="checkbox" checked={filtered} onChange={(e) => setFiltered(e.target.checked)} /> Only what the list filter shows
          </label>
        )}
        {error && <div className="notice error">{error}</div>}
      </div>
    </Modal>
  )
}

export const openExportDialog = (summary: CompareSummary, filter?: CompareListFilter): Promise<string | null> => openModal<string | null>((close) => <ExportBody summary={summary} filter={filter} close={close} />)
