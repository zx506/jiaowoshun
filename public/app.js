import {places, setRoute, pick, closePick, toggleFull, displayPeople, locate, inArea, fit, icon, escapeText as esc} from './map.js'
import {campusPlaces, searchPlaces, maxEndpointMeters} from './places.js'
import {rideViews} from './ride-ui.js'
import {setupBoard} from './board.js'
import {readDraft, writeDraft} from './profile.js'

const $ = id=>document.getElementById(id)
const dialog = document.querySelector('dialog')
const sheet = $('sheet')
const content = $('content')
const minute=60000
const draft={role:'passenger',from:places[0],to:places[1],seats:1,departAt:0,note:''}
let state={ride:null,peers:[],user:null,counts:{driver:0,passenger:0}}, busy=false, toastTimer, refreshTimer, locationTimer
const sessions=window.BroadcastChannel&&new BroadcastChannel('jiaowoshun.session')
if(sessions)sessions.onmessage=()=>refresh()
let locationIssue=''
const isDriver=()=>draft.role==='driver'
const today = date=>new Date(date+8*3600000).toISOString().slice(0,10)
const pad=n=>String(n).padStart(2,'0')
function showDate(){
  const date=new Date(Date.now()+8*3600000)
  $('today').textContent=(date.getUTCMonth()+1)+'月'+date.getUTCDate()+'日　星期'+'日一二三四五六'[date.getUTCDay()]
}
function timeLabel(ms){
  if(!ms)return '现在出发'
  const d=new Date(ms+8*3600000)
  const day=today(ms)===today(Date.now())?'今天':today(ms)===today(Date.now()+86400000)?'明天':(d.getUTCMonth()+1)+'/'+d.getUTCDate()
  return day+' '+pad(d.getUTCHours())+':'+pad(d.getUTCMinutes())
}
function toast(text){
  $('toast').textContent=text
  $('toast').classList.add('visible')
  clearTimeout(toastTimer)
  toastTimer=setTimeout(()=>$('toast').classList.remove('visible'),3800)
}
function modal(title,body,submit){
  $('dialog-title').textContent=title
  content.innerHTML=body+'<p id="error" role="alert" hidden></p>'
  $('dialogForm').onsubmit=event=>{
    event.preventDefault()
    if(submit&&!busy)submit()
  }
  if(!dialog.open)dialog.showModal()
  dialog.scrollTop=0
}
function error(message){
  if(!dialog.open)return toast(message)
  $('error').hidden=false
  $('error').textContent=message
}
document.querySelector('[data-close]').onclick=()=>dialog.close()
dialog.addEventListener('close',()=>{
  // 关闭后清空本趟车辆表单和个人行程列表，避免留在隐藏弹窗中。
  if(!dialog.open&&($('plate')||$('history-list')))content.replaceChildren()
})
dialog.onclick=e=>{
  if(e.target===dialog){
    const {left,top,bottom,right}=dialog.getBoundingClientRect()
    if(e.clientX<left||e.clientX>right||e.clientY<top||e.clientY>bottom)dialog.close()
  }
}
document.addEventListener('keydown',e=>{
  if(e.key!=='Escape'||dialog.open)return
  if(!$('pick').hidden)closePick()
  else if(document.body.classList.contains('expanded'))toggleFull(false)
})
function renderDraft(){
  for(const role of ['driver','passenger'])$(role).setAttribute('aria-pressed',draft.role===role)
  for(const key of ['from','to']){
    $(key).querySelector('span').textContent=draft[key].name
    $(key).setAttribute('aria-label',(key==='from'?'出发地':'目的地')+' '+draft[key].name)
  }
  $('time').querySelector('span').textContent=timeLabel(draft.departAt)
  $('seats').setAttribute('aria-label',isDriver()?'可载人数':'乘车人数')
  $('seats').querySelector('span').textContent=(isDriver()?'可载 ':'')+draft.seats+' 人'
  $('note').classList.toggle('filled',!!draft.note)
  $('note').querySelector('span').textContent=draft.note||'添加备注（选填）'
  $('publish').querySelector('span').textContent=target?(isDriver()?'发布并邀请乘客':'发布并申请同行'):(isDriver()?'发布车主行程':'寻找顺风车')
  const count=state.counts?.driver||0
  $('open-board').querySelector('span').textContent=count?'去发车大厅上车（'+count+' 趟）':'去发车大厅上车'
}
function renderTrip(){
  const {from,to}=state.ride||draft
  renderDraft()
  setRoute(from,to)
}
for(const role of ['driver','passenger'])$(role).onclick=()=>{
  if(role!==draft.role){
    if(target)resetTarget()
    draft.role=role
    draft.seats=1
    renderTrip()
  }
}
$('swap').onclick=()=>{
  const from=draft.from
  draft.from=draft.to
  draft.to=from
  renderTrip()
}
const gpsIssue=!window.isSecureContext
  ? '当前使用 HTTP，手机自动定位需要 HTTPS。'
  : !navigator.geolocation ? '当前浏览器不支持定位，请用手机自带浏览器打开。' : ''

