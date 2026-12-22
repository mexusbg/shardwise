import { useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { getPath } from '@shared/docPaths'
import { arrangeColumns, columnPath, isDefaultLayout, moveColumn, naturalColumns, SCALAR_COL, togglePin } from '@shared/tableLayout'
import type { Arranged, TableLayout } from '@shared/tableLayout'
import type { QueryTab } from '../../state/store'
import { Icon } from '../Icon'
import { Popover } from '../query/Popover'
import './views.css'

const NONE: TableLayout = {}
const without = (l: readonly string[] | undefined, p: string): string[] => (l ?? []).filter((x) => x !== p)

/** Columns of the level the table shows, arranged as the user wants them. */
export function useColumns(tab: QueryTab): { base: string; values: unknown[]; layout: TableLayout; arranged: Arranged } {
  const base = tab.tablePath.join('.')
  const layout = tab.layout ?? NONE
  const { docs } = tab
  const values = useMemo(() => (docs ?? []).map((d) => (base ? getPath(d, base) : d)), [docs, base])
  const natural = useMemo(() => naturalColumns(values, layout.flat), [values, layout.flat])
  const arranged = useMemo(() => arrangeColumns(natural, base, layout), [natural, base, layout])
  return { base, values, layout, arranged }
}

interface Props {
  tab: QueryTab
  onLayout: (l: TableLayout) => void
  anchor?: HTMLElement | null
  at?: { x: number; y: number }
  close: () => void
}

/** Which columns the table shows, in what order, and nested fields as columns. */
export function ColumnsPanel({ tab, onLayout, anchor, at, close }: Props): ReactElement {
  const { base, layout, arranged } = useColumns(tab)
  const [find, setFind] = useState('')
  const hidden = new Set(layout.hidden)
  const pinned = new Set(layout.pinned)
  const listed = arranged.all.filter((c) => c.toLowerCase().includes(find.trim().toLowerCase()))
  const pathOf = (c: string): string => columnPath(base, c)
  const show = (c: string, on: boolean): void => onLayout({ ...layout, hidden: on ? without(layout.hidden, pathOf(c)) : [...without(layout.hidden, pathOf(c)), pathOf(c)] })
  const here = arranged.all.map(pathOf)
  const setAll = (on: boolean): void => onLayout({ ...layout, hidden: [...(layout.hidden ?? []).filter((p) => !here.includes(p)), ...(on ? [] : listed.map(pathOf))] })
  const byHand = !!layout.order?.some((p) => here.includes(p))
  const order = (byName: boolean): void => onLayout({ ...layout, byName, order: (layout.order ?? []).filter((p) => !here.includes(p)) })
  const nHidden = here.filter((p) => hidden.has(p)).length
  return (
    <Popover
      title="Columns"
      icon="table"
      anchor={anchor}
      at={at}
      width={360}
      close={close}
      footer={
        <>
          <button className="btn small" disabled={!nHidden} onClick={() => setAll(true)}>
            Show all
          </button>
          <button className="btn small" onClick={() => setAll(false)} disabled={listed.every((c) => hidden.has(pathOf(c)))}>
            Hide {find.trim() ? 'found' : 'all'}
          </button>
          <span className="spacer" />
          <button className="btn small" disabled={isDefaultLayout(layout)} title="Order, widths, pinned and hidden columns as at the start" onClick={() => onLayout({})}>
            Reset layout
          </button>
        </>
      }
    >
      <label className="check">
        <input type="checkbox" checked={!!layout.flat} onChange={(e) => onLayout({ ...layout, flat: e.target.checked })} /> Nested fields as columns
      </label>
      <div className="q-field">
        <span>Order</span>
        <div className="segmented small" role="group" aria-label="Order of the columns">
          <button className={!byHand && !layout.byName ? 'on' : ''} aria-pressed={!byHand && !layout.byName} onClick={() => order(false)}>
            As in the documents
          </button>
          <button className={!byHand && layout.byName ? 'on' : ''} aria-pressed={!byHand && !!layout.byName} onClick={() => order(true)}>
            A to Z
          </button>
        </div>
        {byHand && <span className="q-note">arranged by hand</span>}
      </div>
      <input className="input small" data-autofocus aria-label="Find a column" placeholder="Find a column" spellCheck={false} value={find} onChange={(e) => setFind(e.target.value)} />
      <div className="col-list" role="list">
        {listed.map((c) => {
          const p = pathOf(c)
          const on = !hidden.has(p)
          const i = arranged.columns.indexOf(c)
          const name = c === SCALAR_COL ? 'value' : c
          return (
            <div key={c} className="col-item" role="listitem">
              <label className="check grow">
                <input type="checkbox" checked={on} onChange={(e) => show(c, e.target.checked)} /> <span className="ellipsis mono">{name}</span>
              </label>
              <button className="btn ghost icon small" aria-label={`Move ${name} to the left`} title="Move left" disabled={i < 1} onClick={() => onLayout(moveColumn(layout, base, arranged, c, i - 1))}>
                <Icon name="chevronUp" size={12} />
              </button>
              <button className="btn ghost icon small" aria-label={`Move ${name} to the right`} title="Move right" disabled={i < 0 || i >= arranged.columns.length - 1} onClick={() => onLayout(moveColumn(layout, base, arranged, c, i + 2))}>
                <Icon name="chevronDown" size={12} />
              </button>
              <button className={`btn ghost small ${pinned.has(p) ? 'active' : ''}`} aria-pressed={pinned.has(p)} aria-label={`Keep ${name} on the left`} title="Stays on the left while scrolling" onClick={() => onLayout(togglePin(layout, p))}>
                Pin
              </button>
            </div>
          )
        })}
        {!listed.length && <div className="q-note">No column with this name.</div>}
      </div>
    </Popover>
  )
}
