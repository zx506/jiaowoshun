import { stat, statfs } from 'node:fs/promises'
import os from 'node:os'
import { basename, dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const minute = 60_000
const hourMs = 3_600_000
const dayMs = 86_400_000
const windowMs = 15 * minute
const beijingOffset = 8 * hourMs

// 独立保留常用预设点，不依赖主站目录，并对实时行程中的自选坐标做同样的脱敏处理。
const presetPlaces = [
  ['北区博士生公寓南门', 31.041933, 121.430890],
  ['闵行校区东大门', 31.030739, 121.443637],
  ['北区博士生公寓东门', 31.044499, 121.430984],
  ['闵行校区北三门', 31.035270, 121.436207],
  ['闵行校区北二门', 31.032613, 121.428653],
  ['闵行校区北一门', 31.030166, 121.420934],
  ['闵行校区思源门', 31.019843, 121.426219],
  ['闵行校区南大门', 31.024256, 121.440995],
  ['包玉刚图书馆', 31.024708, 121.426246],
  ['学生服务中心', 31.030086, 121.428618],
  ['机动学院', 31.028289, 121.443503],
  ['电信群楼 1 号楼', 31.027945, 121.436648],
  ['永德路地铁站', 31.041224, 121.438553],
  ['紫竹高新区地铁站', 31.026038, 121.446152],
  ['剑川路地铁站', 31.028353, 121.411968],
  ['东川路地铁站', 31.020184, 121.415270]
].map(([name, lat, lng]) => ({ name, lat, lng }))

function distance(a, b) {
  const rad = Math.PI / 180
  const h = Math.sin((a.lat - b.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((a.lng - b.lng) * rad / 2) ** 2
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)))
}

export function publicStopName(point) {
  if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return '未知区域'
  const exact = presetPlaces.find(p => p.lat === point.lat && p.lng === point.lng)
  if (exact) return exact.name
  let closest = presetPlaces[0], meters = Infinity
  for (const p of presetPlaces) {
    const d = distance(p, point)
    if (d < meters) { closest = p; meters = d }
  }
  if (meters < 600) return closest.name + '附近'
  const area = (point.lng > 121.43 ? '东' : '西') + (point.lat > 31.031 ? '北侧' : '南侧')
  return '校区周边 · ' + area
}

export function beijingDay(ms) {
  return new Date(ms + beijingOffset).toISOString().slice(0, 10)
}

function beijingDayStart(day) {
  return Date.parse(day + 'T00:00:00+08:00')
}

function dayList(now, days) {
  const today = beijingDay(now)
  const todayStart = beijingDayStart(today)
  const list = []
  for (let i = days - 1; i >= 0; i--) {
    list.push(beijingDay(todayStart - i * dayMs))
  }
  return list
}

function roundPercent(numerator, denominator) {
  if (!denominator) return null
  return Math.round((numerator / denominator) * 1000) / 10
}

