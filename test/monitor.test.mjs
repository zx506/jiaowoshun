import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, mock, test } from 'node:test'
import { collectOverview } from '../monitor/metrics.mjs'
import { createMonitorServer, hashMonitorPassword } from '../monitor/server.mjs'
import { testTransport } from '../test-support/transport.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'jiaowoshun-monitor-test-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

const dbPath = join(tmp, 'main.sqlite')
process.env.DB_PATH = dbPath
process.env.RESEND_API_KEY = 'monitor-test-key'
process.env.MAIL_FROM = 'test@example.org'

const fetchHTTP = globalThis.fetch
const inbox = new Map()
mock.method(globalThis, 'fetch', async (url, options) => {
  if (url === 'https://api.resend.com/emails') {
    const { to, text } = JSON.parse(options.body)
    inbox.set(to[0], text.match(/\b\d{6}\b/)[0])
    if (to[0] === 'mailfail@sjtu.edu.cn') return Response.json({}, { status: 500 })
    return Response.json({ id: 'mock-id' })
  }
  return fetchHTTP(url, options)
})

const { server: mainServer } = await import('../server.mjs?monitor-suite')
const main = await testTransport(mainServer, fetchHTTP)
after(main.close)

let nextIp = 10
function mainClient(ip = `198.51.100.${++nextIp}`) {
  let cookie = ''
  let account = ''
  let rideId
  return async (route = 'state', data = {}, expected = 200) => {
    const post = route !== 'state'
    const res = await main.http(main.origin + '/api/' + route, {
      method: post ? 'POST' : 'GET',
      headers: {
        origin: main.origin,
        cookie,
        'X-Real-IP': ip,
        'Content-Type': 'application/json',
        'X-Account': account
      },
      body: post ? JSON.stringify({ rideId, ...data }) : undefined
    })
    const output = await res.json()
    assert.equal(res.status, expected, JSON.stringify(output))
    if ('ride' in output) rideId = output.ride?.id
    const setCookie = res.headers.get('set-cookie')
    if (setCookie && route !== 'auth/logout') {
      cookie = setCookie.split(';')[0]
      account = output.user.email
    }
    return output
  }
}

async function registerUser(email, { name = '私密昵称', contact = 'wx_secret01', gender = null } = {}) {
  const c = mainClient()
  await c('auth/code', { email, purpose: 'setup' })
  const { ticket } = await c('auth/verify', { email, purpose: 'setup', code: inbox.get(email) })
  await c('auth/setup', { email, ticket, password: 'secret06', name, contact, gender })
  return c
}

