import assert from 'node:assert/strict'
import { testTransport } from '../test-support/transport.mjs'
import { after, mock, test } from 'node:test'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hash } from 'node:crypto'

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
// 从 V1.3 的账号和会话表启动，覆盖真实的 ALTER TABLE 升级路径。
const legacyEmail = 'legacy@sjtu.edu.cn'
const oldToken = 'a'.repeat(64)
const seed = new DatabaseSync(process.env.DB_PATH)
seed.exec(`CREATE TABLE accounts(id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, contact TEXT NOT NULL);
  CREATE TABLE sessions(digest TEXT PRIMARY KEY, email TEXT NOT NULL, expiresAt INTEGER NOT NULL);`)
seed.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?)').run(73, legacyEmail, '老同学', 'legacy_1')
seed.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(hash('sha256', oldToken), legacyEmail, Date.now()+86400000)
seed.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(hash('sha256', 'b'.repeat(64)), 'unfinished@sjtu.edu.cn', Date.now()+86400000)
seed.close()
const { server } = await import('../server.mjs')
const { origin, http, close } = await testTransport(server, fetchHTTP)
after(close)

// 模拟代理传入的独立设备地址，避免不同用例共用一个小时的发信额度。
let deviceId = 0
function device(ip = '192.0.2.' + ++deviceId, cookie = '', account = '') {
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
    if (route === 'auth/verify') assert.equal(header, null)
    if (header && route !== 'auth/logout') {
      assert.match(header, /HttpOnly/)
      assert.match(header, /SameSite=Strict/)
      assert.match(header, /Max-Age=2592000/)
      account = output.user.email
      cookie = header.split(';')[0]
    }
    // 退出后保留原 Cookie，验证服务端已撤销会话。
    if (route === 'auth/logout') assert.match(header, /Max-Age=0/)
    return output
  }
}

let nextId = 0
const password = 'campus rider example'
const initial = { name: '同学', contact: 'test_01', password }
async function verify(d, email, purpose = 'setup') {
  await d('auth/code', { email, purpose })
  return d('auth/verify', { email, purpose, code: inbox.get(email) })
}
async function login(email = `user${++nextId}@sjtu.edu.cn`) {
  const d = device()
  const state = inbox.has(email) ? await d('auth/login', { email, password })
    : await d('auth/setup', { email, ...initial, ticket: (await verify(d, email)).ticket })
  assert.equal(state.user.email, email)
  return d
}

const minute = 60_000
const from = { name: '北区', lat: 31.02, lng: 121.43 }
const to = { name: '校门', lat: 31.04, lng: 121.42 }
function trip(role, changes) {
  const vehicle = role === 'driver' ? {plate:'沪A12345',color:'白色'} : undefined
  return { role, from, to, departAt: Date.now(), seats: 1, name: '同学', contact: 'wx_test', vehicle, ...changes }
}

function joinData(driverId) {
  return { driverId, seats: 1, name: '乘客', contact: 'wx_pax1' }
}

