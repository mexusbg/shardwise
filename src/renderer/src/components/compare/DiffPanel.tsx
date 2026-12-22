import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { CompareDetails, CompareDoc, CompareEntry, CompareSide, CompareSummary, DocNode, FieldDiff, SyncDirection } from '@shared/compareApi'
import { errorText, isConnReadOnly, READ_ONLY_HINT, toast } from '../../state/store'
import { editDocumentAt } from '../editing/dialogs'
import { Icon } from '../Icon'
import { compareApi } from './compareClient'
import { Choice, confirmWrite, count, fmt, keyText, Ns, Value } from './parts'

type Mark = FieldDiff['kind'] | 'inner'

interface Line {
  depth: number
  path: string
  label?: string
  text?: string
  node?: DocNode
  skipped?: number
}

function linesOf(root: DocNode): Line[] {
  const out: Line[] = []
  const walk = (n: DocNode, depth: number): void => {
    if (!n.open) return void out.push({ depth, path: n.path, label: n.name, node: n })
    const close = n.open === '[' ? ']' : '}'
    if (!n.children?.length && !n.skipped) return void out.push({ depth, path: n.path, label: n.name, text: n.open + close })
    out.push({ depth, path: n.path, label: n.name, text: n.open })
    for (const c of n.children ?? []) walk(c, depth + 1)
    if (n.skipped) out.push({ depth: depth + 1, path: '', skipped: n.skipped })
    out.push({ depth, path: n.path, text: close })
  }
  walk(root, 0)
  return out
}

function marker(diffs: FieldDiff[]): (path: string) => Mark | undefined {
  const exact = new Map(diffs.map((d) => [d.path, d.kind]))
  const inner = new Set<string>()
  for (const d of diffs) {
    const segs = d.path.split('.')
    for (let i = 1; i < segs.length; i++) inner.add(segs.slice(0, i).join('.'))
  }
  return (path) => {
    if (!path) return undefined
    const m = exact.get(path)
    if (m) return m
    const segs = path.split('.')
    for (let i = segs.length - 1; i > 0; i--) {
      const up = exact.get(segs.slice(0, i).join('.'))
      if (up && up !== 'order') return up
    }
    return inner.has(path) ? 'inner' : undefined
  }
}

const KIND: Record<FieldDiff['kind'], { label: string; sign: string }> = {
  added: { label: 'only in target', sign: '+' },
  removed: { label: 'only in source', sign: '−' },
  changed: { label: 'changed', sign: '~' },
  order: { label: 'fields in another order', sign: '⇅' },
  bytes: { label: 'reads the same, stored differently', sign: '≈' }
}

const EMPTY: FieldDiff[] = []

function DocPane(p: { doc: CompareDoc | null; diffs: FieldDiff[]; which: 'source' | 'target'; side: CompareSide; onEdit?: () => void }): ReactElement {
  const lines = useMemo(() => (p.doc ? linesOf(p.doc.root) : []), [p.doc])
  const markOf = useMemo(() => marker(p.diffs), [p.diffs])
  const readOnly = isConnReadOnly(p.side.connId)
  const why = readOnly ? `This connection is read-only. ${READ_ONLY_HINT}` : p.doc && !p.doc.editable ? 'This document has values the editor would change (for example duplicate field names or text that is not UTF-8)' : undefined
  return (
    <section className="cmp-pane" aria-label={p.which === 'source' ? 'Source document' : 'Target document'}>
      <div className="cmp-pane-head">
        <b>{p.which === 'source' ? 'Source' : 'Target'}</b>
        <Ns side={p.side} />
        <span className="spacer" />
        {p.doc && p.onEdit && (
          <button className="btn ghost small" disabled={!!why} title={why ?? 'Edit this document'} onClick={p.onEdit}>
            <Icon name="edit" size={12} /> Edit
          </button>
        )}
      </div>
      <div className="cmp-code selectable" tabIndex={0} role="group" aria-label={`${p.which === 'source' ? 'Source' : 'Target'} document text`}>
        {!p.doc && <div className="cmp-pane-missing">Not on this side</div>}
        {lines.map((l, i) => {
          const m = markOf(l.path)
          return (
            <div key={i} className={`cmp-line ${m ? `mk-${m}` : ''}`} title={m && m !== 'inner' ? `${l.path}: ${KIND[m].label}` : undefined}>
              <span className="cmp-gutter">{m === 'inner' ? '·' : m ? KIND[m].sign : ''}</span>
              <span style={{ paddingLeft: l.depth * 16 }}>
                {l.label !== undefined && (
                  <>
                    <span className="cmp-key">{l.label}</span>
                    <span className="muted">: </span>
                  </>
                )}
                {l.text}
                {l.node?.value && <Value v={l.node.value} max={2000} />}
                {l.skipped !== undefined && <span className="muted">… {count(l.skipped, 'equal field')} not shown</span>}
              </span>
            </div>
          )
        })}
      </div>
    </section>
  )
}

