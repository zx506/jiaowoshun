import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, mock, test } from 'node:test'

process.env.DB_PATH = ':memory:'
process.env.RESEND_API_KEY = 'test-key'
process.env.MAIL_FROM = 'test@example.org'
const http = globalThis.fetch
const inbox = new Map()
mock.method(globalThis, 'fetch', async (url, options) => {
  assert.equal(url, 'https://api.resend.com/emails')
  assert.equal(options.method, 'POST')
  assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-key')
  const { to, text, from } = JSON.parse(options.body)
  assert.equal(from, process.env.MAIL_FROM)
  assert.equal(to.length, 1)
  inbox.set(to[0], text.match(/\b\d{6}\b/)[0])
  if (to[0] === 'failed@sjtu.edu.cn') return Response.json({}, { status: 500 })
  return Response.json({ id: 'test' })
})
const { server } = await import('../server.mjs')
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
after(() => server.close())

// 模拟代理传入的独立设备地址，避免不同用例共用一个小时的发信额度。
let deviceId = 0
function device(ip = '192.0.2.' + ++deviceId) {
  let cookie = ''
  let account = ''
  let rideId
  return async (route = 'state', data = {}, expected = 200, email = account) => {
    const post = route !== 'state'
    const res = await http(origin + '/api/' + route, {
      method: post ? 'POST' : 'GET',
      headers: { origin, cookie, 'X-Real-IP': ip, 'Content-Type': 'application/json', 'X-Account': email },
      body: post ? JSON.stringify({ rideId, ...data }) : undefined
    })
    const output = await res.json()
    assert.equal(res.status, expected, JSON.stringify(output))
    if (expected !== 200) assert.ok(output.error)
    if ('ride' in output) rideId = output.ride?.id
    const header = res.headers.get('set-cookie')
    if (expected === 200 && route === 'auth/verify') {
      assert.match(header, /HttpOnly/)
      assert.match(header, /SameSite=Strict/)
      account = output.user.email
      cookie = header.split(';')[0]
    }
    // 退出后保留原 Cookie，验证服务端已撤销会话。
    if (route === 'auth/logout') assert.match(header, /Max-Age=0/)
    return output
  }
}

let nextId = 0
async function login(email = `user${++nextId}@sjtu.edu.cn`) {
  const d = device()
  await d('auth/code', { email })
  const state = await d('auth/verify', { email, code: inbox.get(email) })
  assert.equal(state.user.email, email)
  return d
}

const minute = 60_000
const from = { name: '北区', lat: 31.02, lng: 121.43 }
const to = { name: '校门', lat: 31.04, lng: 121.42 }
function trip(role, changes) {
  return { role, from, to, departAt: Date.now(), seats: 1, name: '同学', contact: 'wx_test', ...changes }
}

test('访客只能查看行程统计，非校内邮箱和发信失败都不能登录', async () => {
  const d = device()
  const state = await d()
  assert.equal(state.user, null)
  assert.deepEqual(state.counts, { driver: 0, passenger: 0 })
  for (const route of ['rides', 'profile', 'location', 'messages', 'cancel', 'complete']) await d(route, {}, 401)
  for (const email of ['a@example.org', 'a@sjtu.edu.cn.org', '@sjtu.edu.cn', 'a@sjtu.edu.cn,b@sjtu.edu.cn']) {
    await d('auth/code', { email }, 400)
  }
  const email = 'failed@sjtu.edu.cn'
  delete process.env.RESEND_API_KEY
  try { await d('auth/code', { email }, 503) } finally { process.env.RESEND_API_KEY = 'test-key' }
  assert.equal(inbox.size, 0)
  await d('auth/code', { email }, 502)
  assert.ok(inbox.has(email))
  await d('auth/verify', { email, code: inbox.get(email) }, 400)
})

