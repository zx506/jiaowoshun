import { hash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { extname, join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { places, maxEndpointMeters, nearEndpointMeters } from './public/places.js'

const root = join(import.meta.dirname, 'public')
if (import.meta.main) process.umask(0o077)
const db = new DatabaseSync(process.env.DB_PATH || join(import.meta.dirname, 'rides.sqlite'))
if (db.location()?.startsWith(root + sep)) throw new Error('DB_PATH 请放在 public 目录外')
const minute = 60_000
const windowMs = 15 * minute
const meetingWindow = 10 * minute
const requestTTL = 10 * minute
const sessionSeconds = 30 * 86400

db.exec(`
  PRAGMA busy_timeout = 3000;
  PRAGMA foreign_keys = ON;
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    contact TEXT NOT NULL,
    gender TEXT CHECK (gender IN ('male','female')),
    showGenderEarly INTEGER NOT NULL DEFAULT 0 CHECK (showGenderEarly IN (0,1)),
    passwordHash TEXT,
    vehicle TEXT,
    createdAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS sessions (
    digest TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expiresAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_session_expiry ON sessions(expiresAt);
  -- 与旧版自动配对隔离。回滚时旧服务不会给新版行程自动分配座位。
  CREATE TABLE IF NOT EXISTS flow_rides (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner INTEGER NOT NULL UNIQUE REFERENCES accounts(id),
    trip TEXT NOT NULL,
    driverId INTEGER REFERENCES flow_rides(id) ON DELETE SET NULL,
    location TEXT,
    phase TEXT NOT NULL DEFAULT 'open' CHECK (phase IN ('open','arrived','boarded','departed')),
    shareKey TEXT NOT NULL UNIQUE
  );
  CREATE INDEX IF NOT EXISTS by_flow_driver ON flow_rides(driverId);
  CREATE TABLE IF NOT EXISTS flow_sources (
    rideId INTEGER PRIMARY KEY REFERENCES flow_rides(id) ON DELETE CASCADE,
    sessionDigest TEXT NOT NULL UNIQUE REFERENCES sessions(digest) ON DELETE CASCADE
  );
  CREATE TRIGGER IF NOT EXISTS clear_flow_location AFTER DELETE ON flow_sources
  BEGIN
    UPDATE flow_rides SET location = NULL WHERE id = OLD.rideId;
  END;
  UPDATE flow_rides SET location = NULL WHERE location IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM flow_sources WHERE rideId = flow_rides.id);
  CREATE TABLE IF NOT EXISTS flow_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    senderId INTEGER NOT NULL REFERENCES flow_rides(id) ON DELETE CASCADE,
    recipientId INTEGER NOT NULL REFERENCES flow_rides(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    sentAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_flow_sender ON flow_messages(senderId, recipientId);
  CREATE INDEX IF NOT EXISTS by_flow_recipient ON flow_messages(recipientId);
  CREATE TRIGGER IF NOT EXISTS end_expired_group BEFORE DELETE ON flow_rides
  WHEN OLD.phase = 'departed'
  BEGIN
    DELETE FROM flow_rides WHERE driverId = OLD.id;
  END;
  CREATE TRIGGER IF NOT EXISTS reset_passenger AFTER UPDATE OF driverId ON flow_rides
  WHEN OLD.driverId IS NOT NULL AND NEW.driverId IS NULL
  BEGIN
    UPDATE flow_rides SET location = NULL, phase = 'open' WHERE id = NEW.id;
  END;
  CREATE TABLE IF NOT EXISTS ride_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    driver INTEGER NOT NULL REFERENCES flow_rides(id) ON DELETE CASCADE,
    passenger INTEGER NOT NULL REFERENCES flow_rides(id) ON DELETE CASCADE,
    sender INTEGER NOT NULL CHECK (sender = driver OR sender = passenger),
    expiresAt INTEGER NOT NULL,
    declined INTEGER NOT NULL DEFAULT 0,
    UNIQUE(driver, passenger)
  );
  CREATE INDEX IF NOT EXISTS request_passenger ON ride_requests(passenger);
  -- 一条记录对应实际完成的一组同行。活动行程删除后只保留统计与致谢所需信息。
  CREATE TABLE IF NOT EXISTS ride_history (
    passengerRide INTEGER PRIMARY KEY,
    driverRide INTEGER NOT NULL,
    driverAccount INTEGER NOT NULL REFERENCES accounts(id),
    passengerAccount INTEGER NOT NULL REFERENCES accounts(id),
    seats INTEGER NOT NULL CHECK (seats BETWEEN 1 AND 4),
    completedAt INTEGER NOT NULL,
    CHECK (driverAccount <> passengerAccount)
  );
  CREATE INDEX IF NOT EXISTS history_driver ON ride_history(driverAccount,driverRide);
  CREATE INDEX IF NOT EXISTS history_passenger ON ride_history(passengerAccount);
  CREATE TABLE IF NOT EXISTS ride_thanks (
    passengerRide INTEGER PRIMARY KEY REFERENCES ride_history(passengerRide) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'cola' CHECK (kind = 'cola'),
    message TEXT CHECK (length(message) <= 120),
    sentAt INTEGER NOT NULL
  );
  CREATE VIEW IF NOT EXISTS doc_help_doc AS
    SELECT count(DISTINCT driverRide) AS trips, coalesce(sum(seats), 0) AS people,
      count(t.passengerRide) AS colas
    FROM ride_history h LEFT JOIN ride_thanks t USING (passengerRide);
  -- 仅记录按北京时间聚合的匿名运营统计，不存 IP、账号或自选精确坐标。
  CREATE TABLE IF NOT EXISTS daily_metrics (
    day TEXT NOT NULL,
    metric TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, metric)
  );
  CREATE TABLE IF NOT EXISTS daily_routes (
    day TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('driver', 'passenger')),
    fromName TEXT NOT NULL,
    toName TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, role, fromName, toName)
  );
  CREATE TABLE IF NOT EXISTS daily_salts (
    day TEXT PRIMARY KEY,
    salt TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS daily_dedupe (
    day TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('uv', 'dau')),
    token TEXT NOT NULL,
    PRIMARY KEY (day, kind, token)
  );
`)

// 旧账号原地升级，保留行程、历史和会话所依赖的 id 与邮箱。NULL 表示未设置。
const accountColumns = db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name)
if (!accountColumns.includes('gender')) db.exec("ALTER TABLE accounts ADD COLUMN gender TEXT CHECK (gender IN ('male','female'))")
if (!accountColumns.includes('showGenderEarly')) db.exec('ALTER TABLE accounts ADD COLUMN showGenderEarly INTEGER NOT NULL DEFAULT 0 CHECK (showGenderEarly IN (0,1))')
if (!accountColumns.includes('passwordHash')) db.exec('ALTER TABLE accounts ADD COLUMN passwordHash TEXT')
if (!accountColumns.includes('vehicle')) db.exec('ALTER TABLE accounts ADD COLUMN vehicle TEXT')
if (!accountColumns.includes('createdAt')) db.exec('ALTER TABLE accounts ADD COLUMN createdAt INTEGER')

const addMetric = db.prepare(`INSERT INTO daily_metrics(day, metric, count) VALUES (?, ?, ?)
  ON CONFLICT(day, metric) DO UPDATE SET count = count + excluded.count`)
const addRouteMetric = db.prepare(`INSERT INTO daily_routes(day, role, fromName, toName, count) VALUES (?, ?, ?, ?, 1)
  ON CONFLICT(day, role, fromName, toName) DO UPDATE SET count = count + 1`)
const readDailySalt = db.prepare('SELECT salt FROM daily_salts WHERE day = ?')
const writeDailySalt = db.prepare('INSERT OR IGNORE INTO daily_salts(day, salt) VALUES (?, ?)')
const markDailyUnique = db.prepare('INSERT OR IGNORE INTO daily_dedupe(day, kind, token) VALUES (?, ?, ?)')
const pruneDailyDedupe = db.prepare('DELETE FROM daily_dedupe WHERE day < ?')
const pruneDailySalts = db.prepare('DELETE FROM daily_salts WHERE day < ?')
const seenUnique = new Map()

function beijingDay(now) {
  return new Date(now + 8 * 3600000).toISOString().slice(0, 10)
}

function bumpMetric(now, metric, delta = 1) {
  if (delta > 0) addMetric.run(beijingDay(now), metric, delta)
}

function recordRoute(now, role, from, to) {
  addRouteMetric.run(beijingDay(now), role, publicStop(from).name, publicStop(to).name)
}

function recordUnique(now, kind, rawKey) {
  const day = beijingDay(now)
  let bucket = seenUnique.get(day)
  if (!bucket) {
    if (seenUnique.size >= 3) {
      const cutoff = beijingDay(now - 2 * 86400000)
      for (const old of seenUnique.keys()) if (old < cutoff) seenUnique.delete(old)
    }
    bucket = new Set()
    seenUnique.set(day, bucket)
  }
  const cacheKey = kind + ':' + rawKey
  if (bucket.has(cacheKey)) return
  let row = readDailySalt.get(day)
  if (!row) {
    writeDailySalt.run(day, randomBytes(16).toString('hex'))
    row = readDailySalt.get(day)
  }
  const token = hash('sha256', row.salt + '|' + cacheKey).slice(0, 24)
  if (markDailyUnique.run(day, kind, token).changes === 1) {
    addMetric.run(day, kind, 1)
  }
  bucket.add(cacheKey)
}

function recordPageView(now, req) {
  try {
    bumpMetric(now, 'pv')
    const ua = String(req.headers['user-agent'] || '').slice(0, 120)
    recordUnique(now, 'uv', `${clientIp(req)}|${ua}`)
  } catch {
    // 统计写入失败不影响正常打开首页。
  }
}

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

function clientIp(req) {
  const ip = req.socket.remoteAddress
  const realIp = req.headers['x-real-ip']
  const localProxy = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)
  return localProxy && isIP(realIp) ? realIp : ip
}

