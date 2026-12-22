import { useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import type { Doc } from '@shared/api'
import { buildCollection, collectionNameProblem, createCollectionShell, createViewShell, emptyCollectionForm, featureProblem, readShell } from '@shared/collectionForm'
import type { CollectionForm, CollectionKind, Compression, Granularity, SizeUnit } from '@shared/collectionForm'
import { api } from '../../lib/api'
import { dbKey, errorText, openAggregationTab, toast, useStore } from '../../state/store'
import { CodeEditor } from '../CodeEditor'
import { Icon } from '../Icon'
import { Modal, openModal } from '../Modal'
import { CommandPreview, FormRow, FormSection, Message } from './parts'

const KINDS: { value: CollectionKind; label: string; text: string }[] = [
  { value: 'normal', label: 'Standard', text: 'For most data.' },
  { value: 'capped', label: 'Capped', text: 'Fixed size. The oldest documents make room for new ones.' },
  { value: 'timeseries', label: 'Time series', text: 'Measurements over time, stored together to save space.' },
  { value: 'clustered', label: 'Clustered', text: 'Documents are stored in the order of _id, without a separate _id index.' }
]

const useNames = (connId: string, db: string): Set<string> => {
  const list = useStore((s) => s.collections[dbKey(connId, db)])
  return useMemo(() => new Set((list ?? []).map((c) => c.name)), [list])
}

const COLLATION_HINT = "For example { locale: 'en', strength: 2 } to ignore upper and lower case."

function CreateCollectionBody({ connId, db, newDatabase, close }: { connId: string; db: string; newDatabase?: boolean; close: (name: string | null) => void }): ReactElement {
  const version = useStore((s) => s.live[connId]?.serverVersion)
  const existing = useNames(connId, db)
  const [f, setForm] = useState<CollectionForm>(emptyCollectionForm)
  const [more, setMore] = useState(false)
  const [tried, setTried] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const patch = (p: Partial<CollectionForm>): void => {
    setForm((x) => ({ ...x, ...p }))
    setError(null)
  }
  const built = useMemo(() => buildCollection(f, { version, existing }), [f, version, existing])
  const name = f.name.trim()
  // An untouched name is not an error yet.
  const errors = tried || name ? built.errors : built.errors.filter((e) => e !== 'Name is required')
  const kindProblem = (k: CollectionKind): string | null => (k === 'timeseries' || k === 'clustered' ? featureProblem(k, version) : null)
  const imagesProblem = featureProblem('prePostImages', version)
  const ts = f.kind === 'timeseries'

  const create = async (): Promise<void> => {
    setTried(true)
    if (built.errors.length || busy) return
    setBusy(true)
    setError(null)
    try {
      await api.createCollection(connId, db, name, built.options)
      close(name)
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={newDatabase ? `Add database ${db}` : `Add collection to ${db}`}
      icon="plus"
      width={620}
      kind="create-collection"
      dirty={!!(name || f.validator || f.collation)}
      onClose={() => close(null)}
      footer={
        <>
          <div className="spacer" />
          <button className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || errors.length > 0} onClick={() => void create()}>
            {busy ? 'Creating…' : 'Create'}
          </button>
        </>
      }
    >
      <div
        className="obj-form"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.target instanceof HTMLInputElement && e.target.type !== 'checkbox' && e.target.type !== 'radio') void create()
        }}
      >
        <FormRow label={newDatabase ? 'First collection' : 'Name'} hint={newDatabase ? 'MongoDB creates a database together with its first collection.' : undefined}>
          <input className="input mono" autoFocus spellCheck={false} value={f.name} onChange={(e) => patch({ name: e.target.value })} />
        </FormRow>
        <fieldset className="obj-kinds">
          <legend>Kind</legend>
          {KINDS.map((k) => {
            const problem = kindProblem(k.value)
            return (
              <label key={k.value} className={problem ? 'off' : ''}>
                <input type="radio" name="kind" checked={f.kind === k.value} disabled={!!problem} onChange={() => patch({ kind: k.value })} />
                <span>
                  <b>{k.label}</b> <span className="muted">{problem ?? k.text}</span>
                </span>
              </label>
            )
          })}
        </fieldset>

        {f.kind === 'capped' && (
          <FormSection title="Limits">
            <FormRow label="Size">
              <input className="input obj-num" inputMode="decimal" value={f.size} onChange={(e) => patch({ size: e.target.value })} />
              <select className="select" aria-label="Unit" value={f.sizeUnit} onChange={(e) => patch({ sizeUnit: e.target.value as SizeUnit })}>
                {['KB', 'MB', 'GB'].map((u) => (
                  <option key={u}>{u}</option>
                ))}
              </select>
            </FormRow>
            <FormRow label="Most documents">
              <input className="input obj-num" inputMode="numeric" placeholder="no limit" value={f.maxDocs} onChange={(e) => patch({ maxDocs: e.target.value })} />
            </FormRow>
          </FormSection>
        )}

        {ts && (
          <FormSection title="Time series">
            <FormRow label="Time field" hint="Every document needs a date in this field.">
              <input className="input mono" spellCheck={false} value={f.timeField} onChange={(e) => patch({ timeField: e.target.value })} />
            </FormRow>
            <FormRow label="Meta field" hint="Optional. What a series is about, for example the sensor. It should rarely change.">
              <input className="input mono" spellCheck={false} value={f.metaField} onChange={(e) => patch({ metaField: e.target.value })} />
            </FormRow>
            <FormRow label="Time between values">
              <select className="select" value={f.granularity} onChange={(e) => patch({ granularity: e.target.value as Granularity })}>
                <option value="seconds">Seconds</option>
                <option value="minutes">Minutes</option>
                <option value="hours">Hours</option>
                <option value="custom" disabled={!!featureProblem('customBuckets', version)}>
                  Own bucket length
                </option>
              </select>
              {f.granularity === 'custom' && (
                <>
                  <input className="input obj-num" inputMode="numeric" aria-label="Bucket length in seconds" value={f.bucketSeconds} onChange={(e) => patch({ bucketSeconds: e.target.value })} />
                  <span>seconds per bucket</span>
                </>
              )}
            </FormRow>
          </FormSection>
        )}

        {(ts || f.kind === 'clustered') && (
          <FormRow label="Delete after" hint={ts ? 'Counted from the time field. Empty keeps everything.' : 'Works when _id is a date. Empty keeps everything.'}>
            <input className="input obj-num" inputMode="numeric" placeholder="never" value={f.expireAfter} onChange={(e) => patch({ expireAfter: e.target.value })} />
            <span>seconds</span>
          </FormRow>
        )}

        <button className="btn ghost small obj-more" aria-expanded={more} onClick={() => setMore(!more)}>
          <Icon name={more ? 'chevronDown' : 'chevronRight'} size={12} /> More options
        </button>
        {more && (
          <FormSection title="More options">
            <FormRow label="Collation" top hint={COLLATION_HINT}>
              <CodeEditor label="Collation" value={f.collation} placeholder="none" minHeight={28} onChange={(v) => patch({ collation: v })} />
            </FormRow>
            <FormRow label="Compression">
              <select className="select" value={f.compression} onChange={(e) => patch({ compression: e.target.value as Compression })}>
                <option value="">Server default</option>
                <option value="snappy">snappy (fast)</option>
                <option value="zlib">zlib (smaller)</option>
                <option value="zstd" disabled={!!featureProblem('zstd', version)}>
                  zstd (smallest)
                </option>
                <option value="none">None</option>
              </select>
            </FormRow>
            {ts ? (
              <div className="faint">Time-series collections take no validator and keep no images of changed documents.</div>
            ) : (
              <>
                <FormRow label="Validator" top hint="A query every document must match, or { $jsonSchema: … }.">
                  <CodeEditor label="Validator" value={f.validator} placeholder="none" minHeight={60} maxHeight={200} onChange={(v) => patch({ validator: v })} />
                </FormRow>
                <FormRow label="When not valid">
                  <select className="select" value={f.validationAction} onChange={(e) => patch({ validationAction: e.target.value as 'error' | 'warn' })}>
                    <option value="error">Refuse the write</option>
                    <option value="warn">Write it and log a warning</option>
                  </select>
                  <select className="select" aria-label="Which documents are checked" value={f.validationLevel} onChange={(e) => patch({ validationLevel: e.target.value as 'strict' | 'moderate' })}>
                    <option value="strict">Check every write</option>
                    <option value="moderate">Skip updates of documents that were not valid before</option>
                  </select>
                </FormRow>
                <FormRow label="Change streams" hint={imagesProblem ?? 'Takes extra space for every change.'}>
                  <label className="obj-check">
                    <input type="checkbox" disabled={!!imagesProblem} checked={f.prePostImages} onChange={(e) => patch({ prePostImages: e.target.checked })} /> Keep documents as they were before and after a change
                  </label>
                </FormRow>
              </>
            )}
          </FormSection>
        )}

        <CommandPreview text={createCollectionShell(name || 'name', built.options)} />
        {(errors.length > 0 || error) && (
          <div className="obj-messages">
            {error && <Message kind="error">Not created: {error}</Message>}
            {errors.map((e) => (
              <Message key={e} kind="error">
                {e}
              </Message>
            ))}
          </div>
        )}
      </div>
    </Modal>
  )
}