test('访客只能查看行程统计，非校内邮箱和发信失败都不能登录', async () => {
  const d = device()
  const state = await d()
  assert.equal(state.user, null)
  assert.deepEqual(state.counts, { driver: 0, passenger: 0 })
  for (const route of ['rides', 'join', 'profile', 'location', 'messages', 'cancel', 'complete', 'board', 'request', 'respond', 'arrive', 'boarded', 'depart', 'unpair']) await d(route, {}, 401)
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

test('旧账号用原邮箱补设密码，保留编号、资料、历史行程和本机进行中的行程', async () => {
  const db = new DatabaseSync(process.env.DB_PATH)
  const d = device(undefined, 'jws_session=' + oldToken, legacyEmail)
  try {
    const account = { email: legacyEmail, name: '老同学', contact: 'legacy_1', gender: null, showGenderEarly: false, vehicle: null }
    assert.deepEqual((await d()).user, { ...account, needsPassword: true })
    for (const role of ['driver', 'passenger']) await d('rides', trip(role), 403)
    await d('join', joinData(1), 403)
    const other = await login()
    const otherId = db.prepare('SELECT id FROM accounts WHERE email=?').get((await other()).user.email).id
    db.prepare('INSERT INTO ride_history VALUES (?, ?, ?, ?, ?, ?)').run(-2,-1,73,otherId,1,Date.now())
    const oldRide = db.prepare('INSERT INTO flow_rides(owner, trip, shareKey) VALUES (?, ?, ?)')
      .run(73, JSON.stringify(trip('driver',{name:account.name, contact:account.contact})), 'a'.repeat(32)).lastInsertRowid
    db.prepare('INSERT INTO flow_sources VALUES (?, ?)').run(oldRide, hash('sha256', oldToken))
    const history = await d('history')
    assert.equal(history.items.length, 1)
    await d('auth/code', {email: 'else@sjtu.edu.cn'}, 409)
    const { mode, ticket } = await verify(d, legacyEmail)
    assert.equal(mode, 'upgrade')
    await d('auth/setup', { email: legacyEmail, password }, 400)
    const result = await d('auth/setup', { email: legacyEmail, ticket, password, name: '不能覆盖', gender: 'male' })
    assert.deepEqual(result.user, { ...account, needsPassword: false })
    assert.equal(result.ride.id, oldRide)
    assert.equal(result.ride.locationOff, false)
    assert.equal(db.prepare('SELECT id FROM accounts WHERE email=?').get(legacyEmail).id, 73)
    const otherDevice = await device()('auth/login', { email: legacyEmail, password })
    assert.deepEqual(otherDevice.ride, result.ride)
    assert.deepEqual(await d('history'), history)
    await d('cancel')
  } finally { db.close() }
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
  const result2 = await d('auth/verify', latest)
  assert.equal(result2.mode, 'register')
  assert.ok(result2.ticket)
  assert.equal((await d()).user, null)
  await device()('auth/verify', latest, 400)
})

test('注册验证只签发限时凭据，设密码和资料后才可登录，重复提交不会创建第二个账号', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const email = 'register@sjtu.edu.cn'
  const d = device()
  await d('auth/setup', { email, ...initial }, 400)
  const { ticket } = await verify(d, email)
  await d('profile', initial, 401)
  await d('board', {}, 401)
  const input = { email, ticket, ...initial, gender: 'female' }
  for (const invalid of [{email:'wrong@sjtu.edu.cn'},{password:''},{password:'short'},{password:'🚗'.repeat(5)},
    {password:' '.repeat(6)},{password:'x'.repeat(129)},{contact:'bad'},{gender:'unknown'}]) {
    await d('auth/setup', {...input, ...invalid}, 400)
  }
  await d('auth/reset', input, 400)
  const state = await d('auth/setup', input)
  assert.deepEqual(state.user, {email, name:initial.name, contact:initial.contact, gender:'female', showGenderEarly:false, vehicle:null, needsPassword:false})
  assert.doesNotMatch(JSON.stringify(state), /passwordHash|campus rider example|scrypt|ticket/)
  await device()('auth/setup', input, 400)
  await d('profile', {...initial, gender:'invalid'}, 400)
  assert.equal((await d('profile', {...initial, gender:null})).user.gender, null)
  await d('auth/logout')
  const signedIn = await d('auth/login', { email:email.toUpperCase(), password })
  assert.equal(signedIn.user.email,email)
  const db = new DatabaseSync(process.env.DB_PATH)
  try {
    const saved = db.prepare('SELECT passwordHash FROM accounts WHERE email=?').get(email).passwordHash
    assert.match(saved, /^scrypt/)
    assert.ok(!saved.includes(password))
  } finally { db.close() }
  t.mock.timers.tick(minute)
  const second = device()
  await second('auth/code', {email})
  await second('auth/verify', {email, code:inbox.get(email)}, 409)
  assert.equal((await second()).user,null)
  const expired = 'expired@sjtu.edu.cn'
  const stale = await verify(second, expired)
  t.mock.timers.tick(10 * minute)
  await second('auth/setup', {email:expired,...initial,ticket:stale.ticket}, 400)
})

test('旧版未完成注册的会话不能建档或在注册后复活，同一凭据并发提交只生效一次', async () => {
  const email = 'unfinished@sjtu.edu.cn'
  const stale = device(undefined,'jws_session='+'b'.repeat(64),email)
  assert.equal((await stale()).user,null)
  await stale('profile', initial, 401)
  const {ticket} = await verify(device(),email)
  const outputs = await Promise.all(['甲','乙'].map(name =>
    device()('auth/setup',{...initial,name,email,ticket},[200,400])))
  assert.equal(outputs.filter(result=>result.user).length,1)
  assert.equal((await stale()).user,null)
  const signed = await device()('auth/login',{email,password})
  assert.equal(signed.user.name, outputs.find(result=>result.user).user.name)
})

test('数据库重复启动不清除账号、盐值或当前会话，验证码和设密凭据不跨进程', async () => {
  const email = 'restart@sjtu.edu.cn'
  const d = await login(email)
  await d('profile',{...initial,gender:'female'})
  const fresh = 'notfinished@sjtu.edu.cn'
  const {ticket} = await verify(device(),fresh)
  const second = await import('../server.mjs?restart')
  const reopened = await testTransport(second.server,fetchHTTP)
  try {
    const post = async (path,data) => reopened.http(reopened.origin+'/api/auth/'+path,{
      method:'POST',headers:{origin:reopened.origin,'Content-Type':'application/json'},body:JSON.stringify(data)
    })
    assert.equal((await post('setup',{...initial,email:fresh,ticket})).status,400)
    const result = await post('login',{email,password})
    assert.equal(result.status,200)
    assert.deepEqual((await result.json()).user,(await d()).user)
    const db = new DatabaseSync(process.env.DB_PATH)
    try {
      const hashes = db.prepare('SELECT passwordHash FROM accounts WHERE passwordHash IS NOT NULL').all()
      assert.equal(new Set(hashes.map(row=>row.passwordHash)).size,hashes.length)
    } finally { db.close() }
  } finally { reopened.close() }
})

test('密码错误统一提示，跨设备限次，到期恢复，密码登录不依赖发信', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const email = 'attempts@sjtu.edu.cn'
  await login(email)
  const missing = await device()('auth/login', { email:'nobody@sjtu.edu.cn', password }, 401)
  for (let i=0;i<5;i++) {
    const failure = await device()('auth/login', {email,password:'wrong password!'}, 401)
    assert.deepEqual(failure, missing)
  }
  await device()('auth/login', {email,password}, 429)
  t.mock.timers.tick(15 * minute)
  delete process.env.RESEND_API_KEY
  try {
    assert.equal((await device()('auth/login', {email,password})).user.email,email)
  } finally { process.env.RESEND_API_KEY = 'test-key' }
})

test('改密需要当前密码并撤销其他会话，找回密码区分验证码用途并撤销全部会话', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const email = 'recover@sjtu.edu.cn'
  const d = await login(email), other = await login(email)
  const ride = await d('rides', trip('driver'))
  const next = 'pass06'
  const change = {currentPassword:password, password:next}
  await d('auth/change', {...change,currentPassword:'invalid'},401)
  await d('auth/change', change,409,'different@sjtu.edu.cn')
  t.mock.timers.tick(minute)
  const reset = device()
  const oldTicket = await verify(reset,email,'reset')
  await d('auth/change', change)
  assert.equal((await other()).user,null)
  assert.equal((await d()).ride.locationOff,false)
  await reset('auth/reset', {email,password,ticket:oldTicket.ticket},400)
  await reset('auth/login', {email,password},401)
  const laptop = device()
  await laptop('auth/login', {email,password:next})
  t.mock.timers.tick(minute)
  await reset('auth/code', {email,purpose:'reset'})
  const code = inbox.get(email)
  await reset('auth/verify',{email,code,purpose:'setup'},400)
  const {mode,ticket} = await reset('auth/verify',{email,code,purpose:'reset'})
  assert.equal(mode,'reset')
  await reset('auth/setup',{email,ticket,...initial},400)
  await reset('auth/reset',{email,ticket,password})
  await reset('auth/reset',{email,ticket,password:next},400)
  for (const client of [d, laptop, reset]) assert.equal((await client()).user,null)
  await reset('auth/login',{email,password:next},401)
  const recovered = await reset('auth/login',{email,password})
  assert.equal(recovered.ride.id,ride.ride.id)
  assert.equal(recovered.ride.locationOff,true)
  await reset('cancel')
})

test('未授权提前展示时，性别仅在该组确认实际上车后双向可见，不进入大厅、分享、行程存档或其他组', async () => {
  const [driver, a, b] = await Promise.all([login(),login(),login()])
  await driver('profile',{...initial,gender:'male'})
  await a('profile',{...initial,gender:'female'})
  const car = await driver('rides',trip('driver',{seats:3}))
  const first = await a('join',joinData(car.ride.id))
  await b('join',joinData(car.ride.id))
  const privateOnly = item => assert.doesNotMatch(JSON.stringify(item), /gender|male|female|passwordHash/)
  privateOnly(await b('board'))
  privateOnly(await b('board',{key:car.share.key}))
  privateOnly(car.share)
  privateOnly(first.peers)
  privateOnly((await driver('arrive')).peers)
  await driver('boarded',{peerId:first.ride.id})
  const peers = (await driver()).peers
  assert.equal(peers[0].gender,'female')
  privateOnly(peers[1])
  assert.equal((await a()).peers[0].gender,'male')
  privateOnly((await b()).peers)
  await b('boarded')
  privateOnly((await driver()).peers[1])
  assert.equal((await b()).peers.length,1)
  assert.equal((await b()).peers[0].gender,'male')
  await driver('depart')
  await a('complete')
  privateOnly((await driver()).peers)
  privateOnly(await a('history'))
  await driver('complete')
  privateOnly(await driver('history'))
  assert.equal((await a()).user.gender,'female')
})

