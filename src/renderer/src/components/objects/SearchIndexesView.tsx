import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { Doc } from '@shared/api'
import { shellText } from '@shared/bsonValue'
import { readShell } from '@shared/collectionForm'
import { definitionProblems, isSettling, SEARCH_TEMPLATES, statusText } from '@shared/searchIndexes'
import type { SearchIndexInfo, SearchIndexList, SearchIndexType } from '@shared/searchIndexes'
import { fmtDateTime } from '../../lib/datetime'
import { api } from '../../lib/api'
import { errorText, guardWrite, toast, useStore, useTabVisible } from '../../state/store'
import type { ToolTab } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { Icon } from '../Icon'
import { confirmDialog, Modal, openModal } from '../Modal'
import { SensitiveCover, useShownError } from '../sensitive/Sensitive'
import { Empty, FormRow, Message, TargetFacts, ToolHead } from './parts'

interface EditorProps {
  connId: string
  db: string
  coll: string
  existing: string[]
  edit?: SearchIndexInfo
  /** Tab the dialog belongs to. */
  scope: string
  close: (saved: boolean) => void
}

export function DefinitionEditor({ connId, db, coll, existing, edit, scope, close }: EditorProps): ReactElement {
  const [template, setTemplate] = useState(SEARCH_TEMPLATES[0].id)
  const [type, setType] = useState<SearchIndexType>(edit?.type ?? 'search')
  const [name, setName] = useState(edit?.name ?? 'default')
  const initial = useMemo(() => shellText(edit?.definition ?? SEARCH_TEMPLATES[0].definition, 2), [edit])
  const [text, setText] = useState(initial)
  /** The text as the last template left it: choosing another one then loses nothing. */
  const [base, setBase] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const shownError = useShownError(connId, scope)

  const problems = useMemo(() => {
    const out: string[] = []
    if (!edit) {
      if (!name.trim()) out.push('Name is required')
      else if (existing.includes(name.trim())) out.push(`There is already a search index named ${name.trim()}`)
    }
    if (!text.trim()) return [...out, 'Definition is required']
    const before = out.length
    const def = readShell(text, 'Definition', 'document', out)
    return out.length > before ? out : [...out, ...definitionProblems(type, def)]
  }, [text, type, name, edit, existing])

  const choose = async (id: string): Promise<void> => {
    const t = SEARCH_TEMPLATES.find((x) => x.id === id)!
    if (text !== base && !(await confirmDialog({ title: 'Replace the definition?', message: 'Your changes to the definition are lost.', confirmLabel: 'Replace', danger: true }))) return
    setTemplate(id)
    setType(t.type)
    setText(shellText(t.definition, 2))
    setBase(shellText(t.definition, 2))
  }

  const save = async (): Promise<void> => {
    if (problems.length || busy) return
    const def = readShell(text, 'Definition', 'document', []) as Doc
    setBusy(true)
    setError(null)
    try {
      if (edit) await api.searchIndexUpdate(connId, db, coll, edit.name, def)
      else await api.searchIndexCreate(connId, db, coll, name.trim(), type, def)
      toast(edit ? `Search index ${edit.name} is being rebuilt` : `Search index ${name.trim()} is being built`, 'success')
      close(true)
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={edit ? `Change search index ${edit.name}` : `Create search index on ${coll}`}
      icon="search"
      width={640}
      kind="search-index"
      dirty={text !== base}
      onClose={() => close(false)}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={() => close(false)}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || problems.length > 0} onClick={() => void save()}>
            {busy ? 'Sending…' : edit ? 'Change index' : 'Create index'}
          </button>
        </>
      }
    >
      <div className="obj-form">
        {edit ? (
          <div className="muted">The server builds the new definition in the background. Until it is ready, searches use the current one.</div>
        ) : (
          <>
            <FormRow label="Name">
              <input className="input mono" autoFocus spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} />
            </FormRow>
            <FormRow label="Start from">
              <select className="select" value={template} onChange={(e) => void choose(e.target.value)}>
                {SEARCH_TEMPLATES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </FormRow>
            <FormRow label="Type">
              <select className="select" value={type} onChange={(e) => setType(e.target.value as SearchIndexType)}>
                <option value="search">Search</option>
                <option value="vectorSearch">Vector search</option>
              </select>
            </FormRow>
          </>
        )}
        <FormRow label="Definition" top hint={`Field names are examples: replace them with fields of ${coll}.`}>
          <SensitiveCover connId={edit ? connId : []} scope={scope}>
            <CodeEditor full label="Definition" value={text} minHeight={200} maxHeight={320} onChange={setText} onSubmit={() => void save()} />
          </SensitiveCover>
        </FormRow>
        {(problems.length > 0 || error) && (
          <div className="obj-messages">
            {error && <Message kind="error">The server refused it: {shownError(error)}</Message>}
            {problems.map((p) => (
              <Message key={p} kind="error">
                {p}
              </Message>
            ))}
          </div>
        )}
      </div>
    </Modal>
  )
}