const unique = (paths: string[][]): string[][] => [...new Map(paths.map((p) => [JSON.stringify(p), p])).values()]

interface Props {
  summary: CompareSummary
  entry: CompareEntry
  /** The entry after an edit or a refresh. */
  onEntry: (e: CompareEntry) => void
}

/** One pair of documents: side by side with the differences marked, or the list of changes to take over. */
export function DiffPanel({ summary, entry, onEntry }: Props): ReactElement {
  const { jobId, request } = summary
  const { category, index } = entry
  const [mode, setMode] = useState<'side' | 'list'>('side')
  const [d, setD] = useState<CompareDetails | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ticked, setTicked] = useState<ReadonlySet<number>>(new Set())
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await compareApi.compareDetails(jobId, category, index)
      if (!alive.current) return
      setD(next)
      setTicked(new Set())
      setError(null)
    } catch (e) {
      if (alive.current) setError(errorText(e))
    }
  }, [jobId, category, index])

  useEffect(() => {
    alive.current = true
    void load()
    return () => {
      alive.current = false
    }
  }, [load])

  const again = async (): Promise<void> => {
    try {
      onEntry(await compareApi.compareRefresh(jobId, category, index))
    } catch (e) {
      toast(errorText(e), 'error')
    }
    await load()
  }

  const edit = async (which: 'source' | 'target'): Promise<void> => {
    const doc = d?.[which]
    if (doc && (await editDocumentAt(request[which], doc.id.v))) await again()
  }

  const diffs = d?.diffs ?? EMPTY
  const take = async (direction: SyncDirection): Promise<void> => {
    if (!d?.source || !d.target) return
    const into = request[direction === 'sourceToTarget' ? 'target' : 'source']
    const paths = unique([...ticked].flatMap((i) => (diffs[i].take ? [diffs[i].take!] : [])))
    const ok = await confirmWrite({
      title: 'Take over fields',
      confirmLabel: 'Write',
      danger: false,
      message: (
        <>
          <div>
            Write {count(paths.length, 'field')} of 1 document to <Ns side={into} />, with the values of the {direction === 'sourceToTarget' ? 'source' : 'target'}:
          </div>
          <div className="mono cmp-paths">{paths.map((p) => p.join('.')).join(', ')}</div>
          <div className="mono cmp-small">{keyText(entry.key)}</div>
        </>
      )
    })
    if (!ok) return
    setBusy(true)
    try {
      onEntry(await compareApi.compareApply({ jobId, category, index, direction, paths, seen: { source: d.source.hash, target: d.target.hash } }))
      toast('Document updated', 'success')
    } catch (e) {
      toast(errorText(e), 'error')
    } finally {
      setBusy(false)
    }
    await load()
  }

  const takeButton = (direction: SyncDirection, label: string): ReactElement => {
    const ro = isConnReadOnly(request[direction === 'sourceToTarget' ? 'target' : 'source'].connId)
    const why = summary.sameCollection ? 'Source and target are the same collection' : ro ? `That connection is read-only. ${READ_ONLY_HINT}` : !ticked.size ? 'Tick the fields first' : undefined
    return (
      <button className="btn small" disabled={busy || !!why} title={why} onClick={() => void take(direction)}>
        {label}
      </button>
    )
  }

  const kinds = (['changed', 'removed', 'added', 'order', 'bytes'] as const).map((k) => ({ k, n: diffs.filter((x) => x.kind === k).length })).filter((x) => x.n)
  const takeable = diffs.flatMap((x, i) => (x.take ? [i] : []))

  return (
    <div className="cmp-detail">
      <div className="cmp-detail-head">
        <span className="mono ellipsis selectable cmp-detail-key" title={keyText(entry.key)}>
          {keyText(entry.key)}
        </span>
        <span className="cmp-detail-stats">
          {kinds.map(({ k, n }) => (
            <span key={k} className={`cmp-kind ${k}`}>
              {KIND[k].sign} {fmt(n)} {KIND[k].label}
            </span>
          ))}
        </span>
        <span className="spacer" />
        {category === 'different' && (
          <Choice
            label="Show"
            value={mode}
            options={[
              { id: 'side', label: 'Side by side' },
              { id: 'list', label: 'Changes' }
            ]}
            onChange={setMode}
          />
        )}
        <button className="btn ghost icon small" title="Read both documents again" aria-label="Read both documents again" onClick={() => void again()}>
          <Icon name="refresh" size={13} />
        </button>
      </div>

      {error && <div className="notice error cmp-detail-note">{error}</div>}
      {entry.settled && <div className="notice cmp-detail-note">Synced or edited since the comparison.</div>}
      {!entry.settled && d?.changed && <div className="notice cmp-detail-note">Changed since the comparison. A sync skips this document until you read it again or compare again.</div>}
      {entry.outsideFilter && <div className="notice cmp-detail-note">The other side has this document, but its filter leaves it out. A sync does not touch it.</div>}
      {entry.idOnly && <div className="notice cmp-detail-note">Only _id differs. A sync cannot change an _id; add _id to the ignored fields to hide these.</div>}
      {entry.unpaired && (
        <div className="notice cmp-detail-note">
          {entry.unpaired.reason === 'duplicates'
            ? `${count(entry.unpaired.source, 'document')} in the source and ${fmt(entry.unpaired.target)} in the target have these match values and could not be told apart. A sync never writes to them. Match by more fields, or choose "Pair in the order of _id" under More options.`
            : entry.unpaired.reason === 'list'
              ? 'A match field holds a list, so this document has no single match value. A sync never writes to it.'
              : 'This document is damaged and cannot be compared. A sync never writes to it.'}
        </div>
      )}

      {!d && !error && (
        <div className="cmp-placeholder" role="status">
          <span className="cmp-spinner" /> Loading documents…
        </div>
      )}

      {d?.group && (
        <div className="cmp-groups">
          {(['source', 'target'] as const).map((w) => (
            <div key={w} className="cmp-group">
              {d.group![w].map((doc, i) => (
                <DocPane key={i} doc={doc} diffs={EMPTY} which={w} side={request[w]} />
              ))}
            </div>
          ))}
        </div>
      )}

      {d && !d.group && (category !== 'different' || mode === 'side') && (
        <div className={`cmp-panes ${d.source && d.target ? 'two' : 'one'}`}>
          {(d.source || category === 'different') && <DocPane doc={d.source} diffs={diffs} which="source" side={request.source} onEdit={() => void edit('source')} />}
          {(d.target || category === 'different') && <DocPane doc={d.target} diffs={diffs} which="target" side={request.target} onEdit={() => void edit('target')} />}
          {!d.source && !d.target && category !== 'different' && <div className="cmp-placeholder">No longer on either side</div>}
        </div>
      )}

      {d && category === 'different' && mode === 'list' && (
        <>
          <div className="cmp-take">
            <label className="check">
              <input
                type="checkbox"
                checked={takeable.length > 0 && ticked.size === takeable.length}
                disabled={!takeable.length}
                onChange={(e) => setTicked(new Set(e.target.checked ? takeable : []))}
              />
              All
            </label>
            <span className="muted cmp-small">{fmt(ticked.size)} ticked</span>
            <span className="spacer" />
            {takeButton('sourceToTarget', 'Write to target')}
            {takeButton('targetToSource', 'Write to source')}
          </div>
          <div className="cmp-changes selectable" tabIndex={0} role="group" aria-label="Changes">
            <table>
              <thead>
                <tr>
                  <th>
                    <span className="cmp-sr">Take over</span>
                  </th>
                  <th>Field</th>
                  <th>Source</th>
                  <th>Target</th>
                </tr>
              </thead>
              <tbody>
                {diffs.map((x, i) => (
                  <tr key={i}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Take over ${x.path}`}
                        title={x.take ? (x.take.join('.') === x.path ? undefined : `Takes ${x.take.join('.')} as a whole`) : 'Cannot be taken on its own; sync the whole document'}
                        disabled={!x.take}
                        checked={ticked.has(i)}
                        onChange={(e) => {
                          const next = new Set(ticked)
                          if (e.target.checked) next.add(i)
                          else next.delete(i)
                          setTicked(next)
                        }}
                      />
                    </td>
                    <td className="mono cmp-ch-path">
                      <span className={`cmp-kind ${x.kind}`} title={KIND[x.kind].label}>
                        {KIND[x.kind].sign}
                        <span className="cmp-sr">{KIND[x.kind].label}</span>
                      </span>
                      {x.path}
                    </td>
                    <td className="mono">{x.source ? <Value v={x.source} /> : <span className="muted">missing</span>}</td>
                    <td className="mono">{x.target ? <Value v={x.target} /> : <span className="muted">missing</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!diffs.length && <div className="cmp-list-empty muted">No differences any more</div>}
            {d.more > 0 && <div className="muted cmp-more">… and {fmt(d.more)} more differences</div>}
          </div>
        </>
      )}
    </div>
  )
}