// 验证码与验证通过后的短期凭据都不落库，也不授予行程访问权。
const codes = new Map()
const tickets = new Map()
const limits = new Map()
function takeLimit(key, max, now, minutes = 60) {
  let limit = limits.get(key)
  if (!limit || limit.until <= now) {
    limit = { count: 0, until: now + minutes * minute }
    limits.set(key, limit)
  }
  if (limit.count >= max) {
    if (key.startsWith('mail:')) bumpMetric(now, 'mail_limited')
    fail(key.startsWith('mail:') ? '验证码发送过于频繁，请稍后再试' : '尝试次数过多，请 15 分钟后再试或找回密码', 429)
  }
  limit.count++
  return limit
}

async function sendCode(email, purpose, req) {
  const { RESEND_API_KEY, MAIL_FROM } = process.env
  if (!RESEND_API_KEY || !MAIL_FROM) fail('尚未配置验证码邮件服务，请联系管理员', 503)
  const now = Date.now()
  if (codes.get(email)?.sentAt > now - minute) {
    bumpMetric(now, 'mail_limited')
    fail('请在 60 秒后重新获取验证码', 429)
  }
  takeLimit('mail:' + clientIp(req), 30, now)
  takeLimit('mail:' + email, 5, now)
  const code = String(randomInt(1_000_000)).padStart(6, '0')
  const challenge = { sentAt: now, attempts: 5, purpose }
  const label = purpose === 'reset' ? '重置密码' : '注册或首次设置密码'
  codes.set(email, challenge)
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: MAIL_FROM, to: [email], subject: '交我顺 · ' + label,
        text: `你正在交我顺${label}。验证码是 ${code}，5 分钟内有效。请勿转发给他人。如非本人操作，请忽略此邮件。`
      })
    })
    if (!response.ok || !(await response.json()).id) throw new Error()
    challenge.code = Buffer.from(code)
    bumpMetric(now, 'mail_sent')
  } catch {
    if (codes.get(email) === challenge) codes.delete(email)
    bumpMetric(now, 'mail_fail')
    fail('验证码邮件发送失败，请稍后重试', 502)
  }
}

function verifyCode(email, purpose, code, now) {
  const challenge = codes.get(email)
  if (!challenge?.code || challenge.purpose !== purpose || challenge.sentAt <= now - 5 * minute || !challenge.attempts) {
    fail('验证码已失效，请重新获取')
  }
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || !timingSafeEqual(challenge.code, Buffer.from(code))) {
    challenge.attempts--
    fail(challenge.attempts ? '验证码错误，请检查后重试' : '验证码已失效，请重新获取')
  }
  delete challenge.code
  const person = account.get(email)
  if (purpose === 'setup' && person?.passwordHash) fail('此邮箱已设置密码，请直接登录或找回密码', 409)
  if (purpose === 'reset' && !person?.passwordHash) fail('此邮箱尚未设置密码，请选择注册或首次设置密码', 409)
  const mode = purpose === 'reset' ? 'reset' : person ? 'upgrade' : 'register'
  const ticket = randomBytes(32).toString('hex')
  tickets.set(email, { mode, digest: hash('sha256', ticket), until: now + 10 * minute })
  return { ticket, mode }
}

