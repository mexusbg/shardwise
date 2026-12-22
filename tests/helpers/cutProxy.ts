import { connect, createServer } from 'net'
import type { Socket } from 'net'

/** A TCP proxy in front of a test server, for connections that break. */
export interface CutProxy {
  /** The server's address through the proxy. */
  uri: string
  /** Drops every connection; `stayDown`: new ones are dropped too, until `up()`. */
  cut(stayDown?: boolean): void
  up(): void
  /** Runs `act` once, when this many more bytes have come from the server. */
  afterBytes(n: number, act: () => void): void
  /** Swallows the server's next reply to a message containing `text` and drops the connection: the server has done the work. */
  loseReplyTo(text: string): Promise<void>
  close(): Promise<void>
}

export async function cutProxy(uri: string, options = ''): Promise<CutProxy> {
  const port = Number(/:(\d+)/.exec(uri.replace('mongodb://', ''))![1])
  const pairs = new Set<[Socket, Socket]>()
  let down = false
  let left = Infinity
  let act: (() => void) | null = null
  let losing: { text: string; done: () => void } | null = null
  const drop = (p: [Socket, Socket]): void => {
    pairs.delete(p)
    for (const s of p) s.destroy()
  }
  const server = createServer((client) => {
    if (down) return void client.destroy()
    const upstream = connect(port, '127.0.0.1')
    const pair: [Socket, Socket] = [client, upstream]
    pairs.add(pair)
    let lose: (() => void) | null = null
    for (const s of pair) {
      s.on('error', () => drop(pair))
      s.on('close', () => drop(pair))
    }
    client.on('data', (d) => {
      if (losing && d.includes(losing.text)) {
        lose = losing.done
        losing = null
      }
      upstream.write(d)
    })
    upstream.on('data', (d) => {
      if (lose) {
        drop(pair)
        lose()
        return
      }
      client.write(d)
      left -= d.length
      if (left <= 0 && act) {
        const run = act
        act = null
        left = Infinity
        run()
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const at = (server.address() as { port: number }).port
  return {
    uri: `mongodb://127.0.0.1:${at}/?directConnection=true${options}`,
    cut: (stayDown = false) => {
      down = stayDown
      for (const p of [...pairs]) drop(p)
    },
    up: () => void (down = false),
    afterBytes: (n, run) => {
      left = n
      act = run
    },
    loseReplyTo: (text) => new Promise((done) => (losing = { text, done })),
    close: async () => {
      down = true
      for (const p of [...pairs]) drop(p)
      await new Promise((r) => server.close(r))
    }
  }
}