test('验证码绑定规范化邮箱，限频、限次、过期且只能使用一次', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const email = 'student@sjtu.edu.cn'
  const d = device()
  const result = await d('auth/code', { email: ' Student@SJTU.EDU.CN ' })
  const code = inbox.get(email)
  assert.match(code, /^\d{6}$/)
  assert.ok(!JSON.stringify(result).includes(code))
  await d('auth/code', { email }, 429)
  const wrong = code === '000000' ? '111111' : '000000'
  for (let i = 0; i < 5; i++) await d('auth/verify', { email, code: wrong }, 400)
  await d('auth/verify', { email, code }, 400)
  t.mock.timers.tick(minute)
  await d('auth/code', { email })
  t.mock.timers.tick(5 * minute + 1)
  await d('auth/verify', { email, code: inbox.get(email) }, 400)
  await d('auth/code', { email })
  const latest = { email, code: inbox.get(email) }
  await d('auth/verify', { ...latest, email: 'other@sjtu.edu.cn' }, 400)
  assert.deepEqual((await d('auth/verify', latest)).user, { email, name: '', contact: '' })
  await device()('auth/verify', latest, 400)
})

test('同一邮箱每小时最多发送五封邮件，到期后恢复', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const d = device()
  const email = 'limit@sjtu.edu.cn'
  for (let i = 0; i < 5; i++) {
    await d('auth/code', { email })
    t.mock.timers.tick(minute)
  }
  await d('auth/code', { email }, 429)
  t.mock.timers.tick(55 * minute)
  await d('auth/code', { email })
})

test('资料和行程跨设备同步，退出仅撤销当前会话，过期后需重新登录', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const email = 'rider@sjtu.edu.cn'
  const d = await login(email)
  const profile = { name: '小交', contact: '13800000000' }
  for (const contact of ['', '12345', '微信号', 'test@example.org']) {
    await d('profile', { ...profile, contact }, 400)
  }
  await d('profile', profile, 409, 'other@sjtu.edu.cn')
  await d('profile', profile)
  t.mock.timers.tick(minute)
  const other = await login(email)
  assert.deepEqual((await other()).user, { email, ...profile })
  const { ride } = await d('rides', trip('driver'))
  assert.deepEqual((await other()).ride, ride)
  await other('rides', trip('passenger'), 409)
  await other('profile', profile, 409)
  await other('cancel')
  const next = await other('rides', trip('driver'))
  for (const route of ['location', 'complete', 'cancel']) await d(route, { clear: true }, 409)
  assert.deepEqual((await other()).ride, next.ride)
  assert.equal((await d('auth/logout')).user, null)
  const guest = await d()
  assert.equal(guest.user, null)
  assert.equal(guest.ride, null)
  assert.equal((await other('cancel')).user.contact, 'wx_test')
  t.mock.timers.tick(30 * 86400000 + 1)
  assert.equal((await other()).user, null)
  await other('profile', profile, 401)
})

test('仅允许同源写入，校验输入，不对外提供源码、数据库或会话标识', async () => {
  for (const site of ['', 'https://elsewhere.invalid']) {
    const res = await http(origin + '/api/rides', { method: 'POST', headers: { origin: site } })
    assert.equal(res.status, 403)
  }
  for (const path of ['/server.mjs', '/rides.sqlite', '/..%2Fserver.mjs']) {
    assert.equal((await http(origin + path)).status, 404)
  }
  const d = await login()
  for (const changes of [
    { role: 'unknown' }, { seats: 5 }, { seats: 1.5 }, { to: from },
    { from: { ...from, lat: 91 } }, { contact: ' ' }, { departAt: Date.now() - 3 * minute }
  ]) await d('rides', trip('driver', changes), 400)
  const own = await d('rides', trip('driver', { owner: 'fake', location: from }))
  assert.equal(own.ride.owner, undefined)
  assert.equal(own.ride.location, null)
  await d('rides', trip('driver'), 409)
  await d('location', from, 409)
  await d('cancel')
})

