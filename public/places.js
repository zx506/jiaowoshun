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

// Use the same campus nicknames in the picker and the board, without changing
// the preset order used by the map's route overlays.
export function matchesPlace(name, input) {
  const normalize = value => value.normalize('NFKC').replace(/\s+/g,'')
    .replace(/北([123])门/g, (_,n) => '北'+'一二三'[n-1]+'门')
    .replace(/包图/g,'包玉刚图书馆').replace(/电院/g,'电信群楼')
  const query = normalize(input).replace(/^(上海交通大学|上海交大|交大)/,'')
  const label = normalize(name)
  return label.includes(query) || label.replace('北区博士生公寓','思源北苑').includes(query)
}
