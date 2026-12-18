/**
 * @local/dsh-fleet — bring DSH instances that share an account into one roster.
 *
 * One instance, or the standalone `fleet-hub.mjs`, serves as the relay (it must
 * be reachable by every instance). Each DSH instance holds one Server-Sent
 * Events connection to the relay, so non-relay machines need no inbound port.
 * A relayed message is executed through the ordinary Session Controller prompt
 * path, so the target agent keeps its own workspace, tools, and context.
 *
 * This module imports node builtins only, so it runs from any directory once the
 * DSH profile links it: no dependency on a particular DSH installation layout.
 *
 * Configuration comes from the plugin row, then `$DSH_HOME/fleet.json` (or
 * `./fleet.json`), then defaults. That file is what the portable installer
 * writes, so a copied kit needs no YAML editing.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateSshKey, installAuthorizedKey, provisionWindows } from './provision.js'

export const name = 'fleet'
export const inject = ['tools']

const HUB_PATHS = {
  events: '/fleet/events',
  send: '/fleet/send',
  roster: '/fleet/roster',
  health: '/fleet/health',
}

// Native Fleet sessions wait synchronously for one remote turn. The old
// 5-minute client wait and 4-minute peer poll cut off long tool runs (a full
// 72h SIM takes ~7 minutes). Keep the peer's own timeout below the client's
// request timeout so the peer can return a useful error first.
const PROMPT_WAIT_BUSY_SECONDS = 300
const PROMPT_WAIT_REPLY_SECONDS = 1800
const PROMPT_WAIT_REQUEST_TIMEOUT_MS = 2400000

/** `$DSH_HOME` when the launcher set it, else the standard `~/.dsh`. */
function fleetHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** The shared per-machine settings file written by install.ps1. */
function readFleetFile() {
  for (const file of [join(fleetHome(), 'fleet.json'), join(process.cwd(), 'fleet.json')]) {
    try {
      // Tolerate a UTF-8 BOM: Windows PowerShell's Set-Content -Encoding UTF8
      // writes one, and JSON.parse rejects it.
      const value = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {
      /* absent or unreadable: fall through to defaults */
    }
  }
  return {}
}

/** Resolve relay URLs, token, name, and limits; the per-machine file wins. */
function resolveConfig(raw) {
  const value = raw ?? {}
  const file = readFleetFile()
  const text = (given, fallback) => {
    if (typeof given === 'string' && given.trim()) return given.trim()
    return typeof fallback === 'string' ? fallback.trim() : ''
  }
  // A list lets one config work on both public and tailnet-only machines: the
  // client tries each in order and keeps the first that answers.
  const urls = []
  const addUrl = (candidate) => {
    if (typeof candidate !== 'string' || !candidate.trim()) return
    const url = candidate.trim().replace(/\/+$/, '')
    if (url && !urls.includes(url)) urls.push(url)
  }
  if (Array.isArray(file.hubUrls)) file.hubUrls.forEach(addUrl)
  addUrl(file.hubUrl)
  if (Array.isArray(value.hubUrls)) value.hubUrls.forEach(addUrl)
  addUrl(value.hubUrl)
  const token = text(file.token, value.token)
  const label = text(file.name, value.name)
  const serve = typeof file.serve === 'boolean' ? file.serve : value.serve === true
  const timeout = Number(file.replyTimeoutMs ?? value.replyTimeoutMs)
  return {
    urls,
    hubUrl: urls[0] ?? '',
    token,
    name: label,
    serve,
    replyTimeoutMs: Number.isSafeInteger(timeout) && timeout >= 1000 ? timeout : 20000,
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** Write one SSE data frame; ignore writes after the peer went away. */
function writeFrame(res, frame) {
  if (res.writableEnded || res.destroyed) return
  try {
    res.write(`data: ${JSON.stringify(frame)}\n\n`)
  } catch {
    /* the close handler removes the subscriber */
  }
}

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('request body is not JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

const ASSET_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
}
/** Relay bodies are capped at 1 MiB, so a remote image has to stay well below that after base64. */
const ASSET_MAX_BYTES = 512 * 1024
const MD_IMAGE = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g
const DIRECT_IMAGE = /^(https?:|data:|blob:|dsh-app:)/i

function isInsideRoot(root, candidate) {
  const a = process.platform === 'win32' ? root.toLowerCase() : root
  const b = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep)
}

/** HMAC over host/session/path so only URLs minted by the local plugin can pull a remote image. */
function assetSignature(state, hostId, sessionId, filePath) {
  return createHmac('sha256', String(state.cfg.token || 'dsh-fleet-asset'))
    .update(`${hostId}\0${sessionId}\0${filePath}`)
    .digest('base64url')
}

function assetUrl(state, hostId, remoteSession, filePath) {
  const origin = String(state.self.origin || '').replace(/\/+$/, '')
  if (!origin) return null
  const query = new URLSearchParams({
    host: hostId,
    session: remoteSession,
    path: filePath,
    sig: assetSignature(state, hostId, remoteSession, filePath),
  })
  return `${origin}/fleet/ui/asset?${query}`
}

/**
 * Rewrite remote image paths in a reply to signed URLs served by this instance.
 * Code fences and inline code are left untouched.
 */
function rewriteImageMarkdown(text, state, hostId, remoteSession) {
  const rewrite = (chunk) => chunk.replace(MD_IMAGE, (match, alt, destination) => {
    if (DIRECT_IMAGE.test(destination)) return match
    const filePath = destination.replace(/#.*$/, '')
    if (!filePath) return match
    const url = assetUrl(state, hostId, remoteSession, filePath)
    return url === null ? match : `![${alt}](${url})`
  })
  return String(text)
    .split('```')
    .map((chunk, index) => {
      if (index % 2 === 1) return chunk
      return chunk
        .split(/(`[^`]*`)/)
        .map((part, partIndex) => (partIndex % 2 === 1 ? part : rewrite(part)))
        .join('')
    })
    .join('```')
}

function headerToken(req) {
  const direct = req.headers['x-fleet-token']
  if (typeof direct === 'string' && direct) return direct
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7)
  return ''
}

function tokensMatch(given, expected) {
  if (!expected || !given || given.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

/** Register the relay routes on this instance's web server. */
function registerHub(ctx, cfg, state) {
  const web = ctx.get('webServer')
  if (!web) {
    ctx.logger?.warn?.('fleet: serve is enabled but this profile has no webServer; relay routes are not registered')
    return
  }

  const authorize = (req, res) => {
    if (tokensMatch(headerToken(req), cfg.token)) return true
    sendJson(res, 401, { ok: false, error: 'fleet token rejected' })
    return false
  }

  const roster = () => [...state.subs.values()].map((sub) => sub.info).sort((a, b) => a.name.localeCompare(b.name))
  const broadcastRoster = () => {
    const frame = { type: 'roster', value: roster() }
    for (const sub of state.subs.values()) writeFrame(sub.res, frame)
  }

  const register = (path, handler) => {
    ctx.effect(() => web.register({ kind: 'exact', path, handler }))
  }

  register(HUB_PATHS.health, (req, res) => {
    sendJson(res, 200, { ok: true, service: 'dsh-fleet', instances: state.subs.size })
  })

  register(HUB_PATHS.roster, (req, res) => {
    if (!authorize(req, res)) return
    sendJson(res, 200, { ok: true, instances: roster() })
  })

  register(HUB_PATHS.events, (req, res) => {
    const url = new URL(req.url ?? HUB_PATHS.events, 'http://fleet.local')
    const queryToken = url.searchParams.get('token') ?? ''
    if (!tokensMatch(headerToken(req) || queryToken, cfg.token)) {
      sendJson(res, 401, { ok: false, error: 'fleet token rejected' })
      return
    }
    const id = url.searchParams.get('instance') ?? ''
    if (!id) {
      sendJson(res, 400, { ok: false, error: 'instance is required' })
      return
    }
    const info = {
      id,
      name: url.searchParams.get('name') || id.slice(0, 8),
      platform: url.searchParams.get('platform') || 'unknown',
      hostname: url.searchParams.get('hostname') || '',
      deviceId: url.searchParams.get('device') || '',
      accountId: url.searchParams.get('account') || '',
      origin: url.searchParams.get('origin') || '',
      since: Date.now(),
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(': fleet connected\n\n')

    const existing = state.subs.get(id)
    if (existing) existing.res.end()
    const sub = { res, info, heartbeat: null }
    state.subs.set(id, sub)
    writeFrame(res, { type: 'welcome', value: info })
    broadcastRoster()

    sub.heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return
      try {
        res.write(': ping\n\n')
      } catch {
        /* close handler cleans up */
      }
    }, 15000)
    sub.heartbeat.unref?.()

    const close = () => {
      clearInterval(sub.heartbeat)
      if (state.subs.get(id) === sub) {
        state.subs.delete(id)
        broadcastRoster()
      }
    }
    req.on('close', close)
    res.on('close', close)
  })

  register(HUB_PATHS.send, (req, res) => {
    void (async () => {
      if (!authorize(req, res)) return
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        sendJson(res, 400, { ok: false, error: errorMessage(error) })
        return
      }
      const envelope = body?.envelope
      if (!envelope || typeof envelope.to !== 'string' || typeof envelope.kind !== 'string') {
        sendJson(res, 400, { ok: false, error: 'envelope with to and kind is required' })
        return
      }
      const target = state.subs.get(envelope.to)
      if (!target) {
        sendJson(res, 404, { ok: false, error: 'target instance is not connected' })
        return
      }
      writeFrame(target.res, { type: 'message', value: envelope })
      sendJson(res, 200, { ok: true })
    })().catch((error) => {
      if (!res.writableEnded) sendJson(res, 500, { ok: false, error: errorMessage(error) })
    })
  })

  ctx.effect(() => () => {
    for (const sub of state.subs.values()) {
      clearInterval(sub.heartbeat)
      try {
        sub.res.end()
      } catch {
        /* already closed */
      }
    }
    state.subs.clear()
  })
}

/** Answer one relayed request on the target instance. */
async function handleEnvelope(ctx, state, envelope, reply) {
  const payload = envelope.payload ?? {}
  const sessions = ctx.get('sessionController')
  if (!sessions) throw new Error('this instance has no session controller')
  switch (envelope.kind) {
    case 'prompt': {
      const text = typeof payload.text === 'string' ? payload.text : ''
      if (!text.trim()) throw new Error('text is required')
      const sessionId = String(payload.sessionId ?? '')
      if (!sessionId) throw new Error('sessionId is required')
      const mode = payload.mode === 'steer' ? 'steer' : 'queue'
      const requestId = randomUUID()
      await sessions.prompt(
        { requestId, sessionId, mode, content: [{ type: 'text', text }] },
        new AbortController().signal,
      )
      // The admitted user message carries our request id; its seq is the exact
      // anchor the caller uses to wait for the reply that follows it.
      let anchor = null
      for (let i = 0; i < 20 && anchor === null; i += 1) {
        try {
          const inspection = await sessions.inspect(sessionId, new AbortController().signal)
          const mine = inspection.events.find(
            (event) => event.type === 'user/message' && event.data?.source?.rpcId === requestId,
          )
          if (mine) anchor = mine.seq
        } catch {
          /* inspect is best effort; the caller can fall back to its own anchor */
        }
        if (anchor === null) await new Promise((resolve) => setTimeout(resolve, 250))
      }
      return { sessionId, mode, accepted: true, seq: anchor }
    }
    case 'prompt-wait': {
      const text = String(payload.text ?? '')
      const sessionId = String(payload.sessionId ?? '')
      if (!text.trim() || !sessionId) throw new Error('text and sessionId are required')
      const requestId = randomUUID()
      // Let a running turn finish first: a queued prompt could otherwise be
      // recorded before that turn's reply and be mistaken for the answer.
      for (let i = 0; i < PROMPT_WAIT_BUSY_SECONDS; i += 1) {
        const agent = ctx.get('agents')?.get(sessionId)
        if (!agent || agent.status !== 'running') break
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      await sessions.prompt(
        { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
        new AbortController().signal,
      )
      const dbg = (message) => logLine(state, `pw ${sessionId.slice(0, 8)} ${message}`)
      dbg(`admit text=${text.slice(0, 16)}`)
      let reply = ''
      for (let i = 0; i < PROMPT_WAIT_REPLY_SECONDS; i += 1) {
        let events = []
        try {
          events = (await sessions.inspect(sessionId, new AbortController().signal)).events
        } catch {
          /* keep polling */
        }
        const mine = events.find((event) => event.type === 'user/message' && event.data?.source?.rpcId === requestId)
        const running = ctx.get('agents')?.get(sessionId)?.status === 'running'
        if (i % 3 === 0) dbg(`i=${i} mine=${mine?.seq ?? -1} run=${running} n=${events.length}`)
        if (mine && !running) {
          // Everything after our own message is settled: the last assistant
          // message is the answer to it.
          const answers = events.filter((event) => event.type === 'assistant/message' && event.seq > mine.seq)
          const answer = answers[answers.length - 1]
          if (answer) {
            reply = (answer.data?.message?.content || [])
              .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
              .map((block) => block.text)
              .join('\n')
            if (reply) {
              dbg(`reply seq=${answer.seq} len=${reply.length}`)
              break
            }
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      if (!reply) throw new Error('远端回合超时（或没有文本回复）')
      return { sessionId, reply }
    }
    case 'list': {
      const { items } = await sessions.list({}, new AbortController().signal)
      return {
        sessions: items.map((item) => ({
          sessionId: item.sessionId,
          title: item.projections?.values?.title ?? null,
          cwd: item.cwd ?? null,
          running: item.running === true,
          blank: item.blank === true,
          updatedAt: item.updatedAt,
          origin: item.origin ?? null,
        })),
      }
    }
    case 'read': {
      const sessionId = String(payload.sessionId ?? '')
      if (!sessionId) throw new Error('sessionId is required')
      const limit = Math.max(1, Math.min(50, Number(payload.limit) || 10))
      const inspection = await sessions.inspect(sessionId, new AbortController().signal)
      const messages = []
      for (let index = inspection.events.length - 1; index >= 0 && messages.length < limit; index -= 1) {
        const event = inspection.events[index]
        if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
        const blocks = event.data?.message?.content
        if (!Array.isArray(blocks)) continue
        const text = blocks
          .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
        if (!text) continue
        messages.unshift({ role: event.type === 'user/message' ? 'user' : 'assistant', text, seq: event.seq })
      }
      return { sessionId, messages }
    }
    case 'file': {
      const sessionId = String(payload.sessionId ?? '')
      const requested = String(payload.path ?? '')
      if (!sessionId || !requested) throw new Error('sessionId and path are required')
      const inspection = await sessions.inspect(sessionId, new AbortController().signal)
      const cwd = inspection.meta?.cwd
      if (!cwd) throw new Error('session has no working directory')
      let root
      try {
        root = realpathSync(cwd)
      } catch {
        throw new Error('session working directory is unavailable')
      }
      let candidate
      try {
        candidate = realpathSync(resolve(root, requested))
      } catch {
        throw new Error('file not found')
      }
      if (!isInsideRoot(root, candidate)) throw new Error('path is outside the session working directory')
      const mime = ASSET_MIME[extname(candidate).toLowerCase()]
      if (!mime) throw new Error('unsupported image type')
      const info = statSync(candidate)
      if (!info.isFile()) throw new Error('not a regular file')
      if (info.size > ASSET_MAX_BYTES) {
        throw new Error(`image is too large (${info.size} bytes, max ${ASSET_MAX_BYTES})`)
      }
      return { mime, bytes: info.size, base64: readFileSync(candidate).toString('base64') }
    }
    case 'status': {
      const sessionId = String(payload.sessionId ?? '')
      if (!sessionId) throw new Error('sessionId is required')
      const agent = ctx.get('agents')?.get(sessionId)
      return { sessionId, status: agent?.status ?? 'inactive', running: agent?.status === 'running' }
    }
    case 'new': {
      const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : undefined
      const created = await sessions.create(cwd ? { cwd } : {})
      return { sessionId: created.sessionId }
    }
    case 'open-url': {
      const connection = ctx.get('connection')
      if (!connection?.authenticatedUrl) throw new Error('this instance has no connection service')
      const origin = state.self.origin || selfOrigin(ctx)
      if (!origin) throw new Error('this instance has no advertised URL')
      return { url: connection.authenticatedUrl(origin), origin }
    }
    case 'rename': {
      const sessionId = String(payload.sessionId ?? '')
      const title = String(payload.title ?? '').trim()
      if (!sessionId || !title) throw new Error('sessionId and title are required')
      const value = await sessions.rename({ sessionId, title })
      return { sessionId, title: value.title }
    }
    case 'stop': {
      const sessionId = String(payload.sessionId ?? '')
      if (!sessionId) throw new Error('sessionId is required')
      sessions.cancel({ sessionId })
      return { sessionId, stopped: true }
    }
    case 'archive':
    case 'unarchive':
    case 'pin':
    case 'unpin': {
      const sessionId = String(payload.sessionId ?? '')
      if (!sessionId) throw new Error('sessionId is required')
      const registry = ctx.get('workspaceRegistry')
      if (!registry) throw new Error('this instance has no workspace registry')
      if (envelope.kind === 'archive') await registry.archiveSession(sessionId)
      else if (envelope.kind === 'unarchive') await registry.unarchiveSession(sessionId)
      else if (envelope.kind === 'pin') await registry.pinSession(sessionId)
      else await registry.unpinSession(sessionId)
      return { sessionId, action: envelope.kind, done: true }
    }
    default:
      throw new Error(`unknown fleet request: ${envelope.kind}`)
  }
}

/** Append one diagnostic line to `$DSH_HOME/fleet.log`, keeping it bounded. */
function logLine(state, message) {
  if (!state.logPath) return
  const now = Date.now()
  const previous = state.logAt.get(message)
  if (previous !== undefined && now - previous < 60000) return
  state.logAt.set(message, now)
  try {
    appendFileSync(state.logPath, `${new Date(now).toISOString()} ${message}\n`)
    if (statSync(state.logPath).size > 256 * 1024) renameSync(state.logPath, `${state.logPath}.1`)
  } catch {
    /* diagnostics never break the connection */
  }
}

/** Hold the outbound SSE connection and the request/reply bookkeeping. */
function startClient(ctx, state) {
  const abort = new AbortController()
  const self = state.self
  const urls = state.cfg.urls
  let cursor = 0

  const reply = (to, replyTo, payload) => {
    void state
      .post({ id: randomUUID(), from: self.id, to, kind: 'result', replyTo, payload })
      .catch(() => {})
  }

  const dispatch = (frame) => {
    if (!frame || typeof frame !== 'object') return
    if (frame.type === 'roster') {
      state.onRoster?.(frame.value)
      return
    }
    if (frame.type === 'welcome') return
    const envelope = frame.type === 'message' ? frame.value : frame
    if (!envelope || typeof envelope.kind !== 'string') return
    if (envelope.kind === 'result') {
      const pending = state.pending.get(envelope.replyTo)
      if (!pending) return
      state.pending.delete(envelope.replyTo)
      clearTimeout(pending.timer)
      pending.resolve(envelope.payload)
      return
    }
    void handleEnvelope(ctx, state, envelope, (payload) => reply(envelope.from, envelope.id, payload))
      .then((value) => reply(envelope.from, envelope.id, { ok: true, ...value }))
      .catch((error) => reply(envelope.from, envelope.id, { ok: false, error: errorMessage(error) }))
  }

  const consume = async (response) => {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n')
        if (data) {
          try {
            dispatch(JSON.parse(data))
          } catch {
            /* ignore malformed frames */
          }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
  }

  const connectOnce = async (baseUrl) => {
    if (!self.origin) self.origin = selfOrigin(ctx)
    const query = new URLSearchParams({
      instance: self.id,
      name: self.name,
      platform: self.platform,
      hostname: self.hostname,
      device: self.deviceId,
      account: self.accountId,
      origin: self.origin,
    })
    // Bound only the connection attempt; the SSE body stays open afterwards.
    const attempt = new AbortController()
    const onAbort = () => attempt.abort()
    abort.signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => attempt.abort(), 12000)
    try {
      const response = await fetch(`${baseUrl}${HUB_PATHS.events}?${query.toString()}`, {
        headers: { 'x-fleet-token': state.cfg.token, accept: 'text/event-stream' },
        signal: attempt.signal,
      })
      clearTimeout(timer)
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`relay ${baseUrl} answered ${response.status}${detail ? `: ${detail.slice(0, 120)}` : ''}`)
      }
      state.connected = true
      state.activeUrl = baseUrl
      state.lastError = ''
      await consume(response)
    } finally {
      clearTimeout(timer)
      abort.signal.removeEventListener('abort', onAbort)
      state.connected = false
    }
  }

  const loop = async () => {
    while (!abort.signal.aborted) {
      const baseUrl = urls[cursor % urls.length]
      try {
        await connectOnce(baseUrl)
      } catch (error) {
        if (abort.signal.aborted) return
        state.lastError = errorMessage(error)
        logLine(state, `connect failed: ${state.lastError}`)
      }
      if (abort.signal.aborted) return
      cursor += 1
      await sleep(cursor % urls.length === 0 ? 3000 : 500, abort.signal)
    }
  }

  void loop()
  return () => {
    abort.abort()
    state.connected = false
    for (const pending of state.pending.values()) {
      clearTimeout(pending.timer)
      pending.resolve({ ok: false, error: 'fleet client stopped' })
    }
    state.pending.clear()
  }
}

/** One pending remote request, resolved by the target's `result` envelope. */
function request(state, hostId, kind, payload, timeoutMs) {
  const cfg = state.cfg
  const budget = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : cfg.replyTimeoutMs
  return new Promise((resolve) => {
    const id = randomUUID()
    const timer = setTimeout(() => {
      state.pending.delete(id)
      resolve({ ok: false, error: `timed out after ${budget}ms` })
    }, budget)
    state.pending.set(id, { resolve, timer })
    state
      .post({ id, from: state.self.id, to: hostId, kind, payload })
      .catch((error) => {
        state.pending.delete(id)
        clearTimeout(timer)
        resolve({ ok: false, error: errorMessage(error) })
      })
  })
}

function resolveHost(state, requested) {
  const wanted = String(requested ?? '').trim()
  if (!wanted) return undefined
  const hosts = [...state.roster.values()]
  const exact = hosts.find((host) => host.id === wanted)
  if (exact) return exact
  const lower = wanted.toLowerCase()
  return hosts.find((host) => host.name.toLowerCase() === lower)
    ?? hosts.find((host) => host.name.toLowerCase().includes(lower))
}

/**
 * Define one tool without importing `dsh-tools`: the registry accepts a raw JSON
 * Schema parameter root and an already-compiled output schema.
 */
function tool(definition) {
  return {
    ...definition,
    presentCall: (args) => ({
      card: 'generic',
      title: definition.name.replace(/^fleet_/, 'fleet '),
      kind: 'other',
      ...(args && typeof args === 'object' && Object.keys(args).length > 0 ? { rawInput: args } : {}),
    }),
  }
}

const TEXT_OUTPUT = { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }
const hostParam = { type: 'string', description: 'Remote instance name or id from fleet_hosts.' }
const sessionParam = { type: 'string', description: 'Exact session id on the remote instance.' }

function objectSchema(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

function registerTools(ctx, state) {
  const notConfigured = { ok: false, error: 'fleet is not configured: install the kit or set hubUrl and token' }

  ctx.tools.register(tool({
    name: 'fleet_hosts',
    description: 'List the DSH instances currently connected to this account fleet, with their names, platforms, and whether each is the local instance.',
    parameters: objectSchema({}),
    output: TEXT_OUTPUT,
    async execute() {
      if (!state.active) return notConfigured
      return {
        ok: true,
        relay: state.activeUrl || state.cfg.urls[0] || '',
        connected: state.connected,
        lastError: state.lastError || null,
        urls: state.cfg.urls,
        self: state.self.id,
        hosts: [...state.roster.values()]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((host) => ({
            id: host.id,
            name: host.name,
            platform: host.platform,
            hostname: host.hostname,
            accountId: host.accountId || null,
            self: host.id === state.self.id,
          })),
      }
    },
  }))

  ctx.tools.register(tool({
    name: 'fleet_relay',
    description: 'Report the relay connection: configured URLs, the one in use, whether the connection is up, and the last error. Use it when fleet_hosts looks empty.',
    parameters: objectSchema({}),
    output: TEXT_OUTPUT,
    async execute() {
      return {
        ok: state.active,
        relay: state.activeUrl || state.cfg.urls[0] || null,
        urls: state.cfg.urls,
        connected: state.connected,
        lastError: state.lastError || null,
        log: state.logPath,
      }
    },
  }))

  ctx.tools.register(tool({
    name: 'fleet_reconnect',
    description: 'Re-read fleet.json and restart the relay connection without restarting DSH. Use it after changing the relay address or when the connection has gone stale.',
    parameters: objectSchema({}),
    output: TEXT_OUTPUT,
    async execute() {
      restartClient(ctx, state, state.rawConfig)
      await sleep(1200)
      return {
        ok: state.active,
        relay: state.activeUrl || state.cfg.urls[0] || null,
        urls: state.cfg.urls,
        connected: state.connected,
        lastError: state.lastError || null,
      }
    },
  }))

  ctx.tools.register(tool({
    name: 'fleet_sessions',
    description: 'List the sessions of one remote DSH instance (newest first), so a message can be sent into an existing session. Use fleet_hosts first to get exact host names or ids.',
    parameters: objectSchema({
      host: hostParam,
      limit: { type: 'number', description: 'Maximum sessions to return; defaults to 20.' },
    }, ['host']),
    output: TEXT_OUTPUT,
    async execute(args) {
      if (!state.active) return notConfigured
      const host = resolveHost(state, args?.host)
      if (!host) return { ok: false, error: `unknown host: ${args?.host}` }
      const result = await request(state, host.id, 'list', {})
      if (!result?.ok) return { ok: false, host: host.name, error: result?.error ?? 'remote host did not answer' }
      const limit = Math.max(1, Math.min(100, Number(args?.limit) || 20))
      return { ok: true, host: host.name, sessions: result.sessions.slice(0, limit) }
    },
  }))

  ctx.tools.register(tool({
    name: 'fleet_ask',
    description: 'Send a message into an existing session on a remote DSH instance. The remote agent continues that exact conversation with its own workspace, tools, and context, so use this to run a task on another machine. Set wait_seconds to wait for the turn and return its reply text; without it the tool returns once the prompt is admitted.',
    parameters: objectSchema({
      host: hostParam,
      session_id: sessionParam,
      text: { type: 'string', description: 'Message the remote agent receives as a user turn.' },
      mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue (default) waits for the current turn to finish; steer delivers at the next step boundary.' },
      wait_seconds: { type: 'number', description: 'How long to wait for the remote turn to finish and return its reply text (0 to return as soon as the prompt is admitted; max 90).' },
    }, ['host', 'session_id', 'text']),
    output: TEXT_OUTPUT,
    async execute(args) {
      if (!state.active) return notConfigured
      const host = resolveHost(state, args?.host)
      if (!host) return { ok: false, error: `unknown host: ${args?.host}` }
      const sessionId = args.session_id
      const waitSeconds = Math.max(0, Math.min(90, Number(args.wait_seconds) || 0))
      let baseline = 0
      if (waitSeconds > 0) {
        const before = await request(state, host.id, 'read', { sessionId, limit: 1 })
        baseline = before?.messages?.filter((message) => message.role === 'assistant').pop()?.seq ?? 0
      }
      const result = await request(state, host.id, 'prompt', {
        sessionId,
        text: args.text,
        mode: args.mode === 'steer' ? 'steer' : 'queue',
      })
      if (!result?.ok) return { ok: false, host: host.name, error: result?.error ?? 'remote host did not answer' }
      const accepted = { ok: true, host: host.name, sessionId: result.sessionId ?? sessionId, mode: result.mode ?? 'queue' }
      if (waitSeconds === 0) return accepted

      const deadline = Date.now() + waitSeconds * 1000
      await sleep(1500)
      while (Date.now() < deadline) {
        const status = await request(state, host.id, 'status', { sessionId })
        if (status?.ok && status.running !== true) {
          const read = await request(state, host.id, 'read', { sessionId, limit: 4 })
          const last = read?.messages?.filter((message) => message.role === 'assistant').pop()
          if (last && last.seq > baseline) return { ...accepted, replied: true, reply: last.text }
        }
        await sleep(2000)
      }
      return { ...accepted, replied: false, note: `no completed reply within ${waitSeconds}s; poll fleet_read later` }
    },
  }))

  ctx.tools.register(tool({
    name: 'fleet_read',
    description: 'Read the last user and assistant messages of a session on a remote DSH instance, to see what that remote agent replied.',
    parameters: objectSchema({
      host: hostParam,
      session_id: sessionParam,
      limit: { type: 'number', description: 'Maximum messages to return; defaults to 10.' },
    }, ['host', 'session_id']),
    output: TEXT_OUTPUT,
    async execute(args) {
      if (!state.active) return notConfigured
      const host = resolveHost(state, args?.host)
      if (!host) return { ok: false, error: `unknown host: ${args?.host}` }
      const result = await request(state, host.id, 'read', {
        sessionId: args.session_id,
        limit: Math.max(1, Math.min(50, Number(args?.limit) || 10)),
      })
      if (!result?.ok) return { ok: false, host: host.name, error: result?.error ?? 'remote host did not answer' }
      return { ok: true, host: host.name, sessionId: args.session_id, messages: result.messages }
    },
  }))

  ctx.tools.register(tool({
    name: 'fleet_status',
    description: 'Report whether a session on a remote DSH instance is running a turn right now.',
    parameters: objectSchema({
      host: hostParam,
      session_id: sessionParam,
    }, ['host', 'session_id']),
    output: TEXT_OUTPUT,
    async execute(args) {
      if (!state.active) return notConfigured
      const host = resolveHost(state, args?.host)
      if (!host) return { ok: false, error: `unknown host: ${args?.host}` }
      const result = await request(state, host.id, 'status', { sessionId: args.session_id })
      if (!result?.ok) return { ok: false, host: host.name, error: result?.error ?? 'remote host did not answer' }
      return { ok: true, host: host.name, sessionId: args.session_id, running: result.running, status: result.status }
    },
  }))

  ctx.tools.register(tool({
    name: 'fleet_new_session',
    description: 'Create a new session on a remote DSH instance and return its session id, ready for fleet_ask. Use it when the remote machine has no suitable existing session.',
    parameters: objectSchema({
      host: hostParam,
      cwd: { type: 'string', description: 'Working directory on the remote machine; defaults to that instance default.' },
    }, ['host']),
    output: TEXT_OUTPUT,
    async execute(args) {
      if (!state.active) return notConfigured
      const host = resolveHost(state, args?.host)
      if (!host) return { ok: false, error: `unknown host: ${args?.host}` }
      const result = await request(state, host.id, 'new', { cwd: args?.cwd })
      if (!result?.ok) return { ok: false, host: host.name, error: result?.error ?? 'remote host did not answer' }
      return { ok: true, host: host.name, sessionId: result.sessionId }
    },
  }))
}

/** Same-origin HTTP bridge for the Fleet page; the page key is injected into index.html. */
function registerUi(ctx, state) {
  const web = ctx.get('webServer')
  if (!web) return
  state.uiKey = randomUUID()
  ctx.effect(() => web.tapIndex((html) => {
    const tag = `<script>window.__DSH_FLEET_UI_KEY__=${JSON.stringify(state.uiKey)}</script>`
    return html.includes('</head>') ? html.replace('</head>', `${tag}</head>`) : `${tag}${html}`
  }))

  const authorize = (req, res) => {
    if (req.headers['x-fleet-ui-key'] === state.uiKey) return true
    sendJson(res, 403, { ok: false, error: 'ui key rejected' })
    return false
  }
  const query = (req) => new URL(req.url ?? '/', 'http://fleet.local')
  const register = (path, handler) => {
    ctx.effect(() => web.register({ kind: 'exact', path, handler }))
  }

  register('/fleet/ui/state', (req, res) => {
    if (!authorize(req, res)) return
    sendJson(res, 200, {
      ok: true,
      connected: state.connected,
      relay: state.activeUrl || state.cfg.urls[0] || '',
      urls: state.cfg.urls,
      lastError: state.lastError || null,
      self: state.self.id,
      hosts: [...state.roster.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((host) => ({
          id: host.id,
          name: host.name,
          platform: host.platform,
          hostname: host.hostname,
          origin: host.origin || '',
          self: host.id === state.self.id,
        })),
    })
  })

  register('/fleet/ui/sessions', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      const host = resolveHost(state, query(req).searchParams.get('host'))
      if (!host) return sendJson(res, 404, { ok: false, error: 'unknown host' })
      const result = await request(state, host.id, 'list', {})
      if (!result?.ok) return sendJson(res, 502, { ok: false, error: result?.error || 'remote host did not answer' })
      sendJson(res, 200, { ok: true, host: host.name, sessions: result.sessions })
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  register('/fleet/ui/read', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      const url = query(req)
      const host = resolveHost(state, url.searchParams.get('host'))
      if (!host) return sendJson(res, 404, { ok: false, error: 'unknown host' })
      const sessionId = url.searchParams.get('session') ?? ''
      if (!sessionId) return sendJson(res, 400, { ok: false, error: 'session is required' })
      const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit')) || 12))
      const result = await request(state, host.id, 'read', { sessionId, limit })
      if (!result?.ok) return sendJson(res, 502, { ok: false, error: result?.error || 'remote host did not answer' })
      sendJson(res, 200, { ok: true, host: host.name, sessionId, messages: result.messages })
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  // Native Fleet sessions embed remote images as signed URLs minted by the
  // fleet model adapter. <img> cannot set the UI-key header, so this one route
  // authenticates with the HMAC in the query instead.
  register('/fleet/ui/asset', (req, res) => {
    void (async () => {
      const url = query(req)
      const host = resolveHost(state, url.searchParams.get('host'))
      const sessionId = url.searchParams.get('session') ?? ''
      const filePath = url.searchParams.get('path') ?? ''
      const signature = url.searchParams.get('sig') ?? ''
      if (!host || !sessionId || !filePath) {
        return sendJson(res, 400, { ok: false, error: 'host, session and path are required' })
      }
      if (signature !== assetSignature(state, host.id, sessionId, filePath)) {
        return sendJson(res, 403, { ok: false, error: 'invalid asset signature' })
      }
      const result = await request(state, host.id, 'file', { sessionId, path: filePath }, 30000)
      if (!result?.ok) return sendJson(res, 404, { ok: false, error: result?.error || 'remote asset unavailable' })
      const data = Buffer.from(String(result.base64 || ''), 'base64')
      res.writeHead(200, {
        'content-type': String(result.mime || 'application/octet-stream'),
        'content-length': data.length,
        'cache-control': 'no-store',
      })
      res.end(data)
    })().catch((error) => {
      if (!res.headersSent) return sendJson(res, 500, { ok: false, error: errorMessage(error) })
      res.destroy()
    })
  })

  register('/fleet/ui/keygen', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
      try {
        const result = generateSshKey({ name: String(body?.name ?? '').trim() || 'fleet_ed25519' })
        sendJson(res, 200, { ok: true, ...result })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  register('/fleet/ui/install-key', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
      const sshHost = String(body?.host ?? '').trim()
      const sshUser = String(body?.user ?? '').trim()
      const publicKey = String(body?.publicKey ?? '').trim()
      const mode = body?.mode === 'key' ? 'key' : 'password'
      const keyPath = String(body?.keyPath ?? '').trim()
      const password = String(body?.password ?? '')
      if (!sshHost || !sshUser || !publicKey) {
        return sendJson(res, 400, { ok: false, error: 'host、user、publicKey 都是必填' })
      }
      if (mode === 'password' && !password) return sendJson(res, 400, { ok: false, error: '密码模式需要密码' })
      if (mode === 'key' && !keyPath) return sendJson(res, 400, { ok: false, error: '私钥模式需要私钥路径' })
      try {
        const result = await installAuthorizedKey({
          host: sshHost,
          port: Number(body?.port) || 22,
          user: sshUser,
          password: mode === 'password' ? password : undefined,
          keyPath: mode === 'key' ? keyPath : undefined,
          publicKey,
        })
        sendJson(res, 200, { ok: true, ...result })
      } catch (error) {
        sendJson(res, 502, { ok: false, error: errorMessage(error) })
      }
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  register('/fleet/ui/provision', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
      const sshHost = String(body?.host ?? '').trim()
      const sshUser = String(body?.user ?? '').trim()
      const sshPassword = String(body?.password ?? '')
      const port = Number(body?.port) || 22
      if (!sshHost || !sshUser || !sshPassword) {
        return sendJson(res, 400, { ok: false, error: 'host、user、password 都是必填' })
      }
      try {
        const result = await provisionWindows({
          host: sshHost,
          port,
          user: sshUser,
          password: sshPassword,
          name: typeof body?.name === 'string' ? body.name.trim() : '',
          kitDir: dirname(fileURLToPath(import.meta.url)),
          restart: body?.restart === true,
        })
        sendJson(res, 200, { ok: true, host: sshHost, ...result })
      } catch (error) {
        sendJson(res, 502, { ok: false, error: errorMessage(error) })
      }
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  register('/fleet/ui/open', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
      const host = resolveHost(state, body?.host)
      if (!host) return sendJson(res, 404, { ok: false, error: 'unknown host' })
      const result = await request(state, host.id, 'open-url', {})
      if (!result?.ok) return sendJson(res, 502, { ok: false, error: result?.error || 'remote host did not answer' })
      sendJson(res, 200, { ok: true, url: result.url, origin: result.origin })
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  register('/fleet/ui/proxy', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
      const host = resolveHost(state, body?.host)
      const remoteSession = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
      if (!host || !remoteSession) return sendJson(res, 400, { ok: false, error: 'host 和 sessionId 必填' })
      const sessions = ctx.get('sessionController')
      if (!sessions) return sendJson(res, 501, { ok: false, error: 'this instance has no session controller' })
      const workspaceId = await ensureHostWorkspace(ctx, state, host.name)
      const defaultService = ctx.get('agentDefaultModel')
      const captured = defaultService?.currentSelection?.()
      const realModel = captured && captured.provider !== 'fleet' ? captured : state.realDefault
      try {
        const created = await sessions.create(workspaceId ? { workspaceId } : {})
        const localId = created.sessionId
        const modelId = `${host.id}|${remoteSession}`
        state.proxies.set(localId, { sessionId: localId, hostId: host.id, remoteSession, model: modelId })
        saveProxyState(state)
        await sessions.selectModel({ sessionId: localId, provider: 'fleet', model: modelId })
        // selectModel saves the selection as the process default in the background;
        // put the real default back so new sessions do not inherit the proxy model.
        try {
          await defaultService?.saveSelection?.(realModel)
        } catch {
          /* restoring the default is best effort */
        }
        const title = typeof body?.title === 'string' ? body.title.trim() : ''
        try {
          await sessions.rename({
            sessionId: localId,
            title: `↗ ${title || remoteSession}`.slice(0, 80),
          })
        } catch {
          /* rename is cosmetic */
        }
        sendJson(res, 200, { ok: true, sessionId: localId, host: host.name })
      } catch (error) {
        sendJson(res, 502, { ok: false, error: errorMessage(error) })
      }
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  register('/fleet/ui/prompt-local', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
      const sessions = ctx.get('sessionController')
      if (!sessions) return sendJson(res, 501, { ok: false, error: 'this instance has no session controller' })
      const sessionId = String(body?.sessionId ?? '')
      const text = String(body?.text ?? '')
      if (!sessionId || !text.trim()) return sendJson(res, 400, { ok: false, error: 'sessionId 和 text 必填' })
      try {
        await sessions.prompt({ requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] }, new AbortController().signal)
        sendJson(res, 200, { ok: true })
      } catch (error) {
        sendJson(res, 502, { ok: false, error: errorMessage(error) })
      }
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  register('/fleet/ui/debug-llm', (req, res) => {
    if (!authorize(req, res)) return
    const llm = ctx.get('llm')
    const providers = llm?.listProviders?.() ?? []
    sendJson(res, 200, {
      ok: true,
      providers,
      fleetRegistered: providers.some((provider) => provider.id === 'fleet'),
      adapterError: state.adapterError || null,
      defaultModel: ctx.get('agentDefaultModel')?.currentSelection?.() ?? null,
      proxies: [...state.proxies.values()],
    })
  })

  register('/fleet/ui/inspect', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      const sessionId = query(req).searchParams.get('session') ?? ''
      const sessions = ctx.get('sessionController')
      if (!sessions || !sessionId) return sendJson(res, 400, { ok: false, error: 'session 必填' })
      try {
        const inspection = await sessions.inspect(sessionId, new AbortController().signal)
        sendJson(res, 200, {
          ok: true,
          modelSelections: inspection.events.filter((event) => event.type === 'model/selection').map((event) => event.data),
          events: inspection.events.slice(-20).map((event) => ({
            type: event.type,
            seq: event.seq,
            data: JSON.stringify(event.data).slice(0, 500),
          })),
        })
      } catch (error) {
        sendJson(res, 502, { ok: false, error: errorMessage(error) })
      }
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  register('/fleet/ui/sync', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      const sessions = ctx.get('sessionController')
      if (!sessions) return sendJson(res, 501, { ok: false, error: 'this instance has no session controller' })
      const defaultService = ctx.get('agentDefaultModel')
      const captured = defaultService?.currentSelection?.()
      const realModel = captured && captured.provider !== 'fleet' ? captured : state.realDefault
      const created = []
      const skipped = []
      const known = new Set([...state.proxies.values()].map((proxy) => proxy.model))
      outer: for (const host of state.roster.values()) {
        if (host.id === state.self.id) continue
        const list = await request(state, host.id, 'list', {}, 30000)
        if (!list?.ok) {
          skipped.push({ host: host.name, reason: list?.error || 'list failed' })
          continue
        }
        const hostWorkspace = await ensureHostWorkspace(ctx, state, host.name)
        for (const item of list.sessions || []) {
          if (created.length >= 30) break outer
          if (!item.sessionId || item.blank) continue
          const modelId = `${host.id}|${item.sessionId}`
          if (known.has(modelId)) continue
          try {
            const session = await sessions.create(hostWorkspace ? { workspaceId: hostWorkspace } : {})
            const localId = session.sessionId
            state.proxies.set(localId, { sessionId: localId, hostId: host.id, remoteSession: item.sessionId, model: modelId })
            saveProxyState(state)
            await sessions.selectModel({ sessionId: localId, provider: 'fleet', model: modelId })
            const title = `↗ ${item.title || item.sessionId.slice(0, 12)}`.slice(0, 80)
            try {
              await sessions.rename({ sessionId: localId, title })
            } catch {
              /* rename is cosmetic */
            }
            known.add(modelId)
            created.push({ host: host.name, sessionId: localId, title })
          } catch (error) {
            skipped.push({ host: host.name, sessionId: item.sessionId, reason: errorMessage(error) })
          }
        }
      }
      try {
        await defaultService?.saveSelection?.(realModel)
      } catch {
        /* restoring the default is best effort */
      }
      sendJson(res, 200, { ok: true, created, skipped })
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  register('/fleet/ui/action', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
      const host = resolveHost(state, body?.host)
      if (!host) return sendJson(res, 404, { ok: false, error: 'unknown host' })
      const action = String(body?.action ?? '')
      const allowed = ['rename', 'stop', 'archive', 'unarchive', 'pin', 'unpin', 'new']
      if (!allowed.includes(action)) return sendJson(res, 400, { ok: false, error: `unsupported action: ${action}` })
      const result = await request(state, host.id, action, {
        sessionId: body?.sessionId,
        title: body?.title,
        cwd: body?.cwd,
      })
      if (!result?.ok) return sendJson(res, 502, { ok: false, error: result?.error || 'remote host did not answer' })
      sendJson(res, 200, { ok: true, ...result })
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })

  register('/fleet/ui/send', (req, res) => {
    if (!authorize(req, res)) return
    void (async () => {
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
      const host = resolveHost(state, body?.host)
      if (!host) return sendJson(res, 404, { ok: false, error: 'unknown host' })
      const sessionId = String(body?.sessionId ?? '')
      const text = String(body?.text ?? '')
      if (!sessionId || !text.trim()) return sendJson(res, 400, { ok: false, error: 'sessionId and text are required' })
      const result = await request(state, host.id, 'prompt', { sessionId, text, mode: 'queue' })
      if (!result?.ok) return sendJson(res, 502, { ok: false, error: result?.error || 'remote host did not answer' })
      sendJson(res, 200, { ok: true, host: host.name, sessionId, accepted: true })
    })().catch((error) => sendJson(res, 500, { ok: false, error: errorMessage(error) }))
  })
}

const FLEET_WORKSPACE_TITLE = 'Fleet 会话'

/** Resolve (or create) the dedicated workspace that holds proxy sessions. */
async function ensureFleetWorkspace(ctx, state) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry) return ''
  const dir = join(fleetHome(), 'fleet-sessions')
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return ''
  }
  try {
    const workspace = (await registry.resolveByPath(dir)) ?? (await registry.create(dir))
    if (workspace.title !== FLEET_WORKSPACE_TITLE) {
      try {
        await workspace.setTitle(FLEET_WORKSPACE_TITLE)
      } catch {
        /* the title is cosmetic */
      }
    }
    return workspace.id
  } catch {
    return ''
  }
}

function sanitizeHostName(value) {
  return String(value || 'host')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .slice(0, 40)
}

/** One workspace per remote host: `Fleet · <host>`. */
async function ensureHostWorkspace(ctx, state, hostName) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry) return ''
  const dir = join(fleetHome(), 'fleet-sessions', sanitizeHostName(hostName))
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return ''
  }
  try {
    const workspace = (await registry.resolveByPath(dir)) ?? (await registry.create(dir))
    const title = `Fleet · ${hostName}`.slice(0, 60)
    if (workspace.title !== title) {
      try {
        await workspace.setTitle(title)
      } catch {
        /* the title is cosmetic */
      }
    }
    return workspace.id
  } catch {
    return ''
  }
}

/** This instance's browser origin: the advertised URL when set, else the bound one. */
function selfOrigin(ctx) {
  try {
    const advertised = ctx.get('webApp')?.getAdvertisedUrl?.()
    if (advertised) return advertised
  } catch {
    /* advertised URL is optional */
  }
  try {
    return ctx.get('webServer')?.getOrigin?.() ?? ''
  } catch {
    return ''
  }
}

/** Forward one local model call to a remote session and stream its reply back. */
async function* fleetProxyStream(state, options) {
  try {
    let encoded = String(options.model || '')
    if (!encoded.includes('|')) {
      encoded = state.proxies.get(options.sessionId)?.model || ''
    }
    const [hostId, remoteSession] = encoded.split('|')
    if (!hostId || !remoteSession) throw new Error('代理模型格式错误')
    if (!state.roster.get(hostId)) throw new Error(`实例不在线：${hostId}`)
    const pickText = (message) =>
      (message?.content || [])
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim()
    const isContextText = (value) =>
      /^(Time sampled while preparing|Current runtime context\.|A skill is a reusable|<system-reminder>|Elapsed since the preceding)/.test(value)
    const userMessages = [...(options.messages || [])].reverse().filter((message) => message && message.role === 'user')
    const typed = userMessages.find((message) => {
      const value = pickText(message)
      return value !== '' && !isContextText(value)
    })
    const text = pickText(typed || userMessages[0])
    if (!text) throw new Error('没有可转发的用户消息')
    // One request carries the whole turn: the target admits the prompt, waits
    // for the exact turn that follows it, and returns that turn's text reply.
    const sent = await request(state, hostId, 'prompt-wait', { sessionId: remoteSession, text }, PROMPT_WAIT_REQUEST_TIMEOUT_MS)
    let reply = ''
    if (sent?.ok) {
      reply = String(sent.reply || '').trim()
    } else if (/unknown fleet request/i.test(String(sent?.error || ''))) {
      // Older peer (plugin < 1.6): admit the prompt, then poll its messages here.
      const admitted = await request(state, hostId, 'prompt', { sessionId: remoteSession, text, mode: 'queue' }, 30000)
      if (!admitted?.ok) throw new Error(admitted?.error || '远端拒绝了这条消息')
      const needle = text.slice(0, 24)
      for (let i = 0; i < 90 && !reply; i += 1) {
        if (options.signal?.aborted) throw new Error('已取消')
        await sleep(2000, options.signal)
        const read = await request(state, hostId, 'read', { sessionId: remoteSession, limit: 8 })
        const items = read?.messages || []
        const mine = [...items].reverse().find((message) => message.role === 'user' && message.text.includes(needle))
        const answer = mine ? items.find((message) => message.role === 'assistant' && message.seq > mine.seq) : null
        if (answer) reply = answer.text
      }
      if (!reply) throw new Error('对端插件过旧（<1.6），且轮询没拿到回复')
    } else {
      throw new Error(sent?.error || '远端拒绝了这条消息')
    }
    if (!reply) throw new Error('远端没有返回文本回复')
    // Turn remote image paths into signed local URLs the native chat can load.
    reply = rewriteImageMarkdown(reply, state, hostId, remoteSession)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } catch (error) {
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'fleet_proxy', message: errorMessage(error) } },
    }
  }
}

/** Persistent map of local proxy sessions to their remote targets. */
function proxyStateFile() {
  return join(fleetHome(), 'fleet-proxies.json')
}

function loadProxyState() {
  try {
    const raw = readFileSync(proxyStateFile(), 'utf8').replace(/^\uFEFF/, '')
    const list = JSON.parse(raw)
    return Array.isArray(list)
      ? list.filter((entry) => entry && typeof entry.sessionId === 'string' && typeof entry.model === 'string')
      : []
  } catch {
    return []
  }
}

function saveProxyState(state) {
  try {
    writeFileSync(proxyStateFile(), JSON.stringify([...state.proxies.values()], null, 2))
  } catch {
    /* best effort */
  }
}

/** Register the `fleet` provider: model id is `<hostId>|<remoteSessionId>`. */
function registerFleetAdapter(ctx, state) {
  const install = (scope) => {
    try {
      const llm = scope.get('llm')
      if (!llm?.registerAdapter) {
        state.adapterError = 'llm.registerAdapter 不可用'
        return
      }
      const adapter = {
        providerInfo(provider) {
          return { id: provider, name: 'Fleet 代理' }
        },
        providerRetryPolicy() {
          return undefined
        },
        imageRequestPricing() {
          return undefined
        },
        imageRequestTarget(_provider, _model, image) {
          return image
        },
        async listModels(provider) {
          const seen = new Set()
          const models = []
          for (const proxy of state.proxies.values()) {
            const model = String(proxy.model)
            const parts = model.split('|')
            if (parts.length !== 2 || !parts[0] || !parts[1].startsWith('session-')) continue
            if (seen.has(model)) continue
            seen.add(model)
            models.push({ provider, id: model, name: `Fleet · ${parts[0]}` })
          }
          return models.length ? models : [{ provider, id: 'proxy', name: 'Fleet 代理' }]
        },
        async resolveModel(provider, model) {
          return { provider, id: model, name: model, context: { contextWindow: 200000 } }
        },
        async prepareCall(provider, model) {
          return {
            model: { provider, id: model, name: model, context: { contextWindow: 200000 } },
            stream: (options) => adapter.stream(options),
          }
        },
        stream(options) {
          return fleetProxyStream(state, options)
        },
      }
      const handle = llm.registerAdapter(['fleet'], adapter)
      state.adapterError = ''
      scope.effect(() => () => handle())
    } catch (error) {
      state.adapterError = errorMessage(error)
    }
  }
  if (ctx.get('llm')) install(ctx)
  else ctx.inject(['llm'], (scope) => install(scope))
}

/** The `--port` this web process was launched with, when it carries one. */
function argvPort() {
  const index = process.argv.indexOf('--port')
  if (index < 0) return null
  const value = Number(process.argv[index + 1])
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/** (Re)build the config and start the outbound connection. */
function restartClient(ctx, state, rawConfig) {
  state.client?.()
  state.client = null
  state.cfg = resolveConfig(rawConfig)
  state.active = state.cfg.urls.length > 0 && Boolean(state.cfg.token)
  state.roster.clear()
  state.connected = false
  state.activeUrl = null
  state.lastError = ''
  if (!state.active) return
  const account = ctx.get('deepseekAccount')
  if (account?.getDeviceIdentity) {
    void account.getDeviceIdentity()
      .then((identity) => {
        state.self.deviceId = identity?.deviceId ?? ''
        state.self.accountId = identity?.userId ?? ''
      })
      .catch(() => {})
  }
  state.client = startClient(ctx, state)
}

export function apply(ctx, config) {
  const cfg = resolveConfig(config)
  const port = argvPort() ?? ctx.get('webServer')?.port ?? null
  const label = `${hostname()}${port ? `-${port}` : ''}`
  const state = {
    cfg,
    rawConfig: config,
    proxies: new Map(loadProxyState().map((entry) => [entry.sessionId, entry])),
    realDefault: { provider: 'deepseek-official', model: 'deepseek-flash' },
    active: Boolean(cfg.urls.length > 0 && cfg.token),
    connected: false,
    activeUrl: null,
    lastError: '',
    logPath: join(fleetHome(), 'fleet.log'),
    logAt: new Map(),
    client: null,
    subs: new Map(),
    roster: new Map(),
    pending: new Map(),
    post: null,
    self: {
      id: `${label}-${port ? 'web' : randomUUID().slice(0, 8)}`,
      name: cfg.name || label,
      platform: process.platform,
      hostname: hostname(),
      deviceId: '',
      accountId: '',
      origin: '',
    },
  }

  if (cfg.serve) registerHub(ctx, cfg, state)

  state.post = async (envelope) => {
    const baseUrl = state.activeUrl || state.cfg.urls[0]
    if (!baseUrl) throw new Error('fleet is not configured')
    const response = await fetch(`${baseUrl}${HUB_PATHS.send}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fleet-token': state.cfg.token },
      body: JSON.stringify({ envelope }),
      signal: AbortSignal.timeout(15000),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok || body?.ok !== true) throw new Error(body?.error || `relay answered ${response.status}`)
    return body
  }

  state.onRoster = (hosts) => {
    if (!Array.isArray(hosts)) return
    state.roster.clear()
    for (const host of hosts) {
      if (host && typeof host.id === 'string') state.roster.set(host.id, host)
    }
  }

  ctx.inject(['agentDefaultModel'], (scope) => {
    try {
      const service = scope.get('agentDefaultModel')
      if (service?.currentSelection?.()?.provider === 'fleet') void service.saveSelection?.(state.realDefault)
    } catch {
      /* best effort repair */
    }
  })

  // Make the Fleet workspace visible in the native sidebar as soon as this loads.
  ctx.inject(['workspaceRegistry'], (scope) => {
    void ensureFleetWorkspace(scope, state)
  })

  restartClient(ctx, state, config)
  ctx.effect(() => () => {
    state.client?.()
    state.client = null
  })

  // The web server may bind after the first connection; refresh the reported
  // origin and reconnect once it is known, so the roster carries a usable URL.
  ctx.inject(['webServer'], (scope) => {
    const origin = selfOrigin(scope)
    if (origin && origin !== state.self.origin) {
      state.self.origin = origin
      if (state.active) {
        state.client?.()
        state.client = startClient(ctx, state)
      }
    }
  })

  registerTools(ctx, state)
  registerFleetAdapter(ctx, state)
  ctx.inject(['webServer'], (scope) => registerUi(scope, state))
}
