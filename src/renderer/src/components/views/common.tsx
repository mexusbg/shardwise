import { updateDocumentsDialog } from '../editing/UpdateDocumentsDialog'
import type { ReactElement } from 'react'
import { EJSON } from 'bson'
import type { ObjectId } from 'bson'
import { bsonTypeOf, cellText, TYPE_LABELS } from '@shared/bsonValue'
import type { BsonTypeName } from '@shared/bsonValue'
import { getPath } from '@shared/docPaths'
import type { MenuItem } from '../ContextMenu'
import type { QueryTab } from '../../state/store'
import { getTab, patchTab, toast, useStore } from '../../state/store'
import { refreshPage, reloadDoc } from '../../state/queryActions'
import {
  copyDocs,
  copyPath,
  copyValue,
  deleteMatching,
  deleteSelected,
  duplicateDocument,
  editDocumentDialog,
  editValueDialog,
  fieldOpDialog,
  insertDocumentDialog,
  pasteDocuments,
  setNullInPlace,
  viewDocumentDialog
} from '../editing/dialogs'
import { referenceMenu } from '../references/references'
import { addFieldToBuilder } from '../vqb/vqbActions'
import { openTabExport } from '../transfer/TransferDialogs'
import { api } from '../../lib/api'
import { shortcutLabel } from '../../lib/commands'
import { useUuidOrder } from '../../lib/uuidOrder'

/** Drag payload types used between result views and the Filter Builder. */
export const DND_FIELD = 'application/x-shardwise-field'
export const DND_VALUE = 'application/x-shardwise-value'

export function startFieldDrag(e: React.DragEvent, path: string, value?: unknown): void {
  e.dataTransfer.setData(DND_FIELD, path)
  e.dataTransfer.setData('text/plain', path)
  if (value !== undefined) e.dataTransfer.setData(DND_VALUE, EJSON.stringify({ v: value }, { relaxed: false }))
  e.dataTransfer.effectAllowed = 'copy'
}

export function readFieldDrop(e: React.DragEvent): { path: string; value?: unknown; hasValue: boolean } | null {
  const path = e.dataTransfer.getData(DND_FIELD)
  if (!path) return null
  const raw = e.dataTransfer.getData(DND_VALUE)
  if (!raw) return { path, hasValue: false }
  try {
    return { path, value: (EJSON.parse(raw, { relaxed: false }) as { v: unknown }).v, hasValue: true }
  } catch {
    return { path, hasValue: false }
  }
}

/**
 * Props check for the memoized result views: they (and the dialogs / menus they open) only read these
 * fields, so typing in the query bar or toggling the builder does not re-render a large page.
 */
export function sameResultTab(a: { tab: QueryTab }, b: { tab: QueryTab }): boolean {
  const x = a.tab
  const y = b.tab
  return (
    x === y ||
    (x.id === y.id &&
      x.connId === y.connId &&
      x.db === y.db &&
      x.coll === y.coll &&
      x.isView === y.isView &&
      x.readOnly === y.readOnly &&
      x.resultOf === y.resultOf &&
      x.docs === y.docs &&
      x.issues === y.issues &&
      x.rev === y.rev &&
      x.applied === y.applied &&
      x.page === y.page &&
      x.pageSize === y.pageSize &&
      x.tablePath === y.tablePath &&
      x.layout === y.layout &&
      x.find === y.find &&
      x.selection === y.selection)
  )
}

export function ValueText({ v, missing }: { v: unknown; missing?: boolean }): ReactElement {
  const uuids = useUuidOrder()
  if (missing) return <span className="faint">—</span>
  const t = bsonTypeOf(v)
  const s = cellText(v, uuids)
  return <span className={`t-${t}`}>{t === 'string' ? s.replace(/\n/g, '⏎') : s}</span>
}

/** The value as Compass shows it: quoted strings, ObjectId('…'), sizes for objects and arrays. */
export function FieldValue({ v }: { v: unknown }): ReactElement {
  const uuids = useUuidOrder()
  const t = bsonTypeOf(v)
  if (t === 'object') return <span className="lv-size">Object ({Object.keys(v as object).length})</span>
  if (t === 'array') {
    const n = (v as unknown[]).length
    return <span className="lv-size">Array ({n ? n : 'empty'})</span>
  }
  if (t === 'string') return <span className="t-string">&quot;{(v as string).replace(/\n/g, '⏎')}&quot;</span>
  if (t === 'objectId') return <span className="t-objectId">ObjectId(&apos;{cellText(v)}&apos;)</span>
  return <span className={`t-${t}`}>{cellText(v, uuids)}</span>
}

