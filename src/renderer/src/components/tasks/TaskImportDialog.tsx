import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { scheduleText } from '@shared/taskSchedule'
import { TASK_KIND_LABELS } from '@shared/tasksApi'
import type { TaskImportConnection, TaskImportPreview } from '@shared/tasksApi'
import { api } from '../../lib/api'
import { errorText, toast, useStore } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { Icon } from '../Icon'
import { Modal, openModal } from '../Modal'
import { describe } from './describeTask'
import { TASK_KIND_ICONS } from './SaveTaskDialog'
import { tasksApi } from './tasksClient'
import './tasks.css'

const FILTERS = [{ name: 'Task definitions', extensions: ['json'] }]

export async function exportTasks(ids: string[]): Promise<void> {
  const path = await api.saveFile({ title: 'Export tasks', defaultPath: 'shardwise-tasks.json', filters: FILTERS })
  if (!path) return
  try {
    const n = await tasksApi.tasksExportToFile(ids, path)
    toast(`${n} ${n === 1 ? 'task' : 'tasks'} exported. Passwords and hash secrets are not in the file.`, 'success')
  } catch (e) {
    toast(errorText(e), 'error')
  }
}

export async function importTasks(): Promise<void> {
  const path = (await api.openFile({ title: 'Import tasks', filters: FILTERS }))?.[0]
  if (!path) return
  try {
    const preview = await tasksApi.tasksPreviewImport(path)
    if (!preview.tasks.length) return toast(preview.problems[0] ?? 'There are no tasks in this file', 'error')
    await openModal<void>((close) => <TaskImportForm path={path} preview={preview} onClose={() => close(undefined)} />)
  } catch (e) {
    toast(errorText(e), 'error')
  }
}

type Choice = Record<string, string>
const matched = (list: TaskImportConnection[]): Choice => Object.fromEntries(list.flatMap((c) => (c.match ? [[c.id, c.match]] : [])))

function ConnectionRows({ list, own, value, onChange }: { list: TaskImportConnection[]; own: { id: string; name: string }[]; value: Choice; onChange: (c: Choice) => void }): ReactElement {
  return (
    <>
      {list.map((c) => (
        <label key={c.id} className="tk-imp-conn">
          <span className="ellipsis" title={c.name}>
            {c.name || 'Unnamed connection'}
          </span>
          <Icon name="chevronRight" size={12} className="faint" />
          <select className={`select small ${value[c.id] ? '' : 'invalid'}`} value={value[c.id] ?? ''} onChange={(e) => onChange({ ...value, [c.id]: e.target.value })}>
            <option value="">Choose a connection…</option>
            {own.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
      ))}
    </>
  )
}

export function TaskImportForm({ path, preview, onClose }: { path: string; preview: TaskImportPreview; onClose: () => void }): ReactElement {
  const connections = useStore((s) => s.connections)
  const [sql, setSql] = useState<{ id: string; name: string }[]>([])
  const [picked, setPicked] = useState(() => new Set(preview.tasks.map((_, i) => i)))
  const [conns, setConns] = useState(() => matched(preview.connections))
  const [sqlConns, setSqlConns] = useState(() => matched(preview.sqlConnections))
  const [agreed, setAgreed] = useState(false)
  const [code, setCode] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (preview.sqlConnections.length) api.sqlListConnections().then(setSql, () => {})
  }, [preview])

  const chosen = preview.tasks.filter((_, i) => picked.has(i))
  const needed = (key: 'connections' | 'sqlConnections'): TaskImportConnection[] => preview[key].filter((c) => chosen.some((t) => t[key].includes(c.id)))
  const missing = needed('connections').some((c) => !conns[c.id]) || needed('sqlConnections').some((c) => !sqlConns[c.id])
  const deleting = chosen.filter((t) => t.deletes)
  const problem = !chosen.length ? 'Choose at least one task' : missing ? 'Choose a connection for each name' : null

  const submit = async (): Promise<void> => {
    if (problem || busy) return
    setBusy(true)
    try {
      const ids = await tasksApi.tasksImport(path, { tasks: [...picked], connections: conns, sqlConnections: sqlConns, agreeToDelete: agreed })
      toast(`${ids.length} ${ids.length === 1 ? 'task' : 'tasks'} added, paused until you enable ${ids.length === 1 ? 'it' : 'them'}`, 'success')
      onClose()
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Import tasks"
      icon="import"
      width={680}
      onClose={onClose}
      footer={
        <>
          <span className={`grow ellipsis tk-foot-msg ${error ? 'error-text' : 'faint'}`}>{error ?? problem ?? ''}</span>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!!problem || busy} onClick={() => void submit()}>
            Import {chosen.length} {chosen.length === 1 ? 'task' : 'tasks'}
          </button>
        </>
      }
    >
      <div className="faint tk-small">The tasks are added paused. Nothing runs until you enable or start it.</div>
      <div className="tk-imp-list">
        {preview.tasks.map((t, i) => (
          <div key={i} className="tk-imp-task">
            <label className="check">
              <input
                type="checkbox"
                checked={picked.has(i)}
                onChange={() => {
                  const next = new Set(picked)
                  if (!next.delete(i)) next.add(i)
                  setPicked(next)
                }}
              />
              <Icon name={TASK_KIND_ICONS[t.job.kind]} size={14} />
              <b className="ellipsis">{t.folder ? `${t.folder} / ${t.name}` : t.name}</b>
            </label>
            <div className="tk-imp-sub">
              <span className="muted">
                {TASK_KIND_LABELS[t.job.kind]} · {scheduleText(t.schedule)}
              </span>
              <span className="mono selectable">{describe(t.job)}</span>
              {t.deletes && <span className="tk-warn-text">Every run {t.deletes}.</span>}
              {t.newSalt && <span className="muted">Its hash secret is not in the file. A new one is made, so hashed values differ from those of the original task.</span>}
              {t.job.kind === 'script' && (
                <button className="btn ghost small" aria-expanded={code === i} onClick={() => setCode(code === i ? null : i)}>
                  <Icon name={code === i ? 'chevronDown' : 'chevronRight'} size={12} /> Read the script
                </button>
              )}
              {t.job.kind === 'script' && code === i && <CodeEditor value={t.job.request.code} readOnly full maxHeight={220} />}
            </div>
          </div>
        ))}
      </div>
      {preview.problems.map((p, i) => (
        <div key={i} className="notice tk-form-notice">
          Left out: {p}
        </div>
      ))}
      {needed('connections').length > 0 && (
        <>
          <div className="tk-section tk-imp-head">Connections</div>
          <ConnectionRows list={needed('connections')} own={connections} value={conns} onChange={setConns} />
        </>
      )}
      {needed('sqlConnections').length > 0 && (
        <>
          <div className="tk-section tk-imp-head">SQL connections</div>
          <ConnectionRows list={needed('sqlConnections')} own={sql} value={sqlConns} onChange={setSqlConns} />
        </>
      )}
      {deleting.length > 0 && (
        <label className="check notice error tk-form-notice">
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
          <span>
            {deleting.length === 1 ? `“${deleting[0].name}” deletes or overwrites data` : `${deleting.length} of these tasks delete or overwrite data`} on every run, as shown above, without asking again. I want that. Without this tick they are added but do not run.
          </span>
        </label>
      )}
    </Modal>
  )
}