test('按方向、时间、两端距离及空座自动匹配，取消可补位，司机完成整车行程', async () => {
  const [driver, a, b, c, stranger] = await Promise.all([login(), login(), login(), login(), login()])
  await a('rides', trip('passenger', { seats: 2, from: { ...from, lat: 31.025 }, departAt: Date.now() + 15 * minute }))
  const first = await driver('rides', trip('driver', { seats: 3, contact: 'driver-only' }))
  assert.equal(first.remainingSeats, 1)
  assert.equal(first.peers.length, 1)
  assert.doesNotMatch(JSON.stringify(first.peers), /@sjtu\.edu\.cn|owner|session/i)
  assert.equal((await a()).peers[0].contact, 'driver-only')
  const second = await b('rides', trip('passenger'))
  assert.equal(second.peers.length, 1)
  assert.equal((await driver()).remainingSeats, 0)
  assert.deepEqual((await c('rides', trip('passenger'))).counts, { driver: 0, passenger: 1 })
  const shared = await driver('location', from)
  assert.equal((await a()).peers[0].location.lat, from.lat)
  assert.ok(shared.ride.location.updatedAt)
  const point = { ...to, rideId: second.ride.id, driverId: first.ride.id }
  await b('location', point)
  assert.equal((await driver()).peers[1].location.lat, to.lat)
  assert.equal((await a()).peers.length, 1)
  for (const d of [c, stranger]) assert.deepEqual((await d()).peers, [])
  await driver('location', { clear: true, rideId: second.ride.id }, 409)
  await driver('location', { clear: true, rideId: first.ride.id })
  assert.equal((await driver()).ride.locationOff, true)
  await driver('location', { ...from, rideId: first.ride.id }, 409)
  assert.equal((await a()).peers[0].location, null)
  assert.equal((await b()).ride.location.lat, to.lat)
  await b('cancel')
  assert.equal((await c()).peers.length, 1)
  await a('complete')
  for (const changes of [
    { from: to, to: from }, { to: { ...to, lat: 31.05 } }, { from: { ...from, lat: 31.01 } },
    { departAt: Date.now() + 16 * minute }, { seats: 3 }
  ]) {
    assert.deepEqual((await stranger('rides', trip('passenger', changes))).peers, [])
    await stranger('cancel')
  }
  await driver('complete')
  assert.equal((await c()).ride, null)
  assert.ok(!(await driver('rides', trip('driver'))).ride.locationOff)
  await driver('cancel')
})

test('并发申请不会超售，取消司机后清除定位并重新匹配，过期行程自动删除', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [driver, other, a, b] = await Promise.all([login(), login(), login(), login()])
  await driver('rides', trip('driver'))
  const states = await Promise.all([a, b].map(d => d('rides', trip('passenger'))))
  assert.equal(states[0].peers.length + states[1].peers.length, 1)
  const matched = states[0].peers.length ? a : b
  const shared = { ...from, driverId: (await matched()).peers[0].id }
  await matched('location', shared)
  t.mock.timers.tick(6 * minute)
  assert.equal((await driver()).peers[0].location, null)
  await matched('location', shared)
  await other('rides', trip('driver', { seats: 2 }))
  await driver('cancel')
  assert.equal((await other()).peers.length, 2)
  assert.equal((await matched()).ride.location, null)
  await matched('location', shared, 409)
  await driver('rides', trip('driver'))
  t.mock.timers.tick(16 * minute)
  assert.equal((await driver()).ride, null)
  assert.equal((await other()).peers.length, 2)
  t.mock.timers.tick(121 * minute)
  for (const d of [other, a, b]) assert.equal((await d()).ride, null)
})

test('短途反向行程不配对，地图范围外的坐标不能发布', async () => {
  const driver = await login()
  const rider = await login()
  const near = { ...to, lat: 31.021 }
  await driver('rides', trip('driver', { from: { ...from, lng: 120 } }), 400)
  await driver('rides', trip('driver', { to: near }))
  const reverse = await rider('rides', trip('passenger', { from: near, to: from }))
  assert.deepEqual(reverse.peers, [])
  await rider('cancel')
  const same = await rider('rides', trip('passenger', { to: near }))
  assert.equal(same.peers.length, 1)
  await driver('complete')
})

