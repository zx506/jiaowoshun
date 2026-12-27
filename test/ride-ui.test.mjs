import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boardResults, shareText, rideViews, fareLabel, fareSummary } from '../public/ride-ui.js'
import { campusPlaces, matchesPlace, places, searchPlaces } from '../public/places.js'

const now = Date.parse('2026-12-25T23:40:00+08:00')
const driver = { id: 1, role: 'driver', seats: 3, departAt: now + 30*60000, from: places[0], to: places[4] }
const earlier = { id: 2, role: 'driver', seats: 1, departAt: now, from: places[4], to: places[0] }
const rider = { id: 3, role: 'passenger', seats: 1, departAt: driver.departAt, from: driver.from, to: driver.to }
const items = [driver, earlier]
const search = filters => boardResults(items, { start:'', end:'', ...filters }, now)

test('发车大厅按北京时间跨日筛选，支持起终点别名并按发车时间排序', () => {
  assert.deepEqual(search({time:'today'}), [earlier])
  assert.deepEqual(search({time:'tomorrow'}), [driver])
  assert.deepEqual(search({start:'思源北苑',end:'北2门'}), [driver])
  assert.deepEqual(search({start:'北二门',end:'北苑'}), [earlier])
  assert.deepEqual(search({start:'思源北苑',end:'东大门'}), [])
  assert.deepEqual(search({}), [earlier, driver])
  assert.ok(matchesPlace('包玉刚图书馆','包图'))
  assert.ok(matchesPlace('电信群楼 1 号楼','电院'))
})

test('地图和发车大厅都能用交大全称、简称和公寓别名搜到对应校门', () => {
  assert.deepEqual(search({start:'上海交通大学思源北苑南门', end:'交大闵行校区北２门'}), [driver])
  assert.deepEqual(search({start:'思源', end:'北二门'}), [driver])
  assert.ok(matchesPlace(places[0].name + places[0].detail, '北区博士生公寓'))
  assert.ok(!matchesPlace(places[0].name,'思源北苑东门'))
  assert.ok(!matchesPlace(places[4].name,'交大北三门'))
})

test('分享文案使用固定北京时间，不包含备注、账号、联系方式、定位和坐标', () => {
  const link = 'https://example.org/#ride='+'a'.repeat(32)
  const text = shareText({...driver, name:'私密昵称', email:'test@example.com', contact:'wx_test', note:'车牌', location:places[3]},link)
  assert.match(text,/发车大厅/)
  assert.match(text,/2026-12-26 00:10 发车 · 余 3 座/)
  assert.ok(text.includes(link))
  assert.doesNotMatch(text,/私密|@|wx_test|车牌|31\.04|121\.4|北三门/)
  assert.match(shareText({...driver, fare: 5}, link), /2026-12-26 00:10 发车 · 余 3 座 · 车费 5 元/)
  assert.match(shareText({...driver, fare: 0}, link), /2026-12-26 00:10 发车 · 余 3 座 · 免费/)
})

test('车主车费正确格式化并展示在行程卡片中，乘客行程和无费用旧行程不显示车费标签', () => {
  assert.equal(fareLabel(0), '免费')
  assert.equal(fareLabel(5), '5 元')
  assert.equal(fareLabel(10), '10 元')
  assert.equal(fareLabel(8.5), '8.5 元')
  assert.equal(fareLabel(undefined), '')
  assert.equal(fareLabel(-1), '')
  assert.equal(fareSummary(0), '免费')
  assert.equal(fareSummary(5), '车费 5 元')
  assert.equal(fareSummary(12.5), '车费 12.5 元')
  assert.equal(fareSummary(null), '')
  const views = rideViews(String, String, String)
  assert.match(views.routeRow({...driver, fare: 5}, ''), /class="fare-tag">车费 5 元<\/span>/)
  assert.match(views.routeRow({...driver, fare: 0}, ''), /class="fare-tag free">免费<\/span>/)
  assert.match(views.routeRow({...driver, fare: 10}, ''), /class="fare-tag">车费 10 元<\/span>/)
  assert.match(views.routeRow({...driver, fare: 7.5}, ''), /class="fare-tag">车费 7\.5 元<\/span>/)
  assert.doesNotMatch(views.routeRow(driver, ''), /fare-tag/)
  assert.doesNotMatch(views.routeRow({...rider, fare: 5}, ''), /fare-tag|车费/)
})

