import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import type { Doc, IndexDetail, IndexInfo } from '@shared/api'
import { editFormOf, keysText, pairsName, planIndexEdit, currentIndex, wantedFromForm } from '@shared/indexEdit'
import type { DuplicateReport, WantedIndex } from '@shared/indexEdit'
import {
  COLLATION_LOCALES,
  COLLATION_STRENGTHS,
  KEY_KINDS,
  TEXT_LANGUAGES,
  buildIndex,
  createIndexShell,
  emptyIndexForm
} from '@shared/indexForm'
import type { IndexForm, KeyKind, KeyRow } from '@shared/indexForm'
import { getPath } from '@shared/docPaths'
import { hideValues } from '@shared/sensitive'
import { api } from '../../lib/api'
import { errorText, toast, useStore } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { Icon } from '../Icon'
import { confirmDialog, Modal, openModal } from '../Modal'
import { FormRow, Message, TargetFacts } from '../objects/parts'
import { DuplicateList } from './DuplicateList'
import { FieldInput } from './FieldInput'
import { SensitiveCover, useDialogScope, useSensitive, useShownError } from '../sensitive/Sensitive'
import './indexes.css'

export interface CreateIndexOptions {
  connId: string
  db: string
  coll: string
  /** Current indexes (for validation); loaded when omitted. */
  existing?: IndexInfo[]
  /** Change this index instead of creating one. */
  edit?: IndexDetail
  /** Pre-filled keys, e.g. from an index suggestion. */
  keys?: KeyRow[]
  docCount?: number | null
  /** Called when the build starts / finishes (also after the dialog was sent to the background). */
  onStart?: () => void
  onDone?: (name: string | null) => void
}

const LARGE = 100_000

function duration(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return ''
  if (sec === 0) return 'as soon as the date passes'
  const units: [number, string][] = [
    [86400 * 365, 'year'],
    [86400 * 30, 'month'],
    [86400 * 7, 'week'],
    [86400, 'day'],
    [3600, 'hour'],
    [60, 'minute'],
    [1, 'second']
  ]
  const parts: string[] = []
  let rest = sec
  for (const [s, n] of units) {
    const q = Math.floor(rest / s)
    if (q) {
      parts.push(`${q} ${n}${q === 1 ? '' : 's'}`)
      rest -= q * s
    }
    if (parts.length === 2) break
  }
  return `after ${parts.join(' ')}`
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }): ReactElement {
  return (
    <div className="ixf-section">
      <div className="ixf-section-head">
        <span>{title}</span>
        {hint && <span className="faint">{hint}</span>}
      </div>
      {children}
    </div>
  )
}

