import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import type { CompareStructure } from '@shared/compareApi'
import { api } from '../../lib/api'
import { errorText, toast } from '../../state/store'
import { Icon } from '../Icon'
import { compareApi } from './compareClient'
import { count } from './parts'

const copy = (text: string): void => void api.copyText(text).then(() => toast('Copied', 'success'))

/** Indexes and options of both collections. Information only: nothing here is written. */
export function StructurePanel({ jobId }: { jobId: string }): ReactElement {
  const [s, setS] = useState<CompareStructure | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    setS(null)
    compareApi
      .compareStructure(jobId)
      .then((r) => alive && setS(r))
      .catch((e) => alive && setError(errorText(e)))
    return () => {
      alive = false
    }
  }, [jobId])

  if (error) return <div className="notice error cmp-detail-note">{error}</div>
  if (!s)
    return (
      <div className="cmp-placeholder" role="status">
        <span className="cmp-spinner" /> Reading indexes…
      </div>
    )
  const command = (text: string | undefined, where: string, name: string): ReactElement | null =>
    text ? (
      <button className="btn small" title={text} aria-label={`Copy the command that creates ${name} on the ${where}`} onClick={() => copy(text)}>
        <Icon name="copy" size={12} /> For the {where}
      </button>
    ) : null
  return (
    <div className="cmp-structure selectable" tabIndex={0} role="group" aria-label="Indexes and options">
      {s.notes.map((n) => (
        <div key={n} className="notice">
          {n}
        </div>
      ))}
      <h4>Indexes</h4>
      <p className="muted">
        {s.indexes.length ? `${count(s.indexes.length, 'difference')}, ${s.equalIndexes} equal.` : `No differences, ${s.equalIndexes} equal.`} Names are not compared. A sync does not change indexes; copy the command and run it
        in a shell.
      </p>
      {s.indexes.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Index</th>
              <th>Source</th>
              <th>Target</th>
              <th>Copy createIndex command</th>
            </tr>
          </thead>
          <tbody>
            {s.indexes.map((i, n) => (
              <tr key={n}>
                <td className="mono">{i.name}</td>
                <td className="mono">{i.source ?? <span className="muted">missing</span>}</td>
                <td className="mono">{i.target ?? <span className="muted">missing</span>}</td>
                <td>
                  <span className="row">
                    {command(i.createOnTarget, 'target', i.name)}
                    {command(i.createOnSource, 'source', i.name)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h4>Collection options</h4>
      {!s.options.length && <p className="muted">No differences.</p>}
      {s.options.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Option</th>
              <th>Source</th>
              <th>Target</th>
            </tr>
          </thead>
          <tbody>
            {s.options.map((o) => (
              <tr key={o.name}>
                <td className="mono">{o.name}</td>
                <td className="mono">{o.source ?? <span className="muted">not set</span>}</td>
                <td className="mono">{o.target ?? <span className="muted">not set</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