test('找车信息在当前行程展示，不混入历史、分享和发车大厅，兼容未填写车辆或型号的旧行程', () => {
  const views = rideViews(String, String, String)
  const car = {...driver,gender:'female',vehicle:{plate:'沪AD12345',color:'湖蓝色',model:'特斯拉 Model Y'}}
  const fields = /沪AD12345|湖蓝色|特斯拉|Model Y|female|女/
  assert.doesNotMatch(views.routeRow(car,''),fields)
  assert.doesNotMatch(shareText(car,'link'),fields)
  assert.doesNotMatch(views.historyRow({...car,completedAt:now}),fields)
  assert.equal(views.vehicleInfo({ride:rider,peers:[]}), '')
  assert.match(views.vehicleInfo({ride:rider,peers:[driver]}),/在线聊天/)
  assert.match(views.vehicleInfo({ride:car,peers:[]}),/我的车辆/)
  const info = views.vehicleInfo({ride:rider,peers:[car]})
  assert.match(info,/沪AD12345/)
  assert.match(info,/湖蓝色 · 特斯拉 Model Y/)
  const noModel = views.vehicleInfo({ride:rider,peers:[{...driver,vehicle:{plate:'沪A12345',color:'白色'}}]})
  assert.match(noModel,/<b>白色<\/b>/)
})

test('发车大厅卡片显示主动上车按钮、我的发车和不可上车原因', () => {
  const {boardingAction} = rideViews(String, String, String)
  assert.match(boardingAction(driver), /data-join="1".*上车/)
  assert.match(boardingAction({...driver, own: true, reason: '我的发车'}), /我的发车/)
  assert.doesNotMatch(boardingAction({...driver, reason: '已有行程'}), /data-join/)
  assert.match(boardingAction({...driver, reason: '已满座'}), /已满座/)
})

test('乘客没有车主分享链接，发布、发出申请和收到邀请时都能继续匹配', () => {
  const {journey} = rideViews(String, String, String)
  const state = {ride:rider, peers:[], share:null}
  for (const requests of [[], [{outgoing:true}], [{outgoing:false}]]) {
    const {phase,hint} = journey({...state,requests})
    assert.equal(phase,requests.length?'待确认':'已发布')
    assert.match(hint,/申请不占座/)
    assert.doesNotMatch(hint,/已停止|重新发布/)
  }
})

test('预约已可共享位置时，报到按钮仍按到达时间开放', () => {
  const {journey} = rideViews(String, String, String)
  const state = {ride:{...rider,phase:'open'},peers:[{...driver,phase:'open'}],
    meetingAt:driver.departAt,locationReady:true,canShareLocation:true,arrivalReady:false}
  assert.equal(journey(state).next,'')
  assert.match(journey(state).hint,/10 分钟.*报到/)
  assert.match(journey({...state,arrivalReady:true,canShareLocation:false}).next,/我已到达上车点/)
})

test('确认上车按实际乘客人数区分单人和多人，车主代确认时使用对应乘客组人数', () => {
  const {boardingPrompt} = rideViews(String, String, String)
  assert.equal(boardingPrompt(rider), '请确认你已上车。')
  assert.equal(boardingPrompt({...rider,seats:2}), '请确认你们一行 2 人已经全部上车。')
  assert.equal(boardingPrompt(driver, {...rider,name:'小禾'}), '请确认小禾（1 人）已上车。')
  assert.equal(boardingPrompt(driver, {...rider,name:'小禾',seats:2}), '请确认小禾（2 人）已经全部上车。')
})

test('完成按钮只在出发后显示，末组下车后车主仍能结束行程', () => {
  const {journey} = rideViews(String, String, String)
  const ride = {...driver,phase:'arrived'}
  const render = peers => journey({ride, peers, arrivalReady:true, meetingAt:now})
  const boarded = {...rider,phase:'boarded'}
  assert.doesNotMatch(render([boarded, {...rider,phase:'open'}]).next,/depart|complete/)
  assert.match(render([boarded]).next,/depart/)
  ride.phase='departed'
  assert.match(render([]).next,/complete/)
})