function genderValue(value) {
  if (value == null || value === 'male' || value === 'female') return value ?? null
  fail('请选择男、女或不透露')
}

// 升级和旧客户端只提交性别时，绝不据此扩大可见范围。
function genderSettings(data, previous = {}) {
  const gender = data.gender === undefined ? previous.gender ?? null : genderValue(data.gender)
  const show = data.showGenderEarly ?? (gender === previous.gender && !!previous.showGenderEarly)
  if (typeof show !== 'boolean' || (show && !gender)) fail('请先选择性别，再设置提前展示')
  return { gender, showGenderEarly: show ? 1 : 0 }
}

function tripPreferences(data, role, seats, user) {
  const { preference, groupConfirmed } = data
  if (preference != null && !['male','female'].includes(preference)) fail('请选择有效的同行偏好')
  if (groupConfirmed !== undefined && typeof groupConfirmed !== 'boolean') fail('请确认同行人员信息')
  if (groupConfirmed && (role !== 'passenger' || seats < 2 || !user.showGenderEarly || !user.gender)) {
    fail('多人同行需先在资料中开启性别提前展示')
  }
  return { ...(preference ? { preference } : {}), ...(groupConfirmed ? { groupConfirmed: true } : {}) }
}

// 只使用本人同意提前展示的性别。不能通过反复试探偏好推断未公开的资料。
function preferenceReason(driver, passenger) {
  const required = driver.trip.preference
  const wanted = passenger.trip.preference
  if (required && passenger.listedGender !== required) {
    return passenger.listedGender ? '不符合车主的同行偏好' : '需在个人中心选择性别并开启提前展示'
  }
  if (required && passenger.trip.seats > 1 && !passenger.trip.groupConfirmed) return '请确认同组所有乘客均符合车主的偏好'
  if (wanted && driver.listedGender !== wanted) return '这趟车不符合你的车主偏好'
  return ''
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

// 只校验常见车牌与车辆展示信息的输入格式，不作车辆认证。行程内保存发布时的快照。
function vehicleInfo(vehicle) {
  const plate = field(vehicle?.plate, '车牌号', 16).normalize('NFKC').toUpperCase().replace(/[\s·•.-]/g, '')
  if (!/^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼][A-HJ-NP-Z][A-HJ-NP-Z0-9]{5,6}$/.test(plate)) {
    fail('请填写完整的 7 或 8 位车牌号，例如沪A12345 或沪AD12345')
  }
  const color = field(vehicle?.color, '车身颜色', 10)
  if (!/^[\p{Script=Han}a-zA-Z]+$/u.test(color)) fail('请用文字填写车身颜色，例如白色或深灰色')
  if (vehicle?.model != null && typeof vehicle.model !== 'string') fail('车辆型号格式有误')
  const model = (vehicle?.model ?? '').trim()
  if (model.length > 30) fail('车辆型号最多 30 个字符')
  if (model && !/^[\p{Script=Han}a-zA-Z0-9\s./+()（）·-]+$/u.test(model)) {
    fail('车辆型号请填写常见文字、数字或符号，例如特斯拉 Model Y')
  }
  return model ? { plate, color, model } : { plate, color }
}

function parseVehicle(raw) {
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

function fareAmount(value) {
  if (value === undefined) return 5
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 200) {
    fail('费用请填写 0 至 200 元之间的数字')
  }
  const amount = Math.round(value * 100) / 100
  if (Math.abs(value - amount) > 1e-9) fail('费用最多填写两位小数')
  return amount
}

function validateTrip(data, now, savedVehicle) {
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
  const trip = { role, from, to, departAt, seats, note: data.note?.trim() || '' }
  if (role === 'driver') {
    trip.vehicle = data.vehicle === undefined && savedVehicle ? savedVehicle : vehicleInfo(data.vehicle)
    trip.fare = fareAmount(data.fare)
  }
  return trip
}

function validateJoin(data) {
  if (!Number.isSafeInteger(data.driverId)) fail('请选择要上车的车次')
  const { seats } = data
  if (!Number.isInteger(seats) || seats < 1 || seats > 4) fail('上车人数必须在 1 至 4 之间')
  if (data.note != null && (typeof data.note !== 'string' || data.note.length > 120)) fail('备注最多 120 个字符')
  return { driverId: data.driverId, seats, note: data.note?.trim() || '' }
}

function distance(a, b) {
  const rad = Math.PI / 180
  const h = Math.sin((a.lat - b.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((a.lng - b.lng) * rad / 2) ** 2
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)))
}

