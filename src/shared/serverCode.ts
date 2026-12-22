import type { Doc } from './api'

/** An entry of `system.js`. */
export interface StoredFunction {
  name: string
  /** Source text; for a stored value that is no function, its shell text. */
  code: string
  isFunction: boolean
}

export type MapReduceOut = { kind: 'inline' } | { kind: 'replace' | 'merge' | 'reduce'; coll: string; db?: string }

export interface MapReduceRequest {
  map: string
  reduce: string
  finalize?: string
  query?: Doc | null
  sort?: Doc | null
  /** 0 = all documents. */
  limit?: number
  out: MapReduceOut
}

export interface MapReduceResult {
  /** Result documents `{ _id, value }`, at most MAX_RESULT_DOCS; none when written to a collection. */
  docs: Doc[]
  truncated: boolean
  ms: number
}

/** The same as a pipeline, or why it cannot be told from the code. */
export type MapReduceConversion = { pipeline: Doc[]; notes: string[] } | { why: string }

export const MAP_REDUCE_START = {
  map: 'function () {\n  emit(this.field, 1)\n}',
  reduce: 'function (key, values) {\n  return Array.sum(values)\n}'
}