export const typeLabel = (v: unknown): string => {
  const t: BsonTypeName = bsonTypeOf(v)
  if (t === 'object') return 'Object'
  if (t === 'array') return `Array[${(v as unknown[]).length}]`
  return TYPE_LABELS[t]
}

export const isContainer = (v: unknown): boolean => {
  const t = bsonTypeOf(v)
  return t === 'object' || t === 'array'
}

/** No edits here: a view, a locked tab or a read-only connection. The main process refuses them as well. */
export const isLocked = (tab: QueryTab): boolean => tab.isView || tab.readOnly || !!useStore.getState().live[tab.connId]?.readOnly

/** Whether “Edit as JSON” works: a result can be edited in the collection its documents come from. */
export const canEditDoc = (tab: QueryTab): boolean => !tab.valuesHidden && (tab.resultOf ? 'coll' in tab.resultOf && !useStore.getState().live[tab.connId]?.readOnly : !isLocked(tab))

/** The creation time inside an ObjectId, as ISO text. */
async function copyIdDate(id: ObjectId): Promise<void> {
  const text = id.getTimestamp().toISOString().replace('.000Z', 'Z')
  await api.copyText(text)
  toast(`Copied ${text}`, 'success')
}

/** Context menu for a value / field inside a document (Table and List views). `copies`: more ways to copy. */
export function docMenu(tab: QueryTab, docIndex: number, path: string, extra: MenuItem[] = [], copies: MenuItem[] = []): MenuItem[] {
  // Placeholders are nothing to copy, follow, filter by or edit.
  if (tab.valuesHidden)
    return [
      ...extra,
      ...(path ? [{ label: 'Copy Path', icon: 'copy', onClick: () => copyPath(path) }] : []),
      ...(tab.resultOf ? [] : [{ label: 'Show as JSON…', icon: 'json', onClick: () => void viewDocumentDialog(getTab(tab.id) ?? tab, docIndex) }, { label: 'Reload Page', onClick: () => refreshPage(tab.id) }]),
      { label: 'Show the values for more actions', disabled: true }
    ]
  const doc = tab.docs![docIndex]
  const v = path ? getPath(doc, path) : doc
  const isField = !!path
  const many = tab.selection.length > 1
  const selectedDocs = many ? tab.selection.map((i) => tab.docs![i]) : [doc]
  const locked = isLocked(tab)
  const isId = path === '_id' || path.startsWith('_id.')
  // Keyboard shortcuts of the table grid (the List view has its own fixed keys).
  const key = (id: 'table.copyValue' | 'table.delete'): string | undefined => (tab.view === 'table' ? shortcutLabel(id) || undefined : undefined)
  const copy: MenuItem = {
    label: 'Copy',
    icon: 'copy',
    submenu: [
      ...(isField
        ? ([
            { label: 'Copy Value', shortcut: key('table.copyValue'), onClick: () => copyValue(v, tab.connId) },
            { label: 'Copy Path', onClick: () => copyPath(path) },
            ...(bsonTypeOf(v) === 'objectId' ? [{ label: 'Copy ObjectId Date', hint: 'When the id was made', onClick: () => copyIdDate(v as ObjectId) }] : [])
          ] as MenuItem[])
        : []),
      { label: many ? `Copy Selected Documents (${selectedDocs.length})` : 'Copy Document', onClick: () => copyDocs(selectedDocs, tab.connId) },
      ...(copies.length ? ([{ separator: true }, ...copies] as MenuItem[]) : [])
    ]
  }
  const from = tab.resultOf
  if (from)
    return [
      ...extra,
      copy,
      // The _id of a computed document is no document of a collection, but its fields may still refer to some.
      ...(doc ? ('coll' in from ? referenceMenu({ ...tab, coll: from.coll }, doc, path, v) : referenceMenu(tab, {}, path, v)) : []),
      { label: 'Show as JSON…', icon: 'json', onClick: () => viewDocumentDialog(tab, docIndex) },
      {
        label: 'coll' in from ? `Edit in ${from.coll}…` : 'Edit as JSON…',
        icon: 'edit',
        disabled: !canEditDoc(tab),
        hint: 'why' in from ? from.why : canEditDoc(tab) ? undefined : 'Read-only connection',
        onClick: () => editDocumentDialog(tab, docIndex)
      }
    ]
  return [
    ...extra,
    ...(isField
      ? ([
          { label: 'Change Value or Type…', icon: 'edit', disabled: locked || isId, onClick: () => editValueDialog(tab, docIndex, path) },
          { label: 'Set Field…', disabled: locked || isId, onClick: () => fieldOpDialog(tab, 'set', path, docIndex) },
          { label: 'Set to null', disabled: locked || isId, onClick: () => setNullInPlace(tab, docIndex, path) },
          { label: 'Rename…', disabled: locked || isId, onClick: () => fieldOpDialog(tab, 'rename', path, docIndex) },
          { label: 'Remove…', icon: 'trash', disabled: locked || isId, onClick: () => fieldOpDialog(tab, 'remove', path, docIndex) },
          { separator: true }
        ] as MenuItem[])
      : []),
    { label: 'Add Field…', icon: 'plus', disabled: locked, onClick: () => fieldOpDialog(tab, 'add', isField && isContainer(v) ? path : '', docIndex) },
    { separator: true },
    ...(isField
      ? ([
          { label: 'Add to Filter Builder', icon: 'builder', onClick: () => addFieldToBuilder(tab.id, path, v, true) },
          { separator: true }
        ] as MenuItem[])
      : []),
    copy,
    ...(doc ? referenceMenu(tab, doc, path, v) : []),
    // The query result, this page, the selection or the whole collection, as JSON, CSV, Excel or BSON.
    { label: 'Export…', icon: 'export', shortcut: shortcutLabel('query.export') || undefined, onClick: () => void openTabExport(tab) },
    { separator: true },
    { label: 'Show as JSON…', icon: 'json', shortcut: shortcutLabel('query.showJson') || undefined, onClick: () => viewDocumentDialog(tab, docIndex) },
    { label: 'Edit as JSON…', icon: 'edit', disabled: locked, shortcut: shortcutLabel('query.editJson') || undefined, onClick: () => editDocumentDialog(tab, docIndex) },
    { label: 'New Document…', icon: 'plus', disabled: locked, onClick: () => insertDocumentDialog(tab) },
    { label: many ? `Update Selected Documents (${selectedDocs.length})…` : 'Update Documents…', icon: 'update', disabled: locked, shortcut: shortcutLabel('query.updateDocuments') || undefined, onClick: () => updateDocumentsDialog(tab) },
    { label: 'Paste as New Document(s)…', disabled: locked, onClick: () => pasteDocuments(tab) },
    { label: 'Duplicate…', icon: 'duplicate', disabled: locked, onClick: () => duplicateDocument(tab, docIndex) },
    { separator: true },
    { label: 'Reload Document', icon: 'refresh', onClick: () => reloadDoc(tab.id, docIndex) },
    { label: 'Reload Page', onClick: () => refreshPage(tab.id) },
    { separator: true },
    { label: many ? `Delete Selected Documents (${selectedDocs.length})…` : 'Delete Document…', icon: 'trash', danger: true, disabled: locked, shortcut: key('table.delete'), onClick: () => deleteSelected(tab, docIndex) },
    { label: 'Delete All Matching…', danger: true, disabled: locked, onClick: () => deleteMatching(tab) }
  ]
}

/** Click selection logic shared by views. */
export function selectRow(tab: QueryTab, index: number, e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, patch: (p: { selection: number[] }) => void = (p) => patchTab(tab.id, p)): void {
  const sel = tab.selection
  if (e.shiftKey && sel.length) {
    const anchor = sel[sel.length - 1]
    const [a, b] = anchor < index ? [anchor, index] : [index, anchor]
    const range = Array.from({ length: b - a + 1 }, (_, i) => a + i)
    patch({ selection: [...new Set([...sel.filter((i) => i < a || i > b), ...range.filter((i) => i !== anchor), anchor])] })
  } else if (e.ctrlKey || e.metaKey) {
    patch({ selection: sel.includes(index) ? sel.filter((i) => i !== index) : [...sel, index] })
  } else if (!(sel.length === 1 && sel[0] === index)) {
    patch({ selection: [index] })
  }
}
