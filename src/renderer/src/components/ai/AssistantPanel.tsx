import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { create } from 'zustand'
import { parseProposedQuery, fenceInfo, AGGREGATE_FENCE, FIND_FENCE } from '@shared/aiQuery'
import { CHART_FENCE, parseChart } from '@shared/aiChart'
import { MAX_CONTEXT_TABS } from '@shared/aiApi'
import type { AiChatResult, AiContextTab, AiStatus, AiStreamEvent, AiTarget, AiUsage } from '@shared/aiApi'
import type { Doc } from '@shared/api'
import { splitterProps } from '../../lib/splitter'
import { connName, errorText, useStore } from '../../state/store'
import { tabIcon, tabLabel, tabPlace } from '../../state/tabs'
import { Icon } from '../Icon'
import { openSettings } from '../SettingsDialog'
import { aiApi, onAiEvent } from './aiClient'
import { AnswerChart } from './AnswerChart'
import { assistantTarget, choosableTabs, chosenTabs, contextOf, queryPlaces } from './contextTabs'
import { CodeBlock, Markdown } from './Markdown'
import { openFindQuery, openPipeline } from './openQuery'
import './assistant.css'

interface TextPart {
  type: 'text'
  text: string
}

interface ToolPart {
  type: 'tool'
  id: string
  name: string
  input: Doc
  status: 'running' | 'ok' | 'error'
  summary?: string
  preview?: string
}

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  parts: (TextPart | ToolPart)[]
  target: AiTarget | null
  /** The tabs chosen for this question. */
  tabs?: AiContextTab[]
  pending?: boolean
  stopReason?: AiChatResult['stopReason']
  note?: string
  error?: string
}

