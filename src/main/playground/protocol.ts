import type { MongoClientOptions } from 'mongodb'
import type { PlaygroundLanguage, PlaygroundLog, PlaygroundResult } from '@shared/api'
import type { ShellSource } from '@shared/shell'
import type { ShellEvalOptions, ShellOpLevel, ShellStartupReport } from '@shared/shellOptions'
import type { StartupScript } from './core'
import type { LoginHelper } from '../auth/login'
import type { OidcAnswer, OidcRequest } from '../auth/oidc'

/** workerData passed to the playground worker. */
export interface WorkerInit {
  uri: string
  options: MongoClientOptions
  /** A login that needs a function in the driver options: the worker builds it. */
  login?: LoginHelper
  db: string
  code: string
  language: PlaygroundLanguage
  /** Name of a read-only connection: the worker's client refuses writes. */
  readOnly?: string
  /** Shell startup scripts to run first (Settings → Shell & Playground → also run in the playground). */
  startup?: StartupScript[]
  startupErrors?: string[]
}

/** Result fields produced by the worker (the runner adds runId and logs). */
export type ExecResult = Omit<PlaygroundResult, 'runId' | 'logs'>

/** Messages from the worker. `data` of 'done' is an encodeIpc()'d ExecResult so BSON values survive. */
export type WorkerMessage = { t: 'log'; log: PlaygroundLog } | { t: 'done'; data: string } | TokenAsk

/** The driver in the worker needs a sign-in token; the main process, which holds the sign-in, answers. */
export type TokenAsk = { t: 'token'; id: number; req: OidcRequest }
export type TokenReply = { t: 'token'; id: number; answer?: OidcAnswer; error?: string }

/** Largest array shown as the result. */
export const RESULT_LIMIT = 1000

/** workerData of a long-lived shell session worker (same bundle as the playground worker). */
export interface SessionInit {
  mode: 'session'
  uri: string
  options: MongoClientOptions
  /** A login that needs a function in the driver options: the worker builds it. */
  login?: LoginHelper
  db: string
  /** Name of a read-only connection: the worker's client refuses writes. */
  readOnly?: string
  /** Scripts run once connected, before 'ready' (errors are reported, the session still starts). */
  startup?: StartupScript[]
}

/** Messages to a session worker. 'confirmed' answers a 'confirm' message. */
export type SessionRequest = { t: 'eval'; id: number; code: string; opts?: ShellEvalOptions } | { t: 'close' } | { t: 'confirmed'; id: number; ok: boolean } | TokenReply

/** What the worker asks the user to approve. */
export interface ConfirmAsk {
  level: ShellOpLevel
  summary: string
  op: string
}

/**
 * Messages from a session worker. `data` of 'done' is an encodeIpc()'d ShellExecResult; 'ready' carries the
 * startup script reports (plain data), 'confirm' asks to approve a write.
 */
export type SessionMessage =
  | { t: 'ready'; startup?: ShellStartupReport[] }
  | { t: 'fatal'; error: string }
  | { t: 'log'; log: PlaygroundLog }
  | { t: 'done'; id: number; data: string }
  | { t: 'confirm'; id: number; ask: ConfirmAsk }
  | TokenAsk

/** Result of one shell evaluation: the current database and whether `it` has more documents. */
export type ShellExecResult = ExecResult & { db: string; more?: boolean; source?: ShellSource }
