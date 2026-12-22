import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { IndexInfo } from '@shared/api'
import { shellText } from '@shared/bsonValue'
import { hintLabel, NATURAL, NATURAL_BACK, parseHint } from '@shared/hint'
import { api } from '../../lib/api'
import { errorText, patchTab } from '../../state/store'
import type { QueryTab } from '../../state/store'
import { runQuery } from '../../state/queryActions'
import { Icon } from '../Icon'
import { Popover } from './Popover'

const oneLine = (v: unknown): string => shellText(v).replace(/\s+/g, ' ')

/** Query bar control: the index the server has to use, as a chip that opens the list of indexes. */
export function HintButton({ tab }: { tab: QueryTab }): ReactElement {
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => setOpen(false), [])
  const label = hintLabel(tab.hintText)
  const invalid = tab.error?.part === 'hint'
  return (
    <>
      <button
        ref={btn}
        // Like the collation: an icon button, and a chip with the name once an index is chosen.
        className={label || invalid ? `q-chip on ${invalid ? 'invalid' : ''} ${open ? 'open' : ''}` : `btn icon ${open ? 'active' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label ? `Index hint: ${label}` : 'Index hint: the server chooses'}
        title={label ? `The query has to use: ${label}` : 'Choose the index the query has to use'}
        onClick={() => setOpen(!open)}
      >
        <Icon name="key" size={label || invalid ? 12 : 15} />
        {label || invalid ? <span className="ellipsis">{label}</span> : <span className="q-word">Index</span>}
      </button>
      {open && <HintPopover tab={tab} anchor={btn.current} close={close} />}
    </>
  )
}

function HintPopover({ tab, anchor, close }: { tab: QueryTab; anchor: HTMLElement | null; close: () => void }): ReactElement {
  const [indexes, setIndexes] = useState<IndexInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { connId, db, coll } = tab
  useEffect(() => {
    let alive = true
    api.listIndexes(connId, db, coll).then(
      (l) => alive && setIndexes(l),
      (e) => alive && setError(errorText(e))
    )
    return () => {
      alive = false
    }
  }, [connId, db, coll])

  const text = tab.hintText.trim()
  const set = (hintText: string): void => patchTab(tab.id, (t) => ({ hintText, error: t.error?.part === 'hint' ? undefined : t.error }))
  const known = !text || text === NATURAL || text === NATURAL_BACK || !!indexes?.some((i) => i.name === text)
  let problem: string | null = null
  try {
    parseHint(text)
  } catch (e) {
    problem = errorText(e)
  }
  const option = (value: string, name: string, detail: string, disabled?: string): ReactElement => (
    <label key={name + value} className={`q-option ${disabled ? 'disabled' : ''}`} title={disabled}>
      <input type="radio" name={`hint-${tab.id}`} checked={text === value} disabled={!!disabled} onChange={() => set(value)} data-autofocus={text === value || undefined} />
      <span className="grow">
        <span className="q-option-name">{name}</span>
        <span className="q-option-detail">{disabled ?? detail}</span>
      </span>
    </label>
  )
  return (
    <Popover
      title="Index hint"
      icon="key"
      anchor={anchor}
      width={400}
      close={close}
      footer={
        <>
          <button className="btn small" disabled={!text} onClick={() => set('')}>
            Clear
          </button>
          <span className="spacer" />
          <button
            className="btn small primary"
            disabled={!!problem}
            onClick={() => {
              close()
              void runQuery(tab.id)
            }}
          >
            <Icon name="play" size={11} /> Run
          </button>
        </>
      }
    >
      <div role="radiogroup" aria-label="Index">
        {option('', 'The server chooses', 'The query planner picks the index (usual)')}
        {(indexes ?? []).map((i) => option(i.name, i.name, `${oneLine(i.key)}${i.partialFilterExpression ? ' · partial: finds only the documents it holds' : i.sparse ? ' · sparse: finds only documents with the field' : ''}`, i.hidden ? 'Hidden: the server does not use it' : undefined))}
        {option(NATURAL, 'No index', 'Read the whole collection in its stored order')}
        {option(NATURAL_BACK, 'No index, reversed', 'The same from the end: newest first in capped collections')}
      </div>
      {!indexes && !error && <div className="q-note">Loading the indexes…</div>}
      {error && <div className="q-note error">The indexes cannot be listed: {error}</div>}
      <label className="q-field">
        <span>Other</span>
        <input className={`input small mono grow ${problem ? 'invalid' : ''}`} spellCheck={false} value={known ? '' : tab.hintText} placeholder="index name or { field: 1 }" onChange={(e) => set(e.target.value)} />
      </label>
      {problem && <div className="q-note error">{problem}</div>}
      <div className="q-note">Used by the query, count, explain, export and copy of this tab.</div>
    </Popover>
  )
}
