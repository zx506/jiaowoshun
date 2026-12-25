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

export const icon = name => '<svg aria-hidden="true"><use href="icons.svg#'+name+'"/></svg>'
export const escapeText = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')

const map = L.map('map',{attributionControl:false,zoomControl:false,zoomSnap:.1,zoomDelta:.5,
  maxBoundsViscosity:1,minZoom:13,maxZoom:18,zoomAnimation:false})
const bounds = L.latLngBounds(map.unproject([13715*256,6702*256],14),map.unproject([13721*256,6708*256],14))
map.setMaxBounds(bounds)
L.tileLayer('map/{x}-{y}.svg',{tileSize:1024,minNativeZoom:16,maxNativeZoom:16,maxZoom:18,bounds,noWrap:true}).addTo(map)
const labels = L.layerGroup().addTo(map), route = L.layerGroup().addTo(map), people = L.layerGroup().addTo(map)
map.createPane('labels').style.zIndex = 300
const $ = id=>document.getElementById(id)
const mobile = matchMedia('(max-width:760px)')
const expanded = ()=>document.body.classList.contains('expanded')
const picking = ()=>document.body.classList.contains('picking')
let start, end, path, knownRoute, selected, myLocation, pickMode, onPick, streets = []
const gate = [[31.04179,121.43096],[31.04226,121.43202],[31.04199,121.43215],[31.04103,121.43248],
  [31.04056,121.43276],[31.03961,121.43352],[31.03831,121.43465],[31.03753,121.43518],[31.03674,121.43556]]
const east = [[31.03692,121.43627],[31.03712,121.43744],[31.03734,121.43848],[31.03774,121.43957],
  [31.03802,121.44008],[31.03832,121.44068],[31.03752,121.44108],[31.03488,121.44232],[31.03082,121.44413],[31.03072,121.44406]]