test('未授权提前展示时，推荐、申请和接受都不展示性别，解除后换车需重新确认上车', async () => {
  const [driver, other, passenger] = await Promise.all([login(), login(), login()])
  await driver('profile', { name: '车主', contact: 'wx_driver', gender: 'male' })
  await passenger('profile', { name: '乘客', contact: 'wx_rider', gender: 'female' })
  const { ride } = await passenger('rides', trip('passenger'))
  const car = await driver('rides', trip('driver'))
  const hidden = items => assert.doesNotMatch(JSON.stringify(items), /gender|passwordHash|@sjtu\.edu\.cn/)
  assert.equal(car.suggestions[0].id, ride.id)
  hidden(car.suggestions)
  hidden((await passenger()).suggestions)
  const invitation = await driver('request', { peerId: ride.id })
  hidden(invitation.requests)
  const incoming = (await passenger()).requests
  hidden(incoming)
  const accepted = await passenger('respond', { requestId: incoming[0].id, decision: 'accept' })
  assert.equal(accepted.peers[0].id, car.ride.id)
  hidden(accepted.peers)
  hidden((await driver()).peers)
  await driver('arrive')
  assert.equal((await passenger('boarded')).peers[0].gender, 'male')
  assert.equal((await driver()).peers[0].gender, 'female')
  await driver('unpair', { peerId: ride.id })
  assert.deepEqual((await passenger()).peers, [])
  const next = await other('rides', trip('driver'))
  const rematched = await confirm(other, passenger)
  assert.equal(rematched.peers[0].phase, 'open')
  hidden(rematched.peers)
  await other('arrive')
  assert.equal((await other('boarded', { peerId: ride.id })).peers[0].gender, 'female')
  assert.equal((await passenger()).peers[0].id, next.ride.id)
  hidden((await passenger()).peers)
  await passenger('cancel')
  await driver('cancel')
  await other('cancel')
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
  assert.deepEqual((await other()).user, { email, ...profile, gender: null, showGenderEarly: false, vehicle: null, needsPassword: false })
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

async function confirm(driver, passenger) {
  const id = (await driver()).ride.id
  const pending = await passenger('request', { peerId: id })
  const requestId = pending.requests.find(r => r.peer.id === id).id
  return driver('respond', { requestId, decision: 'accept' })
}

async function leave(driver) {
  const waiting = await driver('arrive')
  for (const p of waiting.peers) await driver('boarded', { peerId: p.id })
  return driver('depart')
}

test('按方向、时间、两端距离和整组人数推荐，确认后共享，取消后重新申请', async () => {
  const [driver, a, b, c, stranger] = await Promise.all([login(), login(), login(), login(), login()])
  await a('rides', trip('passenger', { seats: 2, from: { ...from, lat: 31.022 }, departAt: Date.now() + 15 * minute }))
  await driver('rides', trip('driver', { seats: 3, contact: 'driver-only' }))
  const first = await confirm(driver, a)
  assert.equal(first.remainingSeats, 1)
  assert.equal(first.peers.length, 1)
  assert.doesNotMatch(JSON.stringify(first.peers), /@sjtu\.edu\.cn|owner|session|shareKey/i)
  assert.equal((await a()).peers[0].contact, 'driver-only')
  const second = await b('rides', trip('passenger'))
  await confirm(driver, b)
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
  assert.equal((await c()).peers.length, 0)
  await confirm(driver, c)
  await a('complete', {}, 409)
  await a('cancel')
  for (const changes of [
    { from: to, to: from }, { to: { ...to, lat: 31.05 } }, { from: { ...from, lat: 31.01 } },
    { departAt: Date.now() + 16 * minute }, { seats: 3 }
  ]) {
    assert.deepEqual((await stranger('rides', trip('passenger', changes))).suggestions, [])
    await stranger('request', { peerId: first.ride.id }, 409)
    await stranger('cancel')
  }
  await leave(driver)
  await driver('complete')
  assert.equal((await c()).ride, null)
  assert.ok(!(await driver('rides', trip('driver'))).ride.locationOff)
  await driver('cancel')
})

test('并发确认不会超售，取消司机后清除定位，重新确认和到期清理', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [driver, other, a, b] = await Promise.all([login(), login(), login(), login()])
  const car = await driver('rides', trip('driver'))
  const states = await Promise.all([a, b].map(d => d('rides', trip('passenger', {targetId: car.ride.id}))))
  const ids = states.map(s => s.requests[0].id)
  const responses = await Promise.all(ids.map(requestId => driver('respond', { requestId, decision: 'accept' }, [200, 409])))
  assert.equal(responses.filter(r => !r.error).length, 1)
  assert.equal(responses.filter(r => r.error).length, 1)
  assert.equal((await driver()).remainingSeats, 0)
  const matched = (await a()).peers.length ? a : b
  const shared = { ...from, driverId: car.ride.id }
  await matched('location', shared)
  t.mock.timers.tick(6 * minute)
  assert.equal((await driver()).peers[0].location, null)
  await matched('location', shared)
  await other('rides', trip('driver', { seats: 2 }))
  await driver('cancel')
  assert.equal((await other()).peers.length, 0)
  assert.equal((await matched()).ride.location, null)
  await confirm(other, a)
  await confirm(other, b)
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
  assert.deepEqual(reverse.suggestions, [])
  await rider('cancel')
  const same = await rider('rides', trip('passenger', { to: near }))
  assert.equal(same.suggestions.length, 1)
  await confirm(driver, rider)
  await leave(driver)
  await driver('complete')
})

test('车主与每组乘客双向私聊，其他乘客和未匹配用户不能读写', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [driver, a, b, other] = await Promise.all([login(), login(), login(), login()])
  const driverId = (await driver('rides', trip('driver', { seats: 2 }))).ride.id
  const aId = (await a('rides', trip('passenger'))).ride.id
  const bId = (await b('rides', trip('passenger'))).ride.id
  await confirm(driver, a)
  await confirm(driver, b)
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
  await confirm(other, a)
  assert.deepEqual((await other()).peers[0].messages, [])
  await a('messages', reply, 409)
  await driver('rides', trip('driver'))
  await driver('messages', toA, 409)
  await confirm(driver, b)
  await leave(other)
  await other('complete')
  await leave(driver)
  await driver('complete')
})

