import { createContext, useContext } from 'react'
import type { UuidOrder } from '@shared/uuid'
import { connConfig, useStore } from '../state/store'

/** How this connection's old UUIDs are read (connection settings → Old UUIDs). */
export const uuidOrderOf = (connId: string): UuidOrder => connConfig(connId)?.overrides?.legacyUuid ?? 'stored'

/** Follows a change of the connection settings while the tab is open. */
export const useUuidOrderOf = (connId: string): UuidOrder => useStore((s) => s.connections.find((c) => c.id === s.live[connId]?.configId)?.overrides?.legacyUuid ?? 'stored')

/** For the values shown inside a result view. */
export const UuidOrderContext = createContext<UuidOrder>('stored')
export const useUuidOrder = (): UuidOrder => useContext(UuidOrderContext)