async function collectSystem(dbPath) {
  const totalBytes = os.totalmem()
  const freeBytes = os.freemem()
  const usedBytes = Math.max(0, totalBytes - freeBytes)

  let disk = null
  try {
    const fsStats = await statfs(dirname(dbPath)).catch(() => statfs('.'))
    const diskTotal = fsStats.blocks * fsStats.bsize
    const diskFree = fsStats.bavail * fsStats.bsize
    const diskUsed = Math.max(0, diskTotal - diskFree)
    disk = {
      totalBytes: diskTotal,
      freeBytes: diskFree,
      usedBytes: diskUsed,
      usedPercent: roundPercent(diskUsed, diskTotal) ?? 0
    }
  } catch {
    disk = null
  }

  let dbFile = { path: basename(dbPath), exists: false, sizeBytes: 0, mtimeMs: null }
  try {
    const info = await stat(dbPath)
    dbFile = { path: basename(dbPath), exists: true, sizeBytes: info.size, mtimeMs: Math.round(info.mtimeMs) }
  } catch {
    // 数据库尚未生成或无权访问时交由上层提示。
  }

  return {
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.release()}`,
    nodeVersion: process.version,
    uptimeSeconds: Math.floor(os.uptime()),
    processUptimeSeconds: Math.floor(process.uptime()),
    cpus: os.cpus().length,
    loadAvg: os.loadavg().map(v => Math.round(v * 100) / 100),
    memory: {
      totalBytes,
      freeBytes,
      usedBytes,
      usedPercent: roundPercent(usedBytes, totalBytes) ?? 0
    },
    disk,
    database: {
      ...dbFile,
      tables: {}
    }
  }
}

function collectDatabase({ dbPath, days, now }) {
  const daysList = dayList(now, days)
  const firstDay = daysList[0]
  const today = daysList[daysList.length - 1]
  const todayStart = beijingDayStart(today)
  const periodStart = beijingDayStart(firstDay)

  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch (error) {
    return {
      available: false,
      error: error.code === 'ERR_SQLITE_ERROR' || error.code === 'ENOENT' ? '无法打开生产数据库文件' : error.message,
      daysList,
      today,
      firstDay
    }
  }

  try {
    db.exec('PRAGMA busy_timeout = 3000;')
    const schemaRows = db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table', 'view')").all()
    const objects = new Set(schemaRows.map(r => r.name))
    const has = name => objects.has(name)
    const countTable = name => has(name) ? db.prepare(`SELECT count(*) AS c FROM ${name}`).get().c : 0

    const tables = {
      accounts: countTable('accounts'),
      sessions: countTable('sessions'),
      flow_rides: countTable('flow_rides'),
      ride_requests: countTable('ride_requests'),
      flow_messages: countTable('flow_messages'),
      ride_history: countTable('ride_history'),
      daily_metrics: countTable('daily_metrics'),
      daily_routes: countTable('daily_routes')
    }

    // 1. 账号汇总（严格聚合，不含邮箱、微信号、手机号或车牌）
    const users = {
      total: 0,
      todayNew: 0,
      periodNew: 0,
      withVehicle: 0,
      vehicleRate: null,
      withPassword: 0,
      legacyNoPassword: 0,
      gender: { male: 0, female: 0, undisclosed: 0 }
    }
    if (has('accounts')) {
      const cols = new Set(db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name))
      const row = db.prepare(`SELECT
        count(*) AS total,
        ${cols.has('vehicle') ? 'sum(CASE WHEN vehicle IS NOT NULL THEN 1 ELSE 0 END)' : '0'} AS withVehicle,
        ${cols.has('passwordHash') ? 'sum(CASE WHEN passwordHash IS NOT NULL THEN 1 ELSE 0 END)' : '0'} AS withPassword,
        ${cols.has('gender') ? "sum(CASE WHEN gender = 'male' THEN 1 ELSE 0 END)" : '0'} AS male,
        ${cols.has('gender') ? "sum(CASE WHEN gender = 'female' THEN 1 ELSE 0 END)" : '0'} AS female,
        ${cols.has('createdAt') ? 'sum(CASE WHEN createdAt >= ? THEN 1 ELSE 0 END)' : '0'} AS todayNew,
        ${cols.has('createdAt') ? 'sum(CASE WHEN createdAt >= ? THEN 1 ELSE 0 END)' : '0'} AS periodNew
      FROM accounts`).get(...(cols.has('createdAt') ? [todayStart, periodStart] : []))
      users.total = row.total || 0
      users.withVehicle = row.withVehicle || 0
      users.vehicleRate = roundPercent(users.withVehicle, users.total)
      users.withPassword = row.withPassword || 0
      users.legacyNoPassword = Math.max(0, users.total - users.withPassword)
      users.gender.male = row.male || 0
      users.gender.female = row.female || 0
      users.gender.undisclosed = Math.max(0, users.total - users.gender.male - users.gender.female)
      users.todayNew = row.todayNew || 0
      users.periodNew = row.periodNew || 0
    }

    // 2. 有效会话数与近 30 天活跃登录账号数
    let activeSessionCount = 0
    let activeSessions30d = 0
    if (has('sessions')) {
      const sRow = db.prepare('SELECT count(*) AS total, count(DISTINCT email) AS accounts FROM sessions WHERE expiresAt > ?').get(now)
      activeSessionCount = sRow.total || 0
      activeSessions30d = sRow.accounts || 0
    }

    // 3. 每日指标表
    const byDay = new Map(daysList.map(day => [day, {
      day,
      label: day.slice(5),
      pv: 0,
      uv: 0,
      dau: 0,
      register: 0,
      driverRides: 0,
      passengerRides: 0,
      boardJoins: 0,
      matchRequests: 0,
      matchAccepts: 0,
      departs: 0,
      completedTrips: 0,
      completedPeople: 0,
      cancels: 0,
      mailSent: 0,
      mailFail: 0,
      mailLimited: 0,
      loginOk: 0,
      loginFail: 0,
      api5xx: 0
    }]))

    const periodTotals = {}
    const todayTotals = {}
    let totalPv = 0
    if (has('daily_metrics')) {
      const totalPvRow = db.prepare("SELECT coalesce(sum(count), 0) AS total FROM daily_metrics WHERE metric = 'pv'").get()
      totalPv = totalPvRow.total || 0

      const metricRows = db.prepare('SELECT day, metric, count FROM daily_metrics WHERE day >= ? AND day <= ?').all(firstDay, today)
      for (const { day, metric, count } of metricRows) {
        periodTotals[metric] = (periodTotals[metric] || 0) + count
        if (day === today) todayTotals[metric] = (todayTotals[metric] || 0) + count
        const bucket = byDay.get(day)
        if (!bucket) continue
        if (metric === 'pv') bucket.pv += count
        else if (metric === 'uv') bucket.uv += count
        else if (metric === 'dau') bucket.dau += count
        else if (metric === 'register') bucket.register += count
        else if (metric === 'ride_driver') bucket.driverRides += count
        else if (metric === 'ride_passenger') bucket.passengerRides += count
        else if (metric === 'join_board') bucket.boardJoins += count
        else if (metric === 'match_request') bucket.matchRequests += count
        else if (metric === 'match_accept') bucket.matchAccepts += count
        else if (metric === 'ride_depart') bucket.departs += count
        else if (metric === 'ride_cancel_driver' || metric === 'ride_cancel_passenger') bucket.cancels += count
        else if (metric === 'mail_sent') bucket.mailSent += count
        else if (metric === 'mail_fail') bucket.mailFail += count
        else if (metric === 'mail_limited') bucket.mailLimited += count
        else if (metric === 'login_ok') bucket.loginOk += count
        else if (metric === 'login_fail') bucket.loginFail += count
        else if (metric === 'api_5xx') bucket.api5xx += count
      }
    }

    // 4. 历史完成行程与 24 小时高峰分布
    let allTimeTrips = 0, allTimePeople = 0, allTimeColas = 0
    let todayTrips = 0, todayPeople = 0, periodTrips = 0, periodPeople = 0
    const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, trips: 0, people: 0 }))
    if (has('doc_help_doc')) {
      const summary = db.prepare('SELECT trips, people, colas FROM doc_help_doc').get()
      allTimeTrips = summary?.trips || 0
      allTimePeople = summary?.people || 0
      allTimeColas = summary?.colas || 0
    }
    if (has('ride_history')) {
      const todayHist = db.prepare('SELECT count(DISTINCT driverRide) AS trips, coalesce(sum(seats), 0) AS people FROM ride_history WHERE completedAt >= ?').get(todayStart)
      todayTrips = todayHist.trips || 0
      todayPeople = todayHist.people || 0

      const periodHist = db.prepare('SELECT count(DISTINCT driverRide) AS trips, coalesce(sum(seats), 0) AS people FROM ride_history WHERE completedAt >= ?').get(periodStart)
      periodTrips = periodHist.trips || 0
      periodPeople = periodHist.people || 0

      const historyRows = db.prepare('SELECT driverRide, seats, completedAt FROM ride_history ORDER BY completedAt').all()
      const dayDrivers = new Map()
      const hourDrivers = Array.from({ length: 24 }, () => new Set())
      for (const row of historyRows) {
        const bjMs = row.completedAt + beijingOffset
        const hour = new Date(bjMs).getUTCHours()
        hourly[hour].people += row.seats
        hourDrivers[hour].add(row.driverRide)

        const day = beijingDay(row.completedAt)
        const bucket = byDay.get(day)
        if (bucket) {
          bucket.completedPeople += row.seats
          if (!dayDrivers.has(day)) dayDrivers.set(day, new Set())
          dayDrivers.get(day).add(row.driverRide)
        }
      }
      for (let h = 0; h < 24; h++) hourly[h].trips = hourDrivers[h].size
      for (const [day, set] of dayDrivers) {
        const bucket = byDay.get(day)
        if (bucket) bucket.completedTrips = set.size
      }
    }

    // 5. 热门路线与起终点 Top N（仅读取已脱敏的 publicStop 名称）
    const popular = { routes: [], origins: [], destinations: [] }
    if (has('daily_routes')) {
      popular.routes = db.prepare(`SELECT fromName, toName,
        sum(count) AS total,
        sum(CASE WHEN role = 'driver' THEN count ELSE 0 END) AS driver,
        sum(CASE WHEN role = 'passenger' THEN count ELSE 0 END) AS passenger
        FROM daily_routes WHERE day >= ? AND day <= ?
        GROUP BY fromName, toName ORDER BY total DESC, fromName ASC LIMIT 10`).all(firstDay, today)

      popular.origins = db.prepare(`SELECT fromName AS name, sum(count) AS count
        FROM daily_routes WHERE day >= ? AND day <= ?
        GROUP BY fromName ORDER BY count DESC, name ASC LIMIT 8`).all(firstDay, today)

      popular.destinations = db.prepare(`SELECT toName AS name, sum(count) AS count
        FROM daily_routes WHERE day >= ? AND day <= ?
        GROUP BY toName ORDER BY count DESC, name ASC LIMIT 8`).all(firstDay, today)
    }

    // 6. 实时行程态势（不查 owner、contact、name、vehicle、note、location、shareKey）
    const live = {
      totalRides: 0,
      openDrivers: 0,
      fullDrivers: 0,
      departedDrivers: 0,
      waitingPassengers: 0,
      matchedPassengers: 0,
      pendingRequests: 0,
      activeChatMessages: tables.flow_messages,
      rides: []
    }
    if (has('flow_rides')) {
      const rawRows = db.prepare('SELECT id, trip, driverId, phase FROM flow_rides ORDER BY id').all()
      const parsed = []
      const byId = new Map()
      for (const row of rawRows) {
        let trip
        try { trip = JSON.parse(row.trip) } catch { continue }
        const item = { id: row.id, driverId: row.driverId, phase: row.phase, trip, remaining: trip.seats, matchedCount: 0 }
        parsed.push(item)
        byId.set(item.id, item)
      }
      for (const item of parsed) {
        if (item.driverId && byId.has(item.driverId)) {
          const car = byId.get(item.driverId)
          car.remaining -= item.trip.seats
          car.matchedCount++
        }
      }
      const endedCutoff = now - 120 * minute
      const closedCutoff = now - windowMs
      const active = parsed.filter(item => {
        if (item.driverId) {
          const car = byId.get(item.driverId)
          return car && car.trip.departAt > endedCutoff
        }
        if (item.trip.departAt <= endedCutoff) return false
        if (item.trip.departAt <= closedCutoff && item.phase !== 'departed' && item.matchedCount === 0) return false
        return true
      })

      live.totalRides = active.length
      for (const item of active) {
        if (item.trip.role === 'driver') {
          if (item.phase === 'departed') live.departedDrivers++
          else if (item.remaining <= 0) live.fullDrivers++
          else if (item.trip.departAt + windowMs > now) live.openDrivers++
          else live.fullDrivers++
        } else if (item.driverId) {
          live.matchedPassengers++
        } else {
          live.waitingPassengers++
        }
      }
      live.rides = active
        .sort((a, b) => a.trip.departAt - b.trip.departAt || a.id - b.id)
        .slice(0, 30)
        .map(item => ({
          role: item.trip.role,
          phase: item.phase,
          departAt: item.trip.departAt,
          seats: item.trip.seats,
          remaining: item.trip.role === 'driver' ? Math.max(0, item.remaining) : null,
          matched: item.trip.role === 'driver' ? item.matchedCount > 0 : Boolean(item.driverId),
          from: publicStopName(item.trip.from),
          to: publicStopName(item.trip.to)
        }))
    }
    if (has('ride_requests')) {
      live.pendingRequests = db.prepare('SELECT count(*) AS c FROM ride_requests WHERE declined = 0 AND expiresAt > ?').get(now).c
    }

    const periodDriverRides = periodTotals.ride_driver || 0
    const periodPassengerRides = periodTotals.ride_passenger || 0
    const periodBoardJoins = periodTotals.join_board || 0
    const periodDeparts = periodTotals.ride_depart || 0
    const periodMailSent = periodTotals.mail_sent || 0
    const periodMailFail = periodTotals.mail_fail || 0
    const periodMailLimited = periodTotals.mail_limited || 0

    return {
      available: true,
      daysList,
      today,
      firstDay,
      tables,
      traffic: {
        todayPv: todayTotals.pv || 0,
        todayUv: todayTotals.uv || 0,
        todayDau: todayTotals.dau || 0,
        periodPv: periodTotals.pv || 0,
        periodUv: periodTotals.uv || 0,
        totalPv,
        activeSessions30d,
        activeSessionCount
      },
      users: {
        ...users,
        todayNew: Math.max(users.todayNew, todayTotals.register || 0),
        periodNew: Math.max(users.periodNew, periodTotals.register || 0)
      },
      operations: {
        allTimeTrips,
        allTimePeople,
        allTimeColas,
        avgSeatsPerTrip: allTimeTrips ? Math.round((allTimePeople / allTimeTrips) * 100) / 100 : 0,
        todayTrips,
        todayPeople,
        periodTrips,
        periodPeople,
        periodDriverRides,
        periodPassengerRides,
        periodBoardJoins,
        periodMatchRequests: periodTotals.match_request || 0,
        periodMatchAccepts: periodTotals.match_accept || 0,
        periodDeparts,
        periodCancelDriver: periodTotals.ride_cancel_driver || 0,
        periodCancelPassenger: periodTotals.ride_cancel_passenger || 0,
        periodUnpairs: periodTotals.ride_unpair || 0,
        periodExpireDriver: periodTotals.ride_expire_driver || 0,
        periodExpirePassenger: periodTotals.ride_expire_passenger || 0,
        driverFulfillmentRate: periodDriverRides
          ? Math.min(100, roundPercent(Math.max(periodDeparts, periodTrips), periodDriverRides))
          : null
      },
      live,
      authHealth: {
        periodMailSent,
        periodMailFail,
        periodMailLimited,
        mailSuccessRate: roundPercent(periodMailSent, periodMailSent + periodMailFail),
        periodLoginOk: periodTotals.login_ok || 0,
        periodLoginFail: periodTotals.login_fail || 0,
        periodApi5xx: periodTotals.api_5xx || 0,
        todayMailSent: todayTotals.mail_sent || 0,
        todayMailFail: todayTotals.mail_fail || 0,
        todayLoginFail: todayTotals.login_fail || 0,
        todayApi5xx: todayTotals.api_5xx || 0
      },
      series: daysList.map(day => byDay.get(day)),
      popular,
      hourly
    }
  } finally {
    db.close()
  }
}

export async function collectOverview({ dbPath, days = 14, now = Date.now(), health = null }) {
  const safeDays = [1, 7, 14, 30].includes(days) ? days : 14
  const [system, dbStats] = await Promise.all([
    collectSystem(dbPath),
    Promise.resolve(collectDatabase({ dbPath, days: safeDays, now }))
  ])
  if (dbStats.available) {
    system.database.tables = dbStats.tables
  }
  return {
    generatedAt: now,
    days: safeDays,
    today: dbStats.today,
    range: { from: dbStats.firstDay, to: dbStats.today },
    dbAvailable: dbStats.available,
    dbError: dbStats.available ? null : dbStats.error,
    traffic: dbStats.available ? dbStats.traffic : null,
    users: dbStats.available ? dbStats.users : null,
    operations: dbStats.available ? dbStats.operations : null,
    live: dbStats.available ? dbStats.live : null,
    authHealth: dbStats.available ? dbStats.authHealth : null,
    series: dbStats.available ? dbStats.series : [],
    popular: dbStats.available ? dbStats.popular : { routes: [], origins: [], destinations: [] },
    hourly: dbStats.available ? dbStats.hourly : [],
    health,
    system
  }
}