test('每组对话只保留最近 50 条，取消后重新配对不继承旧消息', async () => {
  const [driver, a, b] = await Promise.all([login(), login(), login()])
  const rideId = (await driver('rides', trip('driver', { seats: 2 }))).ride.id
  const peerId = (await a('rides', trip('passenger'))).ride.id
  const bId = (await b('rides', trip('passenger'))).ride.id
  await confirm(driver, a)
  await confirm(driver, b)
  await b('messages', { rideId: bId, peerId: rideId, text: '好'.repeat(300) })
  for (let i = 0; i <= 50; i++) await driver('messages', { rideId, peerId, text: String(i) })
  const messages = (await a()).peers[0].messages
  assert.deepEqual(messages.map(m => m.text), Array.from({ length: 50 }, (_, i) => String(i + 1)))
  assert.equal((await b()).peers[0].messages.length, 1)
  await a('cancel')
  await a('rides', trip('passenger'))
  await confirm(driver, a)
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
  await confirm(driver, phone)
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
  await confirm(driver, phone)
  const rematched = await phone()
  assert.equal(rematched.ride.locationOff, true)
  assert.deepEqual(rematched.peers[0].messages, [])
  await phone('messages', note, 409)
  const newDriver = rematched.peers[0].id
  await phone('location', { ...point, driverId: newDriver }, 409)
  await phone('messages', { ...note, peerId: newDriver })
  assert.equal((await driver()).peers[0].messages.length, 1)
  await leave(driver)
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
  await confirm(phone, passenger)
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
  await tablet('rides', trip('driver'))
  await passenger('rides', trip('passenger'))
  await confirm(tablet, passenger)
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
  await driver('rides', trip('driver'))
  await passenger('rides', trip('passenger'))
  await confirm(driver, passenger)
  await driver('location', from)
  assert.equal((await passenger()).peers[0].location.lat, from.lat)
  t.mock.timers.tick(minute)
  assert.equal((await driver()).user, null)
  assert.equal((await passenger()).peers[0].location, null)
  await passenger('cancel')
  t.mock.timers.tick(16 * minute)
  assert.equal((await passenger()).counts.driver, 0)
})

test('申请不占座，不能自己批准，未同意前没有通信或定位权限', async () => {
  const [d, p, stranger] = await Promise.all([login(), login(), login()])
  const car = await d('rides', trip('driver', { seats: 2, contact: 'wx_driver', note: '私密车牌' }))
  const group = await p('rides', trip('passenger', { seats: 2 }))
  assert.deepEqual(group.peers, [])
  assert.equal(group.canShareLocation, false)
  assert.equal(group.suggestions[0].id, car.ride.id)
  assert.doesNotMatch(JSON.stringify(group), /wx_driver|私密车牌/)
  const pending = await p('request', { peerId: car.ride.id })
  const id = pending.requests[0].id
  assert.equal((await d()).remainingSeats, 2)
  await p('request', { peerId: car.ride.id }, 409)
  await p('respond', { requestId: id, decision: 'accept' }, 409)
  await stranger('respond', { requestId: id, decision: 'accept' }, 409)
  await p('messages', { peerId: car.ride.id, text: '你好' }, 409)
  await p('location', { ...from, driverId: car.ride.id }, 409)
  const accepted = await d('respond', { requestId: id, decision: 'accept' })
  assert.equal(accepted.remainingSeats, 0)
  assert.equal((await p()).peers[0].contact, 'wx_driver')
  await d('respond', { requestId: id, decision: 'accept' }, 409)
  await p('cancel')
  assert.equal((await d()).remainingSeats, 2)
  await d('cancel')
})

test('车主邀请、撤回、超时、婉拒及重复申请', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [d, p] = await Promise.all([login(), login()])
  const tomorrow = { departAt: Date.now() + 86400000 }
  const { ride } = await p('rides', trip('passenger', tomorrow))
  await d('rides', trip('driver', tomorrow))
  const invite = async () => (await d('request', { peerId: ride.id })).requests[0].id
  const first = await invite()
  await p('respond', { requestId: first, decision: 'withdraw' }, 409)
  await d('respond', { requestId: first, decision: 'withdraw' })
  const second = await invite()
  t.mock.timers.tick(10 * minute)
  await p('respond', { requestId: second, decision: 'accept' }, 409)
  assert.equal((await p()).requests.length, 0)
  const third = await invite()
  await p('respond', { requestId: third, decision: 'decline' })
  assert.deepEqual((await d()).suggestions, [])
  await d('request', { peerId: ride.id }, 409)
  await p('cancel')
  await d('cancel')
})

test('提前六小时确认预约即可双向共享位置，出发前十分钟才可报到，解除后清除位置', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [d, p] = await Promise.all([login(), login()])
  const later = { departAt: Date.now() + 360 * minute }
  const driver = await d('rides', trip('driver', later))
  const group = await p('rides', trip('passenger', later))
  const r = await d('request', { peerId: group.ride.id })
  assert.equal(r.canShareLocation, false)
  await d('location', from, 409)
  const yes = await p('respond', { requestId: r.requests[0].id, decision: 'accept' })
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
  await d('unpair', { peerId: group.ride.id })
  for (const x of [d, p]) {
    const s = await x()
    assert.deepEqual(s.peers, [])
    assert.equal(s.canShareLocation, false)
    assert.equal(s.ride.location, null)
    assert.equal(s.ride.phase, 'open')
  }
  await p('cancel')
  await d('cancel')
})

test('逐组确认上车，出发后禁止补位，乘客分批完成只统计一次且不保存行程隐私', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [d, a, b, c] = await Promise.all([login(), login(), login(), login()])
  const car = await d('rides', trip('driver', { seats: 4 }))
  const group = await a('rides', trip('passenger', { seats: 2 }))
  const single = await b('rides', trip('passenger'))
  await confirm(d, a)
  await confirm(d, b)
  await c('rides', trip('passenger', { targetId: car.ride.id }))
  await d('depart', {}, 409)
  await a('boarded', {}, 409)
  await d('arrive')
  await a('boarded')
  await d('depart', {}, 409)
  await d('boarded', { peerId: single.ride.id })
  const departed = await d('depart')
  assert.equal(departed.ride.phase, 'departed')
  assert.equal(departed.share, null)
  assert.equal((await c()).requests.length, 0)
  await b('cancel', {}, 409)
  await d('unpair', { peerId: group.ride.id }, 409)
  await d('cancel', {}, 409)
  t.mock.timers.tick(6 * minute)
  await a('complete')
  await a('complete', { rideId: group.ride.id }, 409)
  await c('request', { peerId: car.ride.id }, 409)
  assert.deepEqual((await c()).suggestions, [])
  assert.equal((await d()).peers.length, 1)
  await d('complete')
  await d('complete', { rideId: car.ride.id }, 409)
  assert.equal((await b()).ride, null)
  const db = new DatabaseSync(process.env.DB_PATH, {readOnly:true})
  try {
    const rows = db.prepare('SELECT * FROM ride_history WHERE driverRide = ?').all(car.ride.id)
    assert.equal(rows.length, 2)
    assert.equal(rows.reduce((sum, r) => sum + r.seats, 0), 3)
    assert.deepEqual(Object.keys(rows[0]).sort(), ['completedAt','driverAccount','driverRide','passengerAccount','passengerRide','seats'])
    const { trips, people, colas } = db.prepare('SELECT * FROM doc_help_doc').get()
    assert.ok(trips >= 1 && people >= 3)
    assert.equal(colas, 0)
  } finally { db.close() }
  await c('cancel')
})

