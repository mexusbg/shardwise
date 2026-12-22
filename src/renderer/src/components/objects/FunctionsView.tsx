import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { StoredFunction } from '@shared/serverCode'
import { api } from '../../lib/api'
import { errorText, guardWrite, toast, useStore } from '../../state/store'
import type { ToolTab } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { Icon } from '../Icon'
import { confirmDialog, Modal, openModal } from '../Modal'
import { SensitiveCover, useShownError } from '../sensitive/Sensitive'
import { Empty, FormRow, Message, TargetFacts, ToolHead } from './parts'

const NEW_CODE = 'function (x) {\n  return x\n}'

/** `scope`: the tab the dialog belongs to. */
export function FunctionBody({ connId, db, edit, scope, close }: { connId: string; db: string; edit?: StoredFunction; scope: string; close: (saved: boolean) => void }): ReactElement {
  const [name, setName] = useState(edit?.name ?? '')
  const [code, setCode] = useState(edit?.code ?? NEW_CODE)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const shownError = useShownError(connId, scope)
  const save = async (): Promise<void> => {
    if (busy || !name.trim()) return
    setBusy(true)
    setError(null)
    try {
      await api.saveFunction(connId, db, name.trim(), code, edit ? edit.code : null)
      toast(`Function ${name.trim()} saved`, 'success')
      close(true)
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }
  return (
    <Modal
      title={edit ? `Edit function ${edit.name}` : 'New function'}
      icon="code"
      width={680}
      dirty={code !== (edit?.code ?? NEW_CODE) || (!edit && !!name)}
      onClose={() => close(false)}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={() => close(false)}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !name.trim() || code === edit?.code} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      <div className="obj-form">
        <TargetFacts connId={connId} db={db} />
        {!edit && (
          <FormRow label="Name">
            <input className="input mono" autoFocus spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} />
          </FormRow>
        )}
        <FormRow label="Code" top>
          <SensitiveCover connId={edit ? connId : []} scope={scope}>
            <CodeEditor full label="Code" value={code} minHeight={220} maxHeight={420} onChange={setCode} onSubmit={() => void save()} />
          </SensitiveCover>
        </FormRow>
        {error && <Message kind="error">Not saved: {shownError(error)}</Message>}
      </div>
    </Modal>
  )
}

/** Functions stored in a database (`system.js`). */
export function FunctionsView({ tab }: { tab: ToolTab }): ReactElement {
  const { connId, db } = tab
  const connected = useStore((s) => !!s.live[connId])
  const readOnly = useStore((s) => !!s.live[connId]?.readOnly)
  const [list, setList] = useState<StoredFunction[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const shownError = useShownError(connId, tab.id)
  const seq = useRef(0)

  const load = useCallback(async () => {
    const my = ++seq.current
    try {
      const l = await api.storedFunctions(connId, db)
      if (my !== seq.current) return
      setList(l)
      setError(null)
    } catch (e) {
      if (my === seq.current) setError(errorText(e))
    }
  }, [connId, db])
  useEffect(() => {
    if (connected) void load()
  }, [connected, load])

  const edit = async (f?: StoredFunction): Promise<void> => {
    if (guardWrite(connId) && (await openModal<boolean>((close) => <FunctionBody connId={connId} db={db} edit={f} scope={tab.id} close={close} />))) await load()
  }
  const remove = async (f: StoredFunction): Promise<void> => {
    if (!guardWrite(connId, 'Deletes')) return
    const ok = await confirmDialog({
      title: `Delete ${f.name}?`,
      danger: true,
      confirmLabel: 'Delete function',
      message: (
        <>
          <div>Queries and map-reduce that call it stop working. This cannot be undone.</div>
          <TargetFacts connId={connId} db={db} />
        </>
      )
    })
    if (!ok) return
    try {
      await api.deleteFunction(connId, db, f.name)
      toast(`Function ${f.name} deleted`, 'success')
    } catch (e) {
      toast(errorText(e), 'error')
    }
    await load()
  }

  if (!connected) return <Empty icon="unplug" title="Disconnected">Connect again to see the functions of {db}.</Empty>
  const roTitle = readOnly ? 'Read-only connection' : undefined
  return (
    <div className="obj-view">
      <ToolHead icon="code" title={db}>
        <span className="muted" role="status">
          {list ? `${list.length} stored ${list.length === 1 ? 'function' : 'functions'}` : ''}
        </span>
        <span className="spacer" />
        <button className="btn small" onClick={() => void load()}>
          <Icon name="refresh" size={13} /> Refresh
        </button>
        <button className="btn small primary" disabled={readOnly} title={roTitle} onClick={() => void edit()}>
          <Icon name="plus" size={13} /> New function…
        </button>
      </ToolHead>
      <Message kind="warn">MongoDB advises against stored functions, and version 8.0 deprecates JavaScript on the server. Keep them for old code; use a pipeline for new work.</Message>
      {error && <Message kind="error">Could not load the functions: {shownError(error)}</Message>}
      {list && !list.length && (
        <Empty icon="code" title="No stored functions">
          They are kept in the collection <span className="mono">system.js</span> and can be called in <span className="mono">$where</span>, <span className="mono">$function</span> and map-reduce.
        </Empty>
      )}
      {!!list?.length && (
        <div className="obj-scroll">
          <table className="obj-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Kind</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {list.map((f) => (
                <tr key={f.name}>
                  <td>
                    <button className="obj-link mono" aria-expanded={open === f.name} onClick={() => setOpen(open === f.name ? null : f.name)}>
                      <Icon name={open === f.name ? 'chevronDown' : 'chevronRight'} size={11} /> {f.name}
                    </button>
                    {open === f.name && (
                      <SensitiveCover connId={connId} scope={tab.id}>
                        <pre className="mono selectable obj-def">{f.code}</pre>
                      </SensitiveCover>
                    )}
                  </td>
                  <td>{f.isFunction ? 'Function' : 'Value'}</td>
                  <td className="obj-actions">
                    <button
                      className="btn small"
                      aria-label={`Edit ${f.name}`}
                      disabled={readOnly || !f.isFunction}
                      title={roTitle ?? (f.isFunction ? undefined : 'A stored value: edit it as a document of system.js')}
                      onClick={() => void edit(f)}
                    >
                      Edit…
                    </button>
                    <button className="btn small" aria-label={`Delete ${f.name}`} disabled={readOnly} title={roTitle} onClick={() => void remove(f)}>
                      Delete…
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
