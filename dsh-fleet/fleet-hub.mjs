#!/usr/bin/env node
/**
 * dsh-fleet relay — the fixed middleman for machines that cannot reach each
 * other. It imports node builtins only and keeps nothing on disk: it forwards
 * envelopes between connected DSH instances and broadcasts the roster.
 *
 * Run it on the always-on relay host:
 *
 *   node fleet-hub.mjs --port 8787 --token <shared-secret>
 *
 * Expose it to the other machines however you like (Tailscale Funnel, a public
 * reverse proxy with TLS, or a directly reachable port). Clients only need the
 * resulting https:// base URL and the same token.
 */
import { createServer } from 'node:http'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) return fallback
  return value
}

const PORT = Number(arg('port', process.env.FLEET_PORT || 8787))
const HOST = arg('host', process.env.FLEET_HOST || '127.0.0.1')
const TOKEN = arg('token', process.env.FLEET_TOKEN || '')

if (!TOKEN) {
  console.error('fleet-hub: a shared token is required: --token <secret> or FLEET_TOKEN')
  process.exit(1)
}

/** @type {Map<string, {res: import('node:http').ServerResponse, info: object, heartbeat: NodeJS.Timeout}>} */
const subscribers = new Map()

function tokensMatch(given, expected) {
  if (!expected || !given || given.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

function headerToken(req) {
  const direct = req.headers['x-fleet-token']
  if (typeof direct === 'string' && direct) return direct
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7)
  return ''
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

const roster = () => [...subscribers.values()].map((sub) => sub.info).sort((a, b) => a.name.localeCompare(b.name))

function broadcastRoster() {
  const frame = { type: 'roster', value: roster() }
  for (const sub of subscribers.values()) writeFrame(sub.res, frame)
}

function authorize(req, res) {
  if (tokensMatch(headerToken(req), TOKEN)) return true
  sendJson(res, 401, { ok: false, error: 'fleet token rejected' })
  return false
}

function handleEvents(req, res) {
  const url = new URL(req.url, 'http://fleet.local')
  if (!tokensMatch(headerToken(req) || (url.searchParams.get('token') ?? ''), TOKEN)) {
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

  const existing = subscribers.get(id)
  if (existing) existing.res.end()
  const sub = { res, info, heartbeat: null }
  subscribers.set(id, sub)
  writeFrame(res, { type: 'welcome', value: info })
  broadcastRoster()
  console.log(`[fleet-hub] + ${info.name} (${id})`)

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
    if (subscribers.get(id) === sub) {
      subscribers.delete(id)
      broadcastRoster()
      console.log(`[fleet-hub] - ${info.name} (${id})`)
    }
  }
  req.on('close', close)
  res.on('close', close)
}

async function handleSend(req, res) {
  if (!authorize(req, res)) return
  let body
  try {
    body = await readJson(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    return
  }
  const envelope = body?.envelope
  if (!envelope || typeof envelope.to !== 'string' || typeof envelope.kind !== 'string') {
    sendJson(res, 400, { ok: false, error: 'envelope with to and kind is required' })
    return
  }
  const target = subscribers.get(envelope.to)
  if (!target) {
    sendJson(res, 404, { ok: false, error: 'target instance is not connected' })
    return
  }
  writeFrame(target.res, { type: 'message', value: envelope })
  sendJson(res, 200, { ok: true })
}

const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://fleet.local').pathname
  if (req.method === 'GET' && path === '/fleet/health') {
    sendJson(res, 200, { ok: true, service: 'dsh-fleet-relay', instances: subscribers.size })
    return
  }
  if (req.method === 'GET' && path === '/fleet/roster') {
    if (!authorize(req, res)) return
    sendJson(res, 200, { ok: true, instances: roster() })
    return
  }
  if (req.method === 'GET' && path === '/fleet/events') {
    handleEvents(req, res)
    return
  }
  if (req.method === 'POST' && path === '/fleet/send') {
    void handleSend(req, res).catch((error) => {
      if (!res.writableEnded) sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    })
    return
  }
  sendJson(res, 404, { ok: false, error: 'not found' })
})

server.listen(PORT, HOST, () => {
  console.log(`[fleet-hub] listening on http://${HOST}:${PORT}/fleet  (token ${TOKEN.slice(0, 4)}…)`)
})

function shutdown() {
  for (const sub of subscribers.values()) {
    clearInterval(sub.heartbeat)
    try {
      sub.res.end()
    } catch {
      /* already closed */
    }
  }
  subscribers.clear()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