test('车主与每组乘客双向私聊，其他乘客和未匹配用户不能读写', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [driver, a, b, other] = await Promise.all([login(), login(), login(), login()])
  const driverId = (await driver('rides', trip('driver', { seats: 2 }))).ride.id
  const aId = (await a('rides', trip('passenger'))).ride.id
  const bId = (await b('rides', trip('passenger'))).ride.id
  const toA = { rideId: driverId, peerId: aId, text: ' 在北门等 ' }
  const reply = { rideId: aId, peerId: driverId, text: '收到' }
  await driver('messages', { ...toA, peerId: null }, 400)
  for (const text of [' ', '好'.repeat(301), null, 42, 'a\0b']) {
    await driver('messages', { ...toA, text }, 400)
  }
  await driver('messages', { ...toA, senderId: bId, sentAt: 0 })
  const [first] = (await a()).peers[0].messages
  assert.ok(first.id > 0)
  assert.deepEqual(first, { id: first.id, senderId: driverId, text: '在北门等', sentAt: Date.now() })
  const messages = (await a('messages', reply)).peers[0].messages
  assert.deepEqual(messages.map(m => m.senderId), [driverId, aId])
  assert.equal(messages[1].text, '收到')
  assert.deepEqual((await driver()).peers.map(p => p.messages), [messages, []])
  assert.deepEqual((await b()).peers[0].messages, [])
  await b('messages', { ...reply, rideId: bId, peerId: aId }, 409)
  await b('messages', reply, 409)
  await other('messages', toA, 409)
  const otherId = (await other('rides', trip('driver'))).ride.id
  assert.deepEqual((await other()).peers, [])
  await other('messages', { ...toA, rideId: otherId }, 409)
  await driver('cancel')
  assert.deepEqual((await other()).peers[0].messages, [])
  await a('messages', reply, 409)
  await driver('rides', trip('driver'))
  await driver('messages', toA, 409)
  await other('complete')
  await driver('complete')
})

test('每组对话只保留最近 50 条，取消后重新配对不继承旧消息', async () => {
  const [driver, a, b] = await Promise.all([login(), login(), login()])
  const rideId = (await driver('rides', trip('driver', { seats: 2 }))).ride.id
  const peerId = (await a('rides', trip('passenger'))).ride.id
  const bId = (await b('rides', trip('passenger'))).ride.id
  await b('messages', { rideId: bId, peerId: rideId, text: '好'.repeat(300) })
  for (let i = 0; i <= 50; i++) await driver('messages', { rideId, peerId, text: String(i) })
  const messages = (await a()).peers[0].messages
  assert.deepEqual(messages.map(m => m.text), Array.from({ length: 50 }, (_, i) => String(i + 1)))
  assert.equal((await b()).peers[0].messages.length, 1)
  await a('cancel')
  assert.deepEqual((await a('rides', trip('passenger'))).peers[0].messages, [])
  await a('messages', { rideId: peerId, peerId: rideId, text: '旧行程' }, 409)
  await driver('complete')
  assert.deepEqual((await b()).peers, [])
})

test('同一来源的不同邮箱共用每小时 30 次的发送限额', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const clients = [device('203.0.113.5'), device('203.0.113.5')]
  for (let i = 0; i < 30; i++) {
    await clients[i % 2]('auth/code', { email: `quota${i}@sjtu.edu.cn` })
  }
  const request = { email: 'quota30@sjtu.edu.cn' }
  await clients[0]('auth/code', request, 429)
  assert.equal(inbox.has(request.email), false)
  t.mock.timers.tick(60 * minute)
  await clients[1]('auth/code', request)
})