test('广场和分享摘要不含个人信息，满座、取消、过期与已出发链接不可申请', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [d, p, stranger] = await Promise.all([login(), login(), login()])
  const { share, ride } = await d('rides', trip('driver', {
    from: { ...from, name: '私宅门牌' }, contact: 'wx_private', name: '私密姓名', note: '车牌'
  }))
  assert.match(share.key, /^[a-f0-9]{32}$/)
  const link = { key: share.key }
  await device()('board', link, 401)
  const board = await stranger('board')
  assert.equal(board.items.length, 1)
  assert.doesNotMatch(JSON.stringify(board), /私宅|私密|wx_private|车牌|@sjtu|lat"|lng"|location|key"|contact/)
  assert.equal((await p('board', link)).items[0].id, ride.id)
  const req = await p('rides', trip('passenger', {targetId:ride.id}))
  await d('respond', { requestId: req.requests[0].id, decision:'accept' })
  assert.equal((await stranger('board', link)).items[0].reason, '已满座')
  assert.deepEqual((await stranger('board')).items, [])
  await stranger('rides', trip('passenger', {targetId:ride.id}), 409)
  assert.equal((await stranger()).ride, null)
  await leave(d)
  assert.equal((await stranger('board', link)).items[0].reason, '已出发')
  await d('complete')
  assert.deepEqual((await stranger('board', link)).items, [])
  const two = await d('rides', trip('driver'))
  await d('cancel')
  assert.deepEqual((await p('board', {key:two.share.key})).items, [])
  const three = await d('rides', trip('driver'))
  t.mock.timers.tick(16 * minute)
  assert.deepEqual((await p('board', {key:three.share.key})).items, [])
})

test('优先推荐两端 150 米内的同向行程，800 米外需另选，空座不足不拆组', async () => {
  const [near, far, beyond, p] = await Promise.all([login(), login(), login(), login()])
  const fromGate = lat => trip('driver', {seats:2,from:{...from,lat}})
  const f = await far('rides', fromGate(31.026))
  const n = await near('rides', {...fromGate(31.021),departAt:Date.now()+14*minute})
  const x = await beyond('rides', fromGate(31.028))
  const rider = await p('rides', trip('passenger', {seats:2}))
  assert.deepEqual(rider.suggestions.map(item=>[item.id,item.near]), [[n.ride.id,true],[f.ride.id,false]])
  await p('request', {peerId:x.ride.id}, 409)
  await beyond('cancel')
  const small = await beyond('rides',trip('driver'))
  await p('request',{peerId:small.ride.id},409)
  await Promise.all([near,far,beyond,p].map(user=>user('cancel')))
})

test('起终点各自最多偏差 800 米，顺路推荐、申请和确认使用同一限制', async () => {
  const [driver, passenger] = await Promise.all([login(), login()])
  const { ride, share } = await driver('rides', trip('driver'))
  const north = (point, meters) => ({ ...point, lat: point.lat + meters * 180 / (6371000 * Math.PI) })
  for (const outside of [{ from: north(from, 801) }, { to: north(to, 801) }]) {
    const posted = await passenger('rides', trip('passenger', outside))
    assert.deepEqual(posted.suggestions, [])
    const listing = (await passenger('board')).items.find(r => r.id === ride.id)
    assert.equal(listing.reason, '已有行程')
    assert.match((await passenger('request', { peerId: ride.id }, 409)).error, /800 米/)
    await passenger('cancel')
  }
  const atLimit = { from: north(from, 800), to: north(to, 800) }
  const posted = await passenger('rides', trip('passenger', atLimit))
  assert.equal(posted.suggestions[0]?.id, ride.id)
  assert.equal(posted.suggestions[0].near, false)
  assert.equal((await passenger('board', { key: share.key })).items[0].reason, '已有行程')
  assert.equal((await confirm(driver, passenger)).remainingSeats, 0)
  await passenger('cancel')
  await driver('cancel')
})

test('发车大厅仅展示车主发车，支持无行程乘客直接上车且并发不超售', async () => {
  const [driver, a, b, waiting] = await Promise.all([login(), login(), login(), login()])
  const car = await driver('rides', trip('driver', { seats: 2, vehicle: { plate: '沪AD88888', color: '黑色' } }))
  await waiting('rides', trip('passenger'))
  const boardList = await a('board')
  assert.deepEqual(boardList.items.map(item => item.id), [car.ride.id])
  assert.equal(boardList.items[0].role, 'driver')
  assert.equal(boardList.items[0].reason, '')
  assert.equal((await waiting('board')).items[0].reason, '已有行程')
  await waiting('join', { driverId: car.ride.id, seats: 1, name: '同学', contact: 'wx_wait1' }, 409)
  const joined = await a('join', { driverId: car.ride.id, seats: 1, note: '南门等', name: '甲同学', contact: 'wx_pax_a' })
  assert.equal(joined.ride.role, 'passenger')
  assert.deepEqual(joined.ride.from, car.ride.from)
  assert.deepEqual(joined.ride.to, car.ride.to)
  assert.equal(joined.ride.departAt, car.ride.departAt)
  assert.equal(joined.peers[0].vehicle.plate, '沪AD88888')
  assert.equal((await driver()).remainingSeats, 1)
  const race = await Promise.all([
    b('join', { driverId: car.ride.id, seats: 1, name: '乙同学', contact: 'wx_pax_b' }, [200, 409]),
    b('join', { driverId: car.ride.id, seats: 1, name: '乙同学', contact: 'wx_pax_b' }, [200, 409])
  ])
  assert.equal(race.filter(r => !r.error).length, 1)
  assert.equal((await driver()).remainingSeats, 0)
  await a('cancel')
  await b('cancel')
  await waiting('cancel')
  await driver('cancel')
})

