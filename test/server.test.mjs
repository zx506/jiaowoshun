import assert from 'node:assert/strict'
import { testTransport } from '../test-support/transport.mjs'
import { after, mock, test } from 'node:test'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const tmp = mkdtempSync(join(tmpdir(), 'jiaowoshun-test-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
process.env.DB_PATH = join(tmp, 'test.sqlite')
process.env.RESEND_API_KEY = 'test-key'
process.env.MAIL_FROM = 'test@example.org'
const fetchHTTP = globalThis.fetch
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
const { origin, http, close } = await testTransport(server, fetchHTTP)
after(close)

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
    if (Array.isArray(expected)) assert.ok(expected.includes(res.status), JSON.stringify(output))
    else assert.equal(res.status, expected, JSON.stringify(output))
    if (res.status !== 200) assert.ok(output.error)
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
function trip(changes) {
  return {
    role: 'driver', from, to, departAt: Date.now(), seats: 1,
    name: '车主', contact: 'wx_test', vehicle: { plate: '沪A12345', color: '白色' },
    ...changes
  }
}
function joinData(driverId, changes) {
  return { driverId, seats: 1, note: '', name: '乘客', contact: 'wx_pax1', ...changes }
}
async function leave(driver) {
  const waiting = await driver('arrive')
  for (const p of waiting.peers) await driver('boarded', { peerId: p.id })
  return driver('depart')
}

test('访客只能查看发车统计，非校内邮箱和发信失败都不能登录', async () => {
  const d = device()
  const state = await d()
  assert.equal(state.user, null)
  assert.deepEqual(state.counts, { driver: 0 })
  for (const route of ['rides', 'join', 'profile', 'location', 'messages', 'cancel', 'complete', 'board', 'arrive', 'boarded', 'depart', 'unpair']) {
    await d(route, {}, 401)
  }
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
  const { ride } = await d('rides', trip())
  assert.deepEqual((await other()).ride, ride)
  await other('rides', trip(), 409)
  await other('profile', profile, 409)
  await other('cancel')
  const next = await other('rides', trip())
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

test('禁止乘客发布行程，旧申请接口已下线，仅允许同源写入和合法输入', async () => {
  for (const site of ['', 'https://elsewhere.invalid']) {
    const res = await http(origin + '/api/rides', { method: 'POST', headers: { origin: site } })
    assert.equal(res.status, 403)
  }
  for (const path of ['/server.mjs', '/rides.sqlite', '/..%2Fserver.mjs']) {
    assert.equal((await http(origin + path)).status, 404)
  }
  const d = await login()
  await d('rides', trip({ role: 'passenger' }), 400)
  await d('request', {}, 404)
  await d('respond', {}, 404)
  for (const changes of [
    { role: 'unknown' }, { seats: 5 }, { seats: 1.5 }, { to: from },
    { from: { ...from, lat: 91 } }, { from: { ...from, lng: 120 } },
    { contact: ' ' }, { departAt: Date.now() - 3 * minute }
  ]) await d('rides', trip(changes), 400)
  const own = await d('rides', trip({ owner: 'fake', location: from }))
  assert.equal(own.ride.owner, undefined)
  assert.equal(own.ride.location, null)
  await d('rides', trip(), 409)
  await d('join', joinData(own.ride.id), 409)
  await d('location', from, 409)
  await d('cancel')
})

test('乘客在发车大厅主动上车并跟随车主行程，支持下车释放座位与位置隔离', async () => {
  const [driver, a, b, c, stranger] = await Promise.all([login(), login(), login(), login(), login()])
  const car = await driver('rides', trip({ seats: 3, contact: 'driver-only' }))
  const first = await a('join', joinData(car.ride.id, { seats: 2, note: '带行李' }))
  assert.equal(first.ride.role, 'passenger')
  assert.deepEqual(first.ride.from, car.ride.from)
  assert.deepEqual(first.ride.to, car.ride.to)
  assert.equal(first.ride.departAt, car.ride.departAt)
  assert.equal(first.ride.note, '带行李')
  assert.equal(first.peers[0].contact, 'driver-only')
  assert.doesNotMatch(JSON.stringify(first.peers), /@sjtu\.edu\.cn|owner|session|shareKey/i)
  assert.equal((await driver()).remainingSeats, 1)
  await c('join', joinData(car.ride.id, { seats: 2 }), 409)
  const second = await b('join', joinData(car.ride.id, { seats: 1 }))
  assert.equal((await driver()).remainingSeats, 0)
  assert.deepEqual((await c()).counts, { driver: 0 })
  await c('join', joinData(car.ride.id), 409)
  const shared = await driver('location', from)
  assert.equal((await a()).peers[0].location.lat, from.lat)
  assert.ok(shared.ride.location.updatedAt)
  const point = { ...to, rideId: second.ride.id, driverId: car.ride.id }
  await b('location', point)
  assert.equal((await driver()).peers[1].location.lat, to.lat)
  assert.equal((await a()).peers.length, 1)
  assert.deepEqual((await stranger()).peers, [])
  await driver('location', { clear: true, rideId: second.ride.id }, 409)
  await driver('location', { clear: true, rideId: car.ride.id })
  assert.equal((await driver()).ride.locationOff, true)
  await driver('location', { ...from, rideId: car.ride.id }, 409)
  assert.equal((await a()).peers[0].location, null)
  assert.equal((await b()).ride.location.lat, to.lat)
  await b('cancel')
  assert.equal((await b()).ride, null)
  assert.equal((await driver()).remainingSeats, 1)
  await c('join', joinData(car.ride.id, { seats: 1 }))
  await a('complete', {}, 409)
  await a('cancel')
  await leave(driver)
  await driver('complete')
  assert.equal((await c()).ride, null)
  assert.ok(!(await driver('rides', trip())).ride.locationOff)
  await driver('cancel')
})

test('并发上车不会超售，取消发车释放已上车乘客并清除定位，到期清理', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [driver, other, a, b] = await Promise.all([login(), login(), login(), login()])
  const car = await driver('rides', trip())
  const responses = await Promise.all([a, b].map(d => d('join', joinData(car.ride.id), [200, 409])))
  assert.equal(responses.filter(r => !r.error).length, 1)
  assert.equal(responses.filter(r => r.error).length, 1)
  assert.equal((await driver()).remainingSeats, 0)
  const matched = (await a()).ride ? a : b
  const shared = { ...from, driverId: car.ride.id }
  await matched('location', shared)
  t.mock.timers.tick(6 * minute)
  assert.equal((await driver()).peers[0].location, null)
  await matched('location', shared)
  const secondCar = await other('rides', trip({ seats: 2 }))
  await driver('cancel')
  assert.equal((await matched()).ride, null)
  assert.equal((await other()).peers.length, 0)
  await a('join', joinData(secondCar.ride.id))
  await b('join', joinData(secondCar.ride.id))
  await matched('location', shared, 409)
  await driver('rides', trip())
  t.mock.timers.tick(16 * minute)
  assert.equal((await driver()).ride, null)
  assert.equal((await other()).peers.length, 2)
  t.mock.timers.tick(121 * minute)
  for (const d of [other, a, b]) assert.equal((await d()).ride, null)
})

test('清理旧版本遗留的无车主乘客行程', async () => {
  const pax = await login()
  await pax('profile', { name: '旧乘客', contact: 'wx_old' })
  const db = new DatabaseSync(process.env.DB_PATH)
  try {
    const owner = db.prepare('SELECT id FROM accounts WHERE email = ?').get((await pax()).user.email).id
    db.prepare('INSERT INTO flow_rides(owner, trip, shareKey) VALUES (?, ?, ?)').run(
      owner,
      JSON.stringify({ role: 'passenger', from, to, departAt: Date.now() + 30 * minute, seats: 1, name: '旧乘客', contact: 'wx_old' }),
      '0123456789abcdef0123456789abcdef'
    )
  } finally { db.close() }
  assert.equal((await pax()).ride, null)
  assert.deepEqual((await pax('board')).items, [])
})

test('车主与每组乘客双向私聊，其他乘客和未上车用户不能读写', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [driver, a, b, other] = await Promise.all([login(), login(), login(), login()])
  const driverId = (await driver('rides', trip({ seats: 2 }))).ride.id
  const aId = (await a('join', joinData(driverId))).ride.id
  const bId = (await b('join', joinData(driverId))).ride.id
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
  const otherId = (await other('rides', trip())).ride.id
  assert.deepEqual((await other()).peers, [])
  await other('messages', { ...toA, rideId: otherId }, 409)
  await driver('cancel')
  await a('join', joinData(otherId))
  assert.deepEqual((await other()).peers[0].messages, [])
  await a('messages', reply, 409)
  await leave(other)
  await other('complete')
})

test('每组对话只保留最近 50 条，下车后重新上车不继承旧消息', async () => {
  const [driver, a, b] = await Promise.all([login(), login(), login()])
  const rideId = (await driver('rides', trip({ seats: 2 }))).ride.id
  const peerId = (await a('join', joinData(rideId))).ride.id
  const bId = (await b('join', joinData(rideId))).ride.id
  await b('messages', { rideId: bId, peerId: rideId, text: '好'.repeat(300) })
  for (let i = 0; i <= 50; i++) await driver('messages', { rideId, peerId, text: String(i) })
  const messages = (await a()).peers[0].messages
  assert.deepEqual(messages.map(m => m.text), Array.from({ length: 50 }, (_, i) => String(i + 1)))
  assert.equal((await b()).peers[0].messages.length, 1)
  await a('cancel')
  await a('join', joinData(rideId))
  assert.deepEqual((await a()).peers[0].messages, [])
  await a('messages', { rideId: peerId, peerId: rideId, text: '旧行程' }, 409)
  await leave(driver)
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

test('多端登录同步私聊与停止共享，退出和重新上车后不串消息', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const email = 'multidevice@sjtu.edu.cn'
  const [driver, phone] = await Promise.all([login(), login(email)])
  const route = {
    from: { name: '北区博士生公寓南门', lat: 31.041933, lng: 121.430890 },
    to: { name: '闵行校区东大门', lat: 31.030739, lng: 121.443637 }
  }
  const car = await driver('rides', trip(route))
  t.mock.timers.tick(minute)
  const passenger = await phone('join', joinData(car.ride.id))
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
  const secondCar = await driver('rides', trip(route))
  const rematched = await phone('join', joinData(secondCar.ride.id))
  assert.equal(rematched.canShareLocation, true)
  assert.deepEqual(rematched.peers[0].messages, [])
  await phone('messages', note, 409)
  await phone('location', { ...point, driverId: secondCar.ride.id })
  await phone('messages', { ...note, peerId: secondCar.ride.id })
  assert.equal((await driver()).peers[0].messages.length, 1)
  await leave(driver)
  await driver('complete')
  assert.equal((await phone()).ride, null)
})

test('定位只跟随发车或上车的会话，其他设备可聊天和停止，登出不会转移共享权', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const email = 'driver-device@sjtu.edu.cn'
  const [phone, passenger] = await Promise.all([login(email), login()])
  t.mock.timers.tick(minute)
  const laptop = await login(email)
  const published = await phone('rides', trip())
  await passenger('join', joinData(published.ride.id))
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
  await leave(tablet)
  await tablet('complete')
  const next = await tablet('rides', trip())
  await passenger('join', joinData(next.ride.id))
  assert.equal((await tablet()).canShareLocation, true)
  await tablet('location', from)
  await leave(tablet)
  await tablet('complete')
})

test('发布设备登录失效后，查看者不能再看到失效前的位置', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const driver = await login()
  t.mock.timers.tick(30 * 86400000 - minute)
  const passenger = await login()
  const car = await driver('rides', trip())
  await passenger('join', joinData(car.ride.id))
  await driver('location', from)
  assert.equal((await passenger()).peers[0].location.lat, from.lat)
  t.mock.timers.tick(minute)
  assert.equal((await driver()).user, null)
  assert.equal((await passenger()).peers[0].location, null)
  await passenger('cancel')
  t.mock.timers.tick(16 * minute)
  assert.equal((await passenger()).counts.driver, 0)
})

test('提前六小时预约车次上车即可双向共享位置，发车前十分钟才可报到，请下车后清除位置', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [d, p] = await Promise.all([login(), login()])
  const later = { departAt: Date.now() + 360 * minute }
  const driver = await d('rides', trip(later))
  await d('location', from, 409)
  const yes = await p('join', joinData(driver.ride.id))
  assert.equal(yes.canShareLocation, true)
  assert.equal(yes.arrivalReady, false)
  assert.equal((await d()).canShareLocation, true)
  await d('location', from)
  const shared = await p('location', { ...to, driverId: driver.ride.id })
  assert.equal(shared.peers[0].location.lat, from.lat)
  assert.equal((await d()).peers[0].location.lng, to.lng)
  await p('messages', { peerId: driver.ride.id, text: '好' })
  await d('arrive', {}, 409)
  await p('arrive', {}, 409)
  t.mock.timers.tick(350 * minute)
  assert.equal((await d()).arrivalReady, true)
  assert.equal((await p()).peers[0].location, null)
  await d('location', from)
  await p('location', { ...from, driverId: driver.ride.id })
  await d('arrive')
  await p('arrive')
  await d('unpair', { peerId: yes.ride.id })
  const driverAfter = await d()
  assert.deepEqual(driverAfter.peers, [])
  assert.equal(driverAfter.canShareLocation, false)
  assert.equal(driverAfter.ride.location, null)
  assert.equal(driverAfter.ride.phase, 'open')
  assert.equal((await p()).ride, null)
  await d('cancel')
})