const presets = new Map([
  [1,[...gate,...east]], [2,[...gate.slice(0,2),[31.04431,121.43131]]],
  [3,[...gate,[31.03527,121.43614]]],
  [4,[[31.04170,121.43091],[31.04099,121.42902],[31.04065,121.42787],[31.03931,121.4233],[31.03815,121.42702],[31.03467,121.42861],[31.03447,121.4286],[31.03296,121.42939],[31.03279,121.42867]]],
  [12,[...gate.slice(0,7),[31.03898,121.43407],[31.04097,121.43879]]],
  [13,[...gate,...east.slice(0,-1),[31.03047,121.44428],[31.02598,121.44631]]]
])
const poi = [
  ['上海交通大学',31.0294,121.433,'graduation-cap',13,'university'],
  ['华东师范大学',31.0321,121.4495,'graduation-cap',13,'university'],
  ['永德路',31.04122,121.43855,'train-front',13,'metro'],
  ['紫竹高新区',31.02604,121.44615,'train-front',13,'metro'],
  ['剑川路',31.02835,121.41197,'train-front',13,'metro'],
  ['东川路',31.02018,121.41527,'train-front',13,'metro'],
  ['南洋北苑',31.03705,121.43208,'building-2',14.6],
  ['吴泾法治文化公园',31.03561,121.43538,'trees',15.5,'park'],
  ['邻里生活广场',31.0442,121.43868,'shopping-bag',14.7,'mall'],
  ['吴泾社区卫生服务中心',31.04277,121.44582,'hospital',15.2,'hospital'],
  ['学生服务中心',31.03009,121.42862,'building-2',15],
  ['包玉刚图书馆',31.02384,121.42530,'book-open',14.3],
  ['李政道图书馆',31.02730,121.42172,'book-open',15],
  ['南区体育馆',31.02358,121.42883,'dumbbell',16],
  ['第六餐饮大楼',31.03118,121.44002,'utensils',15.4,'food'],
  ['第七餐饮大楼',31.0316,121.43652,'utensils',16,'food'],
  ['园林标本植物园',31.02974,121.43170,'trees',16,'park'],
  ['吴泾派出所',31.04276,121.44541,'shield',16],
  ['思源北苑',31.0433,121.43038,'building-2',16],
  ['思源湖',31.02294,121.4253,'',15,'water'],
  ['电信群楼',31.02795,121.43665,'school',15.6],
  ['校医院',31.03562,121.44497,'hospital',15.5,'hospital'],
  ['泾彩园',31.03725,121.44094,'trees',16,'park'],
  ['永德实验小学',31.04213,121.43961,'school',15.7],
  ['紫竹数码广场',31.02492,121.44607,'shopping-bag',15.3,'mall'],
  ['时代影城',31.04097,121.44028,'store',16,'mall']
]
function marker(group,point,html,className,zIndexOffset=0){
  return L.marker(point,{keyboard:false,interactive:false,zIndexOffset,pane:group===labels?'labels':'markerPane',
    icon:L.divIcon({className,html,iconSize:[0,0]})}).addTo(group)
}
function drawLabels() {
  labels.clearLayers()
  const zoom=map.getZoom(), size=map.getSize()
  const boxes=[]
  function available(point,w,h){
    const {x,y}=map.latLngToContainerPoint(point)
    if(x < -70 || y < -40 || x>size.x+70 || y>size.y+40)return false
    if(boxes.some(b=>Math.abs(x-b.x)<(w+b.w)/2+8&&Math.abs(y-b.y)<(h+b.h)/2+8))return false
    boxes.push({x,y,w,h})
    return true
  }
  if(picking()){
    for(const place of places){
      const width=place.name.length*13+18
      if(!available(place,width,46))continue
      const icon=L.divIcon({className:'pick-place',html:place.name,iconSize:[width,26],iconAnchor:[width/2,37]})
      L.marker(place,{icon,pane:'labels',title:place.name}).addTo(labels).on('click',()=>selectPoint(place))
    }
  }
  for(const [name,lat,lng,glyph,min,style=''] of poi){
    const big=style==='university'
    if(zoom<min||!available([lat,lng],name.length*(big?17:13)+26,24))continue
    marker(labels,[lat,lng],'<div class="poi '+style+'">'+(glyph?'<i>'+icon(glyph)+'</i>':'')+name+'</div>','map-label')
  }
  for(const [name,lat,lng,angle,width,len] of streets){
    if((width===14&&zoom<16)||(width===22&&zoom<14.7)||len*2**(zoom-18)<name.length*18)continue
    const w=name.length*13
    if(!available([lat,lng],Math.abs(angle)<55?w:18,Math.abs(angle)>30?w:18))continue
    marker(labels,[lat,lng],'<div class="road '+(width<0?'water':'')+'" style="transform:translate(-50%,-50%) rotate('+angle+'deg)">'+escapeText(name)+'</div>','map-label')
  }
}
fetch('map/streets.json').then(r=>r.json()).then(data=>{streets=data;if(start)drawLabels()}).catch(()=>{})
map.on('moveend',drawLabels)
function drawRoute(){
  route.clearLayers()
  if(picking()&&selected){
    const color=pickMode==='from'?'origin':pickMode==='to'?'destination':'personal'
    marker(route,selected,'<i></i>','pin '+color)
  }
  if(!start||picking())return
  const weight=mobile.matches?6:9
  const coords=path.map(p=>map.latLngToLayerPoint(p))
  const pixels=coords.slice(1).map((p,i)=>p.distanceTo(coords[i]))
  const total=pixels.reduce((a,b)=>a+b,0)
  const distance=path.slice(1).reduce((sum,p,i)=>sum+map.distance(path[i],p),0)
  const dashArray=knownRoute?null:'9 9'
  for(const [extra,color] of [[5,'#fff'],[1,'#1e55df'],[-2,'#397dff']]){
    L.polyline(path,{weight:weight+extra,color,dashArray,interactive:false,smoothFactor:.4}).addTo(route)
  }
  if(knownRoute){
    let walked=0,next=mobile.matches?43:62
    pixels.forEach((d,i)=>{
      let a=coords[i],b=coords[i+1],v=b.subtract(a)
      while(next<walked+d&&next<total-26){
        const pos=a.add(v.multiplyBy((next-walked)/d))
        const angle=Math.atan2(v.y,v.x)*180/Math.PI
        marker(route,map.layerPointToLatLng(pos),'<b style="transform:rotate('+angle+'deg)"></b>','direction')
        next+=mobile.matches?60:84
      }
      walked+=d
    })
  }
  if(total>125){
    const center=map.latLngToLayerPoint(L.latLngBounds(path).getCenter())
    const dist=distance<1000?Math.round(distance)+' 米':(distance/1000).toFixed(1)+' 公里'
    // shortcut: 校园周边按每分钟 300 米估算，提供实时路况时改用导航服务。
    const tag=knownRoute?icon('car-front')+'<b>约 '+Math.ceil(distance/300)+' 分钟</b><span>'+dist+'</span>':'直线 '+dist
    marker(route,map.layerPointToLatLng(center),'<div>'+tag+'</div>','estimate'+(knownRoute?'':' direct'),100)
  }
  const above=start.lat>=end.lat
  for(const [p,first] of [[start,true],[end,false]]){
    const tag='<div class="pin-text"><span>'+(first?'起':'终')+'</span><strong>'+escapeText(p.name)+'</strong></div><i></i>'
    marker(route,p,tag,'pin '+(first?'origin':'destination')+(first===above?' top':' bottom'),1000)
  }
  avoidOverlap()
}
function avoidOverlap(){
  const dots=Array.from(document.querySelectorAll('.person span,.person i'),el=>el.getBoundingClientRect())
  for(const el of document.querySelectorAll('.pin-text,.estimate>div')){
    const box=el.getBoundingClientRect()
    const covered=dots.some(d=>d.left<box.right&&d.right>box.left&&d.top<box.bottom&&d.bottom>box.top)
    el.style.visibility=covered?'hidden':''
  }
}
map.on('zoomend',drawRoute)
export function setRoute(from,to){
  start=from;end=to
  const [a,b]=[start,end].map(p=>places.findIndex(place=>place.lat===p.lat&&place.lng===p.lng))
  const via=a===0?presets.get(b):b===0?presets.get(a)?.slice().reverse():null
  path=[start,...(via||[]),end]
  knownRoute=Boolean(via)
  fit()
  drawRoute()
}
function limits(){
  map.invalidateSize({pan:false})
  const min=map.getBoundsZoom(bounds,true)
  map.setMinZoom(Math.max(13,min))
}
function offset(){
  const sheet=$('sheet')
  if(picking())return mobile.matches?[0,$('pick').offsetHeight]:[$('pick').offsetWidth,0]
  if(expanded())return [0,0]
  if(!mobile.matches)return [sheet.offsetLeft+sheet.offsetWidth,0]
  return [0,24]
}
export function fit(){
  limits()
  if(!start)return
  const [left,bottom]=offset(), {x,y}=map.getSize()
  const small=mobile.matches
  const points=[...path,...people.getLayers().map(pin=>pin.getLatLng())]
  const area=L.latLngBounds(points)
  const w=x-left,h=y-bottom
  const padX=small?Math.min(w*.26,104):Math.min(w*.27,190)
  const padY=small?Math.max(61,h*.21):Math.min(h*.225,180)
  const zoom=map.getBoundsZoom(area,false,[left+padX*2,bottom+Math.min(padY*2,h-65)])
  const z=Math.min(17.4,zoom)
  const center=map.project(area.getCenter(),z).subtract([left/2,-bottom/2])
  map.setView(map.unproject(center,z),z,{animate:false})
}
export function toggleFull(force=!expanded()){
  document.body.classList.toggle('expanded',force)
  $('expand').innerHTML=icon(force?'shrink':'expand')
  $('expand').title=force?'返回行程':'展开地图'
  $('expand').setAttribute('aria-label',$('expand').title)
  fit()
}
$('expand').onclick=()=>toggleFull()
$('handle').onclick=()=>toggleFull()
$('fit').onclick=fit
$('plus').onclick=()=>map.zoomIn(1)
$('minus').onclick=()=>map.zoomOut(1)
addEventListener('resize',()=>{if(!picking()&&start)fit()})

