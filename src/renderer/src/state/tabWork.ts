import { create } from 'zustand'
import { withWork } from '@shared/tabWork'
import type { TabWork } from '@shared/tabWork'
import { useStore } from './store'

/** The running syncs, by the tab that started them. */
export const useTabWork = create<{ work: TabWork[] }>(() => ({ work: [] }))

export const noteWork = (w: TabWork): void => useTabWork.setState((s) => ({ work: withWork(s.work, w, useStore.getState().jobs) }))