test('逐组确认上车，发车后禁止补位，乘客分批完成只统计一次且不保存行程隐私', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [d, a, b, c] = await Promise.all([login(), login(), login(), login()])
  const car = await d('rides', trip({ seats: 4 }))
  const group = await a('join', joinData(car.ride.id, { seats: 2 }))
  const single = await b('join', joinData(car.ride.id, { seats: 1 }))
  await d('depart', {}, 409)
  await a('boarded', {}, 409)
  await d('arrive')
  await a('boarded')
  await d('depart', {}, 409)
  await d('boarded', { peerId: single.ride.id })
  const departed = await d('depart')
  assert.equal(departed.ride.phase, 'departed')
  assert.equal(departed.share, null)
  await c('join', joinData(car.ride.id), 409)
  await b('cancel', {}, 409)
  await d('unpair', { peerId: group.ride.id }, 409)
  await d('cancel', {}, 409)
  t.mock.timers.tick(6 * minute)
  await a('complete')
  await a('complete', { rideId: group.ride.id }, 409)
  assert.equal((await d()).peers.length, 1)
  await d('complete')
  await d('complete', { rideId: car.ride.id }, 409)
  assert.equal((await b()).ride, null)
  const db = new DatabaseSync(process.env.DB_PATH, { readOnly: true })
  try {
    const rows = db.prepare('SELECT * FROM ride_history WHERE driverRide = ?').all(car.ride.id)
    assert.equal(rows.length, 2)
    assert.equal(rows.reduce((sum, r) => sum + r.seats, 0), 3)
    assert.deepEqual(Object.keys(rows[0]).sort(), ['completedAt','driverAccount','driverRide','passengerAccount','passengerRide','seats'])
    const { trips, people, colas } = db.prepare('SELECT * FROM doc_help_doc').get()
    assert.ok(trips >= 1 && people >= 3)
    assert.equal(colas, 0)
  } finally { db.close() }
})

