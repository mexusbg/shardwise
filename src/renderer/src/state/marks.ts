import { create } from 'zustand'
import { markKey } from '@shared/marks'
import type { Mark } from '@shared/marks'
import { api } from '../lib/api'
import { useStore } from './store'

/** Colours and notes of databases and collections, by `markKey`. */
export const useMarks = create<{ marks: Record<string, Mark> }>(() => ({ marks: {} }))

const show = (list: Mark[]): void => useMarks.setState({ marks: Object.fromEntries(list.map((m) => [markKey(m), m])) })

/** Reads them once at the start; they are only an addition, so a failure must not get in the way. */
export const loadMarks = (): Promise<void> => api.marks().then(show, (e) => console.error('Colours and notes were not read:', e))

export const saveMark = async (m: Mark): Promise<void> => show(await api.setMark(m))

export const markRenamed = async (connId: string, db: string, coll: string, name: string): Promise<void> => {
  const configId = useStore.getState().live[connId]?.configId
  if (configId && useMarks.getState().marks[markKey({ configId, db, coll })]) show(await api.renameMark({ configId, db, coll }, name))
}

/** The mark of a database (without `coll`) or collection of an open connection. */
export function useMark(connId: string, db: string, coll?: string): Mark | undefined {
  const configId = useStore((s) => s.live[connId]?.configId)
  return useMarks((s) => (configId && db ? s.marks[markKey({ configId, db, coll })] : undefined))
}
