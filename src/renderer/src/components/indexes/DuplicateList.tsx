import type { ReactElement } from 'react'
import type { DuplicateReport } from '@shared/indexEdit'
import { shellText } from '@shared/bsonValue'
import { Message } from '../objects/parts'

/** Values that several documents share, found before a unique index is built. */
export function DuplicateList({ report }: { report: DuplicateReport }): ReactElement {
  if (!report.checked)
    return (
      <Message kind="warn">
        <b>Duplicates were not looked for.</b> {report.reason}. If there are any, the server refuses the index.
      </Message>
    )
  return (
    <div className="ixd">
      <Message kind="error">
        <b>
          {report.more ? 'More than ' : ''}
          {report.groups.length} {report.groups.length === 1 ? 'value is' : 'values are'} used by several documents.
        </b>{' '}
        A unique index needs them changed or removed first.
      </Message>
      <div className="ixd-scroll" tabIndex={0} role="region" aria-label="Duplicate values">
        <table>
          <thead>
            <tr>
              {report.fields.map((f) => (
                <th key={f} className="mono">
                  {f}
                </th>
              ))}
              <th className="num">Documents</th>
              <th>Two of them (_id)</th>
            </tr>
          </thead>
          <tbody>
            {report.groups.map((g, i) => (
              <tr key={i} className="mono selectable">
                {g.values.map((v, j) => (
                  <td key={j}>{v === null ? <span className="faint">null or missing</span> : shellText(v)}</td>
                ))}
                <td className="num">{g.count.toLocaleString()}</td>
                <td>{g.ids.map((id) => shellText(id)).join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
