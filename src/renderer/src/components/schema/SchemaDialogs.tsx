import { useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import type { SchemaReport } from '@shared/schema'
import { schemaDocument } from '@shared/schemaDoc'
import type { SchemaDocFormat } from '@shared/schemaDoc'
import { compareSnapshots, pctText, snapshotFields, typesText } from '@shared/schemaRun'
import type { SchemaSnapshot, SnapshotField } from '@shared/schemaRun'
import { api } from '../../lib/api'
import { fmtDateTime } from '../../lib/datetime'
import { errorText, toast } from '../../state/store'
import { confirmDialog, Modal, openModal } from '../Modal'
import { Empty, FormRow, Message } from '../objects/parts'

interface Target {
  connId: string
  db: string
  coll: string
}

const FORMATS: { id: SchemaDocFormat; label: string; ext: string }[] = [
  { id: 'markdown', label: 'Markdown', ext: 'md' },
  { id: 'html', label: 'Web page (HTML)', ext: 'html' },
  { id: 'csv', label: 'CSV', ext: 'csv' }
]

function ExportBody({ t, report, source, notes, close }: { t: Target; report: SchemaReport; source: string; notes: Record<string, string>; close: () => void }): ReactElement {
  const [format, setFormat] = useState<SchemaDocFormat>('markdown')
  const [examples, setExamples] = useState(false)
  const [busy, setBusy] = useState(false)
  const text = (): string => schemaDocument(report, format, { db: t.db, coll: t.coll, source, date: fmtDateTime(new Date(), false), notes, examples })
  const save = async (): Promise<void> => {
    const f = FORMATS.find((x) => x.id === format)!
    setBusy(true)
    try {
      const path = await api.saveFile({ title: 'Export schema documentation', defaultPath: `${t.db}.${t.coll}-fields.${f.ext}`, filters: [{ name: f.label, extensions: [f.ext] }] })
      if (!path) return
      await api.writeTextFile(path, text())
      toast(`Saved ${path}`, 'success')
      close()
    } catch (e) {
      toast(errorText(e), 'error')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={`Document the fields of ${t.coll}`}
      icon="export"
      width={520}
      onClose={close}
      footer={
        <>
          <button className="btn" disabled={busy} onClick={() => void api.copyText(text()).then(() => toast('Copied', 'success'))}>
            Copy
          </button>
          <span className="spacer" />
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void save()}>
            Save…
          </button>
        </>
      }
    >
      <div className="obj-form">
        <div className="muted">Lists every field with its types, how many documents have it, and your notes.</div>
        <FormRow label="Format">
          <select className="select" value={format} onChange={(e) => setFormat(e.target.value as SchemaDocFormat)}>
            {FORMATS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
        </FormRow>
        <label className="obj-check">
          <input type="checkbox" checked={examples} onChange={(e) => setExamples(e.target.checked)} /> Include example values
        </label>
        {examples && <Message kind="warn">Examples are real values from your documents and can hold private data.</Message>}
      </div>
    </Modal>
  )
}

export const exportDocumentation = (t: Target, report: SchemaReport, source: string, notes: Record<string, string>): Promise<void> =>
  openModal<void>((close) => <ExportBody t={t} report={report} source={source} notes={notes} close={() => close()} />)

const KIND = { added: 'New', removed: 'Gone', types: 'Other types', presence: 'Other share' } as const

const side = (f: SnapshotField | undefined): string => (f ? `${typesText(f.types)}, in ${pctText(f.presence)}` : '—')

function CompareBody({ t, report, source, close }: { t: Target; report: SchemaReport; source: string; close: () => void }): ReactElement {
  const [list, setList] = useState<SchemaSnapshot[] | null>(null)
  const [chosen, setChosen] = useState('')
  const [error, setError] = useState<string | null>(null)
  const load = (): Promise<void> =>
    api.schemaSnapshots(t.connId, t.db, t.coll).then(
      (l) => {
        setList(l)
        setChosen((c) => (l.some((s) => s.id === c) ? c : (l[0]?.id ?? '')))
      },
      (e) => setError(errorText(e))
    )
  useEffect(() => {
    void load()
    // The dialog is opened for one fixed collection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const old = list?.find((s) => s.id === chosen)
  const now = useMemo(() => snapshotFields(report), [report])
  const diff = useMemo(() => (old ? compareSnapshots(old.fields, now) : []), [old, now])
  const remove = async (): Promise<void> => {
    if (!old || !(await confirmDialog({ title: 'Delete saved analysis?', danger: true, confirmLabel: 'Delete', message: <>“{old.name}” is deleted from Shardwise. The database is not changed.</> }))) return
    await api.schemaDeleteSnapshot(t.connId, t.db, t.coll, old.id).catch((e) => setError(errorText(e)))
    await load()
  }
  return (
    <Modal
      title={`Compare the schema of ${t.coll}`}
      icon="compare"
      width={820}
      onClose={close}
      footer={
        <>
          <button className="btn" disabled={!old} onClick={() => void remove()}>
            Delete saved analysis…
          </button>
          <span className="spacer" />
          <button className="btn primary" onClick={close}>
            Close
          </button>
        </>
      }
    >
      {error && <Message kind="error">{error}</Message>}
      {list && !list.length ? (
        <Empty icon="history" title="No saved analysis yet">
          Save the current analysis first. You can compare a later one with it.
        </Empty>
      ) : (
        <div className="obj-form">
          <FormRow label="Before" hint={old && `${old.docCount.toLocaleString()} documents read: ${old.source}.`}>
            <select className="select" value={chosen} onChange={(e) => setChosen(e.target.value)}>
              {list?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({fmtDateTime(s.at, false)})
                </option>
              ))}
            </select>
          </FormRow>
          <FormRow label="Now">
            <span className="muted">
              {report.docCount.toLocaleString()} documents read: {source}.
            </span>
          </FormRow>
          {old && !diff.length && <Message kind="info">No differences. Fields, types and their share are the same.</Message>}
          {diff.length > 0 && (
            <div className="sx-diff" tabIndex={0} role="region" aria-label="Differences">
              <table className="obj-table">
                <thead>
                  <tr>
                    <th>Field</th>
                    <th>Change</th>
                    <th>Before</th>
                    <th>Now</th>
                  </tr>
                </thead>
                <tbody>
                  {diff.map((d) => (
                    <tr key={d.path}>
                      <td className="mono selectable">{d.path}</td>
                      <td>{KIND[d.kind]}</td>
                      <td>{side(d.before)}</td>
                      <td>{side(d.after)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="faint">Rare fields can be missing from a sample. Read all documents both times for an exact comparison.</div>
        </div>
      )}
    </Modal>
  )
}

export const compareAnalyses = (t: Target, report: SchemaReport, source: string): Promise<void> =>
  openModal<void>((close) => <CompareBody t={t} report={report} source={source} close={() => close()} />)
