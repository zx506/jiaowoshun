import { campusPlaces } from './campus-places.js'

// 车主与乘客的起点、终点分别比较直线距离，单位为米。
export const maxEndpointMeters = 800
export const nearEndpointMeters = 150

export const places = [
  ['北区博士生公寓南门',31.041933,121.430890,'思源北苑 · 南门'],
  ['闵行校区东大门',31.030739,121.443637,'莲花南路 5000 号'],
  ['北区博士生公寓东门',31.044499,121.430984,'思源北苑 · 谈家塘路'],
  ['闵行校区北三门',31.035270,121.436207,'剑川路 601 号'],
  ['闵行校区北二门',31.032613,121.428653,'剑川路 701 号'],
  ['闵行校区北一门',31.030166,121.420934,'剑川路 901 号'],
  ['闵行校区思源门',31.019843,121.426219,'东川路 800 号'],
  ['闵行校区南大门',31.024256,121.440995,'东川路 600 号'],
  ['包玉刚图书馆',31.024708,121.426246,'闵行校区 · 校车站附近'],
  ['学生服务中心',31.030086,121.428618,'闵行校区 · 校车站附近'],
  ['机动学院',31.028289,121.443503,'闵行校区 · 校车站附近'],
  ['电信群楼 1 号楼',31.027945,121.436648,'闵行校区'],
  ['永德路地铁站',31.041224,121.438553,'地铁 15 号线'],
  ['紫竹高新区地铁站',31.026038,121.446152,'地铁 15 号线'],
  ['剑川路地铁站',31.028353,121.411968,'地铁 5 号线'],
  ['东川路地铁站',31.020184,121.415270,'地铁 5 号线']
].map(([name,lat,lng,detail])=>({name,lat,lng,detail}))

export { campusPlaces }

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '')
    .replace(/北([123])门/g, (_, n) => '北' + '一二三'[n - 1] + '门')
    .replace(/([1-7])餐(?!饮)/g, (_, n) => '第' + '一二三四五六七'[n - 1] + '餐饮大楼')
    .replace(/(?<!第)([一二三四五六七])餐(?!饮)/g, '第$1餐饮大楼')
    .replace(/包图/g, '包玉刚图书馆')
    .replace(/新图|主图/g, '图书信息楼')
    .replace(/李图/g, '李政道图书馆')
    .replace(/文图/g, '文科图书馆')
    .replace(/球楼/g, '陈瑞球楼')
    .replace(/凯旋门/g, '南大门')
    .replace(/霍体/g, '霍英东体育中心')
    .replace(/电院/g, '电信群楼')
}

function stripCampusPrefix(value) {
  return value.replace(/^(上海交通大学|上海交大|交大)/, '')
}

function nameVariants(label) {
  if (!label.includes('北区博士生公寓')) return [label]
  return [
    label,
    label.replace('北区博士生公寓', '思源北苑'),
    label.replace('北区博士生公寓', '北校区'),
    label.replace('北区博士生公寓', '北区'),
    label.replace('北区博士生公寓', '北苑')
  ]
}

// Use the same campus nicknames in the picker and the board, without changing
// the preset order used by the map's route overlays.
export function matchesPlace(name, input) {
  const query = stripCampusPrefix(normalizeText(input))
  const label = normalizeText(name)
  return nameVariants(label).some(variant => variant.includes(query))
}

const searchablePlaces = [
  ...places.map((p, order) => ({
    ...p,
    aliases: p.name === '闵行校区南大门' ? '凯旋门 南门' : p.name === '电信群楼 1 号楼' ? '电院 电群1号楼' : p.name === '包玉刚图书馆' ? '包图 图书馆' : p.name === '机动学院' ? '机动' : '',
    category: p.name.includes('地铁') ? 'metro' : '',
    pinned: true,
    order
  })),
  ...campusPlaces.map((p, i) => ({ ...p, pinned: false, order: places.length + i }))
]

export function searchPlaces(rawInput, limit = 30) {
  const query = stripCampusPrefix(normalizeText(rawInput))
  if (!query) return { items: places, total: places.length, searching: false }
  const scored = []
  for (const item of searchablePlaces) {
    const label = normalizeText(item.name)
    const variants = nameVariants(label)
    const aliasText = normalizeText(item.aliases)
    const aliasTokens = item.aliases ? item.aliases.split(/\s+/).filter(Boolean).map(normalizeText) : []
    const detailText = normalizeText(item.detail)
    let score = Infinity
    if (variants.some(v => v === query)) score = 0
    else if (aliasTokens.includes(query)) score = 1
    else if (variants.some(v => v.startsWith(query))) score = 2
    else if (variants.some(v => v.includes(query))) score = 3
    else if (aliasText.includes(query)) score = 4
    else if (detailText.includes(query)) score = 5
    if (score < Infinity) scored.push({ item, score })
  }
  scored.sort((a, b) =>
    a.score - b.score ||
    Number(b.item.pinned) - Number(a.item.pinned) ||
    a.item.name.length - b.item.name.length ||
    a.item.order - b.item.order
  )
  return {
    items: scored.slice(0, limit).map(({ item }) => item),
    total: scored.length,
    searching: true
  }
}
