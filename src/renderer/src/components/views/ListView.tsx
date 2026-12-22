import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent, ReactElement } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { bsonTypeOf, cellText, editText, isInlineType, shellText } from '@shared/bsonValue'
import { HIDDEN_VALUE } from '@shared/sensitive'
import { joinPath } from '@shared/docPaths'
import { findInDocs, matchPath } from '@shared/findInDocs'
import type { Doc } from '@shared/api'
import { useDateSettingsKey } from '../../lib/datetime'
import type { QueryTab } from '../../state/store'
import { showMenu } from '../ContextMenu'
import type { MenuItem } from '../ContextMenu'
import { Icon } from '../Icon'
import { canWrite, copyDocs, deleteSelected, duplicateDocument, editDocumentDialog, editValueDialog, saveInPlace } from '../editing/dialogs'
import { canEditDoc, docMenu, FieldValue, isContainer, isLocked, sameResultTab, selectRow, startFieldDrag, typeLabel } from './common'
import { CellEditor } from './CellEditor'
import { NestedBar, useNestedCollapsed } from './NestedBar'
import { FindBar } from './FindBar'
import { useViewTab } from './viewTab'
import { matchCommand } from '../../lib/commands'
import { UuidOrderContext, useUuidOrderOf } from '../../lib/uuidOrder'
import './views.css'

/** Fields shown per document or sub-document before "Show N more fields". */
const FIRST_FIELDS = 25

interface EditState {
  key: string
  docIndex: number
  path: string
  text: string
}

const docKey = (d: Doc, i: number): string => {
  const id = d._id === undefined ? HIDDEN_VALUE : shellText(d._id)
  // Hidden ids are all the same.
  return id.includes(HIDDEN_VALUE) ? `#${i}` : id
}

function entries(v: unknown): [string, string | number, unknown][] {
  if (Array.isArray(v)) return v.map((x, i) => [String(i), i, x])
  return Object.entries(v as Doc).map(([k, x]) => [k, k, x])
}

/** Keys of `v` and every container below it. */
function containerKeys(base: string, path: string, v: unknown, out: string[] = []): string[] {
  if (!isContainer(v)) return out
  if (path) out.push(`${base}|${path}`)
  for (const [, seg, x] of entries(v)) containerKeys(base, joinPath(path, seg), x, out)
  return out
}

/**
 * Documents as cards with one line per field (like MongoDB Compass): sub-documents and arrays open in place, long
 * documents show their first fields until "Show more". Values edit in place with a double click.
 */