test('历史摘要按北京时间展示角色、人数与完成时间，不展示行程隐私', () => {
  const views = rideViews(String, String, String)
  const record = { ...driver, completedAt:now+30*60000, contact:'wx_private', note:'车牌', name:'私密昵称' }
  const car = views.historyRow(record)
  assert.match(car,/车主/)
  assert.match(car,/搭载人数 3 人/)
  assert.match(car,/2026-12-26 00:10/)
  assert.doesNotMatch(car,/私密|车牌|wx_private|北区|校区|121\.4/)
  const group = views.historyRow({...rider,completedAt:now})
  assert.match(group,/乘客/)
  assert.match(group,/乘车人数 1 人/)
  assert.match(group,/2026-12-25 23:40/)
})

test('校内地点库覆盖北校区东/南门与闵行校内建筑，支持常用简称与坐标边界校验', () => {
  assert.equal(places.length, 16)
  assert.ok(campusPlaces.length >= 200)
  for (const p of [...places, ...campusPlaces]) {
    assert.ok(p.lat >= 30.97760909 && p.lat <= 31.09057410, p.name)
    assert.ok(p.lng >= 121.35498046 && p.lng <= 121.48681641, p.name)
    assert.ok(p.name.trim().length > 0 && p.name.length <= 60, p.name)
  }
  assert.deepEqual(searchPlaces('').items, places)
  assert.equal(searchPlaces('北校区东门').items[0].name, '北区博士生公寓东门')
  assert.equal(searchPlaces('交大北校区南门').items[0].name, '北区博士生公寓南门')
  assert.equal(searchPlaces('一餐').items[0].name, '第一餐饮大楼')
  assert.equal(searchPlaces('新图').items[0].name, '图书信息楼')
  assert.equal(searchPlaces('李图').items[0].name, '李政道图书馆')
  assert.equal(searchPlaces('球楼').items[0].name, '陈瑞球楼')
  assert.equal(searchPlaces('D18').items[0].name, '东18')
  assert.equal(searchPlaces('x52').items[0].name, '西52')
  assert.equal(searchPlaces('凯旋门').items[0].name, '闵行校区南大门')
  assert.ok(searchPlaces('东中院').items.some(p => p.name === '东中院'))
  assert.ok(searchPlaces('电信群楼').items[0].name === '电信群楼 1 号楼')
  assert.ok(searchPlaces('菜鸟驿站').items.some(p => p.name.includes('菜鸟')))
  assert.equal(searchPlaces('食堂').total >= 7, true)
  assert.ok(searchPlaces('宿舍', 10).items.length === 10)
  assert.ok(searchPlaces('宿舍', 10).total > 10)
  assert.equal(searchPlaces('上海交通大学').searching, false)
  assert.equal(searchPlaces('华东师范大学').total, 0)
  assert.equal(searchPlaces('河西食堂').total, 0)
  assert.ok(matchesPlace('第一餐饮大楼', '一餐'))
  assert.ok(matchesPlace('第一餐饮大楼', '第一餐饮大楼'))
  assert.ok(!matchesPlace('北区博士生公寓南门', '北校区东门'))
})

test('大厅按已公开性别筛选，卡片区分发布者与偏好，分享文案与历史不带性别', () => {
  const car = {...driver,listedGender:'female', preference:'male', fare:8.5}
  const other = {...earlier,listedGender:'male'}
  const hidden = {...earlier,id:4,gender:'female'}
  const match = preference => boardResults([car,other,hidden], {start:'',end:'',preference}, now)
  assert.deepEqual(match('female'), [car])
  assert.deepEqual(match('male'), [other])
  assert.equal(match('').length,3)
  const views = rideViews(String,String,String)
  const card = views.routeRow(car,'')
  assert.match(card,/车费 8\.5 元/)
  assert.match(shareText(car,'link'),/车费 8\.5 元/)
  assert.match(card,/车主 · 女/)
  assert.match(card,/仅限男乘客/)
  assert.match(views.routeRow(hidden,''),/性别未公开/)
  const apply = views.applications({suggestions:[],requests:[{peer:{...rider,listedGender:'female',seats:2,preference:'female'},expiresAt:now}]})
  assert.match(apply,/乘客代表 · 女/)
  assert.match(apply,/仅限女车主/)
  assert.doesNotMatch(shareText(car,'link')+views.historyRow({...car,completedAt:now}), /女|男|性别|female|preference/)
})