test('一名乘客同时申请两辆车，首个确认生效，车主取消后不能继承早先申请', async () => {
  const [d, other, p] = await Promise.all([login(),login(),login()])
  const car = await d('rides',trip('driver'))
  const car2 = await other('rides',trip('driver'))
  await p('rides',trip('passenger'))
  const first = (await p('request',{peerId:car.ride.id})).requests[0]
  const second = (await p('request',{peerId:car2.ride.id})).requests[1]
  await other('respond',{requestId:second.id,decision:'accept'})
  assert.deepEqual((await d()).requests,[])
  await d('respond',{requestId:first.id,decision:'accept'},409)
  await other('cancel')
  await d('respond',{requestId:first.id,decision:'accept'},409)
  assert.deepEqual((await p()).peers,[])
  await d('cancel')
  await p('cancel')
})

test('发布车主行程必须填写车辆，规范普通与新能源号牌及可选型号，乘客无法冒充车主填车牌', async () => {
  const d = await login()
  const vehicle = { plate:'沪A12345', color:'蓝色' }
  for (const bad of [null, undefined, {}, {...vehicle,plate:'A12345'}, {...vehicle,plate:'沪A<script>'},
    {...vehicle,plate:'沪A1234567'}, {...vehicle,color:' '}, {...vehicle,color:'<img>'}, {...vehicle,color:1},
    {...vehicle,model:'<script>'}, {...vehicle,model:'型'.repeat(31)}, {...vehicle,model:123}]) {
    await d('rides', trip('driver',{ vehicle:bad }), 400)
  }
  for (const [plate, expected] of [[' 沪ａ·１２３４５ ', '沪A12345'], ['苏b d12345','苏BD12345']]) {
    const state = await d('rides', trip('driver',{ vehicle:{plate,color:' 蓝色 ',extra:'忽略'} }))
    assert.deepEqual(state.ride.vehicle, {plate:expected, color:'蓝色'})
    assert.equal(state.user.vehicle, null)
    await d('cancel')
  }
  const withModel = await d('rides', trip('driver',{ vehicle:{...vehicle, model:' 特斯拉 Model Y '}, saveVehicle:true }))
  assert.deepEqual(withModel.ride.vehicle, {...vehicle, model:'特斯拉 Model Y'})
  assert.deepEqual(withModel.user.vehicle, {...vehicle, model:'特斯拉 Model Y'})
  await d('cancel')
  const passenger = await d('rides', trip('passenger',{ vehicle:{plate:'沪B54321',color:'红色',model:'汉'}, saveVehicle:true }))
  assert.ok(!('vehicle' in passenger.ride))
  assert.deepEqual(passenger.user.vehicle, {...vehicle, model:'特斯拉 Model Y'})
  await d('cancel')
})

test('个人中心可保存、更新和删除常用车辆，发车自动带出且不影响已发布行程及隐私边界', async () => {
  const [d, p, other] = await Promise.all([login(), login(), login()])
  await device()('vehicle', { vehicle: { plate:'沪A12345', color:'白色' } }, 401)
  for (const bad of [{}, { vehicle: { plate:'bad', color:'白色' } }, { vehicle: { plate:'沪A12345', color:'白色', model:'<img>' } }]) {
    await d('vehicle', bad, 400)
  }
  const saved = { plate:'沪AD67890', color:'珍珠白', model:'比亚迪汉 EV' }
  const afterSave = await d('vehicle', { vehicle: { plate:' 沪ａｄ·６７８９０ ', color:' 珍珠白 ', model:' 比亚迪汉 EV ' } })
  assert.deepEqual(afterSave.user.vehicle, saved)
  // 未提供 vehicle 字段时自动使用个人中心保存的常用车辆。
  const car = await d('rides', trip('driver', { vehicle: undefined, seats: 2 }))
  assert.deepEqual(car.ride.vehicle, saved)
  const privateFields = /沪AD67890|珍珠白|比亚迪汉 EV|"vehicle"/
  assert.doesNotMatch(JSON.stringify(await other('board')), privateFields)
  assert.doesNotMatch(JSON.stringify(car.share), privateFields)
  const joined = await p('join', joinData(car.ride.id))
  assert.deepEqual(joined.peers[0].vehicle, saved)
  // 进行中修改或删除常用车辆，不会改变已发布行程里的车辆快照。
  const updated = { plate:'沪B11111', color:'黑色', model:'小米 SU7' }
  assert.deepEqual((await d('vehicle', { vehicle: updated })).user.vehicle, updated)
  assert.deepEqual((await d()).ride.vehicle, saved)
  assert.deepEqual((await p()).peers[0].vehicle, saved)
  assert.equal((await d('vehicle', { vehicle: null })).user.vehicle, null)
  assert.deepEqual((await d()).ride.vehicle, saved)
  await p('cancel')
  await d('cancel')
  // 删除常用车辆后，再次发车必须填写车辆信息。
  await d('rides', trip('driver', { vehicle: undefined }), 400)
  // 临时覆盖车牌但不勾选更新常用车辆。
  await d('vehicle', { vehicle: updated })
  const temp = { plate:'沪C22222', color:'银色' }
  const tempRide = await d('rides', trip('driver', { vehicle: temp }))
  assert.deepEqual(tempRide.ride.vehicle, temp)
  assert.deepEqual(tempRide.user.vehicle, updated)
  await d('cancel')
})

test('车辆只给车主和已确认乘客，申请、广场、分享、解除和历史均不返回', async () => {
  const [d,p,other] = await Promise.all([login(),login(),login()])
  const vehicle = {plate:'沪AD67890',color:'珍珠白',model:'Model Y'}
  const privateFields = /沪AD67890|珍珠白|Model Y/
  const noVehicleKey = /"vehicle"/
  const car = await d('rides',trip('driver',{vehicle,seats:2}))
  const posted = await p('rides',trip('passenger'))
  const waiting = await p('request',{peerId:car.ride.id})
  for (const item of [car.share,posted.ride,posted.peers,posted.suggestions,waiting.requests,
    await other('board'),await p('board',{key:car.share.key})]) {
    assert.doesNotMatch(JSON.stringify(item),privateFields)
    assert.doesNotMatch(JSON.stringify(item),noVehicleKey)
  }
  await d('respond',{requestId:waiting.requests[0].id,decision:'accept'})
  assert.deepEqual((await p()).peers[0].vehicle,vehicle)
  assert.doesNotMatch(JSON.stringify(await other('board')),privateFields)
  assert.doesNotMatch(JSON.stringify(await other('board')),noVehicleKey)
  await d('unpair',{peerId:posted.ride.id})
  const unpaired = await p()
  assert.doesNotMatch(JSON.stringify(unpaired),privateFields)
  assert.doesNotMatch(JSON.stringify(unpaired.peers),noVehicleKey)
  await p('cancel')
  await other('rides',trip('passenger'))
  await confirm(d,other)
  await leave(d)
  await other('complete')
  await d('complete')
  for (const client of [other,d]) {
    const state = await client()
    assert.doesNotMatch(JSON.stringify(state),privateFields)
    assert.doesNotMatch(JSON.stringify(state.peers),noVehicleKey)
    const past = await client('history')
    assert.doesNotMatch(JSON.stringify(past),privateFields)
    assert.doesNotMatch(JSON.stringify(past),noVehicleKey)
  }
})