function CreateIndexBody({ o, close }: { o: CreateIndexOptions; close: (name: string | null) => void }): ReactElement {
  const { connId, db, coll } = o
  const [start] = useState(() => (o.edit ? editFormOf(o.edit as unknown as Doc) : null))
  const [form, setForm] = useState<IndexForm>(() => {
    if (!start) return emptyIndexForm(o.keys?.length ? o.keys : undefined)
    // A name made from the keys follows them; the field shows it as the default.
    const own = currentIndex(o.edit as unknown as Doc)
    return own.name === pairsName(own.keys) ? { ...start.form, name: '' } : start.form
  })
  const live = useStore((s) => s.live[connId])
  const [listed, setExisting] = useState<IndexInfo[]>(o.existing ?? [])
  const existing = useMemo(() => listed.filter((x) => x.name !== o.edit?.name), [listed, o.edit])
  const [fields, setFields] = useState<string[]>([])
  const [docCount, setDocCount] = useState<number | null>(o.docCount ?? null)
  const [suggestOpen, setSuggestOpen] = useState(false)
  const [running, setRunning] = useState(false)
  const [checking, setChecking] = useState(false)
  const [runError, setRunError] = useState<ReactNode>(null)
  const [duplicates, setDuplicates] = useState<DuplicateReport | null>(null)
  const scope = useDialogScope()
  const shownError = useShownError(o.connId, scope)
  /** The condition of the index on the server can hold values of documents; one typed here stays readable. */
  const storedFilter = !!start?.form.partialFilter
  const { hidden } = useSensitive(storedFilter ? connId : [], scope)
  const [ttlSample, setTtlSample] = useState<string | null>(null)
  const background = useRef(false)

  // What the last attempt said is about the form as it was then.
  useEffect(() => {
    setDuplicates(null)
    setRunError(null)
  }, [form])

  const patch = (p: Partial<IndexForm>): void => setForm((f) => ({ ...f, ...p }))
  const setRow = (i: number, p: Partial<KeyRow>): void => setForm((f) => ({ ...f, keys: f.keys.map((r, j) => (j === i ? { ...r, ...p } : r)) }))
  const moveRow = (i: number, d: -1 | 1): void =>
    setForm((f) => {
      const keys = [...f.keys]
      const j = i + d
      if (j < 0 || j >= keys.length) return f
      ;[keys[i], keys[j]] = [keys[j], keys[i]]
      return { ...f, keys }
    })
  const onOpenChange = useCallback((v: boolean) => setSuggestOpen(v), [])

  useEffect(() => {
    let alive = true
    api
      .sampleFields(connId, db, coll, 200)
      .then((f) => alive && setFields(f))
      .catch(() => {})
    if (!o.existing)
      api
        .listIndexes(connId, db, coll)
        .then((l) => alive && setExisting(l))
        .catch(() => {})
    if (o.docCount == null)
      api
        .estimatedCount(connId, db, coll)
        .then((n) => alive && setDocCount(n))
        .catch(() => {})
    return () => {
      alive = false
    }
  }, [connId, db, coll, o.existing, o.docCount])

  const built = useMemo(() => buildIndex(form, existing), [form, existing])
  const wanted = useMemo((): WantedIndex => {
    const w = start ? wantedFromForm(start, built.pairs, built.options) : { name: String(built.options.name ?? ''), keys: built.pairs, options: Object.fromEntries(Object.entries(built.options).filter(([k]) => k !== 'name')) }
    return { ...w, name: w.name || pairsName(w.keys) }
  }, [start, built])
  const plan = useMemo(
    () => (o.edit ? planIndexEdit(currentIndex(o.edit as unknown as Doc), wanted, { version: live?.serverVersion ?? '', sharded: live?.topology === 'Sharded cluster' }) : null),
    [o.edit, wanted, live]
  )
  const command = useMemo(() => createIndexShell(coll, Object.fromEntries(wanted.keys), { ...(form.name.trim() || start ? { name: wanted.name } : {}), ...wanted.options }), [coll, wanted, form.name, start])
  const shownCommand = useMemo(() => {
    const { partialFilterExpression: filter, ...rest } = wanted.options
    if (!hidden || !filter) return command
    return createIndexShell(coll, Object.fromEntries(wanted.keys), { name: wanted.name, ...rest, partialFilterExpression: hideValues(filter) })
  }, [command, hidden, coll, wanted])
  const hasText = form.keys.some((k) => k.kind === 'text')
  const wildcardAll = form.keys.some((k) => k.kind === 'wildcard' && (!k.field.trim() || k.field.trim() === '$**'))
  const ttlPossible = form.keys.length === 1 && (form.keys[0].kind === '1' || form.keys[0].kind === '-1')
  const ttlField = ttlPossible ? form.keys[0].field.trim() : ''

  // Look at a stored value of the TTL field: TTL only deletes documents whose field is a date.
  useEffect(() => {
    setTtlSample(null)
    if (!form.ttlEnabled || !ttlField) return
    let alive = true
    const t = setTimeout(() => {
      api
        .find(connId, db, coll, { filter: { [ttlField]: { $exists: true } }, projection: { [ttlField]: 1 }, skip: 0, limit: 1 })
        .then((r) => {
          if (!alive || !r.docs.length) return
          const v = getPath(r.docs[0], ttlField)
          const isDate = (x: unknown): boolean => x instanceof Date
          if (isDate(v) || (Array.isArray(v) && v.some(isDate))) return
          const kind = v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v === 'object' ? ((v as { _bsontype?: string })._bsontype ?? 'an object') : `a ${typeof v}`
          setTtlSample(`A sampled document stores ${ttlField} as ${kind}, not a date: TTL would never delete it.`)
        })
        .catch(() => {})
    }, 300)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [form.ttlEnabled, ttlField, connId, db, coll])

  const begin = (): void => {
    setRunning(true)
    setRunError(null)
    setDuplicates(null)
  }

  const create = async (skipCheck: boolean): Promise<void> => {
    begin()
    let created: string | null = null
    let started = false
    try {
      if (wanted.options.unique && !skipCheck) {
        setChecking(true)
        const report = await api.indexDuplicates(connId, db, coll, wanted.keys, wanted.options)
        setChecking(false)
        // Not checked: the server looks itself while it builds, and nothing is lost when it refuses.
        if (report.checked && report.groups.length) {
          if (background.current) toast(`Index ${wanted.name} not created: some values of ${report.fields.join(', ')} are not unique`, 'error')
          else setDuplicates(report)
          return
        }
      }
      started = true
      o.onStart?.()
      created = await api.indexCreate(connId, db, coll, wanted)
      toast(`Index ${created} created on ${coll}`, 'success')
      if (!background.current) close(created)
    } catch (e) {
      if (background.current) toast(`Could not create the index on ${coll}: ${errorText(e)}`, 'error')
      else setRunError(errorText(e))
    } finally {
      setChecking(false)
      setRunning(false)
      if (started) o.onDone?.(created)
    }
  }

  const askDropFirst = (reason: string): Promise<boolean> =>
    confirmDialog({
      title: 'Drop the index first?',
      danger: true,
      confirmLabel: 'Drop and rebuild',
      message: (
        <>
          <div>
            The server cannot hold the old and the new index at the same time. <b className="mono">{o.edit!.name}</b> is dropped, then <b className="mono">{wanted.name}</b> is built.
          </div>
          <TargetFacts connId={connId} db={db} coll={coll}>
            <dt>Documents</dt>
            <dd>{docCount == null || docCount < 0 ? 'unknown' : `about ${docCount.toLocaleString()}`}</dd>
            <dt>Reason</dt>
            <dd>{reason}</dd>
          </TargetFacts>
          <div>
            Until the new index is ready, queries that need it scan the whole collection{o.edit!.unique ? ', and duplicate values can be written' : ''}. The definition of the old index is saved. If the new one
            fails, the old one is created again.
          </div>
        </>
      )
    })

  const change = async (agreed: { dropFirst?: boolean; skipDuplicateCheck?: boolean }): Promise<void> => {
    const old = o.edit!
    if (!plan || plan.method === 'none') return close(null)
    let dropFirst = agreed.dropFirst ?? false
    if (plan.method === 'dropThenCreate' && !dropFirst) {
      if (!(await askDropFirst(plan.reason ?? ''))) return
      dropFirst = true
    }
    begin()
    o.onStart?.()
    let name: string | null = null
    try {
      const r = await api.indexEdit(connId, db, coll, { name: old.name, to: wanted, dropFirst, skipDuplicateCheck: agreed.skipDuplicateCheck })
      if (r.status === 'done') {
        name = r.name
        toast(r.warning ?? `Index ${name} changed`, r.warning ? 'error' : 'success')
        if (!background.current) close(name)
        return
      }
      const failed =
        r.status === 'duplicates'
          ? r.report.checked
            ? `some values of ${r.report.fields.join(', ')} are not unique. Nothing was changed.`
            : `${r.report.reason}. Nothing was changed.`
          : r.status === 'needsDropFirst'
            ? `${r.reason} Nothing was changed.`
            : r.status === 'restored'
              ? `${r.error}. The old index was created again.`
              : `${r.error}. The old index could not be created again either: ${r.restoreError}. Its definition is saved in the Indexes tab.`
      if (background.current) toast(`Index ${old.name}: ${failed}`, 'error')
      else if (r.status === 'duplicates') setDuplicates(r.report)
      else if (r.status === 'needsDropFirst') {
        setRunning(false)
        if (await askDropFirst(r.reason)) await change({ ...agreed, dropFirst: true })
      } else setRunError(failed)
    } catch (e) {
      if (background.current) toast(`Could not change ${old.name}: ${errorText(e)}`, 'error')
      else setRunError(errorText(e))
    } finally {
      setRunning(false)
      o.onDone?.(name)
    }
  }

  const submit = (skipCheck = false): void => {
    if (built.errors.length || running) return
    void (o.edit ? change({ skipDuplicateCheck: skipCheck }) : create(skipCheck))
  }

  const toBackground = (): void => {
    background.current = true
    close(null)
  }

  const large = docCount != null && docCount >= LARGE
  const placeholderName = pairsName(start?.fixedKeys ?? built.pairs) || 'generated from the keys'
  const verb = o.edit ? 'Change' : 'Create'

  return (
    <Modal
      title={
        <>
          {o.edit ? (
            <>
              Change index <span className="mono">{o.edit.name}</span> of{' '}
            </>
          ) : (
            'Create index on '
          )}
          <span className="mono">
            {db}.{coll}
          </span>
        </>
      }
      icon="key"
      width={780}
      escape={!suggestOpen}
      onClose={running ? toBackground : () => close(null)}
      footer={
        running ? (
          <>
            <span className="ixf-building">
              <span className="ixf-spinner" /> {checking ? 'Looking for duplicates…' : 'Building index… you can keep working; progress shows in the index list.'}
            </span>
            <span className="spacer" />
            <button className="btn" onClick={toBackground}>
              Continue in background
            </button>
          </>
        ) : (
          <>
            <span className="ixf-foot-note faint">
              {built.errors.length ? `${built.errors.length} problem${built.errors.length === 1 ? '' : 's'} to fix` : plan?.method === 'none' ? 'Nothing changed yet' : `Ctrl+Enter to ${verb.toLowerCase()}`}
            </span>
            <span className="spacer" />
            <button className="btn" onClick={() => close(null)}>
              Cancel
            </button>
            {duplicates && (
              <button className="btn" onClick={() => submit(true)}>
                {verb} anyway
              </button>
            )}
            <button className="btn primary" disabled={built.errors.length > 0 || plan?.method === 'none'} onClick={() => submit()}>
              <Icon name="key" size={13} /> {duplicates ? 'Check again' : `${verb} index`}
            </button>
          </>
        )
      }
    >
      <div
        className={`ixf ${running ? 'busy' : ''}`}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault()
            submit()
          }
        }}
      >
        <Section title="Keys" hint="Order matters: equality fields first, then sort, then range">
          {start?.fixedKeys && (
            <Message kind="info">
              This dialog has no fields for the values of these keys, so they stay as they are: <span className="mono">{keysText(start.fixedKeys)}</span>
            </Message>
          )}
          <div className="ixf-keys" hidden={!!start?.fixedKeys}>
            {form.keys.map((r, i) => (
              <div key={i} className="ixf-key">
                <span className="ixf-key-n faint">{i + 1}</span>
                <FieldInput
                  value={r.field}
                  fields={fields}
                  onChange={(v) => setRow(i, { field: v })}
                  onOpenChange={onOpenChange}
                  label={`Field ${i + 1}`}
                  autoFocus={i === 0 && !r.field}
                  placeholder={r.kind === 'wildcard' ? 'path (empty = whole document)' : 'field.path'}
                />
                <select className="select ixf-kind" aria-label={`Kind of key ${i + 1}`} value={r.kind} onChange={(e) => setRow(i, { kind: e.target.value as KeyKind })}>
                  {KEY_KINDS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                </select>
                <div className="ixf-key-actions">
                  <button className="btn ghost icon small" title="Move up" aria-label={`Move up (key ${i + 1})`} disabled={i === 0} onClick={() => moveRow(i, -1)}>
                    <Icon name="chevronDown" size={13} style={{ transform: 'rotate(180deg)' }} />
                  </button>
                  <button className="btn ghost icon small" title="Move down" aria-label={`Move down (key ${i + 1})`} disabled={i === form.keys.length - 1} onClick={() => moveRow(i, 1)}>
                    <Icon name="chevronDown" size={13} />
                  </button>
                  <button
                    className="btn ghost icon small ixf-remove"
                    title="Remove key" aria-label={`Remove key (key ${i + 1})`}
                    disabled={form.keys.length === 1}
                    onClick={() => setForm((f) => ({ ...f, keys: f.keys.filter((_, j) => j !== i) }))}
                  >
                    <Icon name="close" size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
          <button className="btn small ixf-add" hidden={!!start?.fixedKeys} onClick={() => setForm((f) => ({ ...f, keys: [...f.keys, { field: '', kind: '1' }] }))}>
            <Icon name="plus" size={12} /> Add key
          </button>
        </Section>

        <Section title="Options">
          <FormRow label="Name">
            <input className="input mono" value={form.name} placeholder={placeholderName} spellCheck={false} onChange={(e) => patch({ name: e.target.value })} />
          </FormRow>
          <FormRow label="Behaviour">
            <div className="ixf-checks">
              <label className="check" title="Reject documents that duplicate the indexed value(s)">
                <input type="checkbox" checked={form.unique} onChange={(e) => patch({ unique: e.target.checked })} /> Unique
              </label>
              <label className="check" title="Only index documents that contain the indexed field">
                <input type="checkbox" checked={form.sparse} onChange={(e) => patch({ sparse: e.target.checked })} /> Sparse
              </label>
              <label className="check" title="Maintained but ignored by the query planner: test the impact of dropping an index without losing it">
                <input type="checkbox" checked={form.hidden} onChange={(e) => patch({ hidden: e.target.checked })} /> Hidden
              </label>
            </div>
          </FormRow>
          <FormRow label="TTL">
            <div className="ixf-ttl">
              <label className="check" title={ttlPossible ? 'Delete documents automatically once the date in the field is older than this' : 'TTL needs a single ascending or descending date field'}>
                <input type="checkbox" checked={form.ttlEnabled} disabled={!ttlPossible && !form.ttlEnabled} onChange={(e) => patch({ ttlEnabled: e.target.checked })} /> Expire documents
              </label>
              <input
                className="input mono ixf-ttl-input"
                type="number"
                min={0}
                value={form.ttl}
                disabled={!form.ttlEnabled}
                onChange={(e) => patch({ ttl: e.target.value })}
              />
              <span className="muted">seconds</span>
              {form.ttlEnabled && <span className="faint">{duration(Number(form.ttl))}</span>}
              {!ttlPossible && !form.ttlEnabled && <span className="faint">single date field only</span>}
            </div>
          </FormRow>
          <FormRow label="Partial filter" top>
            <SensitiveCover connId={storedFilter ? connId : []} scope={scope}>
              <CodeEditor
                label="Partial filter"
                value={form.partialFilter}
                onChange={(v) => patch({ partialFilter: v })}
                fields={fields}
                placeholder="{ status: 'active' }  — only index matching documents"
                minHeight={30}
                maxHeight={120}
                invalid={built.errors.some((e) => e.startsWith('Partial filter:'))}
              />
            </SensitiveCover>
          </FormRow>
          <FormRow label="Collation">
            <div className="ixf-collation">
              <select className="select" aria-label="Collation language" value={form.collationLocale} onChange={(e) => patch({ collationLocale: e.target.value })}>
                <option value="">None (collection default)</option>
                {form.collationLocale && !COLLATION_LOCALES.some((l) => l.value === form.collationLocale) && <option value={form.collationLocale}>{form.collationLocale}</option>}
                {COLLATION_LOCALES.map((l) => (
                  <option key={l.value} value={l.value}>
                    {l.label}
                  </option>
                ))}
              </select>
              <select
                className="select grow"
                aria-label="Collation strength"
                value={form.collationStrength}
                disabled={!form.collationLocale || form.collationLocale === 'simple'}
                onChange={(e) => patch({ collationStrength: Number(e.target.value) })}
                title="Strength: how many levels of difference the comparison considers"
              >
                {COLLATION_STRENGTHS.map((s) => (
                  <option key={s.value} value={s.value}>
                    Strength {s.label}
                  </option>
                ))}
              </select>
            </div>
          </FormRow>
        </Section>

        {hasText && (
          <Section title="Text index" hint="One text index per collection; it can cover several fields">
            <FormRow label="Default language">
              <select className="select" value={form.defaultLanguage} onChange={(e) => patch({ defaultLanguage: e.target.value })}>
                <option value="">english (default)</option>
                {form.defaultLanguage && !TEXT_LANGUAGES.includes(form.defaultLanguage) && <option value={form.defaultLanguage}>{form.defaultLanguage}</option>}
                {TEXT_LANGUAGES.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </FormRow>
            <FormRow label="Weights" top>
              <CodeEditor
                label="Weights"
                value={form.weights}
                onChange={(v) => patch({ weights: v })}
                fields={form.keys.filter((k) => k.kind === 'text').map((k) => k.field)}
                placeholder="{ title: 10, body: 1 }  — relative importance, default 1"
                minHeight={30}
                maxHeight={100}
                invalid={built.errors.some((e) => e.startsWith('Weights'))}
              />
            </FormRow>
          </Section>
        )}

        {wildcardAll && (
          <Section title="Wildcard projection" hint="Include or exclude paths covered by $**">
            <CodeEditor
              label="Wildcard projection"
              value={form.wildcardProjection}
              onChange={(v) => patch({ wildcardProjection: v })}
              fields={fields}
              placeholder="{ 'attributes': 1 }  or  { 'secret': 0 }"
              minHeight={30}
              maxHeight={100}
              invalid={built.errors.some((e) => e.startsWith('Wildcard projection'))}
            />
          </Section>
        )}

        <Section title="Command">
          <div className="ixf-preview">
            <code className="mono selectable">{shownCommand}</code>
            <button
              className="btn ghost icon small"
              title="Copy command" aria-label="Copy command"
              onClick={() => api.copyText(command, wanted.options.partialFilterExpression ? undefined : 'app').then(() => toast('Command copied', 'success'))}
            >
              <Icon name="copy" size={13} />
            </button>
          </div>
        </Section>

        {plan && plan.method !== 'none' && !built.errors.length && (
          <Section title="What happens">
            <ul className="ixf-changes">
              {plan.changes.map((c) => (
                <li key={c} className="mono selectable">
                  {hidden && c.startsWith('Partial filter:') ? 'Partial filter: changed' : c}
                </li>
              ))}
            </ul>
            <div className="muted">
              {plan.method === 'inPlace'
                ? 'The server changes this in place. Nothing is rebuilt.'
                : plan.method === 'createThenDrop'
                  ? 'The new index is built first. The old one is dropped when it is ready.'
                  : `The old index is dropped first, then the new one is built. ${plan.reason ?? ''}`}
              {o.edit!.name !== wanted.name && ' Queries with a hint need the new name.'}
            </div>
          </Section>
        )}

        {duplicates && (
          <SensitiveCover connId={o.connId} scope={scope}>
            <DuplicateList report={duplicates} />
          </SensitiveCover>
        )}

        {(built.errors.length > 0 || built.warnings.length > 0 || ttlSample || runError) && (
          <div className="ixf-messages">
            {runError && (
              <Message kind="error">
                <b>{o.edit ? 'The index was not changed:' : 'The server refused the index:'}</b> {typeof runError === 'string' ? shownError(runError) : runError}
              </Message>
            )}
            {built.errors.map((e) => (
              <Message key={e} kind="error">
                {hidden ? shownError(e) : e}
              </Message>
            ))}
            {[...built.warnings, ...(ttlSample ? [ttlSample] : [])].map((w) => (
              <Message key={w} kind="warn">
                {w}
              </Message>
            ))}
          </div>
        )}

        <div className={`ixf-load ${large ? 'large' : ''}`} hidden={plan?.method === 'inPlace' || plan?.method === 'none'}>
          <Icon name="gauge" size={14} />
          <span>
            {large ? (
              <>
                <b>Large collection ({docCount!.toLocaleString()} documents).</b> Building scans every document and adds CPU, I/O and memory load; writes
                continue during the build but slow down. On a busy production server, prefer a quiet period.
              </>
            ) : (
              <>
                Building reads every document{docCount != null && docCount >= 0 ? ` (${docCount.toLocaleString()} here)` : ''} and adds load to the server while it
                runs.
              </>
            )}
          </span>
        </div>
      </div>
    </Modal>
  )
}

/** Create-index dialog, or with `edit` the same dialog for an existing index. Resolves with the index name, or null when cancelled or sent to the background. */
export function openCreateIndexDialog(o: CreateIndexOptions): Promise<string | null> {
  return openModal<string | null>((close) => <CreateIndexBody o={o} close={close} />)
}

/** Key rows from a key document (e.g. an advisor suggestion). */
export const keyRowsFromDoc = (key: Doc): KeyRow[] =>
  Object.entries(key).map(([field, v]) =>
    field === '$**' || field.endsWith('.$**')
      ? { field: field.replace(/\.?\$\*\*$/, ''), kind: 'wildcard' as KeyKind }
      : { field, kind: (Number(v) === -1 ? '-1' : Number(v) === 1 ? '1' : String(v)) as KeyKind }
  )