test('发车大厅和分享摘要不含个人信息，满座、取消、过期与已发车链接不可上车', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [d, p, stranger] = await Promise.all([login(), login(), login()])
  const { share, ride } = await d('rides', trip({
    from: { ...from, name: '私宅门牌' }, contact: 'wx_private', name: '私密姓名', note: '车牌'
  }))
  assert.match(share.key, /^[a-f0-9]{32}$/)
  const link = { key: share.key }
  await device()('board', link, 401)
  const board = await stranger('board')
  assert.equal(board.items.length, 1)
  assert.doesNotMatch(JSON.stringify(board), /私宅|私密|wx_private|车牌|@sjtu|lat"|lng"|location|key"|contact/)
  assert.equal((await p('board', link)).items[0].id, ride.id)
  await p('join', joinData(ride.id))
  assert.equal((await stranger('board', link)).items[0].reason, '已满座')
  assert.deepEqual((await stranger('board')).items, [])
  await stranger('join', joinData(ride.id), 409)
  assert.equal((await stranger()).ride, null)
  await leave(d)
  assert.equal((await stranger('board', link)).items[0].reason, '已发车')
  await d('complete')
  assert.deepEqual((await stranger('board', link)).items, [])
  const two = await d('rides', trip())
  await d('cancel')
  assert.deepEqual((await p('board', { key: two.share.key })).items, [])
  const three = await d('rides', trip())
  t.mock.timers.tick(16 * minute)
  assert.deepEqual((await p('board', { key: three.share.key })).items, [])
})