test('主站完全隔离监测路径，记录无隐私 PV/UV/DAU、运营漏斗、脱敏路线与探针且监测端不泄露个人隐私', async () => {
  // 1. 主站不应暴露任何监测文件或路由
  for (const path of ['/monitor', '/monitor/server.mjs', '/monitor/public/index.html', '/../monitor/server.mjs']) {
    assert.equal((await main.http(main.origin + path)).status, 404)
  }

  // 2. PV/UV：同访客两次访问计 2 PV / 1 UV，不同访客计 2 UV；HEAD 请求不计 PV
  const visit = (ip, ua = 'TestBrowser/1.0', method = 'GET') =>
    main.http(main.origin + '/', { method, headers: { 'X-Real-IP': ip, 'User-Agent': ua } })
  assert.equal((await visit('203.0.113.10')).status, 200)
  assert.equal((await visit('203.0.113.10')).status, 200)
  assert.equal((await visit('203.0.113.11')).status, 200)
  assert.equal((await visit('203.0.113.12', 'TestBrowser/1.0', 'HEAD')).status, 200)

  // 3. 邮件失败、限流、密码错误与正常登录
  const guest = mainClient('203.0.113.20')
  await guest('auth/code', { email: 'mailfail@sjtu.edu.cn', purpose: 'setup' }, 502)
  const driver = await registerUser('driver_mon@sjtu.edu.cn', { name: '张三车主', contact: 'wx_driver99', gender: 'male' })
  const passenger = await registerUser('pax_mon@sjtu.edu.cn', { name: '李四乘客', contact: '13912345678', gender: 'female' })
  const extra = await registerUser('extra_mon@sjtu.edu.cn', { name: '王五同学', contact: 'wx_extra88' })
  await guest('auth/code', { email: 'driver_mon@sjtu.edu.cn', purpose: 'setup' }, 429)
  await guest('auth/login', { email: 'driver_mon@sjtu.edu.cn', password: 'wrong-password' }, 401)
  await mainClient()('auth/login', { email: 'driver_mon@sjtu.edu.cn', password: 'secret06' })

  // 4. 拼车业务流程：包含自定义地点名、车牌、备注和私聊，核对监测端完全脱敏
  const fromPreset = { name: '北区博士生公寓南门', lat: 31.041933, lng: 121.430890 }
  const customDest = { name: '私密卧室地址999号', lat: 31.030800, lng: 121.443700 }
  const car = await driver('rides', {
    role: 'driver', from: fromPreset, to: customDest, departAt: Date.now(), seats: 3,
    name: '张三车主', contact: 'wx_driver99', note: '私密备注内容',
    vehicle: { plate: '沪AD88888', color: '白色', model: 'Model Y' }, saveVehicle: true
  })
  const joined = await passenger('join', {
    driverId: car.ride.id, seats: 2, name: '李四乘客', contact: '13912345678', note: '私密行李备注'
  })
  await passenger('messages', { rideId: joined.ride.id, peerId: car.ride.id, text: '私密聊天内容XYZ' })
  await driver('arrive')
  await passenger('boarded')
  await driver('depart')
  await passenger('complete')
  await driver('complete')

  // 再发布一条进行中的车次 + 一条待匹配乘客，测试实时态势与取消/申请
  const liveCar = await driver('rides', {
    role: 'driver', from: fromPreset, to: customDest, departAt: Date.now() + 20 * 60_000, seats: 2,
    name: '张三车主', contact: 'wx_driver99', note: '实时私密备注'
  })
  const seeking = await extra('rides', {
    role: 'passenger', from: fromPreset, to: customDest, departAt: Date.now() + 20 * 60_000, seats: 1,
    name: '王五同学', contact: 'wx_extra88'
  })
  const req = await extra('request', { rideId: seeking.ride.id, peerId: liveCar.ride.id })
  await driver('respond', { rideId: liveCar.ride.id, requestId: req.requests[0].id, decision: 'accept' })
  await driver('unpair', { rideId: liveCar.ride.id, peerId: seeking.ride.id })
  await extra('cancel')

  // 5. 启动完全独立的监测后台服务并验证鉴权、CSRF、限流、探针与聚合指标
  const passwordHash = await hashMonitorPassword('MonitorPass#2026')
  const monitorApp = createMonitorServer({
    dbPath,
    mainAppUrl: main.origin,
    username: 'admin',
    passwordHash,
    probeSeconds: 0,
    fetch: (url, opts) => main.http(url, opts)
  })
  const mon = await testTransport(monitorApp.server, fetchHTTP)
  after(mon.close)

  // 安全响应头与 robots.txt
  const robots = await mon.http(mon.origin + '/robots.txt')
  assert.equal(robots.status, 200)
  assert.match(await robots.text(), /Disallow: \//)
  assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive')
  assert.equal(robots.headers.get('x-frame-options'), 'DENY')
  assert.equal((await mon.http(mon.origin + '/..%2Fserver.mjs')).status, 404)

  // 未登录不可读数据，跨源 POST 拦截
  assert.deepEqual(await (await mon.http(mon.origin + '/api/session')).json(), { authenticated: false, configured: true })
  assert.equal((await mon.http(mon.origin + '/api/overview')).status, 401)
  assert.equal((await mon.http(mon.origin + '/api/login', {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'MonitorPass#2026' })
  })).status, 403)

  // 账号错误与密码错误返回一致错误并计入限流：同一 IP 连续 5 次失败后第 6 次触发 429
  const wrongUser = await mon.http(mon.origin + '/api/login', {
    method: 'POST',
    headers: { origin: mon.origin, 'X-Real-IP': '198.51.100.200', 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'other', password: 'MonitorPass#2026' })
  })
  assert.equal(wrongUser.status, 401)
  const wrongUserBody = await wrongUser.json()
  for (let i = 0; i < 4; i++) {
    const bad = await mon.http(mon.origin + '/api/login', {
      method: 'POST',
      headers: { origin: mon.origin, 'X-Real-IP': '198.51.100.200', 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong-password' })
    })
    assert.equal(bad.status, 401)
    assert.deepEqual(await bad.json(), wrongUserBody)
  }
  const blocked = await mon.http(mon.origin + '/api/login', {
    method: 'POST',
    headers: { origin: mon.origin, 'X-Real-IP': '198.51.100.200', 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'MonitorPass#2026' })
  })
  assert.equal(blocked.status, 429)

  // 正常登录获取会话 Cookie
  const loginRes = await mon.http(mon.origin + '/api/login', {
    method: 'POST',
    headers: { origin: mon.origin, 'X-Real-IP': '198.51.100.201', 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'MonitorPass#2026' })
  })
  assert.equal(loginRes.status, 200)
  const setCookie = loginRes.headers.get('set-cookie')
  assert.match(setCookie, /jws_monitor_session=[a-f0-9]{64}/)
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Strict/)
  const cookie = setCookie.split(';')[0]

  // 探针接口正常工作且不增加主站 PV
  const probeRes = await mon.http(mon.origin + '/api/probe', {
    method: 'POST',
    headers: { origin: mon.origin, cookie, 'Content-Type': 'application/json' },
    body: '{}'
  })
  assert.equal(probeRes.status, 200)
  const { health } = await probeRes.json()
  assert.equal(health.status, 'up')
  assert.equal(health.counts.driver, 1)

  const overviewRes = await mon.http(mon.origin + '/api/overview?days=7', { headers: { cookie } })
  assert.equal(overviewRes.status, 200)
  const overview = await overviewRes.json()

  // 严格隐私边界：整个监测返回值不得包含任何用户邮箱、姓名、微信号、手机号、车牌、自选私密地点、备注、私聊或密码哈希
  const serialized = JSON.stringify(overview)
  assert.doesNotMatch(
    serialized,
    /@sjtu\.edu\.cn|张三|李四|王五|wx_driver99|13912345678|wx_extra88|沪AD88888|Model Y|私密卧室地址|私密备注|私密行李|私密聊天|scrypt/
  )

  // 核对流量、用户、运营、实时、健康与系统统计数值
  assert.equal(overview.dbAvailable, true)
  assert.equal(overview.days, 7)
  assert.equal(overview.series.length, 7)
  assert.equal(overview.hourly.length, 24)
  assert.equal(overview.traffic.todayPv, 3)
  assert.equal(overview.traffic.todayUv, 2)
  assert.equal(overview.traffic.todayDau, 3)
  assert.equal(overview.users.total, 3)
  assert.equal(overview.users.todayNew, 3)
  assert.equal(overview.users.withVehicle, 1)
  assert.equal(overview.users.gender.male, 1)
  assert.equal(overview.users.gender.female, 1)
  assert.equal(overview.users.gender.undisclosed, 1)

  assert.equal(overview.operations.allTimeTrips, 1)
  assert.equal(overview.operations.allTimePeople, 2)
  assert.equal(overview.operations.periodDriverRides, 2)
  assert.equal(overview.operations.periodPassengerRides, 1)
  assert.equal(overview.operations.periodBoardJoins, 1)
  assert.equal(overview.operations.periodMatchRequests, 1)
  assert.equal(overview.operations.periodMatchAccepts, 1)
  assert.equal(overview.operations.periodUnpairs, 1)
  assert.equal(overview.operations.periodCancelPassenger, 1)
  assert.equal(overview.operations.periodDeparts, 1)

  assert.equal(overview.live.openDrivers, 1)
  assert.equal(overview.live.rides.length, 1)
  assert.equal(overview.live.rides[0].from, '北区博士生公寓南门')
  assert.equal(overview.live.rides[0].to, '闵行校区东大门附近')

  assert.ok(overview.popular.routes.length >= 1)
  assert.equal(overview.popular.routes[0].fromName, '北区博士生公寓南门')
  assert.equal(overview.popular.routes[0].toName, '闵行校区东大门附近')

  assert.equal(overview.authHealth.periodMailSent, 3)
  assert.equal(overview.authHealth.periodMailFail, 1)
  assert.equal(overview.authHealth.periodMailLimited, 1)
  assert.equal(overview.authHealth.periodLoginOk, 1)
  assert.equal(overview.authHealth.periodLoginFail, 1)

  assert.equal(overview.health.status, 'up')
  assert.ok(overview.system.database.exists)
  assert.equal(overview.system.database.tables.accounts, 3)

  // 退出登录后旧 Cookie 立即失效
  const logoutRes = await mon.http(mon.origin + '/api/logout', {
    method: 'POST',
    headers: { origin: mon.origin, cookie, 'Content-Type': 'application/json' },
    body: '{}'
  })
  assert.equal(logoutRes.status, 200)
  assert.equal((await mon.http(mon.origin + '/api/overview', { headers: { cookie } })).status, 401)
})