const emptyUsage = (): AiUsage => ({ requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
const newChatId = (): string => `chat-${crypto.randomUUID()}`
const lsGet = (k: string): string | null => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}
const lsSet = (k: string, v: string): void => {
  try {
    localStorage.setItem(k, v)
  } catch {
    // UI preference only
  }
}

interface AssistantState {
  open: boolean
  width: number
  chatId: string
  messages: ChatMessage[]
  busy: boolean
  draft: string
  /** Ids of the tabs that are the context; null = the active tab. */
  context: string[] | null
  /** This chat / the whole session. */
  chatUsage: AiUsage
  sessionUsage: AiUsage | null
  toggle: () => void
  setOpen: (open: boolean) => void
}

/** Assistant panel visibility and the current conversation (kept while the panel is hidden). */
export const useAssistant = create<AssistantState>((set) => ({
  open: false,
  width: Math.min(720, Math.max(300, Number(lsGet('assistant.width')) || 400)),
  chatId: newChatId(),
  messages: [],
  busy: false,
  draft: '',
  context: null,
  chatUsage: emptyUsage(),
  sessionUsage: null,
  toggle: () => set((s) => ({ open: !s.open })),
  setOpen: (open) => set({ open })
}))

const set = useAssistant.setState
const get = useAssistant.getState

function patchMessage(id: string, p: Partial<ChatMessage> | ((m: ChatMessage) => Partial<ChatMessage>)): void {
  set((s) => ({ messages: s.messages.map((m) => (m.id === id ? { ...m, ...(typeof p === 'function' ? p(m) : p) } : m)) }))
}

const pendingId = (): string | undefined => get().messages.findLast((m) => m.pending)?.id

// Text deltas are batched per animation frame; tool events flush first so parts keep their order.
let textBuffer = ''
let frame = 0
function flushText(): void {
  if (frame) cancelAnimationFrame(frame)
  frame = 0
  const delta = textBuffer
  textBuffer = ''
  const id = pendingId()
  if (!delta || !id) return
  patchMessage(id, (m) => {
    const parts = [...m.parts]
    const last = parts[parts.length - 1]
    if (last?.type === 'text') parts[parts.length - 1] = { ...last, text: last.text + delta }
    else parts.push({ type: 'text', text: delta })
    return { parts }
  })
}

function onStream(e: AiStreamEvent): void {
  if (e.chatId !== get().chatId) return
  if (e.kind === 'text') {
    textBuffer += e.delta
    if (!frame) frame = requestAnimationFrame(flushText)
    return
  }
  flushText()
  const id = pendingId()
  if (e.kind === 'usage') {
    set((s) => ({
      sessionUsage: e.usage,
      chatUsage: {
        requests: s.chatUsage.requests + e.turn.requests,
        input: s.chatUsage.input + e.turn.input,
        output: s.chatUsage.output + e.turn.output,
        cacheRead: s.chatUsage.cacheRead + e.turn.cacheRead,
        cacheWrite: s.chatUsage.cacheWrite + e.turn.cacheWrite
      }
    }))
    return
  }
  if (!id) return
  if (e.kind === 'tool') {
    patchMessage(id, (m) => ({ parts: [...m.parts, { type: 'tool', id: e.id, name: e.name, input: e.input, status: 'running' }] }))
  } else {
    patchMessage(id, (m) => ({
      parts: m.parts.map((p) => (p.type === 'tool' && p.id === e.id ? { ...p, status: e.ok ? 'ok' : 'error', summary: e.summary, preview: e.preview } : p))
    }))
  }
}

onAiEvent('ai:stream', onStream)

/** Where questions are pointed: the active tab, or the tabs the user chose. */
function currentTarget(): AiTarget | null {
  const s = useStore.getState()
  return assistantTarget(s.tabs, s.activeTab, s.live, get().context)
}

let seq = 0
export async function sendToAssistant(text: string): Promise<void> {
  const s = get()
  if (s.busy || !text.trim()) return
  const target = currentTarget()
  const app = useStore.getState()
  const tabs = chosenTabs(app.tabs, app.live, s.context)?.map(contextOf)
  const chatId = s.chatId
  const reply: ChatMessage = { id: `m${++seq}`, role: 'assistant', parts: [], target, tabs, pending: true }
  set({ messages: [...s.messages, { id: `m${++seq}`, role: 'user', parts: [{ type: 'text', text: text.trim() }], target, tabs }, reply], busy: true, draft: '', open: true })
  try {
    const r = await aiApi.aiChatSend({ chatId, target, ...(tabs ? { tabs } : {}), text: text.trim() })
    flushText()
    patchMessage(reply.id, { pending: false, stopReason: r.stopReason, note: r.note ?? (r.stopReason === 'stopped' ? 'Stopped.' : undefined) })
  } catch (e) {
    flushText()
    patchMessage(reply.id, { pending: false, error: errorText(e) })
  } finally {
    if (get().chatId === chatId) set({ busy: false })
  }
}

function newChat(): void {
  const s = get()
  void aiApi.aiChatReset(s.chatId).catch(() => {})
  textBuffer = ''
  set({ chatId: newChatId(), messages: [], busy: false, chatUsage: emptyUsage() })
}

const fmtTokens = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

const TOOL_LABELS: Record<string, string> = {
  list_databases: 'List databases',
  list_collections: 'List collections',
  collection_schema: 'Collection schema',
  find: 'Find',
  aggregate: 'Aggregate',
  count: 'Count',
  explain: 'Explain'
}

function ToolCard({ part }: { part: ToolPart }): ReactElement {
  const [open, setOpen] = useState(false)
  const ns = [part.input.db, part.input.collection].filter((x) => typeof x === 'string' && x).join('.')
  const args = Object.entries(part.input).filter(([k, v]) => k !== 'db' && k !== 'collection' && v !== '' && v !== null && v !== undefined)
  return (
    <div className={`as-tool ${part.status}`}>
      <button className="as-tool-head" onClick={() => setOpen(!open)} title={open ? 'Hide details' : 'Show arguments and result'}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={11} />
        {part.status === 'running' ? <span className="as-spinner" /> : <Icon name={part.status === 'ok' ? 'check' : 'warn'} size={12} className="as-tool-icon" />}
        <b>{TOOL_LABELS[part.name] ?? part.name}</b>
        {ns && <span className="as-tool-ns ellipsis">{ns}</span>}
        <span className="spacer" />
        <span className="as-tool-summary ellipsis" title={part.summary}>
          {part.status === 'running' ? 'running…' : part.summary}
        </span>
      </button>
      {open && (
        <div className="as-tool-body">
          {args.length > 0 && (
            <div className="as-tool-args">
              {args.map(([k, v]) => (
                <div key={k} className="as-tool-arg">
                  <span className="faint">{k}</span>
                  <code className="selectable">{typeof v === 'string' ? v : JSON.stringify(v)}</code>
                </div>
              ))}
            </div>
          )}
          {part.preview !== undefined && <pre className="as-tool-result selectable">{part.preview || '(empty)'}</pre>}
        </div>
      )}
    </div>
  )
}

function QueryFence({ info, code, closed, target, tabs }: { info: string; code: string; closed: boolean; target: AiTarget | null; tabs?: AiContextTab[] }): ReactElement {
  const { lang, coll } = fenceInfo(info)
  let action: ReactNode = null
  let problem: string | null = null
  if (closed && target) {
    try {
      const q = parseProposedQuery(lang, code, coll)
      const places = queryPlaces(target, tabs, q.coll).filter((p) => p.db)
      action = places.map((p) => {
        // The same collection may be open on two connections: each is offered by name.
        const where = places.length > 1 ? ` · ${connName(p.connId)}` : ''
        return q.kind === 'find' ? (
          <button key={p.connId} className="btn small md-code-action" onClick={() => openFindQuery(p.connId, p.db!, { ...q, coll: p.coll })} title="Open in a new query tab and run it">
            <Icon name="play" size={10} /> Open in query tab{where}
          </button>
        ) : (
          <button key={p.connId} className="btn small md-code-action" onClick={() => openPipeline(p.connId, p.db!, { ...q, coll: p.coll })} title="Open in the aggregation editor">
            <Icon name="aggregate" size={12} /> Open in pipeline editor{where}
          </button>
        )
      })
    } catch (e) {
      problem = errorText(e)
    }
  }
  const label = `${lang === FIND_FENCE ? 'find' : 'aggregate'}${coll || target?.coll ? ` · ${coll ?? target?.coll}` : ''}`
  return (
    <>
      <CodeBlock info={label} code={code} actions={action} />
      {problem && <div className="as-fence-problem">Can't open this query: {problem}</div>}
    </>
  )
}

function ChartFence({ code, closed }: { code: string; closed: boolean }): ReactElement {
  if (!closed) return <CodeBlock info="chart" code={code} />
  try {
    return <AnswerChart chart={parseChart(code)} />
  } catch (e) {
    return (
      <>
        <CodeBlock info="chart" code={code} />
        <div className="as-fence-problem">This chart can’t be drawn: {errorText(e)}.</div>
      </>
    )
  }
}

/** "shop.orders, crm.people": the chosen tabs of a question. */
const contextNames = (tabs: AiContextTab[]): string => [...new Set(tabs.map((t) => [t.db, t.coll].filter(Boolean).join('.') || 'a tab'))].join(', ')

// Memoized: typing a draft or streaming into the last answer must not re-render (and re-parse) every earlier message.
const MessageView = memo(function MessageView({ m }: { m: ChatMessage }): ReactElement {
  if (m.role === 'user') {
    return (
      <div className="as-msg user">
        <div className="as-bubble selectable">{(m.parts[0] as TextPart).text}</div>
        {m.tabs && <div className="as-used faint">{m.tabs.length ? `With ${contextNames(m.tabs)}` : 'Without any tab'}</div>}
      </div>
    )
  }
  const renderCode = (info: string, code: string, closed: boolean): ReactNode | undefined => {
    const { lang } = fenceInfo(info)
    if (lang === CHART_FENCE) return <ChartFence code={code} closed={closed} />
    return lang === FIND_FENCE || lang === AGGREGATE_FENCE ? <QueryFence info={info} code={code} closed={closed} target={m.target} tabs={m.tabs} /> : undefined
  }
  const keyError = m.error && /api key/i.test(m.error)
  return (
    <div className="as-msg assistant">
      {m.parts.map((p, i) => (p.type === 'text' ? <Markdown key={i} text={p.text} renderCode={renderCode} /> : <ToolCard key={p.id} part={p} />))}
      {m.pending && m.parts.length === 0 && (
        <div className="as-thinking">
          <span className="as-dots">
            <i />
            <i />
            <i />
          </span>
          Thinking…
        </div>
      )}
      {m.pending && m.parts.length > 0 && m.parts[m.parts.length - 1].type === 'tool' && m.parts.every((p) => p.type !== 'tool' || p.status !== 'running') && (
        <div className="as-thinking">
          <span className="as-dots">
            <i />
            <i />
            <i />
          </span>
        </div>
      )}
      {m.note && <div className={`as-note ${m.stopReason === 'refusal' ? 'warn' : ''}`}>{m.note}</div>}
      {m.error && (
        <div className="notice error as-error selectable">
          {m.error}
          {keyError && (
            <>
              {' '}
              <button className="link" onClick={() => void openSettings('ai')}>
                Open Settings
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
})

const SUGGESTIONS = {
  coll: ['Describe this collection', 'Show the 10 most recent documents', 'Which fields look like good index candidates?', 'Find documents with missing or null fields'],
  conn: ['List the databases and their sizes', 'Which collections are in this database?'],
  none: ['How do I model a one-to-many relationship?', 'Explain the ESR rule for compound indexes']
}

function Empty({ target, status, chosen }: { target: AiTarget | null; status: AiStatus | null; chosen: boolean }): ReactElement {
  return (
    <div className="as-empty">
      <div className="as-empty-icon">
        <Icon name="sparkle" size={22} />
      </div>
      <b>Ask about your data</b>
      <div className="muted">
        {target?.coll
          ? 'Questions go with the active tab’s database and collection. Proposed queries open in a query tab or the aggregation editor.'
          : target
            ? 'Open a collection to give the assistant context, or ask about any database on this connection.'
            : chosen
              ? 'No tab is chosen: the assistant knows nothing about your data. General MongoDB questions work without it.'
              : 'Connect to a server to let the assistant look at your data. General MongoDB questions work without one.'}
      </div>
      {status?.configured !== false && (
        <div className="as-suggestions">
          {SUGGESTIONS[target?.coll ? 'coll' : target ? 'conn' : 'none'].map((s) => (
            <button key={s} className="as-suggestion" onClick={() => void sendToAssistant(s)}>
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Chooses which open tabs go along with the questions. */
export function ContextPicker(): ReactElement {
  const chosen = useAssistant((s) => s.context)
  const tabs = useStore((s) => s.tabs)
  const live = useStore((s) => s.live)
  const connections = useStore((s) => s.connections)
  const list = choosableTabs(tabs, live)
  const on = chosenTabs(tabs, live, chosen)
  const toggle = (id: string): void => {
    const ids = (on ?? []).map((t) => t.id)
    set({ context: ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id] })
  }
  return (
    <fieldset className="as-picker">
      <legend>What the assistant knows about</legend>
      <label>
        <input type="radio" name="as-context" checked={!on} onChange={() => set({ context: null })} /> The active tab: its collection and field names
      </label>
      <label>
        <input type="radio" name="as-context" checked={!!on} onChange={() => set({ context: [] })} /> Only the tabs chosen here, with the queries typed in them
      </label>
      {on && (
        <div className="as-picker-tabs">
          {list.map((t) => {
            const checked = on.includes(t)
            const priv = connections.find((c) => c.id === live[t.connId]?.configId)?.sensitive
            return (
              <label key={t.id} title={tabPlace(t, connName(t.connId))}>
                <input type="checkbox" checked={checked} disabled={!checked && on.length >= MAX_CONTEXT_TABS} onChange={() => toggle(t.id)} />
                <Icon name={tabIcon(t)} size={12} />
                <span className="ellipsis">
                  {tabLabel(t)} <span className="faint">{tabPlace(t, connName(t.connId))}</span>
                </span>
                {priv && <span className="as-private">no values</span>}
              </label>
            )
          })}
          {!list.length && <span className="faint">No tab of an open connection.</span>}
          {on.length >= MAX_CONTEXT_TABS && <span className="faint">At most {MAX_CONTEXT_TABS} tabs.</span>}
        </div>
      )}
      <div className="faint">Values typed in queries are sent only if sample values are allowed in the settings. What was sent before stays in this chat; a new chat starts without it.</div>
    </fieldset>
  )
}

export function AssistantPanel(): ReactElement {
  const { width, messages, busy, draft, chatUsage, sessionUsage, chatId, context } = useAssistant()
  const [picking, setPicking] = useState(false)
  // Re-render when the active tab's target or the connections change: the context follows them.
  // (A string, so edits inside tabs, e.g. typing a query, do not re-render the panel.)
  useStore((s) => {
    const coll = (t: object): string => ('coll' in t && typeof t.coll === 'string' ? t.coll : '')
    return s.tabs.map((t) => [t.id === s.activeTab, t.id, t.connId, t.db, coll(t)].join('\u0000')).join('\u0001')
  })
  const live = useStore((s) => s.live)
  const [status, setStatus] = useState<AiStatus | null>(null)
  const [tools, setTools] = useState<{ allowQueries: boolean; sendSamples: boolean } | null>(null)
  const [dragging, setDragging] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const input = useRef<HTMLTextAreaElement>(null)

  // Re-read the key status and privacy settings whenever the panel opens or Settings may have changed them.
  const refresh = (): void => {
    aiApi.aiStatus().then(setStatus, () => setStatus(null))
    aiApi.aiGetSettings().then((s) => setTools({ allowQueries: s.allowQueries, sendSamples: s.sendSamples }), () => setTools(null))
    if (!get().sessionUsage) aiApi.aiUsage().then((u) => set({ sessionUsage: u }), () => {})
  }
  useEffect(() => {
    refresh()
    input.current?.focus()
    const onFocus = (): void => refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [messages])

  const target = currentTarget()
  const conn = target ? live[target.connId] : undefined
  const app = useStore.getState()
  const shared = chosenTabs(app.tabs, live, context)

  const submit = (): void => {
    stick.current = true
    if (status?.configured === false) refresh()
    void sendToAssistant(get().draft)
  }

  const startDrag = (e: React.MouseEvent): void => {
    e.preventDefault()
    setDragging(true)
    let last = width
    const move = (ev: MouseEvent): void => {
      last = Math.min(Math.max(300, window.innerWidth - ev.clientX), Math.min(900, window.innerWidth - 420))
      set({ width: last })
    }
    const up = (): void => {
      setDragging(false)
      lsSet('assistant.width', String(last))
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <aside className="as" style={{ width }}>
      <div
        className={`as-resizer ${dragging ? 'dragging' : ''}`}
        onMouseDown={startDrag}
        title="Drag to resize"
        {...splitterProps({
          label: 'Width of the assistant',
          value: width,
          min: 300,
          max: Math.max(300, Math.min(900, window.innerWidth - 420)),
          step: 20,
          between: 'columns',
          after: true,
          onChange: (v) => (set({ width: v }), lsSet('assistant.width', String(v)))
        })}
      />
      <div className="as-head">
        <Icon name="sparkle" size={15} className="as-head-icon" />
        <b>Assistant</b>
        <button className="as-context" aria-expanded={picking} onClick={() => setPicking(!picking)} title={`${target ? `${conn?.name ?? ''} › ${target.db ?? ''}${target.coll ? `.${target.coll}` : ''}` : shared ? 'No tab chosen' : 'No connection'}. Click to choose the tabs the assistant knows about.`}>
          {shared && shared.length !== 1 ? (
            shared.length ? `${shared.length} tabs` : 'No tab'
          ) : target ? (
            <>
              <span className="conn-dot" style={{ background: conn?.color ?? 'var(--leaf)' }} />
              <span className="ellipsis">{target.db ? `${target.db}${target.coll ? `.${target.coll}` : ''}` : conn?.name}</span>
            </>
          ) : (
            'No connection'
          )}
          <Icon name={picking ? 'chevronUp' : 'chevronDown'} size={10} />
        </button>
        <span className="spacer" />
        <button className="btn ghost icon small" title="New chat" onClick={newChat} disabled={!messages.length && !busy}>
          <Icon name="plus" size={14} />
        </button>
        <button className="btn ghost icon small" title="Close the assistant" onClick={() => set({ open: false })}>
          <Icon name="close" size={14} />
        </button>
      </div>

      {picking && <ContextPicker />}

      {status?.configured === false && (
        <div className="notice as-banner">
          {status.missingModel
            ? `Choose a model of ${status.label} to use the assistant.`
            : status.provider === 'openai'
              ? `Add the API key of ${status.label} to use the assistant.`
              : 'Set up an AI provider (Claude or an OpenAI-compatible service) to use the assistant.'}{' '}
          <button className="link" onClick={() => void openSettings('ai').then(refresh)}>
            Open Settings
          </button>
        </div>
      )}

      <div
        className="as-scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {messages.length === 0 ? <Empty target={target} status={status} chosen={!!context} /> : messages.map((m) => <MessageView key={m.id} m={m} />)}
      </div>

      <div className="as-compose">
        <textarea
          ref={input}
          className="input as-input"
          rows={3}
          value={draft}
          placeholder={target?.coll ? `Ask about ${target.coll}…` : 'Ask about MongoDB or your data…'}
          onChange={(e) => set({ draft: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <div className="as-compose-bar">
          <span className="faint as-hint">
            {tools ? (
              <>
                <span title={tools.allowQueries ? 'The assistant may run read-only queries (Settings → AI & automation)' : 'Query tools are off (Settings → AI & automation)'}>
                  <Icon name={tools.allowQueries ? 'search' : 'lock'} size={11} /> {tools.allowQueries ? 'read-only queries' : 'no queries'}
                </span>
                <span title={tools.sendSamples ? 'Sample values are sent with the context' : 'Only field names and types are sent with the context'}>
                  · {tools.sendSamples ? 'with sample values' : 'names & types only'}
                </span>
              </>
            ) : (
              <>Enter to send · Shift+Enter for a new line</>
            )}
          </span>
          <span className="spacer" />
          {busy ? (
            <button className="btn small danger" onClick={() => void aiApi.aiChatStop(chatId)} title="Stop the answer">
              <svg width={10} height={10} viewBox="0 0 24 24" aria-hidden>
                <rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" />
              </svg>
              Stop
            </button>
          ) : (
            <button className="btn small primary" onClick={submit} disabled={!draft.trim()} title="Send (Enter)">
              Send
            </button>
          )}
        </div>
      </div>

      <div className="as-foot" title={`Session: ${sessionUsage?.requests ?? 0} requests · cache read ${fmtTokens(sessionUsage?.cacheRead ?? 0)} · cache write ${fmtTokens(sessionUsage?.cacheWrite ?? 0)}`}>
        <span>
          Chat {fmtTokens(chatUsage.input + chatUsage.cacheRead + chatUsage.cacheWrite)} in · {fmtTokens(chatUsage.output)} out
        </span>
        <span className="spacer" />
        <span>
          Session {fmtTokens((sessionUsage?.input ?? 0) + (sessionUsage?.cacheRead ?? 0) + (sessionUsage?.cacheWrite ?? 0))} in · {fmtTokens(sessionUsage?.output ?? 0)} out
        </span>
        <button className="btn ghost icon small" title="AI settings" onClick={() => void openSettings('ai').then(refresh)}>
          <Icon name="settings" size={12} />
        </button>
      </div>
    </aside>
  )
}
