// Serves the agent net to a browser tab. Only this computer reaches it, and only with the token: other web pages can neither
// read the answers (no CORS) nor send the header, and a foreign host name is refused. Orca is read only while a tab asks.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { OrcaWorkerApi } from 'orca/worker'
import { agents, dispatchOf, rowsOf, runOf, show, type Host } from './net'
import { setTimeout as delay } from 'node:timers/promises'
import { orca as cli, workerPages } from './work'

const PORT = 47771, KEY = 'net.token'
const HEAD = { 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' }

export async function serve(port: number, token: string, calls: Record<string, (input: any) => unknown>, pageUrl = new URL('net.html', import.meta.url)): Promise<Server> {
  let page: string
  try {
    page = readFileSync(pageUrl, 'utf8')
  } catch (cause) {
    throw new Error('Agent-Netz page is missing from the Board package or cannot be read', { cause })
  }
  const server = createServer(async (req, res) => {
    const end = (code: number, body = '', type = 'application/json') => res.writeHead(code, { ...HEAD, 'content-type': `${type}; charset=utf-8` }).end(body)
    if (!sameHost(server.address(), req.headers.host)) return end(403)
    if (isPage(req)) return end(200, page, 'text/html')
    const call = apiCall(req, calls)
    if (!call) return end(404)
    serveApi(req, token, call, end).catch(() => end(500))
  })
  return new Promise((ok, no) => { server.once('error', no); server.listen(port, '127.0.0.1', () => ok(server)) })
}

function sameHost(address: ReturnType<Server['address']>, host?: string) {
  return address && typeof address !== 'string' && host === `127.0.0.1:${address.port}`
}

function isPage(req: IncomingMessage) {
  return req.method === 'GET' && req.url === '/'
}

function apiCall(req: IncomingMessage, calls: Parameters<typeof serve>[2]) {
  const name = (req.url ?? '').slice(1)
  if (req.method === 'POST' && Object.hasOwn(calls, name)) return calls[name]
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length
    if (size > 4096) return null
    chunks.push(part)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function serveApi(req: IncomingMessage, token: string, call: (input: unknown) => unknown, end: (status: number, body?: string) => void) {
  if (req.headers['x-net'] !== token) return end(403)
  const body = await readBody(req)
  if (body === null) { req.resume(); return end(413) }
  let input: unknown
  try { input = JSON.parse(body) } catch { return end(400) }
  end(200, JSON.stringify(await call(input)))
}

/** Serve the latest snapshot without waiting for a slow host. */
function source(every: number, load: () => Promise<unknown>) {
  let last = 0, busy = false
  const s = { at: 0, error: false, partial: false, touch: () => {
    if (busy || Date.now() - last < (s.error ? Math.min(every, 5_000) : every)) return
    last = Date.now()
    busy = true
    void load().then((partial) => { s.at = Date.now(); s.error = false; s.partial = partial === true },
      () => { s.error = true }).finally(() => { busy = false })
  } }
  return s
}

export function reader(read = cli) {
  const hosts = new Map<string, Host & { live: ReturnType<typeof source>; jobs: ReturnType<typeof source> }>()
  const add = (name: string) => {
    if (hosts.has(name)) return
    const h: Host = { name, worktrees: [], dispatches: [] }, on = ['--environment', name]
    hosts.set(name, Object.assign(h, {
      live: source(2_000, async () => {
        const page = await read<{ worktrees: Host['worktrees']; truncated: boolean }>(['worktree', 'ps', '--limit', '500', ...on])
        h.worktrees = page.worktrees
        return page.truncated
      }),
      jobs: source(30_000, async () => {
        const { workers, partial } = await workerPages<Host['dispatches'][number]>(on, read)
        h.dispatches = workers
        return partial
      })
    }))
  }
  add('local')
  const list = () => [...hosts.values()], coordinators = new Map<string, string | null>(), chats = new Map<string, string>()
  const servers = source(600_000, async () => {
    const result = await read<{ environments: { name: string }[] }>(['environment', 'list'])
    const names = new Set(['local', ...result.environments.map((e) => e.name)])
    coordinators.clear() // a run can change hands
    for (const name of hosts.keys()) if (!names.has(name)) hosts.delete(name)
    for (const name of names) add(name)
  })
  const readCoordinator = async ({ host, runId }: NonNullable<ReturnType<typeof runOf>>) => {
    const key = `${host}|${runId}`
    if (coordinators.has(key)) return
    const x = await read<{ run: { coordinator_handle?: string } }>(['orchestration', 'run-show', '--id', runId, '--full', '--environment', host]).catch(() => null)
    if (x) coordinators.set(key, x.run.coordinator_handle ?? null)
  }
  const runs = source(5_000, async () => {
    const current = list()
    for (const { h, w, a } of rowsOf(current)) {
      if (a.state === 'done') continue
      const run = runOf(h, dispatchOf(h, w, a), current[0])
      if (run) await readCoordinator(run)
    }
  })
  const titles = source(30_000, async () => {
    const bots = new Set(list()[0].worktrees.filter((w) => w.agents?.some((a) => a.state !== 'done')).flatMap((w) => w.bot ?? []))
    for (const bot of bots) for (const c of (await read<{ chats: { id: string; title: string }[] }>(['bot', 'chats', '--bot', bot, '--environment', 'local'])).chats) chats.set(c.id, c.title)
  })
  return { list, state: () => {
    servers.touch()
    for (const h of list()) { h.live.touch(); h.jobs.touch() }
    if (list().some((h) => h.live.at && h.jobs.at)) runs.touch()
    if (hosts.get('local')!.live.at) titles.touch()
    return {
      now: Date.now(), agents: agents(list(), coordinators, Date.now(), chats), discoveryError: servers.error,
      hosts: list().map((h) => ({ name: h.name, at: h.live.at, error: h.live.error, partial: h.live.partial || h.jobs.partial || h.jobs.error }))
    }
  } }
}

let stop: (() => Promise<void>) | undefined
/** On a reload the previous worker may still hold the port for a moment. */
async function start(token: string, calls: Parameters<typeof serve>[2], signal: AbortSignal, left = 20): Promise<Server> {
  signal.throwIfAborted()
  try {
    return await serve(PORT, token, calls)
  } catch (e) {
    if (e.code !== 'EADDRINUSE' || !left) throw e
    await delay(500, undefined, { signal })
    return start(token, calls, signal, left - 1)
  }
}

/** Starts with the first `url()`, later with Orca, so a tab left open finds its way back. */
export async function activateNet(orca: OrcaWorkerApi): Promise<() => Promise<string>> {
  let server: Promise<Server> | undefined
  const lifecycle = new AbortController()
  const { signal } = lifecycle
  stop = async () => {
    lifecycle.abort(new Error('Agent-Netz activation closed'))
    const s = await server?.catch(() => undefined)
    if (s) await new Promise<void>((done) => {
      s.close(() => done())
      s.closeAllConnections()
    })
  }
  const net = reader()
  const open = async (input: { id?: unknown } | null) => {
    const answer = await show(net.list(), input?.id, (method, params) => orca.host.call(method, params), cli)
    if (answer.ok && process.platform === 'darwin') execFile('/usr/bin/open', ['-a', 'Orca'], () => {}) // the net is in the browser
    return answer
  }
  const run = (token: string) => server ??= start(token, { state: net.state, open }, signal).catch((e) => { server = undefined; throw e })
  const saved = await orca.storage.get(KEY)
  let stored: Promise<string> | undefined
  if (typeof saved === 'string') {
    stored = Promise.resolve(saved)
    if (!signal.aborted) run(saved).catch((e) => { if (!signal.aborted) orca.log('net: ' + e.message) })
  }
  return async () => {
    signal.throwIfAborted()
    const token = await (stored ??= (async () => {
      const value = randomBytes(24).toString('hex')
      await orca.storage.set(KEY, value)
      return value
    })().catch((e) => { stored = undefined; throw e }))
    signal.throwIfAborted()
    await run(token)
    signal.throwIfAborted()
    return `http://127.0.0.1:${PORT}/#${token}`
  }
}

export async function stopNet(): Promise<void> {
  await stop?.()
}
