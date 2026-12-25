import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, test } from 'node:test'

process.env.DB_PATH = ':memory:'
const { server } = await import('../server.mjs')
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
after(() => server.close())

function device() {
  let cookie = ''
  return async (route = 'state', data = {}, expected = 200) => {
    const post = route !== 'state'
    const res = await fetch(origin + '/api/' + route, {
      method: post ? 'POST' : 'GET',
      headers: { origin, cookie, 'Content-Type': 'application/json' },
      body: post ? JSON.stringify(data) : undefined
    })
    if (!cookie) {
      assert.match(res.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/)
      cookie = res.headers.get('set-cookie').split(';')[0]
    }
    const output = await res.json()
    assert.equal(res.status, expected, JSON.stringify(output))
    if (expected !== 200) assert.ok(output.error)
    return output
  }
}

const minute = 60_000
const from = { name: '北区', lat: 31.02, lng: 121.43 }
const to = { name: '校门', lat: 31.04, lng: 121.42 }
function trip(role, changes) {
  return { role, from, to, departAt: Date.now(), seats: 1, name: '同学', contact: 'wx_test', ...changes }
}

test('仅允许同源写入，校验输入，不对外提供源码、数据库或会话标识', async () => {
  for (const site of ['', 'https://elsewhere.invalid']) {
    const res = await fetch(origin + '/api/rides', { method: 'POST', headers: { origin: site } })
    assert.equal(res.status, 403)
  }
  for (const path of ['/server.mjs', '/rides.sqlite', '/..%2Fserver.mjs']) {
    assert.equal((await fetch(origin + path)).status, 404)
  }
  const d = device()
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
  const driver = device()
  const [a, b, c, stranger] = [device(), device(), device(), device()]
  await a('rides', trip('passenger', { seats: 2, from: { ...from, lat: 31.025 }, departAt: Date.now() + 15 * minute }))
  const first = await driver('rides', trip('driver', { seats: 3, contact: 'driver-only' }))
  assert.equal(first.remainingSeats, 1)
  assert.equal(first.peers.length, 1)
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
  const [driver, other, a, b] = [device(), device(), device(), device()]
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
  const driver = device()
  const rider = device()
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
  const [driver, a, b, other] = [device(), device(), device(), device()]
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
  const [driver, a, b] = [device(), device(), device()]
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