// 旧匿名行程和整合版行程只按原有期限清理，不参与新版撮合。
const rideTables = ['rides', 'account_rides'].filter(table =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
const cleanupQueries = rideTables.map(table => ({
  expire: db.prepare(`DELETE FROM ${table} WHERE trip->>'departAt' < ?
    OR (trip->>'departAt' < ? AND driverId IS NULL
      AND NOT EXISTS (SELECT 1 FROM ${table} p WHERE p.driverId = ${table}.id))`),
  forget: db.prepare(`UPDATE ${table} SET location = NULL WHERE location IS NOT NULL
    AND (location->>'updatedAt' < ? OR (driverId IS NULL
      AND NOT EXISTS (SELECT 1 FROM ${table} p WHERE p.driverId = ${table}.id)))`)
}))
const expireSessions = db.prepare('DELETE FROM sessions WHERE expiresAt <= ?')
const expireRequests = db.prepare('DELETE FROM ride_requests WHERE declined = 0 AND expiresAt <= ?')
const expiredFilter = `driverId IN (SELECT id FROM flow_rides WHERE trip->>'departAt' <= $ended)
  OR (driverId IS NULL AND (trip->>'departAt' <= $ended OR
    (trip->>'departAt' <= $closed AND phase <> 'departed'
      AND NOT EXISTS (SELECT 1 FROM flow_rides p WHERE p.driverId = flow_rides.id))))`
const expiringTrips = db.prepare(`SELECT trip->>'role' AS role, count(*) AS count FROM flow_rides WHERE ${expiredFilter} GROUP BY role`)
const expireTrips = db.prepare(`DELETE FROM flow_rides WHERE ${expiredFilter}`)
const resetEmptyCar = db.prepare(`UPDATE flow_rides SET phase = 'open'
  WHERE phase = 'arrived' AND driverId IS NULL
  AND NOT EXISTS (SELECT 1 FROM flow_rides p WHERE p.driverId = flow_rides.id)`)
const forgetLocations = db.prepare(`UPDATE flow_rides SET location = NULL WHERE location IS NOT NULL
  AND (location->>'updatedAt' < ? OR (driverId IS NULL AND NOT EXISTS (
    SELECT 1 FROM flow_rides p WHERE p.driverId = flow_rides.id)))`)
function cleanup(now) {
  // 读取行程之前撤销已过期会话的位置，不等下一轮定时清理。
  expireSessions.run(now)
  expireRequests.run(now)
  // 已同行的乘客跟随车主的时钟；已出发的车即使最后一组提前完成也不得补位。
  const expiryArgs = { ended: now - 120 * minute, closed: now - windowMs }
  for (const row of expiringTrips.all(expiryArgs)) {
    bumpMetric(now, row.role === 'driver' ? 'ride_expire_driver' : 'ride_expire_passenger', row.count)
  }
  expireTrips.run(expiryArgs)
  resetEmptyCar.run()
  forgetLocations.run(now - 5 * minute)
  const dedupeCutoff = beijingDay(now - 2 * 86400000)
  pruneDailyDedupe.run(dedupeCutoff)
  pruneDailySalts.run(dedupeCutoff)
  for (const { expire, forget } of cleanupQueries) {
    expire.run(now - 120 * minute, now - windowMs)
    forget.run(now - 5 * minute)
  }
}

function cleanupAuth(now) {
  for (const [email, entry] of codes) if (entry.sentAt <= now - 5 * minute) codes.delete(email)
  for (const [email, entry] of tickets) if (entry.until <= now) tickets.delete(email)
  for (const [key, limit] of limits) if (limit.until <= now) limits.delete(key)
}

const conversation = `(senderId = $rideId AND recipientId = $peerId)
  OR (senderId = $peerId AND recipientId = $rideId)`
const history = db.prepare(`SELECT id, senderId, text, sentAt FROM flow_messages WHERE ${conversation} ORDER BY id`)
const trimHistory = db.prepare(`DELETE FROM flow_messages WHERE id IN (
  SELECT id FROM flow_messages WHERE ${conversation} ORDER BY id DESC LIMIT -1 OFFSET 50)`)

const all = db.prepare(`SELECT r.id, r.owner, r.trip, r.driverId, r.location, r.phase, r.shareKey,
    CASE WHEN a.showGenderEarly = 1 THEN a.gender END AS listedGender
  FROM flow_rides r JOIN accounts a ON a.id=r.owner ORDER BY r.id`)
const source = db.prepare('SELECT sessionDigest = ? AS mine FROM flow_sources WHERE rideId = ?')
const pending = db.prepare('SELECT * FROM ride_requests WHERE driver = ? OR passenger = ? ORDER BY id')
const takeSeat = db.prepare('UPDATE flow_rides SET driverId = ? WHERE id = ? AND driverId IS NULL')
const peerGender = db.prepare('SELECT gender FROM accounts WHERE id = ?')
const setPhase = db.prepare('UPDATE flow_rides SET phase = ? WHERE id = ?')
const removeRide = db.prepare('DELETE FROM flow_rides WHERE id = ?')
const recordGroup = db.prepare(`INSERT INTO ride_history
  (passengerRide, driverRide, driverAccount, passengerAccount, seats, completedAt) VALUES (?, ?, ?, ?, ?, ?)`)

function rides(owner) {
  const rows = all.all().map(row => {
    const trip = JSON.parse(row.trip)
    return { ...row, trip, location: JSON.parse(row.location), remaining: trip.seats }
  })
  const byId = new Map(rows.map(row => [row.id, row]))
  for (const row of rows) {
    if (row.driverId) byId.get(row.driverId).remaining -= row.trip.seats
  }
  const mine = rows.find(row => row.owner === owner)
  const peers = mine ? rows.filter(r => r.driverId === mine.id || r.id === mine.driverId) : []
  const driver = mine?.trip.role === 'driver' ? mine : byId.get(mine?.driverId)
  const requests = mine ? pending.all(mine.id, mine.id) : []
  return { rows, byId, mine, peers, driver, requests }
}

function unavailable(row, now) {
  if (row.phase === 'departed') return '已出发'
  if (row.driverId) return '已找到车主'
  if (row.trip.departAt + windowMs <= now) return '已停止申请'
  if (!row.remaining) return '已满座'
  return ''
}

// 仅用于推荐和受理申请，不写入同行关系。两端都近、时间接近的排在前面。
function compareTrips(a, b, now) {
  if (unavailable(a, now) || unavailable(b, now)) return { reason: '行程已不可申请' }
  const x = a.trip, y = b.trip
  if (x.role === y.role) return { reason: '出行身份相同' }
  const [driver, passenger] = x.role === 'driver' ? [a, b] : [b, a]
  if (driver.remaining < passenger.trip.seats) return { reason: '余座不足' }
  const reason = preferenceReason(driver, passenger)
  if (reason) return { reason }
  const dt = Math.abs(x.departAt - y.departAt)
  if (dt > windowMs) return { reason: '时间相差超过 15 分钟' }
  const start = distance(x.from, y.from), end = distance(x.to, y.to)
  // 消除经纬度换算的浮点误差，恰好在距离上限时仍可申请。
  const offset = Math.round(Math.max(start, end) * 1e6) / 1e6
  if (offset > maxEndpointMeters) return { reason: `起点或终点偏差超过 ${maxEndpointMeters} 米` }
  const direction = (x.to.lat - x.from.lat) * (y.to.lat - y.from.lat) +
    (x.to.lng - x.from.lng) * (y.to.lng - y.from.lng) * Math.cos(x.from.lat * Math.PI / 180) ** 2
  if (direction <= 0 || start + end >= distance(x.from, y.to) + distance(x.to, y.from)) {
    return { reason: '行驶方向不一致' }
  }
  const near = offset <= nearEndpointMeters
  return { near, rank: (near ? 0 : 40) + Math.round(10 * ((start + end) / maxEndpointMeters + dt / windowMs)) }
}

// 公共摘要不使用用户输入的地点名、备注或坐标，分享文案也只从这里取值。
function publicStop(point) {
  const exact = places.find(p => p.lat === point.lat && p.lng === point.lng)
  if (exact) return { name: exact.name, preset: true }
  let closest, meters = Infinity
  for (const p of places) {
    const d = distance(p, point)
    if (d < meters) { closest = p; meters = d }
  }
  if (meters < 600) return { name: closest.name + '附近' }
  const area = (point.lng > 121.43 ? '东' : '西') + (point.lat > 31.031 ? '北侧' : '南侧')
  return { name: '校区周边 · ' + area }
}
function listing(row) {
  const { role, from, to, departAt, fare } = row.trip
  return {
    id: row.id, role, from: publicStop(from), to: publicStop(to), departAt, seats: row.remaining,
    ...(role === 'driver' && fare != null ? { fare } : {})
  }
}

// 分享文案仅用 listing。额外标识仅对登录后的大厅和匹配双方可见。
function memberListing(row) {
  return { ...listing(row),
    ...(row.listedGender ? { listedGender: row.listedGender } : {}),
    ...(row.trip.preference ? { preference: row.trip.preference } : {}) }
}

function catalog(snapshot, now, key, recommendOnly = false, viewer = null) {
  const { mine, rows, requests } = snapshot
  const related = new Map(requests.map(r => [r.driver === mine.id ? r.passenger : r.driver, r]))
  const items = []
  for (const row of rows) {
    if (!recommendOnly && row.trip.role !== 'driver') continue
    if (key && row.shareKey !== key) continue
    const status = unavailable(row, now)
    if (status && !key) continue
    const own = mine?.id === row.id
    if (recommendOnly) {
      const match = mine && !own ? compareTrips(mine, row, now) : {}
      const request = related.get(row.id)
      const reason = status || (own ? '我的行程' : request?.declined ? '已婉拒' :
        request ? (request.sender === mine.id ? '等待回复' : '请在我的行程中确认') : match.reason)
      if (reason) continue
      items.push({ ...memberListing(row), ...match, reason, own })
    } else {
      const reason = status || (own ? '我的发车' : mine ? '已有行程' : preferenceReason(row, viewer))
      items.push({ ...(status ? listing(row) : memberListing(row)), reason, own })
    }
  }
  return recommendOnly
    ? items.sort((a, b) => (a.rank ?? 100) - (b.rank ?? 100) || a.departAt - b.departAt)
    : items.sort((a, b) => a.departAt - b.departAt || a.id - b.id)
}

function state(owner, now, digest) {
  const snapshot = rides(owner)
  const { mine, driver, peers, rows, requests, byId } = snapshot
  const sharing = mine && source.get(digest, mine.id)
  // 确认同行即可共享位置，预约时间只限制报到、上车和出发。
  const locationReady = peers.length > 0
  const meetingAt = locationReady ? driver.trip.departAt : null
  const arrivalReady = meetingAt !== null && now >= meetingAt - meetingWindow
  const details = r => ({ ...r.trip, id: r.id, phase: r.phase, location: locationReady ? r.location : null })
  const canSuggest = mine && !unavailable(mine, now)
  const canShare = canSuggest && mine.trip.role === 'driver'
  return {
    ride: mine ? { ...details(mine), locationOff: !sharing } : null,
    meetingAt, arrivalReady, locationReady, canShareLocation: !!sharing?.mine && locationReady,
    share: canShare ? { ...listing(mine), key: mine.shareKey } : null,
    peers: peers.map(r => {
      // 未授权提前展示时，仍按该组实际上车状态判断。
      const passenger = mine === driver ? r : mine
      const gender = r.listedGender || (passenger.phase === 'boarded' && peerGender.get(r.owner)?.gender)
      const { groupConfirmed, ...peer } = details(r)
      return {
        ...peer, ...(gender ? { gender } : {}),
        messages: history.all({ rideId: mine.id, peerId: r.id })
      }
    }),
    requests: requests.filter(r => !r.declined).map(r => {
      const peer = byId.get(r.driver === mine.id ? r.passenger : r.driver)
      return { id: r.id, outgoing: r.sender === mine.id, expiresAt: r.expiresAt,
        peer: { ...memberListing(peer), near: compareTrips(mine, peer, now).near } }
    }),
    suggestions: canSuggest ? catalog(snapshot, now, null, true).slice(0, 3) : [],
    remainingSeats: mine?.trip.role === 'driver' ? mine.remaining : null,
    counts: {
      driver: rows.filter(r => r.trip.role === 'driver' && !unavailable(r, now)).length,
      passenger: rows.filter(r => r.trip.role === 'passenger' && !unavailable(r, now)).length
    }
  }
}

function propose({ mine, byId, requests }, peerId, now) {
  const peer = byId.get(peerId)
  if (!peer || peer === mine) fail('找不到可申请的行程', 409)
  const { reason } = compareTrips(mine, peer, now)
  if (reason) fail(reason, 409)
  if (requests.some(r => r.driver === peerId || r.passenger === peerId)) fail('已申请或已婉拒', 409)
  const [driver, passenger] = mine.trip.role === 'driver' ? [mine, peer] : [peer, mine]
  const until = Math.min(now + requestTTL, Math.min(mine.trip.departAt, peer.trip.departAt) + windowMs)
  db.prepare('INSERT INTO ride_requests(driver,passenger,sender,expiresAt) VALUES (?,?,?,?)')
    .run(driver.id, passenger.id, mine.id, until)
  bumpMetric(now, 'match_request')
}

function respond({ mine, byId, requests }, { requestId, decision }, now) {
  const r = requests.find(item => item.id === requestId && !item.declined)
  if (!r) fail('申请已处理或过期', 409)
  const allowed = r.sender === mine.id ? ['withdraw'] : ['accept', 'decline']
  if (!allowed.includes(decision)) fail('无权处理此申请', 409)
  if (decision === 'withdraw') return db.prepare('DELETE FROM ride_requests WHERE id = ?').run(r.id)
  if (decision === 'decline') return db.prepare('UPDATE ride_requests SET declined = 1 WHERE id = ?').run(r.id)
  // 调用方持有 BEGIN IMMEDIATE 写锁。整组扣座和清理过期候选在一次事务内完成。
  const car = byId.get(r.driver), group = byId.get(r.passenger)
  const { reason } = compareTrips(car, group, now)
  if (reason) fail(reason, 409)
  if (takeSeat.run(car.id, group.id).changes !== 1) fail('乘客已有同行车主', 409)
  db.prepare(`DELETE FROM ride_requests WHERE (passenger = ? AND declined = 0) OR (driver = ? AND declined = 0
    AND passenger IN (SELECT id FROM flow_rides WHERE trip->>'seats' > ?))`)
    .run(group.id, car.id, car.remaining - group.trip.seats)
  bumpMetric(now, 'match_accept')
}

function progress(path, data, { mine, peers, driver }, now) {
  const driving = mine === driver
  const departed = driver?.phase === 'departed'
  if (path === '/api/complete') {
    if (!departed) fail('出发后才能完成行程', 409)
    for (const group of driving ? peers : [mine]) {
      recordGroup.run(group.id, driver.id, driver.owner, group.owner, group.trip.seats, now)
      bumpMetric(now, 'ride_complete_group')
      bumpMetric(now, 'ride_complete_seats', group.trip.seats)
    }
    // 车主完成时触发器清除仍在车上的乘客；已完成的组不会再次计数。
    removeRide.run(mine.id)
    return
  }
  if (departed) fail('行程已经出发', 409)
  if (path === '/api/cancel') {
    bumpMetric(now, mine.trip.role === 'driver' ? 'ride_cancel_driver' : 'ride_cancel_passenger')
    removeRide.run(mine.id)
    return
  }
  if (!driver || !peers.length) fail('请先确认同行', 409)
  if (path === '/api/unpair') {
    const peer = peers.find(p => p.id === data.peerId)
    if (!peer) fail('同行信息已变化', 409)
    const group = driving ? peer : mine
    db.prepare('UPDATE flow_rides SET driverId = NULL WHERE id = ?').run(group.id)
    db.prepare('DELETE FROM flow_messages WHERE senderId = ? OR recipientId = ?').run(group.id, group.id)
    db.prepare('INSERT INTO ride_requests(driver,passenger,sender,expiresAt,declined) VALUES (?,?,?,?,1)')
      .run(driver.id, group.id, mine.id, now)
    bumpMetric(now, 'ride_unpair')
    return
  }
  if (now < driver.trip.departAt - meetingWindow) fail('出发前 10 分钟起可以报到', 409)
  if (path === '/api/arrive' && mine.phase === 'open') return setPhase.run('arrived', mine.id)
  if (path === '/api/boarded' && driver.phase === 'arrived') {
    const group = driving ? peers.find(p => p.id === data.peerId) : mine
    if (!group || group.phase === 'boarded') fail('请核对上车乘客', 409)
    return setPhase.run('boarded', group.id)
  }
  if (path === '/api/depart' && driving && driver.phase === 'arrived') {
    if (peers.some(p => p.phase !== 'boarded')) fail('请先确认所有乘客已上车，或解除未到场的同行', 409)
    db.prepare('DELETE FROM ride_requests WHERE driver = ?').run(mine.id)
    bumpMetric(now, 'ride_depart')
    return setPhase.run('departed', mine.id)
  }
  fail('行程状态已变化，请刷新', 409)
}

function action(path, data, owner, now, user, digest) {
  if (path === '/api/state' || path === '/api/vehicle') return
  const snapshot = rides(owner)
  const { mine, driver } = snapshot
  if (path === '/api/profile') {
    if (mine) fail('行程结束后才能修改资料', 409)
    return
  }
  if (path === '/api/rides') {
    if (mine) fail('你已有进行中的行程，请先完成或取消', 409)
    const trip = { ...validateTrip(data, now, user.vehicle), name: user.name, contact: user.contact }
    Object.assign(trip, tripPreferences(data, trip.role, trip.seats, user))
    if (trip.role === 'driver' && data.saveVehicle === true && data.vehicle !== undefined) {
      saveVehicle.run(JSON.stringify(trip.vehicle), user.email)
      user.vehicle = trip.vehicle
    }
    const { lastInsertRowid } = db.prepare('INSERT INTO flow_rides(owner, trip, shareKey) VALUES (?, ?, ?)')
      .run(owner, JSON.stringify(trip), randomBytes(16).toString('hex'))
    db.prepare('INSERT INTO flow_sources(rideId, sessionDigest) VALUES (?, ?)').run(lastInsertRowid, digest)
    bumpMetric(now, trip.role === 'driver' ? 'ride_driver' : 'ride_passenger')
    recordRoute(now, trip.role, trip.from, trip.to)
    if (data.targetId != null) propose(rides(owner), data.targetId, now)
    return
  }
  if (path === '/api/join') {
    if (mine) fail('你已有进行中的行程，请先完成或取消', 409)
    const { driverId, seats, note } = validateJoin(data)
    const car = snapshot.byId.get(driverId)
    if (!car || car.trip.role !== 'driver' || car.driverId) fail('找不到可上车的行程', 409)
    const status = unavailable(car, now)
    if (status) fail(status, 409)
    if (car.remaining < seats) fail('余座不足，无法一起上车', 409)
    const prefs = tripPreferences(data, 'passenger', seats, user)
    const reason = preferenceReason(car, { trip: { ...prefs, seats }, listedGender: user.showGenderEarly ? user.gender : null })
    if (reason) fail(reason, 409)
    const trip = {
      role: 'passenger',
      ...prefs,
      from: car.trip.from,
      to: car.trip.to,
      departAt: car.trip.departAt,
      seats,
      note,
      name: user.name,
      contact: user.contact
    }
    const { lastInsertRowid } = db.prepare('INSERT INTO flow_rides(owner, trip, driverId, shareKey) VALUES (?, ?, ?, ?)')
      .run(owner, JSON.stringify(trip), car.id, randomBytes(16).toString('hex'))
    db.prepare('INSERT INTO flow_sources(rideId, sessionDigest) VALUES (?, ?)').run(lastInsertRowid, digest)
    bumpMetric(now, 'join_board')
    recordRoute(now, 'passenger', trip.from, trip.to)
    return
  }
  if (!mine) fail('当前没有进行中的行程', 409)
  if (mine.id !== data.rideId) fail('行程已变更，请重新确认', 409)
  if (path === '/api/request') return propose(snapshot, data.peerId, now)
  if (path === '/api/respond') return respond(snapshot, data, now)
  if (path === '/api/messages') {
    const { rideId, peerId } = data
    if (!Number.isSafeInteger(peerId)) fail('请选择聊天对象')
    const paired = mine.driverId ? mine.driverId === peerId
      : db.prepare('SELECT 1 FROM flow_rides WHERE id = ? AND driverId = ?').get(peerId, mine.id)
    if (!paired) fail('只能给当前匹配的同学发送消息', 409)
    const text = field(data.text, '消息', 300)
    if (text.includes('\0')) fail('消息含有无效字符')
    db.prepare('INSERT INTO flow_messages(senderId, recipientId, text, sentAt) VALUES (?, ?, ?, ?)')
      .run(mine.id, peerId, text, now)
    trimHistory.run({ rideId, peerId })
    return
  }
  if (path === '/api/location') {
    if (data.clear === true) {
      // 同账号的任何设备均可撤回，删除后无法在本次行程内重建。
      db.prepare('DELETE FROM flow_sources WHERE rideId = ?').run(mine.id)
      return
    }
    const sharing = source.get(digest, mine.id)
    if (!sharing) fail('本次行程已停止共享位置', 409)
    if (!sharing.mine) fail('只有发布行程的设备可以共享位置', 403)
    if (mine.driverId && data.driverId !== mine.driverId) fail('匹配的车主已变更', 409)
    if (!driver || !snapshot.peers.length) fail('匹配成功后才能共享位置', 409)
    const location = JSON.stringify({ ...coords(data), updatedAt: now })
    db.prepare('UPDATE flow_rides SET location = ? WHERE id = ?').run(location, mine.id)
  } else {
    progress(path, data, snapshot, now)
    cleanup(now)
  }
}

const historyPageSize = 10
// 乘客按组计，车主按车次计。最后一组先下车时，仍在行驶的车暂不列入车主历史。
const completedTrips = db.prepare(`
  SELECT role, seats, completedAt FROM (
    SELECT 'driver' AS role, driverRide AS tripId, sum(seats) AS seats, max(completedAt) AS completedAt
    FROM ride_history h
    WHERE driverAccount = $owner AND NOT EXISTS (SELECT 1 FROM flow_rides WHERE id = h.driverRide)
    GROUP BY driverRide
    UNION ALL
    SELECT 'passenger', passengerRide, seats, completedAt
    FROM ride_history WHERE passengerAccount = $owner
  ) ORDER BY completedAt DESC, tripId DESC LIMIT $limit OFFSET $offset`)
const account = db.prepare('SELECT id, name, contact, gender, showGenderEarly, passwordHash, vehicle FROM accounts WHERE email = ?')
const saveAccount = db.prepare('UPDATE accounts SET name = ?, contact = ?, gender = ?, showGenderEarly = ? WHERE email = ?')
const saveVehicle = db.prepare('UPDATE accounts SET vehicle = ? WHERE email = ?')
function transact(path, data, email, digest, now) {
  db.exec('BEGIN IMMEDIATE')
  try {
    cleanup(now)
    const person = email && account.get(email)
    if (email && !person) fail('请重新登录', 401)
    if (path === '/api/profile' || path === '/api/rides' || path === '/api/join') {
      if (path !== '/api/profile' && !person.passwordHash) fail('请先验证邮箱并设置登录密码', 403)
      Object.assign(person, profile(data))
      if (path === '/api/profile') Object.assign(person, genderSettings(data, person))
      saveAccount.run(person.name, person.contact, person.gender, person.showGenderEarly, email)
    }
    if (path === '/api/vehicle') {
      person.vehicle = data.vehicle === null ? null : JSON.stringify(vehicleInfo(data.vehicle))
      saveVehicle.run(person.vehicle, email)
    }
    const owner = person?.id ?? null
    const user = person ? { email, name: person.name, contact: person.contact,
      gender: person.gender, showGenderEarly: !!person.showGenderEarly,
      vehicle: parseVehicle(person.vehicle), needsPassword: !person.passwordHash } : null
    if (path === '/api/history') {
      const { offset = 0 } = data
      if (!Number.isSafeInteger(offset) || offset < 0) fail('无效的历史行程分页位置')
      const items = completedTrips.all({ owner, offset, limit: historyPageSize + 1 })
      db.exec('COMMIT')
      return { items: items.slice(0, historyPageSize), hasMore: items.length > historyPageSize }
    }
    if (path === '/api/board') {
      if (data.key !== undefined && (typeof data.key !== 'string' || !/^[a-f0-9]{32}$/.test(data.key))) fail('分享链接无效')
      const viewer = { trip: { seats: 1 }, listedGender: user.showGenderEarly ? user.gender : null }
      const items = catalog(rides(owner), now, data.key, false, viewer)
      db.exec('COMMIT')
      return { items }
    }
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

// V1.3 可能存在只验过邮箱、尚未建档的会话。它们不能代替注册。
const findSession = db.prepare(`SELECT s.email FROM sessions s JOIN accounts a ON a.email = s.email
  WHERE s.digest = ? AND s.expiresAt > ?`)
const insertSession = db.prepare('INSERT INTO sessions(digest, email, expiresAt) VALUES (?, ?, ?)')
const derive = promisify(scrypt)
const passwordOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
const dummySalt = randomBytes(16)
let hashing = 0

async function derivePassword(password, salt) {
  if (hashing >= 8) fail('登录服务繁忙，请稍后再试', 503)
  hashing++
  try { return await derive(password, salt, 32, passwordOptions) }
  finally { hashing-- }
}

async function encodePassword(password, email) {
  if (typeof password !== 'string' || !password.trim() || [...password].length < 6 || [...password].length > 128) {
    fail('登录密码请填写 6 至 128 个字符，不能全是空格')
  }
  if (password.trim().toLowerCase() === email) fail('请勿使用邮箱地址作为密码')
  const salt = randomBytes(16)
  const key = await derivePassword(password, salt)
  return ['scrypt-v1', salt.toString('hex'), key.toString('hex')].join('$')
}

async function checkPassword(email, password, stored, req) {
  const ipLimit = takeLimit('ip:' + clientIp(req), 60, Date.now(), 15)
  const key = 'password:' + email
  const emailLimit = takeLimit(key, 5, Date.now(), 15)
  // 未注册和未设密的邮箱也执行同样的计算，并统一返回错误。
  const parts = /^scrypt-v1\$([a-f0-9]{32})\$([a-f0-9]{64})$/.exec(stored)
  const salt = parts ? Buffer.from(parts[1], 'hex') : dummySalt
  const entered = typeof password === 'string' ? password : ''
  let actual
  try {
    actual = await derivePassword(entered, salt)
  } catch (error) {
    ipLimit.count--
    emailLimit.count--
    throw error
  }
  if (!parts || !timingSafeEqual(actual, Buffer.from(parts[2], 'hex'))) {
    bumpMetric(Date.now(), 'login_fail')
    fail('邮箱或密码不正确', 401)
  }
  ipLimit.count--
  if (limits.get(key) === emailLimit) limits.delete(key)
}

function verifiedTicket(email, value, reset) {
  const entry = tickets.get(email)
  if (!entry || entry.until <= Date.now() || (entry.mode === 'reset') !== reset ||
      typeof value !== 'string' || hash('sha256', value) !== entry.digest) {
    fail('邮箱验证已失效，请重新验证')
  }
  return entry
}

async function authenticate(path, input, req, sessionEmail, digest, setSession) {
  const change = path === '/api/auth/change'
  const reset = path === '/api/auth/reset'
  const login = path === '/api/auth/login'
  if (change && !sessionEmail) fail('请先登录', 401)
  const email = change ? sessionEmail : campusEmail(input.email)
  const before = account.get(email)
  if (sessionEmail && !change && (email !== sessionEmail || before?.passwordHash || reset || login)) {
    fail('当前账号已登录，请刷新页面', 409)
  }
  if (path === '/api/auth/code' || path === '/api/auth/verify') {
    const purpose = input.purpose ?? 'setup'
    if (!['setup','reset'].includes(purpose) || (sessionEmail && purpose !== 'setup')) fail('无效的验证用途')
    if (path === '/api/auth/verify') return verifyCode(email, purpose, input.code, Date.now())
    await sendCode(email, purpose, req)
    return {}
  }

  let registration, ticket, passwordHash
  if (login || change) {
    await checkPassword(email, change ? input.currentPassword : input.password, before?.passwordHash, req)
    if (change && input.currentPassword === input.password) fail('新密码不能与当前密码相同')
  } else {
    ticket = verifiedTicket(email, input.ticket, reset)
    if (ticket.mode === 'register') registration = { ...profile(input), ...genderSettings(input) }
  }
  if (!login) passwordHash = await encodePassword(input.password, email)

  // 异步计算期间可能已有其他设备改密、退出或使用了这张凭据。重查后同步提交。
  const now = Date.now()
  const token = randomBytes(32).toString('hex')
  const nextDigest = hash('sha256', token)
  db.exec('BEGIN IMMEDIATE')
  try {
    if (ticket) verifiedTicket(email, input.ticket, reset)
    const current = account.get(email)
    if (current?.id !== before?.id || current?.passwordHash !== before?.passwordHash ||
        (sessionEmail && findSession.get(digest, now)?.email !== email)) {
      fail('账号状态已变化，请重新登录', 409)
    }
    if (registration) {
      db.prepare('INSERT INTO accounts(email, name, contact, gender, showGenderEarly, passwordHash, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(email, registration.name, registration.contact, registration.gender, registration.showGenderEarly, passwordHash, now)
      bumpMetric(now, 'register')
    } else if (!login) {
      db.prepare('UPDATE accounts SET passwordHash = ? WHERE email = ?').run(passwordHash, email)
    } else {
      bumpMetric(now, 'login_ok')
    }
    if (!reset) {
      insertSession.run(nextDigest, email, now + sessionSeconds * 1000)
      // 仍在本机完成改密或首次设密时，原发布会话的定位资格随本机轮换，其他设备不能接管。
      if (sessionEmail) db.prepare('UPDATE flow_sources SET sessionDigest = ? WHERE sessionDigest = ?').run(nextDigest, digest)
    }
    if (!login) db.prepare('DELETE FROM sessions WHERE email = ? AND digest <> ?').run(email, nextDigest)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  if (!login) {
    tickets.delete(email)
    const challenge = codes.get(email)
    if (challenge) codes.set(email, { sentAt: challenge.sentAt })
    limits.delete('password:' + email)
  }
  if (reset) return {}
  recordUnique(now, 'dau', email)
  setSession(token)
  return transact('/api/state', {}, email, nextDigest, now)
}

const posts = ['/api/rides', '/api/join', '/api/cancel', '/api/complete', '/api/location', '/api/messages', '/api/profile',
  '/api/vehicle', '/api/board', '/api/history', '/api/request', '/api/respond', '/api/arrive', '/api/boarded', '/api/depart', '/api/unpair',
  '/api/auth/code', '/api/auth/verify', '/api/auth/setup', '/api/auth/login', '/api/auth/reset',
  '/api/auth/change', '/api/auth/logout']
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
  const digest = token && hash('sha256', token)
  let email = digest && findSession.get(digest, now)?.email
  function setSession(value) {
    res.setHeader('Set-Cookie', `jws_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${value ? sessionSeconds : 0}${secure ? '; Secure' : ''}`)
  }
  if (post) {
    // 其他标签页可能已切换账号，不能把旧表单或位置提交给新账号。
    if (email && req.headers['x-account'] !== email) fail('登录账号已变更，请刷新页面', 409)
    if (path.startsWith('/api/auth/') && path !== '/api/auth/logout') {
      return res.end(JSON.stringify(await authenticate(path, input, req, email, digest, setSession)))
    }
    if (!email) fail('请先登录校内邮箱', 401)
    if (path === '/api/auth/logout') {
      db.prepare('DELETE FROM sessions WHERE digest = ?').run(digest)
      setSession('')
      email = null
      path = '/api/state'
    }
  }
  const output = transact(path, input, email, digest, now)
  if (email) {
    try { recordUnique(now, 'dau', email) } catch {}
  }
  res.end(JSON.stringify(output))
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
    if (req.method === 'GET' && (path === '/' || path === '/index.html')) recordPageView(Date.now(), req)
    res.setHeader('Content-Type', type)
    res.setHeader('Cache-Control', 'no-cache')
    res.end(content)
  } catch (error) {
    const status = error.status || 500
    if (status === 500) {
      console.error(error)
      try { bumpMetric(Date.now(), 'api_5xx') } catch {}
    }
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