test('历史仅本人可读，乘客分组完成后立即可见，车主结束后按车次汇总', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const [driver, a, b, other] = await Promise.all([login(), login(), login(), login()])
  const empty = { items: [], hasMore: false }
  await device()('history', {}, 401)
  assert.deepEqual(await other('history'), empty)
  await driver('rides', trip('driver', { seats: 4 }))
  await a('rides', trip('passenger', { seats: 2 }))
  await b('rides', trip('passenger'))
  await confirm(driver, a)
  await confirm(driver, b)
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
  await other('rides', trip('passenger'))
  await other('cancel')
  assert.deepEqual(await other('history'), empty)
  await a('auth/logout')
  await a('history', {}, 401)
})

test('历史按时间倒序，身份切换和同一时刻的多条记录分页稳定', async () => {
  const [me,peer] = await Promise.all([login(), login()])
  await me('profile',{name:'小禾',contact:'wx_he11'})
  await peer('profile',{name:'阿远',contact:'wx_yuan1'})
  const db = new DatabaseSync(process.env.DB_PATH)
  const start = Date.now()
  try {
    const id = email => db.prepare('SELECT id FROM accounts WHERE email=?').get(email).id
    const a = id((await me()).user.email), b = id((await peer()).user.email)
    const add = db.prepare('INSERT INTO ride_history(passengerRide,driverRide,driverAccount,passengerAccount,seats,completedAt) VALUES (?,?,?,?,?,?)')
    for(let i=0;i<11;i++)add.run(10001+2*i,10000+2*i,...(i%2?[b,a]:[a,b]),i%4+1,start+Math.floor(i/2))
  } finally { db.close() }
  const first = await me('history')
  assert.equal(first.hasMore,true)
  assert.equal(first.items.length,10)
  const next = await me('history',{offset:10})
  assert.equal(next.hasMore,false)
  const all = [...first.items,...next.items]
  assert.equal(all.length,11)
  for(let i=0;i<11;i++)assert.deepEqual(all[10-i], {role:i%2?'passenger':'driver',seats:i%4+1,completedAt:start+Math.floor(i/2)})
  for(const offset of [-1,0.1,'1',null])await me('history',{offset},400)
})

test('性别提前展示需独立同意，老资料保留旧范围，撤回后不再公开', async () => {
  const driver = await login(), viewer = await login()
  const info = { name: '车主', contact: 'wx_driver', gender: 'female' }
  const legacy = await driver('profile', info)
  assert.equal(legacy.user.showGenderEarly, false)
  await driver('rides', trip('driver', {showGenderEarly:true, gender:'male'}))
  assert.equal((await viewer('board')).items[0].listedGender, undefined)
  await driver('cancel')
  await driver('profile', {...info,showGenderEarly:'true'},400)
  await driver('profile', {...info,gender:null,showGenderEarly:true},400)
  await driver('profile',{...info,showGenderEarly:true})
  assert.equal((await driver()).user.showGenderEarly,true)
  const car = await driver('rides',trip('driver'))
  assert.equal((await viewer('board')).items[0].listedGender,'female')
  assert.doesNotMatch(JSON.stringify(car.share),/gender|female|preference/i)
  await driver('profile', {...info,showGenderEarly:false},409)
  await driver('cancel')
  await driver('profile',{...info,showGenderEarly:false})
  await driver('rides',trip('driver'))
  assert.equal((await viewer('board')).items[0].listedGender,undefined)
  await driver('cancel')
  await driver('profile',{...info,showGenderEarly:true})
  assert.equal((await driver('profile',{...info,gender:null})).user.showGenderEarly,false)
})

test('注册选择提前展示后，推荐、邀请、申请与已确认同行展示性别，分享和历史仍脱敏', async () => {
  const driver = await login(), passenger = device(), email = 'showpreference@sjtu.edu.cn'
  const ticket = (await verify(passenger,email)).ticket
  const result = await passenger('auth/setup',{...initial,email,ticket,gender:'female',showGenderEarly:true})
  assert.equal(result.user.showGenderEarly,true)
  await driver('profile',{...initial,gender:'female',showGenderEarly:true})
  const c = await driver('rides',trip('driver',{preference:'female',fare:8.5}))
  assert.equal(c.share.fare,8.5)
  const p = await passenger('rides',trip('passenger',{preference:'female'}))
  const visible = item => {
    assert.equal(item.listedGender,'female')
    assert.equal(item.preference,'female')
    assert.equal(item.fare,item.role==='driver'?8.5:undefined)
    assert.doesNotMatch(JSON.stringify(item),/wx_test|@sjtu|沪A12345|contact|location|passwordHash/)
  }
  visible(p.suggestions[0])
  visible((await driver()).suggestions[0])
  const invite = await driver('request',{peerId:p.ride.id})
  visible(invite.requests[0].peer)
  visible((await passenger()).requests[0].peer)
  await driver('respond',{requestId:invite.requests[0].id,decision:'withdraw'})
  await passenger('request',{peerId:c.ride.id})
  const request = (await driver()).requests[0]
  visible(request.peer)
  const yes = await driver('respond',{requestId:request.id,decision:'accept'})
  assert.equal(yes.peers[0].gender,'female')
  assert.equal((await passenger()).peers[0].gender,'female')
  assert.equal((await passenger()).peers[0].fare,8.5)
  assert.doesNotMatch(JSON.stringify(c.share),/gender|female|preference/i)
  await leave(driver)
  await driver('complete')
  for (const d of [driver,passenger]) assert.doesNotMatch(JSON.stringify(await d('history')),/gender|female|preference/i)
})

test('双向检查同行偏好，隐藏、不匹配、伪造资料和分享链接直接上车都不能绕过限制', async () => {
  const driver = await login(), p = await login()
  await driver('profile',{...initial,gender:'male',showGenderEarly:true})
  const car = await driver('rides',trip('driver',{preference:'female'}))
  const id = car.ride.id
  for (const [gender,showGenderEarly] of [[null,false],['female',false],['male',true]]) {
    await p('profile',{...initial,gender,showGenderEarly})
    const item=(await p('board',{key:car.share.key})).items[0]
    assert.ok(item.reason)
    await p('join',{...joinData(id),gender:'female',showGenderEarly:true,listedGender:'female'},409)
    await p('rides',trip('passenger',{targetId:id}),409)
    assert.equal((await p()).ride,null)
    const ride=await p('rides',trip('passenger'))
    assert.equal(ride.suggestions.length,0)
    assert.equal((await driver()).suggestions.length,0)
    await p('request',{peerId:id},409)
    await driver('request',{peerId:ride.ride.id},409)
    await p('cancel')
  }
  await p('profile',{...initial,gender:'female',showGenderEarly:true})
  await p('join',{...joinData(id),preference:'female'},409)
  await p('rides',trip('passenger',{targetId:id,preference:'female'}),409)
  assert.equal((await driver()).remainingSeats,1)
  const ok=await p('join',{...joinData(id),preference:'male'})
  assert.equal(ok.ride.preference,'male')
  assert.equal(ok.peers[0].gender,'male')
  await p('cancel')
  await driver('cancel')
})

