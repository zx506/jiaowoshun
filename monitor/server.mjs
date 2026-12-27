import { hash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { extname, join, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline/promises'
import { promisify } from 'node:util'
import { collectOverview } from './metrics.mjs'

const derive = promisify(scrypt)
const passwordOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
const dummySalt = randomBytes(16)
const publicRoot = join(import.meta.dirname, 'public')
const minute = 60_000

const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
}

export async function hashMonitorPassword(password) {
  if (typeof password !== 'string' || !password.trim() || [...password].length < 8 || [...password].length > 128) {
    throw new Error('监控后台密码长度需在 8 至 128 个字符之间，且不能全是空格')
  }
  const salt = randomBytes(16)
  const derived = await derive(password, salt, 32, passwordOptions)
  return ['scrypt-v1', salt.toString('hex'), derived.toString('hex')].join('$')
}

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status })
}

function clientIp(req) {
  const ip = req.socket.remoteAddress
  const realIp = req.headers['x-real-ip']
  const localProxy = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)
  return localProxy && isIP(realIp) ? realIp : ip
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 4096) fail('请求内容过长', 413)
    chunks.push(chunk)
  }
  if (!size) return {}
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail('请提交 JSON 数据', 415)
  let data
  try { data = JSON.parse(Buffer.concat(chunks).toString()) } catch { fail('JSON 格式有误') }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('请提交有效信息')
  return data
}

