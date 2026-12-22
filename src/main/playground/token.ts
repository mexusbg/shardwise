import { parentPort } from 'worker_threads'
import type { Worker } from 'worker_threads'
import type { MongoClientOptions } from 'mongodb'
import { withLogin } from '../auth/login'
import type { LoginHelper, TokenCallback } from '../auth/login'
import type { OidcAnswer } from '../auth/oidc'
import type { TokenAsk, TokenReply } from './protocol'

/** Main process: answers a worker's token request from the connection's own sign-in. */
export function answerToken(worker: Pick<Worker, 'postMessage'>, ask: TokenAsk, token: TokenCallback | undefined): void {
  const reply = (r: Omit<TokenReply, 't' | 'id'>): void => worker.postMessage({ t: 'token', id: ask.id, ...r } satisfies TokenReply)
  if (!token) return reply({ error: 'The connection was closed.' })
  token(ask.req).then(
    (answer) => reply({ answer }),
    (e: Error) => reply({ error: e.message })
  )
}

/** Worker: driver options with the login's function in place; browser sign-ins are asked for from the main process. */
export function workerOptions(options: MongoClientOptions, login: LoginHelper | undefined): MongoClientOptions {
  if (login?.kind !== 'browser') return withLogin(options, login)
  let seq = 0
  const waiting = new Map<number, (r: TokenReply) => void>()
  parentPort?.on('message', (m: { t: string } & Partial<TokenReply>) => {
    if (m.t !== 'token' || m.id === undefined) return
    waiting.get(m.id)?.(m as TokenReply)
    waiting.delete(m.id)
  })
  return withLogin(
    options,
    login,
    (req) =>
      new Promise<OidcAnswer>((resolve, reject) => {
        const id = ++seq
        waiting.set(id, (r) => (r.answer ? resolve(r.answer) : reject(new Error(r.error ?? 'No sign-in token'))))
        parentPort?.postMessage({ t: 'token', id, req } satisfies TokenAsk)
      })
  )
}
