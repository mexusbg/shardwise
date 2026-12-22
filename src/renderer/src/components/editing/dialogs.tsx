import { useId, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import {
  bsonTypeOf,
  convertValue,
  defaultValue,
  editText,
  isEditableType,
  parseLike,
  parseTyped,
  shellText,
  TYPE_LABELS
} from '@shared/bsonValue'
import type { Code, EditableType } from '@shared/bsonValue'
import { getPath, hasPath, joinPath, lastSegment, parentPath, setPath } from '@shared/docPaths'
import type { Doc, DocScope, FieldOp, OpenedDocument, SaveDocumentResult } from '@shared/api'
import { assertWritable, editBase, readEdited, sameValue } from '@shared/docEdit'
import { mergeEdit } from '@shared/docMerge'
import { addedBefore } from '@shared/insertErrors'
import { isLegacyUuid } from '@shared/uuid'
import { issueHit, issueText, visibleIssues } from '@shared/docIssues'
import type { DocIssue } from '@shared/docIssues'
import { readDocuments } from '@shared/docInput'
import { api } from '../../lib/api'
import { connName, errorText, getTab, guardWrite, toast, useStore } from '../../state/store'
import type { QueryTab } from '../../state/store'
import { indexOfId, queryScope, refreshPage, reloadDoc, replaceDocInPage, selectedIds } from '../../state/queryActions'
import { CodeEditor } from '../CodeEditor'
import { confirmDialog, Modal, openModal } from '../Modal'
import { TypeSelect, ValueInput } from './ValueInput'
import { doneToast } from './undo'
import { uuidOrderOf } from '../../lib/uuidOrder'
import { isConnSensitive, SensitiveCover, useDialogScope, useRevealed } from '../sensitive/Sensitive'
import './editing.css'
import { historyWrites } from '../changes/changesClient'
import { historyCapText, isHistoryCapError } from '@shared/changeHistoryApi'
import type { WriteOptions } from '@shared/changeHistoryApi'
import { dataDateText } from '@shared/dateFormat'
import { editorDocText, prefDocText } from '../../lib/docText'
import { restoreNumberTypes } from '@shared/plainNumbers'
import { collationLabel, toCollation } from '@shared/collation'

/** ` (collation bg · 2)` for a filter scope with a collation. */
function collationNote(scope: DocScope): string {
  if (scope.kind !== 'filter') return ''
  try {
    const c = toCollation(scope.collation)
    return c ? ` (collation ${collationLabel(c)})` : ''
  } catch {
    return ''
  }
}

const plural = (n: number, w: string): string => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`

/** Where a write goes: "server · database.collection". */
export const targetName = (tab: Pick<QueryTab, 'connId' | 'db' | 'coll'>): string => `${connName(tab.connId)} · ${tab.db}.${tab.coll}`

export function canWrite(tab: QueryTab): boolean {
  if (tab.resultOf) {
    toast('why' in tab.resultOf ? tab.resultOf.why : `This is a result. Right-click the document and choose “Edit in ${tab.resultOf.coll}…”.`, 'why' in tab.resultOf ? 'error' : 'info')
    return false
  }
  if (tab.isView) {
    toast('Views are read-only', 'error')
    return false
  }
  if (!guardWrite(tab.connId, 'Edits')) return false
  if (tab.valuesHidden || (isConnSensitive(tab.connId) && !useRevealed.getState()[tab.id])) {
    toast('Show the values first: they are hidden, because this connection holds sensitive data.', 'info')
    return false
  }
  if (tab.readOnly) {
    toast('Read-only mode is on. Unlock the tab to make changes.', 'error')
    return false
  }
  const idProj = tab.applied?.projection?._id as { valueOf(): unknown } | number | boolean | null | undefined
  if (idProj != null && !Number(idProj.valueOf())) {
    toast('_id field is currently excluded by the projection; editing is disabled.', 'error')
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// Scope picker
// ---------------------------------------------------------------------------

type ScopeKind = 'doc' | 'selected' | 'query' | 'all'

function scopeOf(tab: QueryTab, kind: ScopeKind, docIndex?: number): DocScope {
  switch (kind) {
    case 'doc':
      return { kind: 'ids', ids: [tab.docs![docIndex!]._id] }
    case 'selected':
      return { kind: 'ids', ids: selectedIds(tab) }
    case 'query':
      return queryScope(tab)
    case 'all':
      return { kind: 'all' }
  }
}

const hasFilter = (tab: QueryTab): boolean => Object.keys(tab.applied?.filter ?? {}).length > 0

function ScopePicker({ tab, value, onChange, hasDoc }: { tab: QueryTab; value: ScopeKind; onChange: (k: ScopeKind) => void; hasDoc: boolean }): ReactElement {
  const sel = tab.selection.length
  const name = useId()
  return (
    <div className="col" style={{ gap: 4 }} role="radiogroup" aria-label="Apply to">
      {hasDoc && (
        <label className="check">
          <input type="radio" name={name} checked={value === 'doc'} onChange={() => onChange('doc')} /> Current document only
        </label>
      )}
      {sel > 1 && (
        <label className="check">
          <input type="radio" name={name} checked={value === 'selected'} onChange={() => onChange('selected')} /> Selected documents ({sel})
        </label>
      )}
      {hasFilter(tab) && (
        <label className="check">
          <input type="radio" name={name} checked={value === 'query'} onChange={() => onChange('query')} /> All documents matching the current query
        </label>
      )}
      <label className="check">
        <input type="radio" name={name} checked={value === 'all'} onChange={() => onChange('all')} /> All documents in the collection
      </label>
    </div>
  )
}

/** Runs a write; when Change History refuses it (too many documents to capture), offers to run it without history. */
export async function withHistoryFallback<T>(run: (opts?: WriteOptions) => Promise<T>): Promise<T | null> {
  try {
    return await run()
  } catch (e) {
    if (!isHistoryCapError(e)) throw e
    const ok = await confirmDialog({
      title: 'Too many documents for Change History',
      message: (
        <>
          {historyCapText(e)}
          <div className="muted" style={{ marginTop: 8 }}>
            Continue without recording it? This change cannot be undone from Change History.
          </div>
        </>
      ),
      confirmLabel: 'Continue without history',
      danger: true
    })
    return ok ? run({ allowWithoutHistory: true }) : null
  }
}

/** What a field operation does, for the confirmation: "Remove the field <b>a.b</b>". */
function opText(op: FieldOp): { title: string; what: ReactNode; confirm: string } {
  const f = <b className="mono">{op.path}</b>
  if (op.kind === 'unset') return { title: `Remove field "${op.path}"?`, what: <>Remove the field {f} and its values from</>, confirm: 'Remove from' }
  if (op.kind === 'rename')
    return {
      title: `Rename field "${op.path}"?`,
      what: (
        <>
          Rename the field {f} to <b className="mono">{op.newName}</b> in
        </>
      ),
      confirm: 'Rename in'
    }
  return { title: `Set field "${op.path}"?`, what: <>Set the field {f} in</>, confirm: 'Set in' }
}

async function countScope(tab: QueryTab, scope: DocScope): Promise<number | null> {
  if (scope.kind === 'ids') return scope.ids.length
  try {
    const f = scope.kind === 'filter' ? scope.filter : {}
    return await api.count(tab.connId, tab.db, tab.coll, f, scope.kind === 'filter' ? scope.collation : null)
  } catch {
    return null
  }
}

/** Reads one document again, wherever it is on the page now. */
async function reloadById(tabId: string, id: unknown): Promise<void> {
  const now = getTab(tabId)
  const index = now ? indexOfId(now, id) : -1
  if (index >= 0) await reloadDoc(tabId, index)
}

async function applyFieldOp(tab: QueryTab, scope: DocScope, op: FieldOp, docIndex?: number): Promise<boolean> {
  const one = scope.kind === 'ids' && scope.ids.length === 1
  if (!one) {
    const n = await countScope(tab, scope)
    if (n === 0) {
      toast('No documents match', 'info')
      return false
    }
    const docs = n === null ? 'documents (they could not be counted)' : plural(n, 'document')
    const t = opText(op)
    const ok = await confirmDialog({
      title: t.title,
      message: (
        <>
          {t.what} <b>{docs}</b> {scope.kind === 'all' ? '(the whole collection)' : scope.kind === 'filter' ? `matching the current query${collationNote(scope)}` : '(selected)'} of <b>{targetName(tab)}</b>?
        </>
      ),
      confirmLabel: n === null ? `${t.confirm} documents` : `${t.confirm} ${docs}`,
      danger: true
    })
    if (!ok) return false
  }
  try {
    const r = await withHistoryFallback((o) => historyWrites.updateField(tab.connId, tab.db, tab.coll, scope, op, o))
    if (!r) return false
    if (one && docIndex !== undefined) await reloadById(tab.id, tab.docs![docIndex]._id)
    else await refreshPage(tab.id)
    if (one && !r.matched) toast('Document not found (it may have been deleted)', 'error')
    else doneToast(tab, one && r.modified ? `Field ${op.path} ${op.kind === 'unset' ? 'removed' : op.kind === 'rename' ? 'renamed' : 'set'}` : `${plural(r.modified, 'document')} modified`, r.undo, r.modified)
    return true
  } catch (e) {
    toast(errorText(e), 'error')
    return false
  }
}

/** True when a field name containing '.' lies on the path, so the dot path would address another field. */
function dottedKeyOnPath(doc: unknown, path: string): boolean {
  let cur = doc
  let rest = path
  while (cur !== null && typeof cur === 'object' && rest) {
    for (const k of Object.keys(cur)) if (k.includes('.') && (rest === k || rest.startsWith(`${k}.`))) return true
    const i = rest.indexOf('.')
    const head = i < 0 ? rest : rest.slice(0, i)
    cur = (cur as Record<string, unknown>)[head]
    rest = i < 0 ? '' : rest.slice(i + 1)
  }
  return false
}

/** Projections that reshape arrays make displayed indexes differ from stored ones. */
function reshapesArrays(tab: QueryTab): boolean {
  const p = tab.applied?.projection
  if (!p) return false
  return Object.entries(p).some(([k, v]) => k.includes('.$') || (v !== null && typeof v === 'object' && ('$slice' in v || '$elemMatch' in v)))
}

/** The document an edit belongs to, as it was shown when the edit began; the page may have been read again since. */
export interface EditTarget {
  doc: Doc
  issues?: DocIssue[]
}

export const editTarget = (tab: QueryTab, docIndex: number): EditTarget => ({ doc: tab.docs![docIndex], issues: tab.issues?.[docIndex] })

/** Reason a per-field edit at `path` would hit the wrong field, or null when it is safe. Without a target: of several documents. */
export function pathEditBlocked(tab: QueryTab, target: EditTarget | undefined, path: string): string | null {
  if (target && dottedKeyOnPath(target.doc, path)) {
    return 'This field name contains a dot, which field updates cannot address. Use Edit Document (JSON) instead.'
  }
  if (!target && tab.docs?.some((d) => dottedKeyOnPath(d, path))) {
    return `Some of the documents have a field whose name contains a dot, so “${path}” would reach another field than the one with this name. Use Edit Document (JSON) for them.`
  }
  const twice = target?.issues?.find((i) => i.kind === 'duplicate' && issueHit([i], path.split('.')))
  if (twice) return `${issueText(twice)} An edit could reach the wrong one.`
  if (/(^|\.)\d+(\.|$)/.test(path) && reshapesArrays(tab)) {
    return 'The projection reshapes arrays ($slice / $elemMatch / $), so element positions differ from the stored document. Remove it to edit array elements.'
  }
  return null
}

function guardPath(tab: QueryTab, target: EditTarget | undefined, path: string): boolean {
  const reason = pathEditBlocked(tab, target, path)
  if (reason) toast(reason, 'error')
  return !reason
}

// ---------------------------------------------------------------------------
// In-place edit (used by Table and List views)
// ---------------------------------------------------------------------------

/** Shows a saved document in the page; it may have moved or left the page meanwhile. */
async function showSaved(tab: QueryTab, id: unknown, r: Extract<SaveDocumentResult, { state: 'saved' }>, path?: string, value?: unknown): Promise<void> {
  const now = getTab(tab.id)
  const index = now ? indexOfId(now, id) : -1
  if (!now || index < 0) return
  if (!now.applied?.projection) replaceDocInPage(tab.id, index, r.doc, r.issues)
  else if (path) replaceDocInPage(tab.id, index, setPath(now.docs![index], path, value))
  else await refreshPage(tab.id)
}

/** `declined`: the user kept the value of somebody else. `failed`: why it was not saved; GONE when the document does not exist any more. */
export type ValueSaved = 'saved' | 'declined' | { failed: string }
export const GONE = 'Not saved: the document was deleted meanwhile.'

/**
 * Writes one value of one document. The document must still hold the value shown here; when somebody else changed it
 * meanwhile, the user sees the current value and decides.
 */
async function saveValue(tab: QueryTab, target: EditTarget, path: string, value: unknown): Promise<ValueSaved> {
  const { doc } = target
  // What the user knows to be there: the value shown, then the one named in the question.
  let known = getPath(doc, path)
  const save = (): Promise<SaveDocumentResult> => api.saveDocument(tab.connId, tab.db, tab.coll, doc._id, { path, base: { v: known }, next: { v: value } })
  try {
    let r = await save()
    while (r.state === 'conflict') {
      if (!r.current) return { failed: GONE }
      const now = hasPath(r.current, path) ? shellText(getPath(r.current, path)) : null
      const ok = await confirmDialog({
        title: 'Changed by someone else',
        message: (
          <>
            <b className="mono">{path}</b> was changed since it was read. {now === null ? 'The field is gone now.' : <>It is now <span className="mono">{cut(now)}</span>.</>} Write <span className="mono">{cut(shellText(value))}</span> over it?
          </>
        ),
        confirmLabel: 'Overwrite',
        danger: true
      })
      if (!ok) {
        await reloadById(tab.id, doc._id)
        return 'declined'
      }
      known = getPath(r.current, path)
      r = await save()
    }
    if (r.state === 'saved') {
      await showSaved(tab, doc._id, r, path, value)
      // Without Undo there is nothing to say: the new value is on the screen.
      if (r.undo.batchId) doneToast(tab, `Field ${path} updated`, r.undo)
    }
    return 'saved'
  } catch (e) {
    return { failed: errorText(e) }
  }
}

const cut = (s: string): string => (s.length > 120 ? `${s.slice(0, 120)}…` : s)

/** Save a value typed into an in-place editor, keeping the original type. `target`: from when the editor was opened. */
export async function saveInPlace(tabId: string, target: EditTarget, path: string, text: string): Promise<ValueSaved> {
  const tab = getTab(tabId)
  if (!tab) return { failed: 'Not saved: the tab is closed.' }
  const blocked = pathEditBlocked(tab, target, path)
  if (blocked) return { failed: blocked }
  const old = getPath(target.doc, path)
  const t = bsonTypeOf(old)
  const type: EditableType = isEditableType(t) ? t : 'string'
  if (type === 'array' || type === 'object') return { failed: 'Arrays and objects cannot be changed in a cell. Use Edit Document (JSON) instead.' }
  const uuids = uuidOrderOf(tab.connId)
  // Nothing typed: nothing to write, also for values whose text is not exact.
  if (text === editText(old, uuids)) return 'saved'
  let value: unknown
  try {
    value = parseLike(text, type, old, uuids)
  } catch (e) {
    return { failed: errorText(e) }
  }
  if (sameValue(old, value)) return 'saved'
  return saveValue(tab, target, path, value)
}

// ---------------------------------------------------------------------------
// Edit Value / Type
// ---------------------------------------------------------------------------

/** Types whose editor is taller than one line. */
const TALL = new Set<EditableType>(['array', 'object', 'binary', 'timestamp', 'code'])

function EditValueBody({ tab, docIndex, path, onDone }: { tab: QueryTab; docIndex: number; path: string; onDone: () => void }): ReactElement {
  const doc = tab.docs![docIndex]
  const old = getPath(doc, path)
  const oldType = bsonTypeOf(old)
  const uuids = uuidOrderOf(tab.connId)
  const ids = useId()
  const [type, setType] = useState<EditableType>(isEditableType(oldType) ? oldType : 'string')
  const [initial] = useState(isEditableType(oldType) ? editText(old, uuids) : shellText(old))
  const [text, setText] = useState(initial)
  const [mode, setMode] = useState<'force' | 'convert'>('force')
  const [err, setErr] = useState<string | null>(null)

  const changeType = (t: EditableType, how = mode): void => {
    setType(t)
    try {
      const conv = t === oldType ? old : how === 'convert' ? convertValue(old, t, uuids) : defaultValue(t)
      setText(t === 'null' ? '' : editText(conv, uuids))
      setErr(null)
    } catch {
      setText(t === 'null' ? '' : editText(defaultValue(t)))
      setErr(`${TYPE_LABELS[oldType]} cannot be converted to ${TYPE_LABELS[t]}. This is an empty value.`)
    }
  }

  const save = async (): Promise<void> => {
    let value: unknown
    if (type === oldType && text === initial) return onDone()
    try {
      value = type === oldType ? parseLike(text, type, old, uuids) : parseTyped(text, type)
    } catch (e) {
      setErr(errorText(e))
      return
    }
    const done = await saveValue(tab, editTarget(tab, docIndex), path, value)
    if (done === 'saved') onDone()
    else if (done !== 'declined') setErr(done.failed === GONE ? `${GONE} Copy the text if you need it.` : done.failed)
  }

  return (
    <Modal
      title={`Edit Value / Type — ${path}`}
      icon="edit"
      onClose={onDone}
      dirty={type !== oldType || text !== initial}
      width={560}
      footer={
        <>
          <button className="btn" onClick={onDone}>
            Cancel
          </button>
          <button className="btn primary" onClick={save}>
            Update
          </button>
        </>
      }
    >
      <div className="field">
        <label>Current type</label>
        <span>{TYPE_LABELS[oldType]}</span>
      </div>
      <div className="field">
        <label>Type change</label>
        <div className="segmented small" role="group" aria-label="Type change">
          <button className={mode === 'force' ? 'on' : ''} aria-pressed={mode === 'force'} onClick={() => setMode('force')} title="Replace the value with what you type">
            Always change value (Force)
          </button>
          <button className={mode === 'convert' ? 'on' : ''} aria-pressed={mode === 'convert'} onClick={() => {
              setMode('convert')
              // The type may have been chosen first: the value shown is an empty one then.
              if (type !== oldType) changeType(type, 'convert')
            }} title="Convert the current value to the new type">
            Only change type (Convert)
          </button>
        </div>
      </div>
      <div className="field">
        <label>New type</label>
        <div className="row">
          <TypeSelect value={type} onChange={changeType} />
        </div>
      </div>
      <div className={`field ${TALL.has(type) ? 'top' : ''}`}>
        <label>Value</label>
        <div className="row">
          <ValueInput type={type} text={text} onChange={(v) => (setText(v), setErr(null))} invalid={!!err} onSubmit={save} />
        </div>
      </div>
      {type === 'code' && oldType === 'code' && (old as Code).scope && (
        <div className="field">
          <label>Scope</label>
          <span className="mono ellipsis" title="Kept as it is">
            {shellText((old as Code).scope)}
          </span>
        </div>
      )}
      {type === 'uuid' && isLegacyUuid(old) && uuids === 'stored' && (
        <div className="notice">This is an old UUID (binary subtype 3), shown in the byte order it is stored in. Choose the driver that wrote it in the connection settings (Old UUIDs) to see the usual text.</div>
      )}
      {oldType === 'objectId' && (
        <div className="field">
          <label>Created</label>
          <span className="muted">{dataDateText((old as { getTimestamp(): Date }).getTimestamp())}</span>
        </div>
      )}
      {err && (
        <div className="notice error" role="alert" id={`${ids}-error`}>
          {err}
        </div>
      )}
    </Modal>
  )
}

export function editValueDialog(tab: QueryTab, docIndex: number, path: string): void {
  if (!canWrite(tab) || !guardPath(tab, editTarget(tab, docIndex), path)) return
  void openModal<void>((close) => <EditValueBody tab={tab} docIndex={docIndex} path={path} onDone={() => close()} />)
}

// ---------------------------------------------------------------------------
// Set value / Add field / Rename / Remove with scope
// ---------------------------------------------------------------------------

function FieldOpBody({ tab, kind, path, docIndex, onDone }: { tab: QueryTab; kind: 'set' | 'add' | 'rename' | 'remove'; path: string; docIndex?: number; onDone: () => void }): ReactElement {
  const hasDoc = docIndex !== undefined
  const [scope, setScope] = useState<ScopeKind>(tab.selection.length > 1 ? 'selected' : hasDoc ? 'doc' : hasFilter(tab) ? 'query' : 'all')
  const cur = hasDoc ? getPath(tab.docs![docIndex!], path) : undefined
  const curType = bsonTypeOf(cur)
  const [fieldPath, setFieldPath] = useState(kind === 'add' ? (path ? `${path}.` : '') : path)
  const [newName, setNewName] = useState(lastSegment(path))
  const [type, setType] = useState<EditableType>(kind === 'set' && isEditableType(curType) && cur !== undefined ? curType : 'string')
  const uuids = uuidOrderOf(tab.connId)
  const [text, setText] = useState(kind === 'set' && cur !== undefined && isEditableType(curType) ? editText(cur, uuids) : '')
  const ids = useId()
  const [err, setErr] = useState<string | null>(null)

  const title = { set: 'Set Value', add: 'Add Field', rename: 'Rename Field', remove: 'Remove Field' }[kind]

  const run = async (): Promise<void> => {
    let op: FieldOp
    const p = fieldPath.trim()
    if (!p || p.endsWith('.')) return setErr('Field name is required')
    if (kind === 'rename') {
      if (!newName.trim() || newName.includes('.')) return setErr('Enter a new field name without dots')
      op = { kind: 'rename', path: p, newName: newName.trim() }
    } else if (kind === 'remove') op = { kind: 'unset', path: p }
    else {
      try {
        op = { kind: 'set', path: p, value: type === curType ? parseLike(text, type, cur, uuids) : parseTyped(text, type) }
      } catch (e) {
        return setErr(errorText(e))
      }
    }
    if (kind === 'add' && hasDoc && scope === 'doc' && hasPath(tab.docs![docIndex!], p)) return setErr(`The document already has a field "${p}". Edit it instead, or choose another name.`)
    // One document: checked against what is shown here, like any other edit of a value.
    const target = scope === 'doc' ? editTarget(tab, docIndex!) : undefined
    if (!guardPath(tab, target, p)) return
    if (target && op.kind === 'set') {
      const done = await saveValue(tab, target, p, op.value)
      if (done === 'declined') return
      if (done !== 'saved') return setErr(done.failed)
    } else if (!(await applyFieldOp(tab, scopeOf(tab, scope, docIndex), op, docIndex))) return
    onDone()
  }

  return (
    <Modal
      title={kind === 'add' ? title : `${title} — ${path}`}
      icon={kind === 'remove' ? 'trash' : 'edit'}
      onClose={onDone}
      width={560}
      footer={
        <>
          <button className="btn" onClick={onDone}>
            Cancel
          </button>
          <button className={`btn ${kind === 'remove' ? 'danger solid' : 'primary'}`} onClick={run}>
            {title}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor={`${ids}-field`}>{kind === 'add' ? 'New field path' : 'Field'}</label>
        <input id={`${ids}-field`} className="input mono" value={fieldPath} onChange={(e) => (setFieldPath(e.target.value), setErr(null))} disabled={kind !== 'add'} autoFocus={kind === 'add'} />
      </div>
      {kind === 'rename' && (
        <div className="field">
          <label htmlFor={`${ids}-name`}>New name</label>
          <input id={`${ids}-name`} className="input mono" value={newName} onChange={(e) => (setNewName(e.target.value), setErr(null))} autoFocus onKeyDown={(e) => e.key === 'Enter' && run()} />
        </div>
      )}
      {(kind === 'set' || kind === 'add') && (
        <>
          <div className="field">
            <label>Type</label>
            <div className="row">
              <TypeSelect
                value={type}
                onChange={(t) => {
                  setType(t)
                  setText(t === 'null' ? '' : editText(defaultValue(t)))
                }}
              />
            </div>
          </div>
          <div className={`field ${TALL.has(type) ? 'top' : ''}`}>
            <label>Value</label>
            <div className="row">
              <ValueInput type={type} text={text} onChange={(v) => (setText(v), setErr(null))} invalid={!!err} onSubmit={run} />
            </div>
          </div>
        </>
      )}
      <div className="field top">
        <label>Apply to</label>
        <ScopePicker tab={tab} value={scope} onChange={setScope} hasDoc={hasDoc} />
      </div>
      {kind === 'rename' && newName !== lastSegment(path) && (scope !== 'doc' || hasPath(tab.docs![docIndex!], joinPath(parentPath(path), newName.trim()))) && (
        <div className="notice" style={{ marginBottom: 8 }}>
          {scope === 'doc' ? `The document already has a field "${newName}": it will be overwritten.` : `If a field named "${newName}" already exists in any of the documents, it will be overwritten.`}
        </div>
      )}
      {err && <div className="notice error">{err}</div>}
    </Modal>
  )
}

export function fieldOpDialog(tab: QueryTab, kind: 'set' | 'add' | 'rename' | 'remove', path: string, docIndex?: number): void {
  if (!canWrite(tab) || (kind !== 'add' && path && !guardPath(tab, docIndex === undefined ? undefined : editTarget(tab, docIndex), path))) return
  if ((kind === 'rename' || kind === 'remove' || kind === 'set') && (path === '_id' || path.startsWith('_id.'))) {
    toast('_id field cannot be changed', 'error')
    return
  }
  void openModal<void>((close) => <FieldOpBody tab={tab} kind={kind} path={path} docIndex={docIndex} onDone={() => close()} />)
}

export async function setNullInPlace(tab: QueryTab, docIndex: number, path: string): Promise<void> {
  const target = editTarget(tab, docIndex)
  if (!canWrite(tab) || !guardPath(tab, target, path)) return
  const done = await saveValue(tab, target, path, null)
  if (typeof done === 'object') toast(done.failed, 'error')
}

// ---------------------------------------------------------------------------
// Document JSON editor / viewer / insert
// ---------------------------------------------------------------------------

/** What the shown text does not say about the stored document. */
function IssueNotice({ issues, saving }: { issues: DocIssue[]; saving?: boolean }): ReactElement | null {
  const list = visibleIssues(issues)
  if (!list.length) return null
  return (
    <div className="notice" style={{ marginBottom: 8 }}>
      <b>This document cannot be shown exactly.</b>
      <ul className="issue-list">
        {list.slice(0, 5).map((i, k) => (
          <li key={k}>{issueText(i)}</li>
        ))}
        {list.length > 5 && <li>and {(list.length - 5).toLocaleString()} more</li>}
      </ul>
      {saving && 'Only the fields you change are written; a change that would alter one of these is refused.'}
    </div>
  )
}

interface DocPlace {
  connId: string
  db: string
  coll: string
  /** The query tab, or another tab, the dialog belongs to: values shown there are shown here as well. */
  id?: string
  scope?: string
}

type Saved = Extract<SaveDocumentResult, { state: 'saved' }>

function DocEditorBody({ place, opened, onSaved, onDone, readOnly }: { place: DocPlace; opened: OpenedDocument; onSaved?: (id: unknown, r: Saved) => void | Promise<void>; onDone: (saved: boolean) => void; readOnly?: boolean }): ReactElement {
  const plainNums = useStore((s) => s.settings.jsonNumbers === 'plain')
  const start = (o: OpenedDocument): { o: OpenedDocument; base: ReturnType<typeof editBase> } => ({ o, base: editBase(o.doc, plainNums ? 'plain' : 'typed', uuidOrderOf(place.connId)) })
  const [at, setAt] = useState(() => start(opened))
  const [text, setText] = useState(at.base.text)
  const [err, setErr] = useState<string | null>(null)
  const [conflict, setConflict] = useState<Extract<SaveDocumentResult, { state: 'conflict' }> | null>(null)
  const [busy, setBusy] = useState(false)
  const id = at.o.doc._id
  const scope = useDialogScope(place.scope ?? place.id)

  /** `merge`: my change goes on top of what is stored now. `overwrite`: all of my document replaces the one in `conflict`. */
  const save = async (how: 'normal' | 'merge' | 'overwrite' = 'normal'): Promise<void> => {
    if (busy) return
    let next: Doc
    try {
      next = readEdited(text, at.base)
    } catch (e) {
      return setErr(errorText(e))
    }
    setBusy(true)
    try {
      const over = how === 'overwrite' && conflict?.current ? conflict : null
      const r = await api.saveDocument(
        place.connId,
        place.db,
        place.coll,
        id,
        over
          ? // My edit of the stored values: the text may not express all of them exactly.
            { base: { v: over.current }, next: { v: mergeEdit(at.base.value, next, at.o.doc).doc ?? next }, version: over.version }
          : { base: { v: at.base.value }, next: { v: next }, version: at.o.version, force: how === 'merge' }
      )
      // Changed once more: what was named before would be lost as well.
      if (r.state === 'conflict') return setConflict(over ? { ...r, lost: over.lost, changed: [...new Set([...over.changed, ...r.changed])] } : r)
      onDone(r.state === 'saved')
      if (r.state === 'unchanged') return toast('Nothing changed', 'info')
      await onSaved?.(id, r)
      if (r.appended) toast(`Stored at the end of the document, because its other fields cannot be rewritten exactly: ${r.appended.join(', ')}`, 'info')
    } catch (e) {
      setErr(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  /** The document as it is now; what was typed is dropped. */
  const loadCurrent = async (): Promise<void> => {
    try {
      const now = await api.openDocument(place.connId, place.db, place.coll, id)
      if (!now) return setErr('The document was deleted meanwhile')
      const next = start(now)
      setAt(next)
      setText(next.base.text)
      setConflict(null)
      setErr(null)
    } catch (e) {
      setErr(errorText(e))
    }
  }

  return (
    <Modal
      title={`${readOnly ? 'View' : 'Edit'} Document — ${targetName(place)}`}
      icon="json"
      onClose={() => onDone(false)}
      dirty={!readOnly && text !== at.base.text}
      width={820}
      footer={
        readOnly ? (
          <>
            <button className="btn" onClick={() => api.copyText(text).then(() => toast('Copied', 'success'))}>
              Copy
            </button>
            <button className="btn primary" onClick={() => onDone(false)}>
              Close
            </button>
          </>
        ) : (
          <>
            <span className="muted">
              <span className="kbd">Ctrl</span>+<span className="kbd">Enter</span> to save
            </span>
            <span className="spacer" />
            <button className="btn" onClick={() => onDone(false)}>
              Cancel
            </button>
            <button className="btn primary" disabled={busy || !!conflict} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Update'}
            </button>
          </>
        )
      }
    >
      {conflict && (
        <div className="notice error edit-conflict" role="alert">
          {conflict.current ? (
            <>
              <span>
                Someone else changed this document since you opened it{conflict.changed.length ? <> (<span className="mono">{conflict.lost ? conflict.changed.join(', ') : cut(conflict.changed.join(', '))}</span>)</> : ''}. Your changes are not saved yet.
              </span>
              {conflict.lost && (
                <span>
                  Both of you changed <b className="mono">{conflict.lost.join(', ')}</b>, so saving your changes too would lose the other change there. You can take your change of it back and save again, or overwrite the whole document: then every change named above is lost.
                </span>
              )}
              <div className="edit-row">
                <button className="btn small" onClick={() => void loadCurrent()} title="Drops what you typed">
                  Load the current version
                </button>
                <button className="btn small" disabled={busy} onClick={() => void save('merge')} title="Writes only what you changed; the other changes stay">
                  Save my changes too
                </button>
                {conflict.lost && (
                  <button className="btn small danger" disabled={busy} onClick={() => void save('overwrite')} title="Writes the document as you see it here; the changes named above are lost">
                    Overwrite the whole document
                  </button>
                )}
              </div>
            </>
          ) : (
            <span>The document was deleted since you opened it. Copy the text if you need it: an update cannot bring it back.</span>
          )}
        </div>
      )}
      <SensitiveCover connId={place.connId} scope={scope}>
      <IssueNotice issues={at.o.issues} saving={!readOnly} />
      {!readOnly && plainNums && <NumberTypesHint />}
      <CodeEditor label="Document" value={text} onChange={(v) => (setText(v), setErr(null))} full readOnly={readOnly} minHeight={360} maxHeight={560} onSubmit={readOnly || conflict ? undefined : () => void save()} invalid={!!err} autoFocus />
      {err && (
        <div className="notice error selectable" role="alert" style={{ marginTop: 8 }}>
          {err}
        </div>
      )}
      </SensitiveCover>
    </Modal>
  )
}

/** The stored document: the page may show a projection of it, or an older state. */
async function openStored(tab: QueryTab, docIndex: number): Promise<OpenedDocument | null> {
  const id = tab.docs?.[docIndex]?._id
  if (id === undefined) {
    toast('This document has no _id in the results, so it cannot be opened', 'error')
    return null
  }
  return openAt(tab, id)
}

async function openAt(place: DocPlace, id: unknown): Promise<OpenedDocument | null> {
  try {
    const o = await api.openDocument(place.connId, place.db, place.coll, id)
    if (!o) toast('Document not found (it may have been deleted)', 'error')
    return o
  } catch (e) {
    toast(errorText(e), 'error')
    return null
  }
}

export async function editDocumentDialog(tab: QueryTab, docIndex: number): Promise<void> {
  const from = tab.resultOf
  if (from) {
    // A result may lack fields or have computed ones: the stored document is read and edited.
    if ('why' in from) return toast(from.why, 'error')
    const id = tab.docs?.[docIndex]?._id
    if (id === undefined) return toast('This document has no _id in the results, so it cannot be opened', 'error')
    await editDocumentAt({ connId: tab.connId, db: tab.db, coll: from.coll }, id, 'Document updated. Run the pipeline again to see it in the result')
    return
  }
  if (!canWrite(tab)) return
  const opened = await openStored(tab, docIndex)
  if (opened) void openModal<void>((close) => (
      <DocEditorBody
        place={tab}
        opened={opened}
        onSaved={async (id, r) => {
          await showSaved(tab, id, r)
          doneToast(tab, 'Document updated', r.undo)
        }}
        onDone={() => close()}
      />
    ))
}

/** The document editor outside a query tab (Compare, results); resolves true when the document was saved. */
export async function editDocumentAt(place: DocPlace, id: unknown, done = 'Document updated'): Promise<boolean> {
  if (!guardWrite(place.connId)) return false
  const opened = await openAt(place, id)
  if (!opened) return false
  return (await openModal<boolean>((close) => <DocEditorBody place={place} opened={opened} onSaved={(_, r) => doneToast(place, done, r.undo)} onDone={close} />)) ?? false
}

export async function viewDocumentDialog(tab: QueryTab, docIndex: number): Promise<void> {
  if (tab.valuesHidden) return
  const shown = tab.docs?.[docIndex]
  if (!shown) return
  // Results of a view, or without _id: there is no stored document to read, so the shown one has to do.
  const opened = tab.isView || shown._id === undefined ? { doc: shown, issues: tab.issues?.[docIndex] ?? [], version: '' } : await openStored(tab, docIndex)
  if (opened) void openModal<void>((close) => <DocEditorBody place={tab} opened={opened} onDone={() => close()} readOnly />)
}

/** Plain numbers hide their type; this says how saving treats them and how to change one. */
function NumberTypesHint(): ReactElement {
  return (
    <div className="muted" style={{ marginBottom: 8 }}>
      Numbers keep their field&apos;s type when saved; a whole-number field given a fraction becomes a Double. To change a type, write it out: <span className="mono">NumberInt(5)</span>, <span className="mono">Double(5)</span>, <span className="mono">NumberLong(5)</span>, <span className="mono">NumberDecimal(&apos;5.0&apos;)</span>.
    </div>
  )
}

/** Bare numbers take the types of `like` (the document being duplicated), matched by position. */
const withTypesOf = (docs: Doc[], like?: Doc[]): Doc[] => (like?.length ? docs.map((d, i) => restoreNumberTypes(d, like[Math.min(i, like.length - 1)]) as Doc) : docs)

function InsertBody({ tab, initial, typesFrom, issues = [], onDone }: { tab: QueryTab; initial: string; typesFrom?: Doc[]; issues?: DocIssue[]; onDone: () => void }): ReactElement {
  const [text, setText] = useState(initial)
  // Text that is no work of the user's: closing does not ask.
  const [clean, setClean] = useState(initial)
  const [busy, setBusy] = useState(false)
  // Where bare numbers get their types from; Format JSON replaces it with what was formatted (typed values included).
  const [types, setTypes] = useState(typesFrom)
  const [msg, setMsg] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null)
  const [added, setAdded] = useState(0)

  const validate = (): Doc[] | null => {
    try {
      const input = readDocuments(text)
      const docs = input.extendedJson ? input.docs : withTypesOf(input.docs, types)
      docs.forEach((d) => assertWritable(d))
      return docs
    } catch (e) {
      setMsg({ kind: 'error', text: errorText(e) })
      return null
    }
  }
  const add = async (cont: boolean): Promise<void> => {
    const docs = busy ? null : validate()
    if (!docs) return
    setBusy(true)
    try {
      const n = await api.insertDocuments(tab.connId, tab.db, tab.coll, docs)
      setAdded((a) => a + n)
      if (cont) {
        setMsg({ kind: 'ok', text: `${plural(n, 'document')} added` })
        setText(EMPTY_DOC)
        setClean(EMPTY_DOC)
      } else {
        toast(`${plural(added + n, 'document')} added`, 'success')
        onDone()
      }
      void refreshPage(tab.id)
    } catch (e) {
      const n = addedBefore(e)
      if (n) {
        // Only what is not stored yet stays in the text, so that the next try does not add the others twice.
        const rest = docs.slice(n)
        setAdded((a) => a + n)
        setTypes(rest)
        setText(rest.length ? editorDocText(rest.length === 1 ? rest[0] : rest) : EMPTY_DOC)
        if (!rest.length) setClean(EMPTY_DOC)
      }
      setMsg({ kind: 'error', text: `${errorText(e)}${n && n < docs.length ? ` The text now has only the ${plural(docs.length - n, 'document')} not added yet.` : ''}` })
      void refreshPage(tab.id)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={`Insert Document — ${targetName(tab)}`}
      icon="plus"
      onClose={onDone}
      dirty={text !== clean}
      width={820}
      footer={
        <>
          <button
            className="btn"
            onClick={() => {
              const d = validate()
              if (d) setMsg({ kind: 'ok', text: `Valid — ${plural(d.length, 'document')}` })
            }}
          >
            Validate JSON
          </button>
          <button
            className="btn"
            onClick={() => {
              const d = validate()
              if (!d) return
              setTypes(d)
              setText(d.length === 1 ? editorDocText(d[0]) : editorDocText(d))
            }}
          >
            Format JSON
          </button>
          <span className="spacer" />
          <button className="btn" onClick={onDone}>
            {added ? 'Close' : 'Cancel'}
          </button>
          <button className="btn" disabled={busy} onClick={() => void add(true)}>
            Add & Continue
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void add(false)}>
            Add Document
          </button>
        </>
      }
    >
      <div className="muted" style={{ marginBottom: 8 }}>
        Enter one document or an array of documents. Shell syntax such as <span className="mono">ObjectId("…")</span>, <span className="mono">ISODate("…")</span> and <span className="mono">NumberLong(…)</span> works, and so does Extended JSON.
      </div>
      {issues.length > 0 && <div className="notice" style={{ marginBottom: 8 }}>The copy will not be exact. {issueText(issues[0])}</div>}
      <CodeEditor label="New document" value={text} onChange={(v) => v !== text && (setText(v), setMsg(null))} full minHeight={320} maxHeight={520} onSubmit={() => add(false)} autoFocus />
      {msg && (
        <div className={`notice ${msg.kind === 'error' ? 'error' : ''} selectable`} style={{ marginTop: 8, background: msg.kind === 'ok' ? 'var(--bg-2)' : undefined }}>
          {msg.text}
        </div>
      )}
    </Modal>
  )
}

const EMPTY_DOC = '{\n  \n}'

export function insertDocumentDialog(tab: QueryTab, initial = EMPTY_DOC, typesFrom?: Doc[], issues?: DocIssue[]): void {
  if (!canWrite(tab)) return
  void openModal<void>((close) => <InsertBody tab={tab} initial={initial} typesFrom={typesFrom} issues={issues} onDone={() => close()} />)
}

export async function duplicateDocument(tab: QueryTab, docIndex: number): Promise<void> {
  if (!canWrite(tab)) return
  const opened = await openStored(tab, docIndex)
  if (!opened) return
  const lossy = visibleIssues(opened.issues)[0]
  if (lossy) return toast(`Not duplicated, because the copy would differ from the original. ${issueText(lossy)}`, 'error')
  const { _id: _, ...d } = opened.doc
  insertDocumentDialog(tab, editorDocText(d, 2, uuidOrderOf(tab.connId)), [d], opened.issues)
}

/** Paste documents from the clipboard text into the insert dialog. */
export async function pasteDocuments(tab: QueryTab): Promise<void> {
  const text = await navigator.clipboard.readText().catch(() => '')
  insertDocumentDialog(tab, text || EMPTY_DOC)
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

export async function deleteSelected(tab: QueryTab, fallbackIndex?: number): Promise<void> {
  if (!canWrite(tab)) return
  let ids = selectedIds(tab)
  // The focused row can be past the end after the page shrank (delete, last page).
  const fallback = fallbackIndex !== undefined ? tab.docs?.[fallbackIndex] : undefined
  if (!ids.length && fallback) ids = [fallback._id]
  if (!ids.length) return
  // A single document may be deleted without asking (Settings → Browsing data); several always ask.
  const ok =
    (ids.length === 1 && !useStore.getState().settings.confirmSingleDelete) ||
    (await confirmDialog({
      title: ids.length === 1 ? 'Delete this document?' : `Delete ${plural(ids.length, 'document')}?`,
      message:
        ids.length === 1 ? (
          <>
            Delete the document with _id <span className="mono">{cut(shellText(ids[0]))}</span> from <b>{targetName(tab)}</b>?
          </>
        ) : (
          <>
            Delete the <b>{ids.length.toLocaleString()} selected documents</b> from <b>{targetName(tab)}</b>?
          </>
        ),
      confirmLabel: ids.length === 1 ? 'Delete' : `Delete ${plural(ids.length, 'document')}`,
      danger: true
    }))
  if (!ok) return
  try {
    const r = await withHistoryFallback((o) => historyWrites.deleteDocuments(tab.connId, tab.db, tab.coll, { kind: 'ids', ids }, o))
    if (!r) return
    await refreshPage(tab.id)
    if (!r.deleted) toast('Nothing deleted: the documents were already gone', 'info')
    else doneToast(tab, ids.length === 1 ? `Deleted ${cut(shellText(ids[0]))}` : `${plural(r.deleted, 'document')} deleted`, r.undo)
  } catch (e) {
    toast(errorText(e), 'error')
  }
}

/** "Delete all matching": the Delete Documents dialog, starting from the tab's query. */
export async function deleteMatching(tab: QueryTab): Promise<void> {
  const { deleteDocumentsDialog } = await import('./DeleteDocumentsDialog')
  deleteDocumentsDialog(tab, 'query')
}

// ---------------------------------------------------------------------------
// Copy helpers
// ---------------------------------------------------------------------------

export async function copyDocs(docs: Doc[], connId: string): Promise<void> {
  const uuids = uuidOrderOf(connId)
  await api.copyText(prefDocText(docs.length === 1 ? docs[0] : docs, 2, uuids))
  toast(docs.length === 1 ? 'Document copied' : `${docs.length} documents copied`, 'success')
}

export async function copyValue(v: unknown, connId: string): Promise<void> {
  const t = bsonTypeOf(v)
  const uuids = uuidOrderOf(connId)
  await api.copyText(t === 'string' ? (v as string) : isEditableType(t) && t !== 'object' && t !== 'array' ? editText(v, uuids) : shellText(v, 2, uuids))
  toast('Value copied', 'success')
}

export async function copyPath(path: string): Promise<void> {
  await api.copyText(path, 'app')
  toast(`Copied ${path}`, 'success')
}

export const parentOf = parentPath
