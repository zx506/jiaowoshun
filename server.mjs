import { hash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { extname, join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const root = join(import.meta.dirname, 'public')
if (import.meta.main) process.umask(0o077)
const db = new DatabaseSync(process.env.DB_PATH || join(import.meta.dirname, 'rides.sqlite'))
if (db.location()?.startsWith(root + sep)) throw new Error('DB_PATH 请放在 public 目录外')
const minute = 60_000
const windowMs = 15 * minute
const radius = 800
const sessionSeconds = 30 * 86400

db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    contact TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    digest TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expiresAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_session_expiry ON sessions(expiresAt);
  CREATE TABLE IF NOT EXISTS account_rides (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner INTEGER NOT NULL UNIQUE REFERENCES accounts(id),
    trip TEXT NOT NULL,
    driverId INTEGER REFERENCES account_rides(id) ON DELETE SET NULL,
    location TEXT
  );
  CREATE INDEX IF NOT EXISTS by_account_driver ON account_rides(driverId);
  CREATE TABLE IF NOT EXISTS location_sources (
    rideId INTEGER PRIMARY KEY REFERENCES account_rides(id) ON DELETE CASCADE,
    sessionDigest TEXT NOT NULL UNIQUE REFERENCES sessions(digest) ON DELETE CASCADE
  );
  CREATE TRIGGER IF NOT EXISTS clear_shared_location AFTER DELETE ON location_sources
  BEGIN
    UPDATE account_rides SET location = NULL WHERE id = OLD.rideId;
  END;
  UPDATE account_rides SET location = NULL WHERE location IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM location_sources WHERE rideId = account_rides.id);
  CREATE TABLE IF NOT EXISTS account_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    senderId INTEGER NOT NULL REFERENCES account_rides(id) ON DELETE CASCADE,
    recipientId INTEGER NOT NULL REFERENCES account_rides(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    sentAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_account_sender ON account_messages(senderId, recipientId);
  CREATE INDEX IF NOT EXISTS by_account_recipient ON account_messages(recipientId);
`)

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status })
}

function field(value, label, limit) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) {
    fail(`${label}请填写 1 至 ${limit} 个字符`)
  }
  return value.trim()
}

function campusEmail(value) {
  const email = field(value, '校内邮箱', 76).toLowerCase()
  if (!/^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*@sjtu\.edu\.cn$/.test(email)) {
    fail('请使用 @sjtu.edu.cn 校内邮箱')
  }
  return email
}

// 验证码只留在单进程内存中，重启后须重新获取。
const codes = new Map()
const mailLimits = new Map()
function limitMail(key, max, now) {
  let limit = mailLimits.get(key)
  if (!limit || limit.until <= now) {
    limit = { count: 0, until: now + 60 * minute }
    mailLimits.set(key, limit)
  }
  if (limit.count >= max) fail('验证码发送过于频繁，请稍后再试', 429)
  limit.count++
}

async function sendCode(email, req) {
  const { RESEND_API_KEY, MAIL_FROM } = process.env
  if (!RESEND_API_KEY || !MAIL_FROM) fail('尚未配置验证码邮件服务，请联系管理员', 503)
  const now = Date.now()
  if (codes.get(email)?.sentAt > now - minute) fail('请在 60 秒后重新获取验证码', 429)
  const ip = req.socket.remoteAddress
  const realIp = req.headers['x-real-ip']
  const localProxy = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)
  limitMail(localProxy && isIP(realIp) ? realIp : ip, 30, now)
  limitMail(email, 5, now)
  const code = String(randomInt(1_000_000)).padStart(6, '0')
  const challenge = { sentAt: now, attempts: 5 }
  codes.set(email, challenge)
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: MAIL_FROM, to: [email], subject: '交我顺 · 邮箱验证码',
        text: `你的交我顺验证码是 ${code}，5 分钟内有效。请勿转发给他人。如非本人操作，请忽略此邮件。`
      })
    })
    if (!response.ok || !(await response.json()).id) throw new Error()
    challenge.code = Buffer.from(code)
  } catch {
    codes.delete(email)
    fail('验证码邮件发送失败，请稍后重试', 502)
  }
}

function verifyCode(email, code, now) {
  const challenge = codes.get(email)
  if (!challenge?.code || challenge.sentAt <= now - 5 * minute || !challenge.attempts) {
    fail('验证码已失效，请重新获取')
  }
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || !timingSafeEqual(challenge.code, Buffer.from(code))) {
    challenge.attempts--
    fail(challenge.attempts ? '验证码错误，请检查后重试' : '验证码已失效，请重新获取')
  }
  delete challenge.code
}

function profile(data) {
  const name = field(data.name, '昵称', 20)
  const contact = field(data.contact, '联系方式', 20)
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{5,19}$/.test(contact) && !/^(?:\+86)?1[3-9]\d{9}$/.test(contact)) {
    fail('请填写微信号（字母开头，6 至 20 位）或 11 位手机号')
  }
  return { name, contact }
}

function coords(point) {
  const { lat, lng } = point || {}
  // 限于 public/map 中闵行校区周围的地图范围。
  if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < 30.97760909 || lat > 31.09057410 || lng < 121.35498046 || lng > 121.48681641) {
    fail('请选择闵行校区周边地图内的位置')
  }
  return { lat, lng }
}

function stop(point) {
  return { ...coords(point), name: field(point.name, '地点名称', 60) }
}

function validateTrip(data, now) {
  const { role, seats, departAt } = data
  if (!['driver', 'passenger'].includes(role)) fail('请选择司机或乘客')
  if (!Number.isInteger(seats) || seats < 1 || seats > 4) fail('人数必须在 1 至 4 之间')
  if (!Number.isSafeInteger(departAt) || departAt < now - 2 * minute || departAt > now + 7 * 86400000) {
    fail('请选择未来 7 天内的出发时间')
  }
  const from = stop(data.from)
  const to = stop(data.to)
  if (from.lat === to.lat && from.lng === to.lng) fail('出发地和目的地不能相同')
  if (data.note != null && (typeof data.note !== 'string' || data.note.length > 120)) fail('备注最多 120 个字符')
  return { role, from, to, departAt, seats, note: data.note?.trim() || '' }
}

function distance(a, b) {
  const rad = Math.PI / 180
  const h = Math.sin((a.lat - b.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((a.lng - b.lng) * rad / 2) ** 2
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)))
}

const assign = db.prepare('UPDATE account_rides SET driverId = ? WHERE id = ?')
function match(drivers, passengers, cutoff) {
  const byId = new Map(drivers.map(d => [d.trip.id, d]))
  for (const p of passengers) {
    if (p.driverId) byId.get(p.driverId).remaining -= p.trip.seats
  }
  // 先保留已有配对，再按乘客发布顺序选择距离和时间最接近的司机。
  for (const p of passengers) {
    if (p.driverId || p.trip.departAt < cutoff) continue
    let best
    let score = Infinity
    for (const d of drivers) {
      if (d.remaining < p.trip.seats || d.trip.departAt < cutoff) continue
      const delta = Math.abs(d.trip.departAt - p.trip.departAt)
      if (delta > windowMs) continue
      const from = distance(d.trip.from, p.trip.from)
      const to = distance(d.trip.to, p.trip.to)
      if (from > radius || to > radius) continue
      // 两个站点本身相隔不到 800 米时，也要排除方向相反的短途行程。
      if (from + to >= distance(d.trip.from, p.trip.to) + distance(d.trip.to, p.trip.from)) continue
      const cost = (from + to) / radius + delta / windowMs
      if (cost < score) {
        best = d
        score = cost
      }
    }
    if (!best) continue
    p.driverId = best.trip.id
    best.remaining -= p.trip.seats
    assign.run(p.driverId, p.trip.id)
  }
}

// 回滚时旧版仍只访问 rides。旧行程按原期限清理，不参与账号匹配。
const rideTables = ['account_rides']
if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'rides'").get()) rideTables.push('rides')
const cleanupQueries = rideTables.map(table => ({
  expire: db.prepare(`DELETE FROM ${table} WHERE trip->>'departAt' < ?
    OR (trip->>'departAt' < ? AND driverId IS NULL
      AND NOT EXISTS (SELECT 1 FROM ${table} p WHERE p.driverId = ${table}.id))`),
  forget: db.prepare(`UPDATE ${table} SET location = NULL WHERE location IS NOT NULL
    AND (location->>'updatedAt' < ? OR (driverId IS NULL
      AND NOT EXISTS (SELECT 1 FROM ${table} p WHERE p.driverId = ${table}.id)))`)
}))
const expireSessions = db.prepare('DELETE FROM sessions WHERE expiresAt <= ?')
function cleanup(now) {
  // 读取行程之前撤销已过期会话的位置，不等下一轮定时清理。
  expireSessions.run(now)
  for (const { expire, forget } of cleanupQueries) {
    expire.run(now - 120 * minute, now - windowMs)
    forget.run(now - 5 * minute)
  }
}

function cleanupAuth(now) {
  for (const [email, entry] of codes) if (entry.sentAt <= now - 5 * minute) codes.delete(email)
  for (const [key, limit] of mailLimits) if (limit.until <= now) mailLimits.delete(key)
}

const conversation = `(senderId = $rideId AND recipientId = $peerId)
  OR (senderId = $peerId AND recipientId = $rideId)`
const history = db.prepare(`SELECT id, senderId, text, sentAt FROM account_messages WHERE ${conversation} ORDER BY id`)
const trimHistory = db.prepare(`DELETE FROM account_messages WHERE id IN (
  SELECT id FROM account_messages WHERE ${conversation} ORDER BY id DESC LIMIT -1 OFFSET 50)`)

const all = db.prepare('SELECT id, owner = ? AS mine, trip, driverId, location FROM account_rides ORDER BY id')
// 只在服务端比较发布会话，客户端只拿到自己的共享状态。
const source = db.prepare('SELECT sessionDigest = ? AS mine FROM location_sources WHERE rideId = ?')
function state(owner, now, digest) {
  const rows = all.all(owner).map(({ id, mine, trip, driverId, location }) => {
    const details = JSON.parse(trip)
    return { mine, driverId, remaining: details.seats, trip: { ...details, id, location: JSON.parse(location) } }
  })
  const drivers = rows.filter(r => r.trip.role === 'driver')
  const passengers = rows.filter(r => r.trip.role === 'passenger')
  match(drivers, passengers, now - windowMs)
  const mine = rows.find(r => r.mine)
  const peers = mine ? rows.filter(r => r.driverId === mine.trip.id || r.trip.id === mine.driverId) : []
  const sharing = mine && source.get(digest, mine.trip.id)
  if (mine && !sharing) mine.trip.locationOff = true
  return {
    ride: mine?.trip || null,
    canShareLocation: !!sharing?.mine,
    peers: peers.map(r => ({
      ...r.trip, messages: history.all({ rideId: mine.trip.id, peerId: r.trip.id })
    })),
    remainingSeats: mine?.trip.role === 'driver' ? mine.remaining : null,
    counts: {
      driver: drivers.filter(d => d.remaining && d.trip.departAt >= now - windowMs).length,
      passenger: passengers.filter(p => !p.driverId && p.trip.departAt >= now - windowMs).length
    }
  }
}

function action(path, data, owner, now, user, digest) {
  if (path === '/api/state') return
  const mine = db.prepare('SELECT id, driverId FROM account_rides WHERE owner = ?').get(owner)
  if (path === '/api/profile') {
    if (mine) fail('行程结束后才能修改资料', 409)
    return
  }
  if (path === '/api/rides') {
    if (mine) fail('你已有进行中的行程，请先完成或取消', 409)
    const trip = { ...validateTrip(data, now), name: user.name, contact: user.contact }
    const { lastInsertRowid } = db.prepare('INSERT INTO account_rides(owner, trip) VALUES (?, ?)').run(owner, JSON.stringify(trip))
    db.prepare('INSERT INTO location_sources(rideId, sessionDigest) VALUES (?, ?)').run(lastInsertRowid, digest)
    return
  }
  if (!mine) fail('当前没有进行中的行程', 409)
  if (mine.id !== data.rideId) fail('行程已变更，请重新确认', 409)
  if (path === '/api/messages') {
    const { rideId, peerId } = data
    if (!Number.isSafeInteger(peerId)) fail('请选择聊天对象')
    const paired = mine.driverId ? mine.driverId === peerId
      : db.prepare('SELECT 1 FROM account_rides WHERE id = ? AND driverId = ?').get(peerId, mine.id)
    if (!paired) fail('只能给当前匹配的同学发送消息', 409)
    const text = field(data.text, '消息', 300)
    if (text.includes('\0')) fail('消息含有无效字符')
    db.prepare('INSERT INTO account_messages(senderId, recipientId, text, sentAt) VALUES (?, ?, ?, ?)')
      .run(mine.id, peerId, text, now)
    trimHistory.run({ rideId, peerId })
    return
  }
  if (path === '/api/location') {
    if (data.clear === true) {
      // 同账号的任何设备均可撤回，删除后无法在本次行程内重建。
      db.prepare('DELETE FROM location_sources WHERE rideId = ?').run(mine.id)
      return
    }
    const sharing = source.get(digest, mine.id)
    if (!sharing) fail('本次行程已停止共享位置', 409)
    if (!sharing.mine) fail('只有发布行程的设备可以共享位置', 403)
    if (mine.driverId && data.driverId !== mine.driverId) fail('匹配的车主已变更', 409)
    if (!mine.driverId && !db.prepare('SELECT 1 FROM account_rides WHERE driverId = ?').get(mine.id)) {
      fail('匹配成功后才能共享位置', 409)
    }
    const location = JSON.stringify({ ...coords(data), updatedAt: now })
    db.prepare('UPDATE account_rides SET location = ? WHERE id = ?').run(location, mine.id)
  } else {
    if (path === '/api/complete') db.prepare('DELETE FROM account_rides WHERE driverId = ?').run(mine.id)
    db.prepare('DELETE FROM account_rides WHERE id = ?').run(mine.id)
    cleanup(now)
  }
}

const account = db.prepare('SELECT id, name, contact FROM accounts WHERE email = ?')
const saveAccount = db.prepare(`INSERT INTO accounts(email, name, contact) VALUES (?, ?, ?)
  ON CONFLICT(email) DO UPDATE SET name = excluded.name, contact = excluded.contact
  RETURNING id, name, contact`)
function transact(path, data, email, digest, now) {
  db.exec('BEGIN IMMEDIATE')
  try {
    cleanup(now)
    let person
    if (path === '/api/profile' || path === '/api/rides') {
      const { name, contact } = profile(data)
      person = saveAccount.get(email, name, contact)
    } else if (email) person = account.get(email)
    const owner = person?.id ?? null
    const user = email ? { email, name: person?.name ?? '', contact: person?.contact ?? '' } : null
    action(path, data, owner, now, user, digest)
    const result = { user, ...state(owner, now, digest) }
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

async function body(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 8192) fail('请求内容过长', 413)
    chunks.push(chunk)
  }
  if (!size) return {}
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail('请提交 JSON 数据', 415)
  let data
  try { data = JSON.parse(Buffer.concat(chunks).toString()) } catch { fail('JSON 格式有误') }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('请提交有效的信息')
  return data
}

const findSession = db.prepare('SELECT email FROM sessions WHERE digest = ? AND expiresAt > ?')
const posts = ['/api/rides', '/api/cancel', '/api/complete', '/api/location', '/api/messages', '/api/profile',
  '/api/auth/code', '/api/auth/verify', '/api/auth/logout']
async function api(req, res, path) {
  const { origin, host, cookie } = req.headers
  const post = posts.includes(path)
  if (!post && path !== '/api/state') fail('接口不存在', 404)
  if (req.method !== (post ? 'POST' : 'GET')) fail('请求方法错误', 405)
  const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https'
  if ((post || origin) && origin !== (secure ? 'https://' : 'http://') + host) fail('仅允许本站请求', 403)
  if (post && req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') fail('仅允许本站请求', 403)
  const input = post ? await body(req) : {}
  const now = Date.now()
  const token = cookie?.match(/(?:^|;\s*)jws_session=([0-9a-f]{64})(?:;|$)/)?.[1]
  let digest = token && hash('sha256', token)
  let email = digest && findSession.get(digest, now)?.email
  function setSession(value) {
    res.setHeader('Set-Cookie', `jws_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${value ? sessionSeconds : 0}${secure ? '; Secure' : ''}`)
  }
  if (path === '/api/auth/code' || path === '/api/auth/verify') {
    if (email) fail('已登录，请刷新页面', 409)
    email = campusEmail(input.email)
    if (path === '/api/auth/code') {
      await sendCode(email, req)
      return res.end('{}')
    }
    verifyCode(email, input.code, now)
    const value = randomBytes(32).toString('hex')
    digest = hash('sha256', value)
    db.prepare('INSERT INTO sessions(digest, email, expiresAt) VALUES (?, ?, ?)')
      .run(digest, email, now + sessionSeconds * 1000)
    setSession(value)
    path = '/api/state'
  } else if (post) {
    if (!email) fail('请先登录校内邮箱', 401)
    // 其他标签页可能已切换账号，不能把旧表单或位置提交给新账号。
    if (req.headers['x-account'] !== email) fail('登录账号已变更，请刷新页面', 409)
    if (path === '/api/auth/logout') {
      db.prepare('DELETE FROM sessions WHERE digest = ?').run(digest)
      setSession('')
      email = null
      path = '/api/state'
    }
  }
  res.end(JSON.stringify(transact(path, input, email, digest, now)))
}

const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json'
}

export const server = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  try {
    let path
    try { path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname) } catch { fail('地址无效') }
    if (path.startsWith('/api/')) return await api(req, res, path)
    if (req.method !== 'GET' && req.method !== 'HEAD') fail('请求方法错误', 405)
    const file = await realpath(join(root, path === '/' ? 'index.html' : path)).catch(() => null)
    const type = file?.startsWith(root + sep) && types[extname(file)]
    if (!type) fail('页面不存在', 404)
    const content = await readFile(file)
    res.setHeader('Content-Type', type)
    res.setHeader('Cache-Control', 'no-cache')
    res.end(content)
  } catch (error) {
    const status = error.status || 500
    if (status === 500) console.error(error)
    res.writeHead(status).end(JSON.stringify({ error: status === 500 ? '服务暂时不可用' : error.message }))
  }
})

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3000)
  server.listen(port, process.env.HOST || '0.0.0.0', () => console.log('交我顺 http://localhost:' + server.address().port))
  setInterval(() => {
    cleanup(Date.now())
    cleanupAuth(Date.now())
  }, minute).unref()
}