test('发车必须填写车辆并规范车牌，车辆信息仅向已上车乘客展示', async () => {
  const [d, p, other] = await Promise.all([login(), login(), login()])
  const vehicle = { plate: '沪AD67890', color: '珍珠白' }
  const privateFields = /沪AD67890|珍珠白|"vehicle"/
  for (const bad of [null, undefined, {}, { ...vehicle, plate: 'A12345' }, { ...vehicle, plate: '沪A<script>' },
    { ...vehicle, plate: '沪A1234567' }, { ...vehicle, color: ' ' }, { ...vehicle, color: '<img>' }, { ...vehicle, color: 1 }]) {
    await d('rides', trip({ vehicle: bad }), 400)
  }
  for (const [plate, expected] of [[' 沪ａ·１２３４５ ', '沪A12345'], ['苏b d12345', '苏BD12345']]) {
    const state = await d('rides', trip({ vehicle: { plate, color: ' 蓝色 ', extra: '忽略' } }))
    assert.deepEqual(state.ride.vehicle, { plate: expected, color: '蓝色' })
    assert.ok(!('vehicle' in state.user))
    await d('cancel')
  }
  const car = await d('rides', trip({ vehicle, seats: 2 }))
  for (const item of [car.share, await other('board'), await p('board', { key: car.share.key })]) {
    assert.doesNotMatch(JSON.stringify(item), privateFields)
  }
  const joined = await p('join', joinData(car.ride.id))
  assert.deepEqual(joined.peers[0].vehicle, vehicle)
  assert.doesNotMatch(JSON.stringify(await other('board')), privateFields)
  await d('unpair', { peerId: joined.ride.id })
  assert.doesNotMatch(JSON.stringify(await p()), privateFields)
  await other('join', joinData(car.ride.id))
  await leave(d)
  await other('complete')
  await d('complete')
  for (const client of [other, d]) {
    assert.doesNotMatch(JSON.stringify(await client()), privateFields)
    assert.doesNotMatch(JSON.stringify(await client('history')), privateFields)
  }
})