/** Search and vector search indexes of one collection (Atlas, or a server with the search process). */
export function SearchIndexesView({ tab }: { tab: ToolTab }): ReactElement {
  const { connId, db } = tab
  const coll = tab.coll ?? ''
  const connected = useStore((s) => !!s.live[connId])
  const readOnly = useStore((s) => !!s.live[connId]?.readOnly)
  const visible = useTabVisible(tab.id)
  const shownError = useShownError(connId, tab.id)
  const [list, setList] = useState<SearchIndexList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const seq = useRef(0)

  const load = useCallback(async () => {
    const my = ++seq.current
    setLoading(true)
    try {
      const l = await api.searchIndexes(connId, db, coll)
      if (my !== seq.current) return
      setList(l)
      setError(null)
    } catch (e) {
      if (my === seq.current) setError(errorText(e))
    } finally {
      if (my === seq.current) setLoading(false)
    }
  }, [connId, db, coll])

  useEffect(() => {
    if (connected) void load()
  }, [load, connected])

  const indexes = list?.supported ? list.indexes : []
  const settling = indexes.some(isSettling)
  useEffect(() => {
    if (!settling || !visible || !connected) return
    const t = setInterval(() => void load(), 5000)
    return () => clearInterval(t)
  }, [settling, visible, connected, load])

  const edit = async (ix?: SearchIndexInfo): Promise<void> => {
    if (!guardWrite(connId)) return
    if (await openModal<boolean>((close) => <DefinitionEditor connId={connId} db={db} coll={coll} existing={indexes.map((i) => i.name)} edit={ix} scope={tab.id} close={close} />)) await load()
  }

  const drop = async (ix: SearchIndexInfo): Promise<void> => {
    if (!guardWrite(connId, 'Drops')) return
    const ok = await confirmDialog({
      title: 'Drop search index',
      danger: true,
      confirmLabel: 'Drop index',
      message: (
        <>
          <div>
            Drop search index <b className="mono">{ix.name}</b>? Searches that use it stop working. The documents stay.
          </div>
          <TargetFacts connId={connId} db={db} coll={coll} />
        </>
      )
    })
    if (!ok) return
    try {
      await api.searchIndexDrop(connId, db, coll, ix.name)
      toast(`Search index ${ix.name} dropped`, 'success')
    } catch (e) {
      toast(`Could not drop ${ix.name}: ${errorText(e)}`, 'error')
    }
    await load()
  }

  if (!connected) return <Empty icon="unplug" title="Disconnected">Connect again to see the search indexes of {coll}.</Empty>
  const roTitle = readOnly ? 'Read-only connection' : undefined

  return (
    <div className="obj-view">
      <ToolHead icon="search" title={`${db}.${coll}`}>
        <span className="muted" role="status">
          {list?.supported ? `${indexes.length} search ${indexes.length === 1 ? 'index' : 'indexes'}` : loading ? 'Loading…' : ''}
        </span>
        <span className="spacer" />
        <button className="btn small" disabled={loading} onClick={() => void load()}>
          <Icon name="refresh" size={13} /> Refresh
        </button>
        <button className="btn small primary" disabled={readOnly || !list?.supported} title={roTitle} onClick={() => void edit()}>
          <Icon name="plus" size={13} /> Create search index…
        </button>
      </ToolHead>
      {error && <Message kind="error">Could not load the search indexes: {shownError(error)}</Message>}
      {list && !list.supported && (
        <Empty icon="search" title="Not available on this server">
          {list.reason} Normal and text indexes are in the Indexes tab.
        </Empty>
      )}
      {list?.supported && !indexes.length && (
        <Empty icon="search" title="No search indexes">
          Search indexes answer the stages <span className="mono">$search</span> and <span className="mono">$vectorSearch</span> of a pipeline.
        </Empty>
      )}
      {indexes.length > 0 && (
        <div className="obj-scroll">
          <table className="obj-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th>Status</th>
                <th>Changed</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {indexes.map((ix) => (
                <tr key={ix.name}>
                  <td>
                    <button className="obj-link mono" aria-expanded={open === ix.name} onClick={() => setOpen(open === ix.name ? null : ix.name)}>
                      <Icon name={open === ix.name ? 'chevronDown' : 'chevronRight'} size={11} /> {ix.name}
                    </button>
                    {open === ix.name && (
                      <SensitiveCover connId={connId} scope={tab.id}>
                        <pre className="mono selectable obj-def">{shellText(ix.definition, 2)}</pre>
                      </SensitiveCover>
                    )}
                  </td>
                  <td>{ix.type === 'vectorSearch' ? 'Vector search' : 'Search'}</td>
                  <td>
                    {statusText(ix)}
                    {ix.message && <div className="muted selectable">{shownError(ix.message)}</div>}
                  </td>
                  <td>{ix.createdAt ? fmtDateTime(ix.createdAt) : '—'}</td>
                  <td className="obj-actions">
                    <button className="btn small" aria-label={`Change ${ix.name}`} disabled={readOnly || ix.status === 'DELETING'} title={roTitle} onClick={() => void edit(ix)}>
                      Change…
                    </button>
                    <button className="btn small" aria-label={`Drop ${ix.name}`} disabled={readOnly || ix.status === 'DELETING'} title={roTitle} onClick={() => void drop(ix)}>
                      Drop…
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
