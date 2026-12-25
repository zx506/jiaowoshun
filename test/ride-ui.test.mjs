import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boardResults, shareText, rideViews } from '../public/ride-ui.js'
import { matchesPlace, places } from '../public/places.js'

const now = Date.parse('2026-12-25T23:40:00+08:00')
const driver = { id: 1, role: 'driver', seats: 3, departAt: now + 30*60000, from: places[0], to: places[4] }
const rider = { id: 2, role: 'passenger', seats: 1, departAt: now, from: places[4], to: places[0] }
const items = [driver, rider]
const search = filters => boardResults(items, { start:'', end:'', ...filters }, now)

test('广场按北京时间跨日筛选，支持角色、起终点、顺路和时间排序', () => {
  assert.deepEqual(search({time:'today'}), [rider])
  assert.deepEqual(search({time:'tomorrow'}), [driver])
  assert.deepEqual(search({role:'driver',start:'思源北苑',end:'北2门'}), [driver])
  assert.deepEqual(search({role:'passenger',start:'北二门',end:'北苑'}), [rider])
  assert.deepEqual(search({role:'passenger',start:'思源北苑'}), [])
  assert.deepEqual(search({order:'time'}), [rider, driver])
  assert.deepEqual(search({order:'match'}), [driver, rider])
  assert.ok(matchesPlace('包玉刚图书馆','包图'))
  assert.ok(matchesPlace('电信群楼 1 号楼','电院'))
})

test('地图和广场都能用交大全称、简称和公寓别名搜到对应校门', () => {
  assert.deepEqual(search({start:'上海交通大学思源北苑南门', end:'交大闵行校区北２门'}), [driver])
  assert.deepEqual(search({start:'思源', end:'北二门'}), [driver])
  assert.ok(matchesPlace(places[0].name + places[0].detail, '北区博士生公寓'))
  assert.ok(!matchesPlace(places[0].name,'思源北苑东门'))
  assert.ok(!matchesPlace(places[4].name,'交大北三门'))
})

test('分享文案使用固定北京时间，不包含备注、账号、联系方式、定位和坐标', () => {
  const link = 'https://example.org/#ride='+'a'.repeat(32)
  const text = shareText({...driver, name:'私密昵称', email:'test@example.com', contact:'wx_test', note:'车牌', location:places[3]},link)
  assert.match(text,/2026-12-26 00:10 出发 · 余 3 座/)
  assert.ok(text.includes(link))
  assert.doesNotMatch(text,/私密|@|wx_test|车牌|31\.04|121\.4|北三门/)
  assert.match(shareText(rider,link),/1 人同行/)
})

test('完成按钮只在出发后显示，末组下车后车主仍能结束行程', () => {
  const {journey} = rideViews(String, String, String)
  const ride = {...driver,phase:'arrived'}
  const render = peers => journey({ride, peers, locationReady:true, meetingAt:now})
  const boarded = {...rider,phase:'boarded'}
  assert.doesNotMatch(render([boarded, {...rider,phase:'open'}]).next,/depart|complete/)
  assert.match(render([boarded]).next,/depart/)
  ride.phase='departed'
  assert.match(render([]).next,/complete/)
})