/** Creates a collection with the options the server supports; resolves with its name, or null when cancelled. */
export function openCreateCollectionDialog(o: { connId: string; db: string; newDatabase?: boolean }): Promise<string | null> {
  return openModal<string | null>((close) => <CreateCollectionBody {...o} close={close} />)
}

function CreateViewBody({ connId, db, source, close }: { connId: string; db: string; source: string; close: (name: string | null) => void }): ReactElement {
  const existing = useNames(connId, db)
  const [name, setName] = useState(`${source}_view`)
  const [pipeline, setPipeline] = useState('[\n  { $match: {} }\n]')
  const [collation, setCollation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const built = useMemo(() => {
    const errors: string[] = []
    const bad = collectionNameProblem(name, existing)
    if (bad) errors.push(bad)
    const stages = (readShell(pipeline, 'Pipeline', 'array', errors) as Doc[] | undefined) ?? []
    const writes = stages.find((s) => s && typeof s === 'object' && ('$out' in s || '$merge' in s))
    if (writes) errors.push('A view cannot use $out or $merge')
    const coll = readShell(collation, 'Collation', 'document', errors) as Doc | undefined
    if (coll && typeof coll.locale !== 'string') errors.push('Collation needs a locale, for example { locale: "en" }')
    return { stages, collation: coll, errors }
  }, [name, existing, pipeline, collation])

  const create = async (): Promise<void> => {
    if (built.errors.length || busy) return
    setBusy(true)
    setError(null)
    try {
      await api.createView(connId, db, name.trim(), source, built.stages, built.collation)
      close(name.trim())
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={`Create view on ${source}`}
      icon="view"
      width={620}
      kind="create-view"
      onClose={() => close(null)}
      footer={
        <>
          <button
            className="btn"
            disabled={built.errors.some((e) => e.startsWith('Pipeline'))}
            onClick={() => {
              openAggregationTab(connId, db, source, { pipeline })
              toast('Build the pipeline, then choose Create view there')
              close(null)
            }}
          >
            <Icon name="aggregate" size={13} /> Build in Pipeline Editor
          </button>
          <div className="spacer" />
          <button className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || built.errors.length > 0} onClick={() => void create()}>
            {busy ? 'Creating…' : 'Create view'}
          </button>
        </>
      }
    >
      <div className="obj-form">
        <div className="muted">A view shows the result of a pipeline on {source}. It holds no data of its own and cannot be written to.</div>
        <FormRow label="Name">
          <input className="input mono" autoFocus spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void create()} />
        </FormRow>
        <FormRow label="Pipeline" top>
          <CodeEditor label="Pipeline" value={pipeline} minHeight={120} maxHeight={260} onChange={setPipeline} onSubmit={() => void create()} />
        </FormRow>
        <FormRow label="Collation" top hint={COLLATION_HINT}>
          <CodeEditor label="Collation" value={collation} placeholder="none" minHeight={28} onChange={setCollation} />
        </FormRow>
        <CommandPreview text={createViewShell(name.trim() || 'name', source, built.stages, built.collation)} />
        {(built.errors.length > 0 || error) && (
          <div className="obj-messages">
            {error && <Message kind="error">Not created: {error}</Message>}
            {built.errors.map((e) => (
              <Message key={e} kind="error">
                {e}
              </Message>
            ))}
          </div>
        )}
      </div>
    </Modal>
  )
}

/** Creates a view on a collection or another view; resolves with its name, or null when cancelled. */
export function openCreateViewDialog(o: { connId: string; db: string; source: string }): Promise<string | null> {
  return openModal<string | null>((close) => <CreateViewBody {...o} close={close} />)
}