export function displayPeople(ride,peers,refit=false){
  people.clearLayers()
  const drawDot=(p,label,style)=>{
    if(!bounds.contains(p))return
    return marker(people,p,'<i></i><span>'+escapeText(label)+'</span>','person '+style,2000)
  }
  if(ride?.location)myLocation=null
  const me=ride?.location||myLocation
  const other=peers.find(p=>p.location)?.location
  if(me){
    myLocationMarker=drawDot(me,'我','mine'+(!other||me.lng<other.lng?' left':''))
  }
  peers.forEach(peer=>{
    if(peer.location)drawDot(peer.location,peer.name,peer.role+(me&&peer.location.lng<=me.lng?' left':''))
    if(map.distance(peer.from,start)>10)drawDot(peer.from,peer.name+' · 出发','meet')
    if(map.distance(peer.to,end)>10)drawDot(peer.to,peer.name+' · 到达','meet')
  })
  if(refit&&!picking())fit()
  avoidOverlap()
}
export function locate(latlng){
  if(!bounds.contains(latlng))return false
  if(picking())selectPoint(latlng)
  else {
    myLocation=latlng
    if(myLocationMarker)people.removeLayer(myLocationMarker)
    myLocationMarker=marker(people,latlng,'<i></i><span>我</span>','person mine left',2000)
  }
  const [left,bottom]=offset()
  map.setView(map.unproject(map.project(latlng,17).subtract([left/2,-bottom/2]),17),17)
  avoidOverlap()
  return true
}
let myLocationMarker
export function inArea(p){return bounds.contains(p)}
function selectPoint(point){
  if(!bounds.contains(point))return
  const nearest=places.reduce((a,b)=>map.distance(point,a)<map.distance(point,b)?a:b)
  const meters=Math.round(map.distance(point,nearest))
  const name=point.name||(meters<200?nearest.name+'附近':'地图选点')
  selected={lat:point.lat,lng:point.lng,name}
  drawRoute()
  $('pick-save').disabled=false
  $('use-as-start').disabled=false
  const distance=meters<1000?meters+' 米':(meters/1000).toFixed(1)+' 公里'
  $('pick-hint').textContent=point.name?'已选'+name+'，轻点可调整。':'距'+nearest.name+'约 '+distance+'，轻点可调整。'
  $('pick-name').placeholder=name+'（可修改）'
}
map.on('click',event=>{if(picking())selectPoint(event.latlng)})
export function pick(mode,callback,reason=''){
  pickMode=mode
  onPick=callback
  selected=null
  const mine=mode==='mine',share=mode==='share'
  const canSetStart=mine&&!$('book').hidden
  $('pick-title').textContent={from:'选择出发地',to:'选择目的地',mine:'手动标记我的位置',share:'发送我的位置'}[mode]
  $('pick-reason').hidden=!reason
  $('pick-reason').textContent=reason
  $('pick-name').hidden=share||mine
  $('pick-name').value=''
  $('pick-name').placeholder='地点名称（选填）'
  $('pick-save').textContent=share?'发送给同行同学':mine?'仅在地图显示':'确认选点'
  $('pick-save').className=canSetStart?'secondary':'primary'
  $('pick-save').disabled=true
  $('use-as-start').hidden=!canSetStart
  $('use-as-start').disabled=true
  $('pick-hint').textContent=mine?'轻点地图或地名标记位置，仅自己可见。':'轻点地图或地名选择位置，也可以放大微调。'
  document.body.classList.add('picking')
  $('pick').hidden=false
  route.clearLayers()
  limits()
  const point=mode==='to'?end:myLocation||start
  const [left,bottom]=offset()
  map.setView(map.unproject(map.project(point,16).subtract([left/2,-bottom/2]),16),16)
}
export function closePick(){
  $('pick').hidden=true
  document.body.classList.remove('picking')
  fit()
  drawRoute()
}
$('cancelPick').onclick=closePick
$('pick').onsubmit=e=>{
  e.preventDefault()
  if(!selected)return
  closePick()
  onPick({...selected,name:$('pick-name').value.trim()||selected.name},e.submitter===$('use-as-start'))
}