test('多端登录同步私聊与停止共享，退出和重新配对后不串消息', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const email = 'multidevice@sjtu.edu.cn'
  const [driver, phone] = await Promise.all([login(), login(email)])
  const route = {
    from: { name: '北区博士生公寓南门', lat: 31.041933, lng: 121.430890 },
    to: { name: '闵行校区东大门', lat: 31.030739, lng: 121.443637 }
  }
  const passenger = await phone('rides', trip('passenger', route))
  assert.deepEqual(passenger.peers, [])
  t.mock.timers.tick(minute)
  const car = await driver('rides', trip('driver', route))
  const point = { ...route.from, driverId: car.ride.id }
  const note = { peerId: car.ride.id, text: '南门见' }
  await phone('location', point)
  await phone('messages', note)
  assert.equal((await driver()).peers[0].location.lat, route.from.lat)
  const laptop = await login(email)
  const synced = await laptop()
  assert.equal(synced.ride.id, passenger.ride.id)
  assert.equal((await phone()).canShareLocation, true)
  assert.equal(synced.canShareLocation, false)
  assert.equal(synced.ride.location.lat, point.lat)
  await laptop('location', { ...point, lat: route.to.lat }, 403)
  assert.equal((await driver()).peers[0].location.lat, point.lat)
  assert.deepEqual(synced.peers[0].messages.map(m => m.text), [note.text])
  await laptop('messages', note, 409, 'different@sjtu.edu.cn')
  await laptop('location', { clear: true })
  assert.equal((await phone()).ride.locationOff, true)
  await phone('location', point, 409)
  const peer = (await driver()).peers[0]
  assert.equal(peer.location, null)
  assert.equal(peer.locationOff, undefined)
  assert.equal(peer.canShareLocation, undefined)
  assert.equal(peer.messages.length, 1)
  assert.ok(!JSON.stringify(peer).includes(email))
  await laptop('auth/logout')
  await laptop('messages', note, 401)
  await laptop('location', point, 401)
  await driver('cancel')
  await driver('rides', trip('driver', route))
  const rematched = await phone()
  assert.equal(rematched.ride.locationOff, true)
  assert.deepEqual(rematched.peers[0].messages, [])
  await phone('messages', note, 409)
  const newDriver = rematched.peers[0].id
  await phone('location', { ...point, driverId: newDriver }, 409)
  await phone('messages', { ...note, peerId: newDriver })
  assert.equal((await driver()).peers[0].messages.length, 1)
  await driver('complete')
  assert.equal((await phone()).ride, null)
})

test('定位只跟随发布行程的会话，其他设备可聊天和停止，登出不会转移共享权', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const email = 'driver-device@sjtu.edu.cn'
  const [phone, passenger] = await Promise.all([login(email), login()])
  t.mock.timers.tick(minute)
  const laptop = await login(email)
  const published = await phone('rides', trip('driver'))
  await passenger('rides', trip('passenger'))
  const peerId = (await phone()).peers[0].id
  assert.equal((await laptop()).canShareLocation, false)
  await laptop('location', to, 403)
  await laptop('messages', { peerId, text: '在南门等' })
  assert.equal((await passenger()).peers[0].messages[0].text, '在南门等')
  await phone('location', from)
  assert.equal((await passenger()).peers[0].location.lat, from.lat)
  await laptop('auth/logout')
  assert.equal((await phone()).canShareLocation, true)
  await phone('location', to)
  t.mock.timers.tick(minute)
  const tablet = await login(email)
  await phone('auth/logout')
  const remaining = await tablet()
  assert.equal(remaining.ride.id, published.ride.id)
  assert.equal(remaining.ride.locationOff, true)
  assert.equal(remaining.canShareLocation, false)
  assert.equal((await passenger()).peers[0].location, null)
  await tablet('location', from, 409)
  await tablet('complete')
  await tablet('rides', trip('driver'))
  await passenger('rides', trip('passenger'))
  assert.equal((await tablet()).canShareLocation, true)
  await tablet('location', from)
  await tablet('complete')
})

test('发布设备登录失效后，查看者不能再看到失效前的位置', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const driver = await login()
  t.mock.timers.tick(30 * 86400000 - minute)
  const passenger = await login()
  await driver('rides', trip('driver'))
  await passenger('rides', trip('passenger'))
  await driver('location', from)
  assert.equal((await passenger()).peers[0].location.lat, from.lat)
  t.mock.timers.tick(minute)
  assert.equal((await driver()).user, null)
  assert.equal((await passenger()).peers[0].location, null)
  await passenger('complete')
})