test('监测后台兼容旧版数据库结构、数据库缺失及未配置密码状态', async () => {
  // 1. 数据库不存在时优雅降级
  const missing = await collectOverview({ dbPath: join(tmp, 'missing.sqlite'), days: 7 })
  assert.equal(missing.dbAvailable, false)
  assert.ok(missing.dbError)

  // 2. 仅含旧版 V1.3 表结构的数据库也能正常读取，不崩溃
  const legacyDbPath = join(tmp, 'legacy.sqlite')
  const legacy = new DatabaseSync(legacyDbPath)
  legacy.exec(`
    CREATE TABLE accounts(id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, contact TEXT NOT NULL);
    INSERT INTO accounts VALUES (1, 'old@sjtu.edu.cn', '老同学', 'wx_old01');
  `)
  legacy.close()

  const legacyOverview = await collectOverview({ dbPath: legacyDbPath, days: 7 })
  assert.equal(legacyOverview.dbAvailable, true)
  assert.equal(legacyOverview.users.total, 1)
  assert.equal(legacyOverview.users.legacyNoPassword, 1)
  assert.equal(legacyOverview.traffic.todayPv, 0)
  assert.doesNotMatch(JSON.stringify(legacyOverview), /old@sjtu\.edu\.cn|老同学|wx_old01/)

  // 3. 未配置密码时拒绝登录并提示未配置
  const unconfigured = createMonitorServer({
    dbPath: legacyDbPath,
    mainAppUrl: '',
    passwordHash: '',
    password: '',
    probeSeconds: 0
  })
  const client = await testTransport(unconfigured.server, fetchHTTP)
  try {
    assert.deepEqual(await (await client.http(client.origin + '/api/session')).json(), { authenticated: false, configured: false })
    const res = await client.http(client.origin + '/api/login', {
      method: 'POST',
      headers: { origin: client.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'anything' })
    })
    assert.equal(res.status, 503)
  } finally {
    client.close()
  }
})
