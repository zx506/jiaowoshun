import {places, setRoute, pick, closePick, toggleFull, displayPeople, locate, inArea, fit, icon, escapeText as esc} from './map.js'
import {readDraft, writeDraft} from './profile.js'

const $ = id=>document.getElementById(id)
const dialog = document.querySelector('dialog')
const sheet = $('sheet')
const content = $('content')
const minute=60000
const draft={role:'passenger',from:places[0],to:places[1],seats:1,departAt:0,note:''}
let state={ride:null,peers:[],user:null}, busy=false, toastTimer, refreshTimer, locationTimer
const sessions=window.BroadcastChannel&&new BroadcastChannel('jiaowoshun.session')
if(sessions)sessions.onmessage=()=>refresh()
let sharing=false, reading=false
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
  $('publish').querySelector('span').textContent=isDriver()?'发布车主行程':'寻找顺风车'
}
function renderTrip(){
  const {from,to}=state.ride||draft
  renderDraft()
  setRoute(from,to)
}
for(const role of ['driver','passenger'])$(role).onclick=()=>{
  if(role!==draft.role){
    draft.role=role
    draft.seats=1
    renderDraft()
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
      if(!inArea(p))reject(new Error('你在闵行校区周边地图范围外，请手动选点。'))
      else resolve(p)
    },e=>{
      const reason=e.code===1?'定位权限未开启。请允许手机浏览器和这个网站使用位置。':
        e.code===3?'定位超时。请到信号较好的地方重试。':'手机暂时无法获取位置，请检查系统定位服务。'
      reject(new Error(reason))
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
  modal(title,`<div class="search">${icon('search')}<input id="search" type="search" placeholder="搜索校门、公寓或地铁站" aria-label="搜索常用地点"></div>
    <div class="row tools">
      <button type="button" class="secondary" id="gps" ${gpsIssue?'hidden':''}>${icon('locate-fixed')}我的位置</button>
      <button type="button" class="secondary" id="pin">${icon('map-pinned')}地图选点</button>
    </div>
    <p id="gps-hint" role="status" ${gpsIssue?'':'hidden'}>${gpsIssue}</p>
    <h3>常用地点</h3><div class="list" id="places"></div>`)
  const filter=()=>{
    const query=$('search').value.trim()
    $('places').innerHTML=places.map((p,i)=>{
      if(!(p.name+p.detail).includes(query))return ''
      const active=draft[key].lat===p.lat&&draft[key].lng===p.lng
      return `<button type="button" data-index="${i}" class="${active?'selected':''}">${icon(p.name.includes('地铁')?'train-front':'map-pin')}<span>${p.name}<small>${p.detail}</small></span>${active?icon('check'):''}</button>`
    }).join('')||'<p>常用地点里没有找到，可以在地图上选点。</p>'
  }
  $('search').oninput=filter
  filter()
  $('places').onclick=e=>{
    const button=e.target.closest('button')
    if(button)save(places[button.dataset.index])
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
    <p class="sub">匹配成功后，对方可以看到这条备注。</p><button class="primary">保存</button>`,()=>{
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
  const pending=!state.ride&&readDraft(email)
  const person=pending||state.user
  const title=submit?'确认行程':contact?'我的资料':'完善资料'
  let action=contact?'保存资料':'完成注册'
  if(submit)action=contact?(isDriver()?'确认发布行程':'确认发布约车'):'完成注册并发布'
  modal(title,`<p class="account-email">${icon('shield-check')}${esc(email)}</p>
    ${submit?summary(draft):''}
    ${pending?'<p>已恢复上次未保存的输入。</p>':''}
    <label for="nickname">昵称</label><input id="nickname" maxlength="20" required autocomplete="nickname" placeholder="怎么称呼你？" value="${esc(person.name)}">
    <label for="contact">微信号或手机号</label><input id="contact" maxlength="20" required autocomplete="off" autocapitalize="none" placeholder="填写微信号或 11 位手机号" value="${esc(person.contact)}">
    <div class="privacy">${icon('shield-check')}匹配后，同行者可见昵称和联系方式</div>
    ${submit?'<p class="sub">发布后，昵称和联系方式将保存到账号。</p>':''}
    ${state.ride?'<p class="sub">行程结束后可以修改资料。退出登录会保留当前行程。</p>':`<button class="primary">${action}</button>`}
    ${submit?'':'<button type="button" class="text-action" id="logout">退出登录</button>'}`,async()=>{
    if(state.ride)return
    const data={name:$('nickname').value.trim(),contact:$('contact').value.trim()}
    if(!data.name||!data.contact)return error('请填写昵称和联系方式。')
    if(submit){
      await send('rides',{...draft,...data,departAt:draft.departAt||Date.now()})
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
  sheet.scrollTop=0
  if(!state.user)return login(trips)
  if(!state.user.contact)return details(false)
  if(!state.ride){
    modal('我的行程',`<div class="empty">${icon('route')}<h3>还没有进行中的行程</h3><p>发布后可以在这里查看匹配进度。</p></div><button class="primary">去发布</button>`,()=>dialog.close())
  }else refresh()
}
$('help').onclick=()=>modal('使用帮助',`
  <h3>如何登录？</h3><p>用 @sjtu.edu.cn 邮箱接收验证码。首次登录需手动填写昵称和微信号或手机号。点击右上角头像可修改资料或退出登录。</p>
  <h3>如何顺路同行？</h3><p>选择乘客或车主，确认上车点、目的地、出发时间和人数。匹配成功后，同行者才能看到你的联系方式。</p>
  <h3>如何匹配？</h3><p>行程方向一致、两边出发时间相差不超过 15 分钟，起点之间和终点之间各相距 800 米以内，且车上空座足够，即可自动配对。请联系对方确认上车位置和时间。</p>
  <h3>如何标记我的位置？</h3><p>${gpsIssue||'请允许浏览器和网站访问位置。'}点击地图右侧的定位按钮，无法自动定位时可以手动选点。选择「仅在地图显示」不会把位置发送给其他人。</p>
  <h3>如何查看对方的位置？</h3><p>匹配后点击「共享我的位置」，可以手动标记并发送一次位置，或在 HTTPS 下开启持续定位。页面在前台时每 15 秒更新一次，停止共享后撤销。地图覆盖闵行校区周边，蓝色路线和用时为估算，虚线表示直线距离，仅供约定上下车点。</p>
  <h3>行程保留多久？</h3><p>未匹配的行程在出发 15 分钟后失效，已匹配的行程最迟在出发 2 小时后清除。在其他设备上用同一邮箱登录，即可查看当前行程。</p>
  <h3>出行提醒</h3><p>本站只验证校内邮箱，微信号和手机号由用户自行填写。上车前请自行核实对方身份及车辆信息。</p>
  <button class="primary">知道了</button>`,()=>dialog.close())
function renderOngoing(){
  const {ride,peers,remainingSeats}=state
  if(!ride)return
  const matched=peers.length>0
  const driver=ride.role==='driver'
  const info=driver?'还可载 '+remainingSeats+' 人':'共 '+ride.seats+' 人'
  const shared=sharing||ride.location
  const driverId=driver?ride.id:peers[0]?.id
  $('ongoing').innerHTML=`
    <div class="row"><div class="tag ${matched?'matched':''}">${icon(matched?'circle-check':'radar')}${matched?'已匹配':'正在匹配'}</div>
      <span class="sub">${driver?'车主':'乘客'} · ${info}</span></div>
    <h2>${matched?(driver?'已匹配 '+peers.length+' 组乘客':'已找到顺路车主'):(driver?'正在寻找同行乘客':'正在寻找顺路车主')}</h2>
    <p>${matched?'请联系对方，确认上车时间和地点。':'有合适的行程时将自动配对，页面会自动更新。'}</p>
    ${summary(ride)}
    ${ride.note?'<p>我的备注 · '+esc(ride.note)+'</p>':''}
    ${peers.map((peer,i)=>`<div class="person-info">
      <div class="row"><strong>${esc(peer.name)}</strong><span class="sub">${timeLabel(peer.departAt)} · ${driver?peer.seats+' 人':'车主'}</span></div>
      <p class="sub">${esc(peer.from.name)} → ${esc(peer.to.name)}</p>
      ${peer.note?'<p>'+esc(peer.note)+'</p>':''}
      <div class="row"><button data-copy="${i}" title="复制联系方式">${icon('copy')}${esc(peer.contact)}</button>
      <span class="sub">${peer.location?'位置已共享':'暂未共享位置'}</span></div>
      </div>`).join('')}
    ${matched?`<div class="trip-actions"><button class="secondary" id="share">${icon('locate-fixed')}${shared?'停止共享位置':'共享我的位置'}</button>
    <button class="primary" id="complete">完成行程</button></div>`:''}
    <button class="text-action" id="cancel">取消行程</button>`
  $('cancel').onclick=()=>finish(false)
  if(!matched)return
  $('complete').onclick=()=>finish(true)
  $('share').onclick=async()=>{
    if(shared){
      stopSharing()
      await send('location',{clear:true})
      renderOngoing()
    }else{
      const canLocate=!gpsIssue
      modal('共享我的位置',`<p>${driver?'本次行程中匹配的所有乘客':'本次匹配的车主'}可以在地图上看到你的位置。最后一次发送的位置最多保留 5 分钟，随时可以停止共享。</p>
        <p class="share-tip">${gpsIssue||'开启持续定位时请保持页面在前台，也可以只发送一个地图位置。'}</p>
        ${canLocate?'<button class="primary">开启持续定位</button>':''}
        <button type="button" class="${canLocate?'secondary':'primary'}" id="sharePoint">在地图上标记位置</button>`,async()=>{
        if(!canLocate||reading)return
        const button=content.querySelector('button')
        button.disabled=true
        button.textContent='正在定位…'
        const started=await sendLocation(button,driverId)
        if(started&&state.peers.length){
          dialog.close()
          sharing=true
          locationTimer=setInterval(()=>{if(!document.hidden)sendLocation()},15000)
        }else{
          button.disabled=false
          button.textContent='开启持续定位'
        }
      })
      $('sharePoint').onclick=()=>{
        dialog.close()
        pick('share',async({lat,lng})=>{
          if(await send('location',{lat,lng,driverId}))toast('位置已发送，5 分钟后自动清除')
        })
      }
    }
  }
  for(const b of $('ongoing').querySelectorAll('[data-copy]'))b.onclick=async()=>{
    const value=peers[b.dataset.copy].contact
    try{await navigator.clipboard.writeText(value);toast('联系方式已复制')}
    catch{modal('联系方式',`<p>长按或选中文本复制</p><input id="manual-copy" readonly value="${esc(value)}">`);$('manual-copy').select()}
  }
}
function finish(complete){
  const title=complete?'完成行程':'取消行程'
  const msg=complete?(state.ride.role==='driver'?'确认所有乘客均已到达？本车的所有行程将结束。':'确认已到达目的地？行程结束后将停止位置共享。'):'取消后将删除本次行程，已匹配的同学将重新等待配对。'
  modal(title,`<p>${msg}</p><button class="primary ${complete?'':'warning'}">确认${title}</button>`,async()=>{
    if(await send(complete?'complete':'cancel',{})){
      dialog.close()
      toast(complete?'行程已完成，祝你今天顺利！':'行程已取消')
    }
  })
}
function stopSharing(){
  sharing=false
  clearInterval(locationTimer)
}
async function sendLocation(button,driverId=state.peers[0]?.id){
  if(reading||busy||!state.peers.length)return false
  reading=true
  try{
    const id=state.ride.id
    const point=await geolocation()
    if(id!==state.ride?.id||!state.peers.length||(button?!dialog.open||!button.isConnected:!sharing))return false
    return await send('location',{...point,driverId})
  }catch(e){
    if(button)error(e.message)
    else toast('位置更新失败，稍后重试')
    return false
  }finally{reading=false}
}
function sync(next){
  const previous=state
  if(previous.user&&previous.user.email!==next.user?.email){
    stopSharing()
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
  if(tripChanged||!next.peers.length||(previous.ride?.location&&!next.ride?.location)||
     (next.ride?.role==='passenger'&&previous.peers[0]?.id!==next.peers[0]?.id))stopSharing()
  const paired=next.peers.map(p=>p.id).join()!==previous.peers.map(p=>p.id).join()
  const changed=tripChanged||paired||JSON.stringify(next.ride?.location)!==JSON.stringify(previous.ride?.location)||
    next.peers.some((p,i)=>p.location?.updatedAt!==previous.peers[i]?.location?.updatedAt)
  if(!changed)return
  if(paired&&previous.ride){
    if(dialog.open&&$('sharePoint'))dialog.close()
    if(!$('pick').hidden)closePick()
  }
  if(tripChanged){
    if(dialog.open)dialog.close()
    if(!$('pick').hidden)closePick()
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
  if(paired&&previous.ride&&next.ride)toast(next.peers.length>previous.peers.length?'匹配成功，快联系对方吧！':'同行信息已更新')
  renderOngoing()
  if(tripChanged)renderTrip()
  const firstLocation=(!previous.ride?.location&&next.ride?.location)||next.peers.some((p,i)=>p.location&&!previous.peers[i]?.location)
  displayPeople(next.ride,next.peers,tripChanged||paired||firstLocation)
}
async function request(action,data){
  if(data&&state.ride)data={...data,rideId:state.ride.id}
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
    refresh().then(()=>{if(sharing)sendLocation()})
  }else clearTimeout(refreshTimer)
})
const resize=new ResizeObserver(()=>{
  if(!sheet.offsetHeight)return
  document.documentElement.style.setProperty('--sheet',sheet.offsetHeight+'px')
  fit()
})
resize.observe(sheet)
showDate()
renderTrip()
refresh()