function geolocation(){
  return new Promise((resolve,reject)=>{
    if(gpsIssue)return reject(new Error(gpsIssue))
    navigator.geolocation.getCurrentPosition(({coords})=>{
      const p={lat:coords.latitude,lng:coords.longitude}
      if(!inArea(p))reject(new Error('当前位置超出闵行校区周边地图范围。'))
      else resolve(p)
    },e=>{
      const reason=e.code===1?'定位权限未开启。请允许手机浏览器和这个网站使用位置。':
        e.code===3?'定位超时。请到信号较好的地方重试。':'手机暂时无法获取位置，请检查系统定位服务。'
      reject(Object.assign(new Error(reason),{code:e.code}))
    },{enableHighAccuracy:true,timeout:10000,maximumAge:8000})
  })
}
if(gpsIssue){
  $('locate').dataset.manual=''
  $('locate').title='手动标记我的位置'
  $('locate').setAttribute('aria-label',$('locate').title)
}
$('locate').onclick=async()=>{
  $('locate').disabled=true
  try{locate(await geolocation())}catch(e){
    if(dialog.open)return
    if(!$('pick').hidden){
      $('pick-reason').textContent=e.message
      $('pick-reason').hidden=false
      return
    }
    pick('mine',(point,useAsStart)=>{
      if(useAsStart&&!state.ride){
        draft.from=point
        toggleFull(false)
        renderTrip()
      }else locate(point)
    },e.message)
  }
  finally{$('locate').disabled=false}
}
function choosePlace(key){
  const title=key==='from'?'选择出发地':'选择目的地'
  const save=point=>{
    draft[key]=point
    dialog.close()
    renderTrip()
  }
  modal(title,`<div class="search">${icon('search')}<input id="search" type="search" placeholder="搜索校门、教学楼、食堂、宿舍或地铁站" aria-label="搜索校内地点"></div>
    <div class="row tools">
      <button type="button" class="secondary" id="gps" ${gpsIssue?'hidden':''}>${icon('locate-fixed')}我的位置</button>
      <button type="button" class="secondary" id="pin">${icon('map-pinned')}地图选点</button>
    </div>
    <p id="gps-hint" role="status" ${gpsIssue?'':'hidden'}>${gpsIssue}</p>
    <h3 id="places-heading">常用地点</h3><div class="list" id="places"></div>`)
  let current=[]
  const placeIcon=p=>{
    if(p.name.includes('地铁'))return 'train-front'
    if(p.category==='lib')return 'book-open'
    if(p.category==='food')return 'utensils'
    if(p.category==='teach')return 'school'
    if(p.category==='sport')return 'dumbbell'
    if(p.category==='park')return 'trees'
    if(p.category==='dorm')return 'building-2'
    if(p.category==='service')return p.detail.includes('医疗')?'hospital':'store'
    return 'map-pin'
  }
  const filter=()=>{
    const {items,total,searching}=searchPlaces($('search').value)
    current=items
    $('places-heading').textContent=searching?`搜索结果 · ${total} 条`:`常用地点（可搜校内 ${campusPlaces.length} 个地点）`
    const more=total>items.length?`<p class="sub">还有 ${total-items.length} 个匹配地点，请输入更具体的关键词。</p>`:''
    $('places').innerHTML=(items.map((p,i)=>{
      const active=draft[key].lat===p.lat&&draft[key].lng===p.lng
      return `<button type="button" data-index="${i}" class="${active?'selected':''}">${icon(placeIcon(p))}<span>${esc(p.name)}<small>${esc(p.detail)}</small></span>${active?icon('check'):''}</button>`
    }).join('')+more)||'<p>没有找到匹配的校内地点，可以在地图上选点。</p>'
  }
  $('search').oninput=filter
  filter()
  $('places').onclick=e=>{
    const button=e.target.closest('button')
    if(!button)return
    const picked=current[Number(button.dataset.index)]
    if(picked)save({name:picked.name,lat:picked.lat,lng:picked.lng,detail:picked.detail})
  }
  $('pin').onclick=()=>{
    dialog.close()
    pick(key,save)
  }
  $('gps').onclick=async e=>{
    const button=e.currentTarget
    button.disabled=true
    button.textContent='正在定位…'
    try{
      const point=await geolocation()
      if(dialog.open&&button.isConnected)save({...point,name:'定位选点'})
    }catch(err){
      if(dialog.open&&button.isConnected){
        $('gps-hint').textContent=err.message
        $('gps-hint').hidden=false
      }
    }finally{
      button.disabled=false
      button.innerHTML=icon('locate-fixed')+'我的位置'
    }
  }
}
$('from').onclick=()=>choosePlace('from')
$('to').onclick=()=>choosePlace('to')
$('time').onclick=()=>{
  const now=Date.now()
  const inputDate=ms=>new Date(ms+8*3600000).toISOString().slice(0,16)
  modal('出发时间',`<p>可预约未来 7 天内的行程，使用北京时间。</p>
    <div class="row">${[0,10,30].map(m=>`<button type="button" data-minutes="${m}" class="quick" aria-pressed="${!m&&!draft.departAt}">${m?m+' 分钟后':'现在出发'}</button>`).join('')}</div>
    <label for="when">自选时间</label><input id="when" type="datetime-local" min="${inputDate(now)}" max="${inputDate(now+7*86400000)}" value="${draft.departAt?inputDate(draft.departAt):''}">
    <button class="primary">确定</button>`,()=>{
      const when=$('when').value?Date.parse($('when').value+':00+08:00'):0
      if(when&&when<Date.now()-minute)return error('出发时间已过，请重新选择。')
      draft.departAt=when
      renderDraft()
      dialog.close()
    })
  for(const b of content.querySelectorAll('[data-minutes]'))b.onclick=()=>{
    for(const option of content.querySelectorAll('[data-minutes]'))option.setAttribute('aria-pressed',option===b)
    $('when').value=+b.dataset.minutes?inputDate(Date.now()+minute*b.dataset.minutes):''
  }
  $('when').oninput=()=>content.querySelectorAll('[data-minutes]').forEach(b=>b.setAttribute('aria-pressed',false))
}
$('seats').onclick=()=>{
  modal(isDriver()?'可载人数':'乘车人数',`<p>${isDriver()?'请选择空座数，不包含车主本人。':'请选择同行总人数，包含你自己。'}</p>
    <div class="choice-row">${[1,2,3,4].map(n=>`<button type="button" aria-pressed="${draft.seats===n}" data-n="${n}">${n} 人</button>`).join('')}</div>`)
  for(const b of content.querySelectorAll('[data-n]'))b.onclick=()=>{
    draft.seats=Number(b.dataset.n)
    renderDraft()
    dialog.close()
  }
}
$('note').onclick=()=>{
  modal('行程备注',`<textarea id="message" rows="4" maxlength="120" aria-label="行程备注" placeholder="${isDriver()?'例如：白色轿车，在南门外等':'例如：带一件行李，在南门外等'}">${esc(draft.note)}</textarea>
    <p class="sub">双方确认同行后，对方可以看到这条备注。</p><button class="primary">保存</button>`,()=>{
    draft.note=$('message').value.trim()
    renderDraft()
    dialog.close()
  })
}
function summary(trip){
  return `<div class="mini-stops"><div><i></i>${esc(trip.from.name)}</div><div><i></i>${esc(trip.to.name)}</div></div>
    <div class="inline">${icon('clock-3')}${timeLabel(trip.departAt)}<span>·</span>${icon('users-round')}${trip.role==='driver'?'可载 ':''}${trip.seats} 人</div>`
}
let lastEmail='', resendAt=0
function login(continueTo){
  modal('校内邮箱登录',`<p>首次登录后，填写昵称和微信号或手机号即可注册。</p>
    <label for="email">交大邮箱</label>
    <input id="email" type="email" required maxlength="76" autocomplete="email" autocapitalize="none" placeholder="你的账号@sjtu.edu.cn" value="${esc(lastEmail)}">
    <label for="code">邮箱验证码</label>
    <div class="code-entry">
      <input id="code" required inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="6 位验证码">
      <button type="button" id="send-code" class="secondary">获取验证码</button>
    </div>
    <p id="mail-status" role="status" hidden>验证码已发送，5 分钟内有效。</p>
    <button class="primary">验证并继续</button>
    <div class="privacy">${icon('shield-check')}校内邮箱不会展示给同行者</div>`,async()=>{
    const data={email:email.value,code:code.value}
    if(await send('auth/verify',data)&&dialog.open&&code.isConnected){
      clearTimeout(timer)
      continueTo()
    }
  })
  const email=$('email'), code=$('code'), button=$('send-code')
  let timer
  function countdown(){
    clearTimeout(timer)
    const seconds=Math.ceil((resendAt-Date.now())/1000)
    button.disabled=seconds>0&&email.value.trim().toLowerCase()===lastEmail
    button.textContent=button.disabled?seconds+' 秒后重发':'获取验证码'
    if(button.disabled)timer=setTimeout(countdown,1000)
  }
  countdown()
  dialog.addEventListener('close',()=>clearTimeout(timer),{once:true})
  email.oninput=()=>{
    $('mail-status').hidden=true
    code.value=''
    countdown()
  }
  button.onclick=async()=>{
    if(busy||!email.reportValidity())return
    email.readOnly=button.disabled=true
    button.textContent='发送中…'
    $('mail-status').hidden=true
    const sent=await send('auth/code',{email:email.value})
    email.readOnly=false
    if(sent){
      lastEmail=email.value.trim().toLowerCase()
      resendAt=Date.now()+minute
      if(dialog.open&&button.isConnected){
        $('mail-status').hidden=false
        code.value=''
        code.focus()
      }
    }
    if(button.isConnected&&dialog.open)countdown()
  }
}
function details(submit){
  if(!state.user)return login(()=>details(submit))
  const {email,contact}=state.user
  const needsVehicle=submit&&isDriver()
  const pending=!state.ride&&readDraft(email)
  const person=pending||state.user
  const title=submit?'确认行程':contact?'我的资料':'完善资料'
  let action=contact?'保存资料':'完成注册'
  if(submit)action=contact?(isDriver()?'确认发布行程':'确认发布约车'):'完成注册并发布'
  if(submit&&target)action=isDriver()?'发布并邀请乘客':'发布并申请同行'
  modal(title,`<p class="account-email">${icon('shield-check')}${esc(email)}</p>
    ${submit?summary(draft):''}
    ${pending?'<p>已恢复上次未保存的输入。</p>':''}
    <label for="nickname">昵称</label><input id="nickname" maxlength="20" required autocomplete="nickname" placeholder="怎么称呼你？" value="${esc(person.name)}">
    <label for="contact">微信号或手机号</label><input id="contact" maxlength="20" required autocomplete="off" autocapitalize="none" placeholder="填写微信号或 11 位手机号" value="${esc(person.contact)}">
    ${needsVehicle?`<div class="vehicle-fields">
      <div><label for="plate">车牌号</label>
        <input id="plate" required maxlength="16" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="沪A12345"></div>
      <div><label for="car-color">车身颜色</label>
        <input id="car-color" required maxlength="10" autocomplete="off" list="colors" placeholder="如白色">
        <datalist id="colors">${['白色','黑色','灰色','银色','蓝色','红色','绿色','棕色','金色','黄色','紫色','橙色'].map(c=>'<option value="'+c+'"></option>').join('')}</datalist></div>
    </div>`:''}
    <div class="privacy">${icon('shield-check')}${needsVehicle?'车牌和颜色只向本趟已确认的乘客展示':'双方确认后，同行者可见昵称和联系方式'}</div>
    ${submit?`<p class="sub">${needsVehicle?'发车摘要在发车大厅可见，同学可直接上车，也可以在约车界面发布需求后互相申请。':'行程发布后，可从顺路推荐寻找车主或等待车主邀请。'}昵称和联系方式存入账号${needsVehicle?'，确认同行后可互相查看':''}。确认同行或上车后，本设备如已获定位授权，会立即向${isDriver()?'已确认的乘客':'车主'}共享位置。预约行程也一样，可随时停止。</p>`:''}
    ${state.ride?`<p class="sub">行程结束后可以修改资料。退出登录会保留当前行程${state.canShareLocation?'，并停止本次行程的位置共享':''}。</p>`:`<button class="primary">${action}</button>`}
    ${submit?'':'<button type="button" class="text-action" id="logout">退出登录</button>'}`,async()=>{
    if(state.ride)return
    const data={name:$('nickname').value.trim(),contact:$('contact').value.trim()}
    if(!data.name||!data.contact)return error('请填写昵称和联系方式。')
    if(submit){
      if(needsVehicle)data.vehicle={plate:$('plate').value.trim(),color:$('car-color').value.trim()}
      await send('rides',{...draft,...data,targetId:target?.item.id,departAt:draft.departAt||Date.now()})
    }else if(await send('profile',data)){
      dialog.close()
      toast(contact?'资料已保存':'注册成功')
    }
  })
  if($('logout'))$('logout').onclick=()=>send('auth/logout',{})
  if(state.ride){
    $('nickname').readOnly=$('contact').readOnly=true
    return
  }
  $('nickname').oninput=$('contact').oninput=()=>{
    writeDraft(email,{name:$('nickname').value,contact:$('contact').value})
  }
  dialog.addEventListener('close',()=>writeDraft(email,null),{once:true})
}
$('publish').onclick=()=>{
  if(draft.from.lat===draft.to.lat&&draft.from.lng===draft.to.lng)return toast('出发地和目的地不能相同，请重新选点。')
  if(draft.departAt&&draft.departAt<Date.now()-minute)return toast('出发时间已过，请重新选择。')
  details(true)
}
$('profile').onclick=()=>details(false)
$('trips').onclick=function trips(){
  if(!$('pick').hidden)closePick()
  toggleFull(false)
  if(!state.user)return login(trips)
  if(!state.user.contact)return details(false)
  const {ride}=state
  modal('我的行程',`
    <section class="current-trip">
      <h3>当前行程</h3>
      ${ride?`<span class="tag" id="trip-phase">${views.journey(state).phase}</span>
        <div class="pair"><div>${esc(ride.from.name)}</div><div>${esc(ride.to.name)}</div></div>
        <div id="trip-vehicle">${views.vehicleInfo(state)}</div>`
        :'<p>还没有进行中的行程</p>'}
      <button type="button" id="back-to-ride">${ride?'查看行程进度':'去发布'}${icon('arrow-right')}</button>
    </section>
    <section class="past-trips" aria-labelledby="history-title">
      <h3 id="history-title">历史行程</h3>
      <ul id="history-list"></ul>
      <p id="history-status" role="status"></p>
      <button type="button" id="history-more" class="secondary" hidden>加载更多</button>
    </section>`)
  $('back-to-ride').onclick=()=>{
    dialog.close()
    sheet.scrollTop=0
    $('ongoing').scrollTop=0
    if(ride)refresh()
    else $('from').focus()
  }
  const list=$('history-list'), status=$('history-status'), more=$('history-more')
  async function loadHistory(){
    more.hidden=true
    status.textContent='正在读取历史行程…'
    try{
      const {items,hasMore}=await request('history',{offset:list.childElementCount})
      if(!dialog.open||list!==$('history-list'))return
      list.insertAdjacentHTML('beforeend',items.map(views.historyRow).join(''))
      status.textContent=list.childElementCount?'按北京时间显示。车主记录取最后一组乘客的完成时间。':'暂无已完成的同行记录。'
      more.textContent='加载更多'
      more.hidden=!hasMore
    }catch(e){
      if(!dialog.open||list!==$('history-list'))return
      status.textContent=e instanceof TypeError?'历史行程加载失败，请检查网络。':e.message
      more.textContent='重新加载'
      more.hidden=false
    }
  }
  more.onclick=loadHistory
  loadHistory()
}
$('help').onclick=()=>modal('使用帮助',`
  <h3>如何登录？</h3><p>用 @sjtu.edu.cn 邮箱接收验证码。首次登录需手动填写昵称和微信号或手机号。点击右上角头像可修改资料或退出登录。</p>
  <h3>如何顺路同行？</h3><p>选择乘客或车主，确认上车点、目的地、出发时间和人数。车主还需填写本次车牌号和车身颜色。双方确认后，乘客可在行程面板或「我的行程」查看车辆信息。</p>
  <h3>如何找到同行者？</h3><p>在「发车大厅」里乘客只能看到车主发车并可直接点「上车」。退出大厅回到约车界面后，乘客也可以选择「我是乘客」发布找车行程；同向、出发时间相差不超过 15 分钟、起终点各相距不超过 ${maxEndpointMeters} 米且空座充足时，双方会收到顺路推荐并可互相申请（10 分钟未处理或停止接单时失效）。</p>
  <h3>如何上车？</h3><p>车主计划出发前 10 分钟起，到达约定地点后点「我已到达上车点」。车主到达后，乘客或车主可逐组确认上车。所有人上车后由车主确认出发，不再接受新乘客。到站后乘客可分组完成，车主可结束整车行程。</p>
  <h3>怎样分享？</h3><p>车主在行程里点「分享微信群」，复制文案或链接。打开链接需登录校内邮箱，上车前可查看地点摘要、发车时间和余座，登录后可直接上车。</p>
  <h3>如何标记我的位置？</h3><p>${gpsIssue||'请允许浏览器和网站访问位置。'}点击地图右侧的定位按钮，无法自动定位时可以手动选点。选择「仅在地图显示」不会把位置发送给其他人。</p>
  <h3>怎么联系对方？</h3><p>匹配后，在对方的行程卡片上点「在线聊天」确认会合地点。车主与各组乘客单独聊天，每组保留最近 50 条消息，配对结束后删除。</p>
  <h3>谁能看到我的位置？</h3><p>确认同行后，发布行程的浏览器获得定位授权就会立即共享位置，预约行程也一样。车主的位置对所有已确认的乘客可见，乘客的位置仅车主可见。页面在前台时每 15 秒更新，最后的位置最多保留 5 分钟。</p>
  <h3>其他设备也会共享吗？</h3><p>其他设备可以查看行程和聊天，不会自动上传位置。任一设备确认「停止共享」，或发布行程的浏览器退出登录，都会清除位置并停止本次行程的共享。</p>
  <h3>地图覆盖哪里？</h3><p>地图覆盖闵行校区周边，蓝色路线和用时为估算，虚线表示直线距离，仅供约定上下车点。</p>
  <h3>行程保留多久？</h3><p>未匹配的行程在出发 15 分钟后失效，已匹配的行程最迟在出发 2 小时后清除。「我的行程」可查看当前行程和已完成的互助。历史仅显示身份、人数和完成时间。</p>
  <h3>出行提醒</h3><p>本站只验证校内邮箱，微信号和手机号由用户自行填写。上车前请自行核实对方身份及车辆信息。</p>
  <button class="primary">知道了</button>`,()=>dialog.close())