test('整组约车与大厅上车均须主动确认所有同行者符合车主偏好', async () => {
  const driver=await login(), p=await login()
  await p('profile',{...initial,gender:'male',showGenderEarly:true})
  const {ride}=await driver('rides',trip('driver',{seats:3,preference:'male'}))
  const group={...joinData(ride.id),seats:2}
  await p('join',group,409)
  await p('join',{...group,groupConfirmed:'true'},400)
  await p('join',{...group,groupConfirmed:true})
  assert.equal((await driver()).remainingSeats,1)
  await p('cancel')
  const post=await p('rides',trip('passenger',{seats:2}))
  assert.equal(post.suggestions.length,0)
  await driver('request',{peerId:post.ride.id},409)
  await p('cancel')
  const confirmed=await p('rides',trip('passenger',{seats:2,groupConfirmed:true}))
  assert.equal(confirmed.suggestions[0].id,ride.id)
  assert.equal((await confirm(driver,p)).remainingSeats,1)
  await p('cancel')
  await driver('cancel')
})

test('偏好仅对本趟有效，拒绝非法选项，未公开性别者仍能使用不限行程', async()=>{
  const d=await login(),p=await login()
  for(const preference of ['unknown',1,false,{}])await d('rides',trip('driver',{preference}),400)
  await d('rides',trip('driver',{preference:'male'}))
  await d('cancel')
  const car=await d('rides',trip('driver'))
  await p('join',{...joinData(car.ride.id),preference:'all'},400)
  await p('join',{...joinData(car.ride.id),preference:'male'},409)
  assert.equal((await p('rides',trip('passenger',{preference:'female'}))).suggestions.length,0)
  await p('cancel')
  await p('join',joinData(car.ride.id))
  await p('cancel')
  await d('cancel')
})

test('V1.4 已填性别和活动行程升级两次后，保留会话和原隐私范围', async () => {
  const path = join(tmp,'privacy-upgrade.sqlite')
  const original = process.env.DB_PATH
  const token = 'd'.repeat(64), email='oldprivacy@sjtu.edu.cn'
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE accounts(id INTEGER PRIMARY KEY,email TEXT UNIQUE,name TEXT,contact TEXT,gender TEXT,passwordHash TEXT,vehicle TEXT,createdAt INTEGER);
    CREATE TABLE sessions(digest TEXT PRIMARY KEY,email TEXT,expiresAt INTEGER);
    CREATE TABLE flow_rides(id INTEGER PRIMARY KEY,owner INTEGER,trip TEXT,driverId INTEGER,location TEXT,phase TEXT,shareKey TEXT);`)
  db.prepare('INSERT INTO accounts(id,email,name,contact,gender) VALUES (1,?,?,?,?)').run(email,'小周','wx_test','female')
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(hash('sha256',token),email,Date.now()+600000)
  db.prepare("INSERT INTO flow_rides(id,owner,trip,phase,shareKey) VALUES(1,1,?,'open',?)").run(JSON.stringify(trip('driver')),'9'.repeat(32))
  db.close()
  try {
    process.env.DB_PATH=path
    for (const i of [1,2]) {
      const {server:app} = await import('../server.mjs?privacy-upgrade='+i)
      const t = await testTransport(app,fetchHTTP)
      try {
        const headers={cookie:'jws_session='+token,origin:t.origin,'X-Account':email,'Content-Type':'application/json'}
        const state=await (await t.http(t.origin+'/api/state',{headers})).json()
        assert.equal(state.user.gender,'female')
        assert.equal(state.user.showGenderEarly,false)
        assert.equal(state.ride.id,1)
        const board=await (await t.http(t.origin+'/api/board',{headers,method:'POST',body:'{}'})).json()
        assert.equal(board.items.length,1)
        assert.doesNotMatch(JSON.stringify(board),/gender|female|preference/i)
      } finally { t.close() }
    }
  } finally { process.env.DB_PATH=original }
})

test('车主行程支持默认 5 元、免费、10 元与自定义车费，乘客在匹配全流程可见且不入历史', async () => {
  const [driver, rider, boardRider] = await Promise.all([login(), login(), login()])
  for (const bad of [-1, 200.01, 1.234, '5', null, {}]) {
    await driver('rides', trip('driver', { fare: bad }), 400)
  }
  const defaultCar = await driver('rides', trip('driver'))
  assert.equal(defaultCar.ride.fare, 5)
  assert.equal(defaultCar.share.fare, 5)
  assert.equal((await boardRider('board')).items[0].fare, 5)
  await driver('cancel')

  for (const fare of [0, 10, 8.5, 200]) {
    const car = await driver('rides', trip('driver', { fare }))
    assert.equal(car.ride.fare, fare)
    assert.equal(car.share.fare, fare)
    await driver('cancel')
  }

  const customCar = await driver('rides', trip('driver', { seats: 2, fare: 12.5 }))
  assert.equal((await boardRider('board')).items[0].fare, 12.5)
  assert.equal((await boardRider('board', { key: customCar.share.key })).items[0].fare, 12.5)

  const posted = await rider('rides', trip('passenger', { fare: 99 }))
  assert.ok(!('fare' in posted.ride))
  assert.equal(posted.suggestions[0].id, customCar.ride.id)
  assert.equal(posted.suggestions[0].fare, 12.5)
  assert.ok(!('fare' in (await driver()).suggestions[0]))

  const pending = await rider('request', { peerId: customCar.ride.id })
  assert.equal(pending.requests[0].peer.fare, 12.5)
  const incoming = (await driver()).requests
  assert.ok(!('fare' in incoming[0].peer))

  await driver('respond', { requestId: incoming[0].id, decision: 'accept' })
  assert.equal((await rider()).peers[0].fare, 12.5)

  const joined = await boardRider('join', joinData(customCar.ride.id))
  assert.equal(joined.peers[0].fare, 12.5)

  await leave(driver)
  await rider('complete')
  await driver('complete')
  assert.ok(!('fare' in (await rider('history')).items[0]))
  assert.ok(!('fare' in (await driver('history')).items[0]))
})