export function createMonitorServer(options = {}) {
  const dbPath = resolve(options.dbPath || process.env.DB_PATH || join(import.meta.dirname, '..', 'rides.sqlite'))
  const mainAppUrl = String(options.mainAppUrl ?? process.env.MAIN_APP_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '')
  const adminUsername = String(options.username ?? process.env.MONITOR_USERNAME ?? 'admin').trim()
  const passwordHash = options.passwordHash ?? process.env.MONITOR_PASSWORD_HASH ?? ''
  const plainPassword = options.password ?? process.env.MONITOR_PASSWORD ?? ''
  const sessionHours = Math.max(1, Number(options.sessionHours ?? process.env.MONITOR_SESSION_HOURS ?? 72) || 72)
  const sessionSeconds = Math.round(sessionHours * 3600)
  const probeSeconds = options.probeSeconds ?? Number(process.env.MONITOR_PROBE_SECONDS ?? 60)
  const fetchImpl = options.fetch ?? globalThis.fetch

  const sessions = new Map()
  const limits = new Map()
  const probeHistory = []
  let latestProbe = null
  let hashing = 0

  function isConfigured() {
    return adminUsername.length > 0 && (
      /^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{64}$/.test(passwordHash) ||
      (typeof plainPassword === 'string' && [...plainPassword].length >= 8)
    )
  }

  async function verifyCredentials(enteredUser, enteredPass, req) {
    if (!isConfigured()) fail('监测后台尚未配置管理员账号或密码（请设置 MONITOR_USERNAME 与 MONITOR_PASSWORD_HASH）', 503)
    const now = Date.now()
    const key = 'login:' + clientIp(req)
    let limit = limits.get(key)
    if (!limit || limit.until <= now) {
      limit = { count: 0, until: now + 15 * minute }
      limits.set(key, limit)
    }
    if (limit.count >= 5) fail('账号或密码错误次数过多，请 15 分钟后再试', 429)
    limit.count++

    const userValue = typeof enteredUser === 'string' ? enteredUser.trim() : ''
    const userOk = timingSafeEqual(hash('sha256', userValue, 'buffer'), hash('sha256', adminUsername, 'buffer'))
    const value = typeof enteredPass === 'string' ? enteredPass : ''
    let passOk = false
    const parts = /^scrypt-v1\$([a-f0-9]{32})\$([a-f0-9]{64})$/.exec(passwordHash)
    if (parts) {
      if (hashing >= 4) {
        limit.count--
        fail('登录服务繁忙，请稍后再试', 503)
      }
      hashing++
      try {
        const actual = await derive(value, Buffer.from(parts[1], 'hex'), 32, passwordOptions)
        passOk = timingSafeEqual(actual, Buffer.from(parts[2], 'hex'))
      } finally {
        hashing--
      }
    } else if (plainPassword) {
      const a = hash('sha256', value, 'buffer')
      const b = hash('sha256', plainPassword, 'buffer')
      passOk = timingSafeEqual(a, b)
    } else {
      await derive(value, dummySalt, 32, passwordOptions)
    }

    if (!userOk || !passOk) fail('管理员账号或密码不正确', 401)
    limits.delete(key)
  }

  function cleanupMemory(now = Date.now()) {
    for (const [digest, entry] of sessions) if (entry.expiresAt <= now) sessions.delete(digest)
    for (const [key, entry] of limits) if (entry.until <= now) limits.delete(key)
  }

  async function runProbe() {
    const checkedAt = Date.now()
    if (!mainAppUrl) {
      latestProbe = {
        targetUrl: '',
        status: 'unknown',
        latencyMs: null,
        version: null,
        checkedAt,
        counts: null,
        error: '未配置 MAIN_APP_URL',
        uptimePercent1h: null,
        avgLatencyMs1h: null,
        history: []
      }
      return latestProbe
    }
    const start = performance.now()
    let ok = false
    let statusCode = null
    let counts = null
    let version = null
    let errorMessage = null
    try {
      // 仅探测 /api/state 和 /version.txt，不访问 /，避免污染主站 PV/UV。
      const [stateRes, versionRes] = await Promise.all([
        fetchImpl(mainAppUrl + '/api/state', { signal: AbortSignal.timeout(4000) }),
        fetchImpl(mainAppUrl + '/version.txt', { signal: AbortSignal.timeout(2500) }).catch(() => null)
      ])
      statusCode = stateRes.status
      if (stateRes.ok) {
        const payload = await stateRes.json()
        if (payload && typeof payload.counts === 'object') {
          ok = true
          counts = payload.counts
        } else {
          errorMessage = '接口返回格式异常'
        }
      } else {
        errorMessage = `HTTP ${stateRes.status}`
      }
      if (versionRes?.ok) {
        const text = (await versionRes.text()).trim()
        if (/^[0-9a-f]{7,40}$/i.test(text)) version = text.slice(0, 7)
      }
    } catch (error) {
      errorMessage = error?.name === 'TimeoutError' ? '探测超时' : '无法连接主站服务'
    }
    const latencyMs = Math.round(performance.now() - start)
    probeHistory.push({ checkedAt, ok, latencyMs })
    while (probeHistory.length > 60) probeHistory.shift()

    const upCount = probeHistory.filter(p => p.ok).length
    const okLatencies = probeHistory.filter(p => p.ok).map(p => p.latencyMs)
    const avgLatencyMs1h = okLatencies.length
      ? Math.round(okLatencies.reduce((a, b) => a + b, 0) / okLatencies.length)
      : null

    latestProbe = {
      targetUrl: mainAppUrl,
      status: ok ? 'up' : 'down',
      statusCode,
      latencyMs,
      version,
      checkedAt,
      counts,
      error: errorMessage,
      uptimePercent1h: Math.round((upCount / probeHistory.length) * 1000) / 10,
      avgLatencyMs1h,
      history: probeHistory.slice(-30)
    }
    return latestProbe
  }

  let probeTimer = null
  if (probeSeconds > 0) {
    runProbe().catch(() => {})
    probeTimer = setInterval(() => {
      cleanupMemory()
      runProbe().catch(() => {})
    }, Math.max(10, probeSeconds) * 1000)
    probeTimer.unref()
  }

  function hasSession(req) {
    const token = req.headers.cookie?.match(/(?:^|;\s*)jws_monitor_session=([0-9a-f]{64})(?:;|$)/)?.[1]
    if (!token) return null
    const digest = hash('sha256', token)
    const entry = sessions.get(digest)
    if (!entry || entry.expiresAt <= Date.now()) {
      if (entry) sessions.delete(digest)
      return null
    }
    return digest
  }

  function setSessionCookie(res, value, secure) {
    res.setHeader(
      'Set-Cookie',
      `jws_monitor_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${value ? sessionSeconds : 0}${secure ? '; Secure' : ''}`
    )
  }

  async function handleApi(req, res, url) {
    const path = url.pathname
    const post = ['/api/login', '/api/logout', '/api/probe'].includes(path)
    const get = ['/api/session', '/api/overview'].includes(path)
    if (!post && !get) fail('接口不存在', 404)
    if (req.method !== (post ? 'POST' : 'GET')) fail('请求方法错误', 405)

    const { origin, host } = req.headers
    const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https'
    if ((post || origin) && origin !== (secure ? 'https://' : 'http://') + host) {
      fail('仅允许本站点请求', 403)
    }
    if (post && req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') {
      fail('仅允许本站点请求', 403)
    }

    cleanupMemory()
    const digest = hasSession(req)

    if (path === '/api/session') {
      return res.end(JSON.stringify({ authenticated: Boolean(digest), configured: isConfigured() }))
    }

    if (path === '/api/login') {
      const input = await readJsonBody(req)
      await verifyCredentials(input.username, input.password, req)
      const token = randomBytes(32).toString('hex')
      const nextDigest = hash('sha256', token)
      sessions.set(nextDigest, { expiresAt: Date.now() + sessionSeconds * 1000 })
      setSessionCookie(res, token, secure)
      return res.end(JSON.stringify({ authenticated: true }))
    }

    if (path === '/api/logout') {
      if (digest) sessions.delete(digest)
      setSessionCookie(res, '', secure)
      return res.end(JSON.stringify({ authenticated: false }))
    }

    if (!digest) fail('请先登录监测后台', 401)

    if (path === '/api/probe') {
      const health = await runProbe()
      return res.end(JSON.stringify({ health }))
    }

    if (path === '/api/overview') {
      const days = Number(url.searchParams.get('days') || 14)
      const health = (!latestProbe || Date.now() - latestProbe.checkedAt > 90_000)
        ? await runProbe()
        : latestProbe
      const overview = await collectOverview({ dbPath, days, now: Date.now(), health })
      return res.end(JSON.stringify(overview))
    }
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'"
    )
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')

    try {
      let url
      try { url = new URL(req.url, 'http://localhost') } catch { fail('地址无效') }
      let path
      try { path = decodeURIComponent(url.pathname) } catch { fail('地址无效') }

      if (path.startsWith('/api/')) return await handleApi(req, res, url)
      if (req.method !== 'GET' && req.method !== 'HEAD') fail('请求方法错误', 405)

      if (path === '/robots.txt') {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        return res.end('User-agent: *\nDisallow: /\n')
      }

      const target = path === '/' ? 'index.html' : path.replace(/^\/+/, '')
      const file = await realpath(join(publicRoot, target)).catch(() => null)
      const type = file?.startsWith(publicRoot + sep) && types[extname(file)]
      if (!type) fail('页面不存在', 404)

      const content = await readFile(file)
      res.setHeader('Content-Type', type)
      res.setHeader('Cache-Control', 'no-cache')
      res.end(req.method === 'HEAD' ? undefined : content)
    } catch (error) {
      const status = error.status || 500
      if (status === 500) console.error(error)
      res.writeHead(status).end(JSON.stringify({ error: status === 500 ? '监测服务暂时不可用' : error.message }))
    }
  })

  server.on('close', () => {
    if (probeTimer) clearInterval(probeTimer)
  })

  return { server, runProbe }
}

async function runPasswordHashCli() {
  let password = ''
  const idx = process.argv.indexOf('--hash-password')
  if (idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) {
    password = process.argv[idx + 1]
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    try {
      password = await rl.question('请输入监测后台管理员密码（8 至 128 位）：')
    } finally {
      rl.close()
    }
  }
  const encoded = await hashMonitorPassword(password)
  console.log(`MONITOR_PASSWORD_HASH=${encoded}`)
}

if (import.meta.main) {
  if (process.argv.includes('--hash-password')) {
    runPasswordHashCli().catch(err => {
      console.error(err.message)
      process.exit(1)
    })
  } else {
    process.umask(0o077)
    const { server } = createMonitorServer()
    const port = Number(process.env.MONITOR_PORT ?? 3001)
    const host = process.env.MONITOR_HOST || '127.0.0.1'
    server.listen(port, host, () => {
      console.log(`交我顺监测后台 http://${host}:${server.address().port}`)
    })
  }
}