const views=rideViews(icon,esc,timeLabel)
const board=setupBoard({$,icon,views,modal,dialog,content,state:()=>state,login,request,join:joinShuttle,toast,error})
function openBoard(){
  if(!$('pick').hidden)closePick()
  toggleFull(false)
  board.open()
}
$('board').onclick=openBoard
$('open-board').onclick=openBoard
function joinShuttle(item){
  if(!state.user)return login(()=>joinShuttle(item))
  if(!item || item.reason)return
  const {email,contact}=state.user
  const pending=!state.ride&&readDraft(email)
  const person=pending||state.user
  const maxSeats=Math.min(4,item.seats)
  let seats=1
  modal('确认上车',views.routeRow(item,'')+
    `<label>上车人数</label>
    <div class="choice-row join-seats" id="join-seats" style="--cols:${maxSeats}">${Array.from({length:maxSeats},(_,i)=>`<button type="button" aria-pressed="${i===0}" data-n="${i+1}">${i+1} 人</button>`).join('')}</div>
    <label for="join-note">备注（选填）</label>
    <textarea id="join-note" rows="2" maxlength="120" placeholder="例如：在南门外等，带一件行李"></textarea>
    <label for="nickname">昵称</label><input id="nickname" maxlength="20" required autocomplete="nickname" placeholder="怎么称呼你？" value="${esc(person.name)}">
    <label for="contact">微信号或手机号</label><input id="contact" maxlength="20" required autocomplete="off" autocapitalize="none" placeholder="填写微信号或 11 位手机号" value="${esc(person.contact)}">
    <div class="privacy">${icon('shield-check')}上车后将跟随车主行程，双方可私聊并查看联系方式</div>
    <p class="sub">确认上车后即可查看车牌和颜色。已获定位授权的本设备会立即向车主共享位置，预约车次也一样，可随时停止。</p>
    <button class="primary">${contact?'确认上车':'完成注册并上车'}</button>`,async()=>{
      const data={
        driverId:item.id,
        seats,
        note:$('join-note').value.trim(),
        name:$('nickname').value.trim(),
        contact:$('contact').value.trim()
      }
      if(!data.name||!data.contact)return error('请填写昵称和联系方式。')
      if(await send('join',data)){
        dialog.close()
        sheet.scrollTop=0
        toast('上车成功，可以查看车辆信息和私聊车主了')
      }
    })
  for(const b of content.querySelectorAll('#join-seats [data-n]'))b.onclick=()=>{
    seats=Number(b.dataset.n)
    for(const option of content.querySelectorAll('#join-seats [data-n]'))option.setAttribute('aria-pressed',option===b)
  }
  $('nickname').oninput=$('contact').oninput=()=>{
    writeDraft(email,{name:$('nickname').value,contact:$('contact').value})
  }
  dialog.addEventListener('close',()=>writeDraft(email,null),{once:true})
}
let target=null
function resetTarget(restore=true) {
  if(restore && target)Object.assign(draft,target.saved)
  target=null
  $('target').hidden=true
  $('target-label').textContent=''
}
$('clear-target').onclick=()=>{ resetTarget();renderTrip() }
function propose(item){
  if(!item || item.reason)return
  if(!state.ride){
    const driver=item.role==='passenger'
    const saved=target?.saved || {...draft}
    target={item,saved}
    draft.role=driver?'driver':'passenger'
    draft.seats=driver?item.seats:1
    draft.note=''
    draft.departAt=item.departAt>Date.now()?item.departAt:0
    let exact=true
    for(const key of ['from','to']){
      const point=item[key].preset && places.find(p=>p.name===item[key].name)
      if(point)draft[key]=point
      else exact=false
    }
    $('target-label').textContent=(driver?'邀请乘客':'申请同行')+' · '+item.from.name+' → '+item.to.name+
      (exact?'。请核对时间、地点和人数。':'。对方使用了自选点，请自行选择上下车地点。')
    $('target').hidden=false
    dialog.close()
    toggleFull(false)
    sheet.scrollTop=0
    renderTrip()
    return
  }
  const inviting=state.ride.role==='driver'
  const rideId=state.ride.id
  modal(inviting?'邀请乘客同行':'申请同行',views.routeRow(item,'')+
    '<p>对方同意后即占座、交换联系方式并开放私聊。已获定位授权的发布设备会立即共享位置，包括预约行程。申请最长保留 10 分钟。</p>'+
    '<button class="primary">确认发送</button>', async()=>{
      if(await send('request',{rideId,peerId:item.id})){
        dialog.close()
        sheet.scrollTop=0
        toast('申请已发出，请等待对方确认')
      }
    })
}
function decide(id,decision){
  const r=state.requests.find(item=>item.id===id)
  if(!r)return refresh()
  const rideId=state.ride.id
  const [title,text]={
    accept:['同意同行','同意后按整组人数扣座，双方可私聊和查看联系方式，乘客可查看车牌和颜色。已获定位授权的发布设备会立即共享位置，包括预约行程。可随时停止共享。'],
    decline:['婉拒申请','这两条行程之间将不再互相推荐。'],
    withdraw:['撤回申请','对方将无法再同意这次申请，你可以继续寻找其他同行者。']
  }[decision]
  modal(title,views.routeRow(r.peer,'')+'<p>'+text+'</p><button class="primary">'+title+'</button>',async()=>{
    if(await send('respond',{rideId,requestId:id,decision})){
      dialog.close()
      sheet.scrollTop=0
      toast(decision==='accept'?'同行已确认，可以私聊了':decision==='decline'?'已婉拒':'已撤回')
    }
  })
}
function step(action,peerId){
  const rideId=state.ride.id
  const peer=state.peers.find(p=>p.id===peerId)
  const who=peer?esc(peer.name)+'（'+peer.seats+' 人）':state.ride.seats===1?'你':'你们一行 '+state.ride.seats+' 人'
  const [title,body]={
    arrive:['确认到达','确认已到达约定上车点？同行者会看到你的状态。'],
    boarded:['确认上车','请确认'+who+'已经全部上车。'],
    depart:['确认出发','请核对本车乘客已全部上车。出发后停止接单，未处理的申请将失效。'],
    unpair:['解除同行','确认解除与'+esc(peer?.name||'对方')+'的同行关系？将释放座位、删除这组私聊，双方保留各自的行程。']
  }[action]
  modal(title,'<p>'+body+'</p><button class="primary">'+title+'</button>',async()=>{
    if(await send(action,{rideId,peerId})){dialog.close();sheet.scrollTop=0}
  })
}
const unread=new Set()
function renderMessages(peer){
  const list=$('messages')
  const lastId=Number(list.dataset.last||0)
  const added=peer.messages.filter(m=>m.id>lastId)
  if(!added.length)return
  const atBottom=list.scrollHeight-list.scrollTop-list.clientHeight<40
  if(!lastId)list.replaceChildren()
  list.insertAdjacentHTML('beforeend',added.map(m=>{
    const mine=m.senderId===state.ride.id
    return `<div class="${mine?'outgoing':'incoming'}">
      <small>${mine?'我':esc(peer.name)} · ${timeLabel(m.sentAt)}</small>
      <div>${esc(m.text)}</div></div>`
  }).join(''))
  while(list.childElementCount>peer.messages.length)list.firstElementChild.remove()
  const last=added.at(-1)
  if(!lastId||atBottom||last.senderId===state.ride.id)list.scrollTop=list.scrollHeight
  list.dataset.last=last.id
}
function openChat(peer){
  const rideId=state.ride.id
  modal('与'+peer.name+'聊天',`
    <div id="messages" data-peer="${peer.id}" role="log" aria-label="聊天记录" tabindex="0">
      <p>只有你们两人能看到消息。<br>发条消息，确认上车时间和地点吧。</p>
    </div>
    <div class="composer">
      <input id="chat-text" maxlength="300" required autocomplete="off" enterkeyhint="send" aria-label="聊天消息" placeholder="输入消息…">
      <button class="primary">发送</button>
    </div>`,async()=>{
      const input=$('chat-text')
      const text=input.value.trim()
      if(!text)return error('请输入消息。')
      $('error').hidden=true
      if(await send('messages',{rideId,peerId:peer.id,text})){
        if(input.value.trim()===text)input.value=''
        input.focus()
      }
    })
  renderMessages(peer)
  $('chat-text').focus()
  dialog.addEventListener('close',()=>{
    if(dialog.open)return
    content.replaceChildren()
    $('dialogForm').onsubmit=null
  },{once:true})
}
function syncChats(previous){
  const active=dialog.open&&$('messages')
  const peerId=active&&Number(active.dataset.peer)
  if(active&&!state.peers.some(p=>p.id===peerId))dialog.close()
  for(const peer of state.peers){
    if(peer.id===peerId){
      renderMessages(peer)
      continue
    }
    const last=peer.messages.at(-1)
    const before=previous.peers.find(p=>p.id===peer.id)
    if(last?.senderId===peer.id&&last.id!==before?.messages.at(-1)?.id){
      unread.add(peer.id)
      $('chat-'+peer.id).textContent='新消息'
      if(previous.ride)toast(peer.name+' 发来了新消息')
    }
  }
}
function renderOngoing(){
  const {ride,peers,remainingSeats,share}=state
  if(!ride)return
  const driver=ride.role==='driver'
  const {phase,title,hint,next,timeline,departed}=views.journey(state)
  const info=driver?(departed?'已停止接单':'余 '+remainingSeats+' 座'):'共 '+ride.seats+' 人'
  $('ongoing').innerHTML=`
    <div class="row"><div class="tag ${peers.length?'matched':''}">${icon(peers.length?'circle-check':'radar')}${phase}</div>
      <span class="sub">${driver?'车主':'乘客'} · ${info}</span></div>
    <h2>${title}</h2>
    ${views.vehicleInfo(state)}
    <p class="journey-hint">${hint}</p>
    ${timeline}
    ${summary(ride)}
    ${ride.note?'<p>我的备注 · '+esc(ride.note)+'</p>':''}
    ${next}
    ${peers.length?`<div class="row location-status">
      ${icon('locate-fixed')}<p id="location-status" role="status"></p>
      <button id="stop-location">停止共享</button>
    </div>`:''}
    ${peers.map((peer,i)=>`<div class="person-info">
      <div class="row"><strong id="name-${peer.id}">${esc(peer.name)}</strong>
        <button data-chat="${i}" aria-labelledby="chat-${peer.id} name-${peer.id}">${icon('message-square-text')}<span id="chat-${peer.id}">${unread.has(peer.id)?'新消息':'在线聊天'}</span></button>
      </div>
      <p class="sub">${timeLabel(peer.departAt)} · ${driver?peer.seats+' 人':'车主'}<br>${esc(peer.from.name)} → ${esc(peer.to.name)}</p>
      ${peer.note?'<p>'+esc(peer.note)+'</p>':''}
      <div class="row"><button data-copy="${i}" title="复制联系方式">${icon('copy')}${esc(peer.contact)}</button>
        <span class="sub" id="position-${peer.id}"></span>
      </div>
      ${views.peerActions(ride,peer,departed)}
    </div>`).join('')}
    ${share?`<div class="flow-tools">
      <button class="secondary" id="browse">${icon('route')}打开发车大厅</button>
      <button class="secondary" id="share">${icon('copy')}分享微信群</button></div>`:
      !departed&&!driver&&!peers.length?`<div class="flow-tools">
      <button class="secondary" id="browse">${icon('route')}去发车大厅看看</button></div>`:''}
    ${views.applications(state)}
    ${departed?'':'<button class="text-action" id="cancel">取消行程</button>'}`
  if($('cancel'))$('cancel').onclick=()=>finish(false)
  if($('complete'))$('complete').onclick=()=>finish(true)
  if($('browse'))$('browse').onclick=()=>board.open()
  if($('share'))$('share').onclick=board.share
  for(const b of $('ongoing').querySelectorAll('[data-step]'))b.onclick=()=>step(b.dataset.step,Number(b.dataset.peer))
  for(const b of $('ongoing').querySelectorAll('[data-decision]'))b.onclick=()=>decide(Number(b.dataset.request),b.dataset.decision)
  for(const b of $('ongoing').querySelectorAll('[data-propose]'))b.onclick=()=>propose(state.suggestions.find(item=>item.id===Number(b.dataset.propose)))
  if(!peers.length)return
  $('stop-location').onclick=()=>modal('停止共享位置',`
    <p>将立即清除你的位置，本次行程不再共享。你仍可与对方聊天。</p>
    <button class="primary">确认停止共享</button>`,async()=>{
      if(await send('location',{rideId:ride.id,clear:true}))dialog.close()
    })
  for(const b of $('ongoing').querySelectorAll('[data-chat]'))b.onclick=()=>{
    const peer=state.peers[b.dataset.chat]
    unread.delete(peer.id)
    $('chat-'+peer.id).textContent='在线聊天'
    openChat(peer)
  }
  for(const b of $('ongoing').querySelectorAll('[data-copy]'))b.onclick=async()=>{
    const value=peers[b.dataset.copy].contact
    try{await navigator.clipboard.writeText(value);toast('联系方式已复制')}
    catch{modal('联系方式',`<p>长按或选中文本复制</p><input id="manual-copy" readonly value="${esc(value)}">`);$('manual-copy').select()}
  }
}
function finish(complete){
  const title=complete?'完成行程':'取消行程'
  const msg=complete?(state.ride.role==='driver'?'确认所有乘客均已到达？本车的所有行程将结束。':'确认已到达目的地？行程结束后将停止位置共享。'):'取消后将删除本次行程，出发前释放座位，同行者可重新寻找。'
  modal(title,`<p>${msg}</p><button class="primary ${complete?'':'warning'}">确认${title}</button>`,async()=>{
    if(await send(complete?'complete':'cancel',{})){
      dialog.close()
      toast(complete?'行程已完成，祝你今天顺利！':'行程已取消')
    }
  })
}
function showLocationStatus(){
  const {ride,peers}=state
  if(!peers.length)return
  const shared=ride.role==='driver'?'正在向匹配乘客共享位置':'正在向车主共享位置'
  const label=ride.locationOff?'本次行程已停止共享位置':
    !state.canShareLocation?(ride.location?'位置由发布行程的设备共享':'仅发布行程的设备可共享位置'):
    gpsIssue||locationIssue||(ride.location?shared:'正在获取你的位置…')
  if($('location-status').textContent!==label)$('location-status').textContent=label
  $('stop-location').hidden=!!ride.locationOff
}
function stopLocating(){
  clearInterval(locationTimer)
  locationTimer=undefined
  locationIssue=''
}
function startLocating(){
  const {ride,peers}=state
  if(!peers.length||!state.canShareLocation||document.hidden||gpsIssue||locationTimer)return
  const driverId=ride.role==='driver'?ride.id:peers[0].id
  const timer=locationTimer=setInterval(update,15000)
  let pending=false
  async function update(){
    if(pending||document.hidden)return
    pending=true
    try{
      const point=await geolocation()
      if(timer!==locationTimer||document.hidden)return
      const current=++revision
      const next=await request('location',{...point,rideId:ride.id,driverId})
      if(timer!==locationTimer)return
      locationIssue=''
      if(current===revision&&!busy)sync(next)
    }catch(e){
      if(timer!==locationTimer)return
      if(e.code===1)clearInterval(timer)
      locationIssue=e.code===1?'定位权限未开启，允许后请刷新页面。':
        e instanceof TypeError||e.name==='TimeoutError'?'位置更新失败，稍后重试。':e.message
    }finally{
      pending=false
      showLocationStatus()
    }
  }
  update()
}
function flowKey(s){
  return JSON.stringify([s.ride?.phase,s.peers.map(p=>p.phase),s.share,s.arrivalReady,s.requests,s.suggestions])
}
function sync(next){
  const previous=state
  if(previous.user&&previous.user.email!==next.user?.email){
    stopLocating()
    writeDraft(previous.user.email,null)
    location.reload()
    return
  }
  state=next
  if(!previous.user&&next.user){
    $('profile').querySelector('span').hidden=true
    $('profile').querySelector('img').hidden=false
    $('profile').setAttribute('aria-label','我的资料')
    if(!busy&&dialog.open&&$('email'))dialog.close()
  }
  const tripChanged=previous.ride?.id!==next.ride?.id
  const paired=next.peers.map(p=>p.id).join()!==previous.peers.map(p=>p.id).join()
  if(tripChanged||paired||!next.canShareLocation)stopLocating()
  if((tripChanged||paired)&&!$('pick').hidden)closePick()
  if(tripChanged){
    unread.clear()
    if(dialog.open&&!$('email'))dialog.close()
    resetTarget(false)
    $('book').hidden=!!next.ride
    $('ongoing').hidden=!next.ride
    if(next.ride){
      const {role,from,to,seats}=next.ride
      Object.assign(draft,{role,from,to,seats})
      writeDraft(next.user.email,null)
    }else{
      draft.note=''
      draft.departAt=0
      $('ongoing').replaceChildren()
      if(!busy)toast('上次行程已结束或过期')
    }
    sheet.scrollTop=0
  }
  if(paired&&previous.ride&&next.ride)toast(next.peers.length>previous.peers.length?'同行已确认，可以私聊了':'同行信息已更新')
  if(!tripChanged&&!paired&&!busy){
    const fresh=next.requests.some(r=>!r.outgoing&&!previous.requests?.some(old=>old.id===r.id))
    if(fresh)toast('收到新的同行申请，请在我的行程中确认')
    else if(next.requests.length<previous.requests?.length)toast('有申请已失效、撤回或被婉拒')
  }
  if(!tripChanged&&previous.counts?.driver!==next.counts?.driver)renderDraft()
  if(tripChanged||paired||flowKey(previous)!==flowKey(next))renderOngoing()
  // 小屏滚动的是内层面板。进度变化后让车辆和下一步重新可见，位置轮询不打断阅读。
  if(tripChanged||paired||previous.ride?.phase!==next.ride?.phase||
      next.peers.some((p,i)=>p.phase!==previous.peers[i]?.phase)){
    sheet.scrollTop=0
    $('ongoing').scrollTop=0
  }
  if(dialog.open&&$('trip-phase')&&next.ride){
    $('trip-phase').textContent=views.journey(next).phase
    if(paired)$('trip-vehicle').innerHTML=views.vehicleInfo(next)
  }
  if($('share-text')&&dialog.open){
    if(!next.share)dialog.close()
    else if(previous.share?.seats!==next.share.seats)board.share()
  }
  syncChats(previous)
  startLocating()
  showLocationStatus()
  if(tripChanged)renderTrip()
  for(const peer of next.peers)$('position-'+peer.id).textContent=peer.location?'位置已共享':'暂无位置'
  if(!tripChanged&&!paired&&next.ride?.location?.updatedAt===previous.ride?.location?.updatedAt&&
     next.peers.every((p,i)=>p.location?.updatedAt===previous.peers[i].location?.updatedAt))return
  const firstLocation=(!previous.ride?.location&&next.ride?.location)||next.peers.some((p,i)=>p.location&&!previous.peers[i]?.location)
  displayPeople(next.ride,next.peers,tripChanged||paired||firstLocation)
}
async function request(action,data){
  if(data&&state.ride)data={rideId:state.ride.id,...data}
  const options=data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{}
  if(data&&state.user)options.headers['X-Account']=state.user.email
  if(AbortSignal.timeout)options.signal=AbortSignal.timeout(12000)
  const response=await fetch('/api/'+action,options)
  const result=await response.json()
  if(!response.ok)throw Object.assign(new Error(result.error),{status:response.status})
  return result
}
let revision=0, offline=false
async function send(action,data){
  if(busy)return false
  busy=true
  revision++
  if($('error'))$('error').hidden=true
  const button=content.querySelector('.primary')
  if(button)button.disabled=true
  try{
    const next=await request(action,data)
    if(action==='auth/verify'||action==='auth/logout')sessions?.postMessage('changed')
    if(action!=='auth/code')sync(next)
    return true
  }catch(e){
    if(e.status===401||e.status===409)setTimeout(refresh,0)
    error(e instanceof TypeError||e.name==='TimeoutError'?'网络连接失败，请稍后再试。':e.message)
    return false
  }finally{
    busy=false
    if(button)button.disabled=false
    schedule()
  }
}
function schedule(){
  clearTimeout(refreshTimer)
  if(!document.hidden)refreshTimer=setTimeout(refresh,state.ride?4000:30000)
}
async function refresh(){
  if(busy)return
  const current=++revision
  try{
    const next=await request('state')
    if(current!==revision)return
    sync(next)
    if(offline)toast('连接已恢复')
    offline=false
  }catch{
    if(!offline)toast('暂时无法获取行程，将自动重试')
    offline=true
  }finally{schedule()}
}
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden){
    showDate()
    refresh()
  }else{
    clearTimeout(refreshTimer)
    stopLocating()
  }
})
const resize=new ResizeObserver(()=>{
  if(!sheet.offsetHeight)return
  document.documentElement.style.setProperty('--sheet',sheet.offsetHeight+'px')
  fit()
})
resize.observe(sheet)
showDate()
renderTrip()
refresh().then(board.followLink)