export const ListView = memo(function ListView({ tab: given }: { tab: QueryTab }): ReactElement {
  // Date values depend on the date settings, which are not part of the tab.
  useDateSettingsKey()
  const uuids = useUuidOrderOf(given.connId)
  const [tab, patch] = useViewTab(given)
  const docs = tab.docs ?? []
  const scrollRef = useRef<HTMLDivElement>(null)
  const [collapsed, setCollapsed] = useNestedCollapsed('shardwise.listView.nested')
  // Fields opened (when collapsed) or folded (when expanded) by hand, so a new page follows the chosen mode.
  const [flipped, setFlipped] = useState<Set<string>>(() => new Set())
  const isOpen = (key: string): boolean => collapsed === flipped.has(key)
  const chooseNested = (c: boolean): void => {
    setCollapsed(c)
    setFlipped(new Set())
  }
  const [showAll, setShowAll] = useState<Set<string>>(() => new Set())
  const [edit, setEdit] = useState<EditState | null>(null)
  const editRef = useRef<EditState | null>(null)
  editRef.current = edit

  const virt = useVirtualizer({
    count: docs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => 26 + Math.min(Object.keys(docs[i] ?? {}).length, FIRST_FIELDS + 1) * 20,
    overscan: 4,
    getItemKey: (i) => (docs[i] ? docKey(docs[i], i) : i)
  })

  const toggleIn = (set: (f: (prev: Set<string>) => Set<string>) => void, key: string): void =>
    set((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const setOpen = (keys: string[], open: boolean): void =>
    setFlipped((prev) => {
      const next = new Set(prev)
      for (const k of keys) {
        if (open === collapsed) next.add(k)
        else next.delete(k)
      }
      return next
    })

  const startEdit = (docIndex: number, key: string, path: string, v: unknown): void => {
    if (isContainer(v) || path === '_id' || path.startsWith('_id.')) return
    if (!canWrite(tab)) return
    if (!isInlineType(bsonTypeOf(v))) return editValueDialog(tab, docIndex, path)
    setEdit({ key, docIndex, path, text: editText(v, uuids) })
  }

  const finishEdit = (text: string | null): void => {
    const e = editRef.current
    if (!e) return
    editRef.current = null
    setEdit(null)
    if (text !== null) void saveInPlace(tab.id, e.docIndex, e.path, text)
  }

  /** The tab with only this document selected (card buttons act on that one). */
  const only = (docIndex: number): QueryTab => {
    if (!(tab.selection.length === 1 && tab.selection[0] === docIndex)) patch({ selection: [docIndex] })
    return { ...tab, selection: [docIndex] }
  }

  const onContext = (e: MouseEvent, docIndex: number, base: string, path: string, v: unknown): void => {
    e.stopPropagation()
    const t = tab.selection.includes(docIndex) ? tab : only(docIndex)
    const below = (): string[] => [...(path ? [`${base}|${path}`] : []), ...containerKeys(base, path, v)]
    const extra: MenuItem[] = isContainer(v)
      ? [
          { label: 'Expand Recursively', icon: 'chevronDown', onClick: () => setOpen(below(), true) },
          { label: 'Collapse All', icon: 'chevronRight', onClick: () => setOpen(below(), false) },
          { separator: true }
        ]
      : []
    showMenu(e, docMenu(t, docIndex, path, extra))
  }

  // ---- find ----------------------------------------------------------------

  const find = tab.find
  const hits = useMemo(() => (find?.text ? findInDocs(docs, find.text, { matchCase: find.matchCase, uuids }) : []), [docs, find?.text, find?.matchCase, uuids])
  const hitKeys = useMemo(() => new Set(hits.map((h) => `${h.row}|${matchPath(h)}`)), [hits])
  const hit = find && hits.length ? hits[Math.min(find.at, hits.length - 1)] : undefined
  useEffect(() => {
    if (!hit) return
    const doc = docs[hit.row]
    const base = docKey(doc, hit.row)
    // Opens what the match is inside of, also behind "Show more fields".
    const opened: string[] = []
    const more: string[] = []
    let v: unknown = doc
    let path = ''
    hit.segs.forEach((seg, i) => {
      const all = entries(v)
      if (all.length > FIRST_FIELDS + 1 && all.findIndex(([, s]) => String(s) === seg) >= FIRST_FIELDS) more.push(`${base}|${path}`)
      v = (v as Doc)[seg]
      path = joinPath(path, seg)
      if (i < hit.segs.length - 1) opened.push(`${base}|${path}`)
    })
    if (opened.length) setOpen(opened, true)
    if (more.length) setShowAll((s) => new Set([...s, ...more]))
    virt.scrollToIndex(hit.row, { align: 'start' })
    // The document is drawn and measured first.
    const t = setTimeout(() => scrollRef.current?.querySelector('.find-at')?.scrollIntoView({ block: 'nearest' }), 60)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hit])

  // ---- keyboard ------------------------------------------------------------

  const focusDoc = (i: number): void => {
    if (i < 0 || i >= docs.length) return
    virt.scrollToIndex(i)
    patch({ selection: [i] })
    setTimeout(() => scrollRef.current?.querySelector<HTMLElement>(`[data-doc="${i}"]`)?.focus({ preventScroll: true }), 30)
  }
  const onCardKey = (e: React.KeyboardEvent, i: number): void => {
    if (e.target !== e.currentTarget) return
    const command = matchCommand(e.nativeEvent, ['table.edit', 'table.delete', 'table.copyValue', 'table.find', 'table.selectAll'])
    if (command === 'table.edit') void editDocumentDialog(only(i), i)
    else if (command === 'table.delete') void deleteSelected(tab.selection.includes(i) ? tab : only(i), i)
    else if (command === 'table.copyValue') void copyDocs(tab.selection.includes(i) ? [...tab.selection].sort((a, b) => a - b).map((x) => docs[x]) : [docs[i]], tab.connId)
    else if (command === 'table.find') patch({ find: tab.find ?? { text: '', at: 0 } })
    else if (command === 'table.selectAll') patch({ selection: docs.map((_, x) => x) })
    else if (e.key === 'ArrowDown') focusDoc(i + 1)
    else if (e.key === 'ArrowUp') focusDoc(i - 1)
    else if (e.key === 'Home') focusDoc(0)
    else if (e.key === 'End') focusDoc(docs.length - 1)
    else if (e.key === ' ') selectRow(tab, i, { ctrlKey: true, metaKey: false, shiftKey: false }, patch)
    else return
    e.preventDefault()
  }

  const fields = (docIndex: number, base: string, path: string, v: unknown, depth: number): ReactElement => {
    const all = entries(v)
    const moreKey = `${base}|${path}`
    const full = showAll.has(moreKey) || all.length <= FIRST_FIELDS + 1
    const shown = full ? all : all.slice(0, FIRST_FIELDS)
    return (
      <>
        {shown.map(([label, seg, x]) => {
          const p = joinPath(path, seg)
          const key = `${base}|${p}`
          const container = isContainer(x) && entries(x).length > 0
          const open = container && isOpen(key)
          const editing = edit && edit.key === key ? edit : null
          return (
            <div key={label}>
              <div
                className={`lv-field ${hitKeys.has(`${docIndex}|${p}`) ? 'find-hit' : ''} ${hit?.row === docIndex && matchPath(hit) === p ? 'find-at' : ''}`}
                style={{ paddingLeft: depth * 18 }}
                draggable={!editing}
                onDragStart={(e) => startFieldDrag(e, p, tab.valuesHidden ? undefined : x)}
                onDoubleClick={(e) => {
                  e.stopPropagation()
                  if (container) toggleIn(setFlipped, key)
                  else startEdit(docIndex, key, p, x)
                }}
                onContextMenu={(e) => onContext(e, docIndex, base, p, x)}
              >
                {container ? (
                  <button className="twisty" aria-expanded={open} aria-label={`${open ? 'Fold' : 'Open'} ${label}`} onClick={() => toggleIn(setFlipped, key)} onDoubleClick={(e) => e.stopPropagation()}>
                    <Icon name={open ? 'chevronDown' : 'chevronRight'} size={11} />
                  </button>
                ) : (
                  <span className="twisty" />
                )}
                <span className="lv-key" title={p}>
                  {label}:
                </span>
                <span className="lv-value" title={editing || isContainer(x) ? undefined : cellText(x, uuids)}>
                  {editing ? <CellEditor initial={editing.text} path={p} text={bsonTypeOf(x) === 'string'} onDone={finishEdit} /> : <FieldValue v={x} />}
                </span>
                <span className="lv-type">{typeLabel(x)}</span>
              </div>
              {open && fields(docIndex, base, p, x, depth + 1)}
            </div>
          )
        })}
        {all.length > FIRST_FIELDS + 1 && (
          <button className="lv-more" style={{ marginLeft: depth * 18 + 16 }} onClick={() => toggleIn(setShowAll, moreKey)}>
            <Icon name={full ? 'chevronUp' : 'chevronDown'} size={11} /> {full ? `Hide ${all.length - FIRST_FIELDS} fields` : `Show ${all.length - FIRST_FIELDS} more fields`}
          </button>
        )}
      </>
    )
  }

  const locked = isLocked(tab)
  if (!docs.length) return <div className="result-empty">No documents</div>

  return (
    <UuidOrderContext.Provider value={uuids}>
      <div className="col" style={{ flex: 1, minHeight: 0, gap: 0 }}>
        {find && (
          <FindBar
            find={find}
            count={hits.length}
            onChange={(f) => patch({ find: f })}
            onClose={() => {
              patch({ find: undefined })
              focusDoc(hit?.row ?? tab.selection[0] ?? 0)
            }}
          />
        )}
        <NestedBar collapsed={collapsed} onChange={chooseNested} />
        <div className="lv" ref={scrollRef}>
          <div style={{ position: 'relative', height: virt.getTotalSize() }}>
            {virt.getVirtualItems().map((vi) => {
              const i = vi.index
              const d = docs[i]
              const base = docKey(d, i)
              const keys = containerKeys(base, '', d)
              return (
                <div key={vi.key} data-index={i} ref={virt.measureElement} className="lv-slot" style={{ transform: `translateY(${vi.start}px)` }}>
                  <div className={`lv-card ${tab.selection.includes(i) ? 'sel' : ''}`} data-doc={i} tabIndex={0} role="group" aria-label={`Document ${(tab.applied?.skip ?? 0) + tab.page * tab.pageSize + i + 1}${tab.selection.includes(i) ? ', selected' : ''}`} onKeyDown={(e) => onCardKey(e, i)} onClick={(e) => selectRow(tab, i, e, patch)} onContextMenu={(e) => onContext(e, i, base, '', d)}>
                    <div className="lv-actions" onClick={(e) => e.stopPropagation()}>
                      {keys.length > 0 && (
                        <button className="btn ghost icon small" aria-label={keys.every(isOpen) ? 'Collapse all fields' : 'Expand all fields'} title={keys.every(isOpen) ? 'Collapse all fields' : 'Expand all fields'} onClick={() => setOpen(keys, !keys.every(isOpen))}>
                          <Icon name={keys.every(isOpen) ? 'chevronUp' : 'chevronDown'} size={13} />
                        </button>
                      )}
                      <button className="btn ghost icon small" aria-label="Edit as JSON" title="Edit as JSON" disabled={!canEditDoc(tab)} onClick={() => void editDocumentDialog(only(i), i)}>
                        <Icon name="edit" size={13} />
                      </button>
                      <button className="btn ghost icon small" aria-label="Copy document" title="Copy document" onClick={() => void copyDocs([d], tab.connId)}>
                        <Icon name="copy" size={13} />
                      </button>
                      {!tab.resultOf && (
                        <>
                          <button className="btn ghost icon small" aria-label="Duplicate…" title="Duplicate…" disabled={locked} onClick={() => void duplicateDocument(only(i), i)}>
                            <Icon name="duplicate" size={13} />
                          </button>
                          <button className="btn ghost icon small" aria-label="Delete document…" title="Delete document…" disabled={locked} onClick={() => void deleteSelected(only(i), i)}>
                            <Icon name="trash" size={13} />
                          </button>
                        </>
                      )}
                    </div>
                    {fields(i, base, '', d, 0)}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </UuidOrderContext.Provider>
  )
}, sameResultTab)