test('历史仅本人可读，乘客分组完成后立即可见，车主结束后按车次汇总', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [driver, a, b, other] = await Promise.all([login(), login(), login(), login()])
  const empty = { items: [], hasMore: false }
  await device()('history', {}, 401)
  assert.deepEqual(await other('history'), empty)
  const car = await driver('rides', trip({ seats: 4 }))
  await a('join', joinData(car.ride.id, { seats: 2 }))
  await b('join', joinData(car.ride.id, { seats: 1 }))
  await driver('arrive')
  await a('boarded')
  await b('boarded')
  await driver('depart')
  const first = Date.now()
  await a('complete')
  assert.deepEqual(await a('history'), { items: [{ role: 'passenger', seats: 2, completedAt: first }], hasMore: false })
  assert.deepEqual(await b('history'), empty)
  assert.deepEqual(await driver('history'), empty)
  t.mock.timers.tick(minute)
  await b('complete')
  assert.deepEqual(await driver('history'), empty)
  t.mock.timers.tick(minute)
  await driver('complete')
  assert.deepEqual(await driver('history'), { items: [{ role: 'driver', seats: 3, completedAt: first + minute }], hasMore: false })
  assert.deepEqual(await other('history', { owner: 1, account: 1 }), empty)
  await other('history', {}, 409, 'someone@sjtu.edu.cn')
  await other('join', joinData(car.ride.id), 409)
  assert.deepEqual(await other('history'), empty)
  await a('auth/logout')
  await a('history', {}, 401)
})

test('历史按时间倒序，身份切换和同一时刻的多条记录分页稳定', async () => {
  const [me, peer] = await Promise.all([login(), login()])
  await me('profile', { name: '小禾', contact: 'wx_he11' })
  await peer('profile', { name: '阿远', contact: 'wx_yuan1' })
  const db = new DatabaseSync(process.env.DB_PATH)
  const start = Date.now()
  try {
    const id = email => db.prepare('SELECT id FROM accounts WHERE email=?').get(email).id
    const a = id((await me()).user.email), b = id((await peer()).user.email)
    const add = db.prepare('INSERT INTO ride_history(passengerRide,driverRide,driverAccount,passengerAccount,seats,completedAt) VALUES (?,?,?,?,?,?)')
    for (let i = 0; i < 11; i++) add.run(10001 + 2 * i, 10000 + 2 * i, ...(i % 2 ? [b, a] : [a, b]), i % 4 + 1, start + Math.floor(i / 2))
  } finally { db.close() }
  const first = await me('history')
  assert.equal(first.hasMore, true)
  assert.equal(first.items.length, 10)
  const next = await me('history', { offset: 10 })
  assert.equal(next.hasMore, false)
  const all = [...first.items, ...next.items]
  assert.equal(all.length, 11)
  for (let i = 0; i < 11; i++) assert.deepEqual(all[10 - i], { role: i % 2 ? 'passenger' : 'driver', seats: i % 4 + 1, completedAt: start + Math.floor(i / 2) })
  for (const offset of [-1, 0.1, '1', null]) await me('history', { offset }, 400)
})
