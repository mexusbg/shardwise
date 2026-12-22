import type { Document, Filter } from 'mongodb'
import type { Doc } from '@shared/api'

/** Larger documents are compared before the write only, not again by the write itself. */
export const MAX_GUARDED_BYTES = 2 * 1024 * 1024
/** The server (or a compatible one) does not take the comparison with the whole document. */
const NO_GUARD_CODES = new Set([2, 9, 14, 15, 17, 59, 115, 168, 303, 304, 10334, 17419])
export const refusesGuard = (code: unknown): boolean => NO_GUARD_CODES.has(Number(code))

/** The document, but only while it still is exactly `doc`. Use it with EXACT, whatever the collation of the collection. */
export const unchangedFilter = (id: unknown, doc: Doc): Filter<Document> => ({ _id: id, $expr: { $eq: ['$$ROOT', { $literal: doc }] } }) as Filter<Document>
export const EXACT = { locale: 'simple' } as const
