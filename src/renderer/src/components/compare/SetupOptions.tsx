import { useId, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import type { CompareSetup } from '@shared/compareSetup'
import { splitPaths } from '@shared/compareSetup'
import type { FieldMode } from '@shared/compareApi'
import { Icon } from '../Icon'
import { Choice } from './parts'

const MODES: { id: FieldMode; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'include', label: 'Only' },
  { id: 'exclude', label: 'All except' }
]

/** How documents are paired and compared; the same for one collection and for several. */
export function SetupOptions({ setup, patch, fields }: { setup: CompareSetup; patch: (p: Partial<CompareSetup>) => void; fields: string[] }): ReactElement {
  const id = useId()
  const loose = [setup.numbers, setup.toleranceOn, setup.missingIsNull, setup.ignoreArrayOrder, setup.ignoreFieldOrder, setup.sampleOn, setup.duplicates === 'byId', !!setup.rename.trim()].filter(Boolean).length
  const [more, setMore] = useState(loose > 0)
  const check = (key: 'numbers' | 'missingIsNull' | 'ignoreArrayOrder' | 'ignoreFieldOrder', label: ReactNode, title: string): ReactElement => (
    <label className="check" title={title}>
      <input type="checkbox" checked={setup[key]} onChange={(e) => patch({ [key]: e.target.checked })} /> {label}
    </label>
  )
  const onlyId = splitPaths(setup.keys).every((k) => k === '_id')
  return (
    <>
      <div className="cmp-options">
        <div className="cmp-opt">
          <label className="cmp-label" htmlFor={`${id}k`}>
            Match documents by
          </label>
          <input id={`${id}k`} className="input small mono" list={`${id}f`} value={setup.keys} onChange={(e) => patch({ keys: e.target.value })} placeholder="_id" title="One field or several: email, country" />
          <datalist id={`${id}f`}>
            {fields.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>
        </div>
        <div className="cmp-opt grow">
          <label className="cmp-label" htmlFor={setup.fieldMode === 'all' ? undefined : `${id}p`}>
            Compare fields
          </label>
          <div className="row">
            <Choice label="Compare fields" value={setup.fieldMode} options={MODES} onChange={(fieldMode) => patch({ fieldMode })} />
            {setup.fieldMode !== 'all' && <input id={`${id}p`} className="input small mono grow" value={setup.fieldPaths} onChange={(e) => patch({ fieldPaths: e.target.value })} placeholder="name, address.city" title="In a list of objects, a field counts for every item: items.price" />}
          </div>
        </div>
        <div className="cmp-opt grow">
          <label className="cmp-label" htmlFor={`${id}i`}>
            Ignore fields
          </label>
          <input id={`${id}i`} className="input small mono" value={setup.ignore} onChange={(e) => patch({ ignore: e.target.value })} placeholder="updatedAt, __v" />
        </div>
        <button className="btn small ghost cmp-more-btn" aria-expanded={more} onClick={() => setMore((m) => !m)}>
          <Icon name={more ? 'chevronDown' : 'chevronRight'} size={13} /> More options{!more && loose > 0 ? ` (${loose} set)` : ''}
        </button>
      </div>
      {more && (
        <div className="cmp-options cmp-options-more">
          <fieldset className="cmp-opt cmp-checks">
            <legend className="cmp-label">Count as equal</legend>
            {check('numbers', 'Number types', '1 (Int32), 1 (Int64), 1.0 (Double) and 1.00 (Decimal128) are equal')}
            {check('missingIsNull', 'Missing and null', 'A missing field equals null')}
            {check('ignoreArrayOrder', 'Lists in another order', 'The same items in any order')}
            {check('ignoreFieldOrder', 'Fields in another order', 'The same fields in any order')}
            <span className="row">
              <label className="check" title="Doubles this close to each other are equal; with Number types: any two numbers">
                <input type="checkbox" checked={setup.toleranceOn} onChange={(e) => patch({ toleranceOn: e.target.checked })} /> Decimals within
              </label>
              <input className="input small mono cmp-num" inputMode="decimal" aria-label="Tolerance" value={setup.tolerance} disabled={!setup.toleranceOn} onChange={(e) => patch({ tolerance: e.target.value })} />
            </span>
          </fieldset>
          <div className="cmp-opt grow">
            <label className="cmp-label" htmlFor={`${id}r`}>
              Different names (source = target)
            </label>
            <input id={`${id}r`} className="input small mono" value={setup.rename} onChange={(e) => patch({ rename: e.target.value })} placeholder="email = mail, address.zip = address.postcode" />
          </div>
          <div className="cmp-opt">
            <label className="cmp-label" htmlFor={`${id}d`}>
              Same match values more than once
            </label>
            <select id={`${id}d`} className="select small" value={setup.duplicates} disabled={onlyId} onChange={(e) => patch({ duplicates: e.target.value as CompareSetup['duplicates'] })}>
              <option value="report">List as not paired, never write</option>
              <option value="byId">Pair in the order of _id</option>
            </select>
          </div>
          <div className="cmp-opt">
            <label className="check cmp-label">
              <input type="checkbox" checked={setup.sampleOn} onChange={(e) => patch({ sampleOn: e.target.checked })} /> Only the first
            </label>
            <span className="row">
              <input className="input small cmp-num" type="number" min={1} aria-label="Documents in the sample" value={setup.sample} disabled={!setup.sampleOn} onChange={(e) => patch({ sample: Number(e.target.value) })} />
              <span className="muted cmp-small">source documents</span>
            </span>
          </div>
        </div>
      )}
    </>
  )
}
