import type { AiContextTab, AiTarget } from '@shared/aiApi'
import { MAX_CONTEXT_TABS } from '@shared/aiApi'
import { pipelineText } from '@shared/pipeline'
import type { Stage } from '@shared/pipeline'
import type { AnyTab } from '../../state/store'

type Live = Record<string, unknown>
const collOf = (t: AnyTab): string | undefined => ('coll' in t && t.coll) || undefined
const targetOfTab = (t: AnyTab): AiTarget => ({ connId: t.connId, db: t.db || undefined, coll: collOf(t) })

/** Tabs the user can choose: those whose connection is open. */
export const choosableTabs = (tabs: AnyTab[], live: Live): AnyTab[] => tabs.filter((t) => live[t.connId])

/** The chosen tabs that are still there; null = the assistant follows the active tab. */
export function chosenTabs(tabs: AnyTab[], live: Live, chosen: string[] | null): AnyTab[] | null {
  return chosen && choosableTabs(tabs, live).filter((t) => chosen.includes(t.id)).slice(0, MAX_CONTEXT_TABS)
}

/**
 * Where queries run: the active tab, or with a choice the active one of the chosen tabs (else the first). A tab that
 * is not chosen is never used, also when it is the active one.
 */
export function assistantTarget(tabs: AnyTab[], active: string | null | undefined, live: Live, chosen: string[] | null): AiTarget | null {
  const own = chosenTabs(tabs, live, chosen)
  if (own) {
    const t = own.find((x) => x.id === active) ?? own[0]
    return t ? targetOfTab(t) : null
  }
  const tab = tabs.find((t) => t.id === active)
  if (tab && live[tab.connId]) return targetOfTab(tab)
  const first = Object.keys(live)[0]
  return first ? { connId: first } : null
}

/** What a chosen tab tells the assistant. The main process takes the values out where the settings ask for it. */
export function contextOf(t: AnyTab): AiContextTab {
  const base = targetOfTab(t)
  if (t.kind === 'query') return { ...base, kind: 'find', find: { query: t.queryText, projection: t.projectionText, sort: t.sortText, skip: t.skipText, limit: t.limitText } }
  const init = ('init' in t ? t.init : undefined) as { stages?: Stage[]; pipeline?: unknown; sql?: unknown } | null | undefined
  if (t.kind === 'aggregation') {
    const text = Array.isArray(init?.stages) ? pipelineText(init.stages) : typeof init?.pipeline === 'string' ? init.pipeline : ''
    return { ...base, kind: 'aggregate', text }
  }
  if (t.kind === 'sql') return { ...base, kind: 'sql', text: typeof init?.sql === 'string' ? init.sql : '' }
  return { ...base, kind: 'other' }
}

/** Where a proposed query can be opened: `db.collection` of a chosen tab leads there, a plain name to the current database. */
export function queryPlaces(target: AiTarget, tabs: AiContextTab[] | undefined, coll: string | undefined): AiTarget[] {
  const named = (tabs ?? []).filter((t) => coll && t.db && t.coll && `${t.db}.${t.coll}` === coll)
  const places = named.filter((t, i) => named.findIndex((x) => x.connId === t.connId) === i).map(({ connId, db, coll: c }) => ({ connId, db, coll: c }))
  const here = places.find((p) => p.connId === target.connId)
  return here ? [here] : places.length ? places : [{ ...target, coll: coll ?? target.coll }]
}
