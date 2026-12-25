import { randomBytes } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const root = join(import.meta.dirname, 'public')
if (import.meta.main) process.umask(0o077)
const db = new DatabaseSync(process.env.DB_PATH || join(import.meta.dirname, 'rides.sqlite'))
if (db.location()?.startsWith(root + sep)) throw new Error('DB_PATH 请放在 public 目录外')
const minute = 60_000
const windowMs = 15 * minute
const radius = 800

db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS rides (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL UNIQUE,
    trip TEXT NOT NULL,
    driverId INTEGER REFERENCES rides(id) ON DELETE SET NULL,
    location TEXT
  );
  CREATE INDEX IF NOT EXISTS by_driver ON rides(driverId);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    senderId INTEGER NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
    recipientId INTEGER NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    sentAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_sender ON messages(senderId, recipientId);
  CREATE INDEX IF NOT EXISTS by_recipient ON messages(recipientId);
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
  return {
    role, from, to, departAt, seats, name: field(data.name, '昵称', 20),
    contact: field(data.contact, '联系方式', 50), note: data.note?.trim() || ''
  }
}

function distance(a, b) {
  const rad = Math.PI / 180
  const h = Math.sin((a.lat - b.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((a.lng - b.lng) * rad / 2) ** 2
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)))
}

const assign = db.prepare('UPDATE rides SET driverId = ? WHERE id = ?')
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

const expire = db.prepare(`DELETE FROM rides WHERE trip->>'departAt' < ?
  OR (trip->>'departAt' < ? AND driverId IS NULL
    AND NOT EXISTS (SELECT 1 FROM rides p WHERE p.driverId = rides.id))`)
const forget = db.prepare(`UPDATE rides SET location = NULL WHERE location IS NOT NULL
  AND (location->>'updatedAt' < ? OR (driverId IS NULL
    AND NOT EXISTS (SELECT 1 FROM rides p WHERE p.driverId = rides.id)))`)
function cleanup(now) {
  expire.run(now - 120 * minute, now - windowMs)
  forget.run(now - 5 * minute)
}

const conversation = `(senderId = $rideId AND recipientId = $peerId)
  OR (senderId = $peerId AND recipientId = $rideId)`
const history = db.prepare(`SELECT id, senderId, text, sentAt FROM messages WHERE ${conversation} ORDER BY id`)
const trimHistory = db.prepare(`DELETE FROM messages WHERE id IN (
  SELECT id FROM messages WHERE ${conversation} ORDER BY id DESC LIMIT -1 OFFSET 50)`)

const all = db.prepare('SELECT id, owner = ? AS mine, trip, driverId, location FROM rides ORDER BY id')
function state(owner, now) {
  const rows = all.all(owner).map(({ id, mine, trip, driverId, location }) => {
    const details = JSON.parse(trip)
    if (!mine) delete details.locationOff
    return { mine, driverId, remaining: details.seats, trip: { ...details, id, location: JSON.parse(location) } }
  })
  const drivers = rows.filter(r => r.trip.role === 'driver')
  const passengers = rows.filter(r => r.trip.role === 'passenger')
  match(drivers, passengers, now - windowMs)
  const mine = rows.find(r => r.mine)
  const peers = mine ? rows.filter(r => r.driverId === mine.trip.id || r.trip.id === mine.driverId) : []
  return {
    ride: mine?.trip || null,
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

function action(path, data, owner, now) {
  if (path === '/api/state') return
  const mine = db.prepare("SELECT id, driverId, trip->>'locationOff' AS locationOff FROM rides WHERE owner = ?").get(owner)
  if (path === '/api/rides') {
    if (mine) fail('你已有进行中的行程，请先完成或取消', 409)
    const trip = validateTrip(data, now)
    db.prepare('INSERT INTO rides(owner, trip) VALUES (?, ?)').run(owner, JSON.stringify(trip))
    return
  }
  if (!mine) fail('当前没有进行中的行程', 409)
  if (path === '/api/messages') {
    const { rideId, peerId } = data
    if (rideId !== mine.id) fail('当前行程已变更', 409)
    if (!Number.isSafeInteger(peerId)) fail('请选择聊天对象')
    const paired = mine.driverId ? mine.driverId === peerId
      : db.prepare('SELECT 1 FROM rides WHERE id = ? AND driverId = ?').get(peerId, mine.id)
    if (!paired) fail('只能给当前匹配的同学发送消息', 409)
    const text = field(data.text, '消息', 300)
    if (text.includes('\0')) fail('消息含有无效字符')
    db.prepare('INSERT INTO messages(senderId, recipientId, text, sentAt) VALUES (?, ?, ?, ?)')
      .run(mine.id, peerId, text, now)
    trimHistory.run({ rideId, peerId })
    return
  }
  if (path === '/api/location') {
    if (data.rideId !== undefined && data.rideId !== mine.id) fail('当前行程已变更', 409)
    if (data.clear === true) {
      db.prepare("UPDATE rides SET location = NULL, trip = json_set(trip, '$.locationOff', json('true')) WHERE id = ?").run(mine.id)
      return
    }
    if (mine.locationOff) fail('本次行程已停止共享位置', 409)
    if (mine.driverId && data.driverId !== mine.driverId) fail('匹配的车主已变更', 409)
    if (!mine.driverId && !db.prepare('SELECT 1 FROM rides WHERE driverId = ?').get(mine.id)) {
      fail('匹配成功后才能共享位置', 409)
    }
    const location = JSON.stringify({ ...coords(data), updatedAt: now })
    db.prepare('UPDATE rides SET location = ? WHERE id = ?').run(location, mine.id)
  } else {
    if (path === '/api/complete') db.prepare('DELETE FROM rides WHERE driverId = ?').run(mine.id)
    db.prepare('DELETE FROM rides WHERE id = ?').run(mine.id)
    cleanup(now)
  }
}

function transact(path, data, owner) {
  const now = Date.now()
  db.exec('BEGIN IMMEDIATE')
  try {
    cleanup(now)
    action(path, data, owner, now)
    const result = state(owner, now)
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
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('请提交有效的行程信息')
  return data
}

async function api(req, res, path) {
  const { origin, host, cookie } = req.headers
  const post = ['/api/rides', '/api/cancel', '/api/complete', '/api/location', '/api/messages'].includes(path)
  if (!post && path !== '/api/state') fail('接口不存在', 404)
  if (req.method !== (post ? 'POST' : 'GET')) fail('请求方法错误', 405)
  const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https'
  if ((post || origin) && origin !== (secure ? 'https://' : 'http://') + host) fail('仅允许本站请求', 403)
  if (post && req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') fail('仅允许本站请求', 403)
  let owner = cookie?.match(/(?:^|;\s*)beiqu=([0-9a-f]{64})(?:;|$)/)?.[1]
  if (!owner) {
    owner = randomBytes(32).toString('hex')
    res.setHeader('Set-Cookie', `beiqu=${owner}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${secure ? '; Secure' : ''}`)
  }
  const input = post ? await body(req) : {}
  res.end(JSON.stringify(transact(path, input, owner)))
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
  setInterval(() => cleanup(Date.now()), minute).unref()
}
