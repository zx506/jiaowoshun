import {matchesPlace, maxEndpointMeters, nearEndpointMeters} from './places.js'
import {genderLabel} from './profile.js'

export function preferenceLabel(role, value) {
  const gender = genderLabel(value)
  return gender ? '仅限' + gender + (role === 'driver' ? '乘客' : '车主') : '不限'
}

function beijingTime(ms) {
  return new Date(ms + 8 * 3600000).toISOString().slice(0,16).replace('T',' ')
}

export function fareLabel(fare) {
  if (typeof fare !== 'number' || !Number.isFinite(fare) || fare < 0) return ''
  if (fare === 0) return '免费'
  return Number(fare.toFixed(2)) + ' 元'
}

export function fareSummary(fare) {
  const label = fareLabel(fare)
  return !label ? '' : fare === 0 ? '免费' : '车费 ' + label
}

// Public route summaries are already redacted by the server. Never format a full
// ride or peer as a share message.
export function shareText(share, link) {
  const when = beijingTime(share.departAt)
  const fare = fareSummary(share.fare)
  return [
    '🚗 交我顺｜发车大厅',
    share.from.name + ' → ' + share.to.name,
    when + ' 发车 · 余 ' + share.seats + ' 座' + (fare ? ' · ' + fare : ''),
    '交大邮箱登录后直接上车，余座以页面为准',
    link,
    'Doc Help Doc 🥤'
  ].join('\n')
}

export function boardResults(items, filters, now) {
  const {time, start, end} = filters
  const day = ms => Math.floor((ms + 8 * 3600000) / 86400000)
  const result = items.filter(item => {
    if (filters.preference && item.listedGender !== filters.preference) return false
    if (time === 'hour' && item.departAt > now + 3600000) return false
    if (time === 'today' && day(item.departAt) !== day(now)) return false
    if (time === 'tomorrow' && day(item.departAt) !== day(now) + 1) return false
    return matchesPlace(item.from.name,start) && matchesPlace(item.to.name,end)
  })
  result.sort((a,b) => a.departAt-b.departAt || a.id-b.id)
  return result
}

export function rideViews(icon, esc, timeLabel) {
  function vehicleInfo({ride, peers}) {
    const driving = ride.role === 'driver'
    const car = driving ? ride : peers.find(p => p.role === 'driver')
    if (!car) return ''
    if (!car.vehicle) return driving ? '' : '<p class="sub">车主未填写车辆信息，请通过在线聊天确认。</p>'
    const {plate,color,model} = car.vehicle
    const detail = [color,model].filter(Boolean).join(' · ')
    return `<div class="vehicle-info">
      <span>${icon('car-front')}${driving?'我的车辆':'同行车辆'}</span>
      <strong>${esc(plate)}</strong><b>${esc(detail)}</b>
    </div>`
  }
  function historyRow({role, seats, completedAt}) {
    const driver = role === 'driver'
    return `<li class="history-row">
      <span class="${driver?'offering':'seeking'}">${icon(driver?'car-front':'user-round')}${driver?'车主':'乘客'}</span>
      <div><strong>${driver?'搭载人数':'乘车人数'} ${Number(seats)} 人</strong>
        <time datetime="${new Date(completedAt).toISOString()}">${beijingTime(completedAt)} 完成</time></div>
      ${icon('circle-check')}
    </li>`
  }
  function routeRow(item, actions) {
    const driver = item.role === 'driver'
    const gender = genderLabel(item.listedGender)
    const who = driver ? '车主' : item.seats > 1 ? '乘客代表' : '乘客'
    const fare = driver ? fareSummary(item.fare) : ''
    const near = item.near == null ? '' : item.near ? `两端均在 ${nearEndpointMeters} 米内` : `至少一端相差 ${nearEndpointMeters}–${maxEndpointMeters} 米`
    return `<article class="ride-row">
      <div class="schedule"><strong>${timeLabel(item.departAt)}</strong>
        <div class="schedule-tags">
          ${fare?`<span class="fare-tag${item.fare===0?' free':''}">${fare}</span>`:''}
          <span class="${driver?'offering':'seeking'}">${driver?'车找人 · 余 '+item.seats+' 座':'人找车 · '+item.seats+' 人'}</span>
        </div>
      </div>
      <div class="pair"><div>${esc(item.from.name)}</div><div>${esc(item.to.name)}</div></div>
      <div class="match-tags"><span>${who} · ${gender||'性别未公开'}</span>
        ${item.preference?'<strong>'+preferenceLabel(item.role,item.preference)+'</strong>':''}</div>
      ${near?'<p class="proximity">'+near+'</p>':''}
      <div class="ride-actions">${actions}</div>
    </article>`
  }
  function boardingAction(item) {
    if (item.own) return '<button type="button" class="minor" data-mine>我的发车</button>'
    if (item.reason) return '<span class="sub">'+esc(item.reason)+'</span>'
    return `<button type="button" class="solid" data-join="${item.id}">上车${icon('arrow-right')}</button>`
  }
  function proposal(item) {
    if (item.own) return '<button type="button" class="minor" data-mine>我的行程</button>'
    if (item.reason) return '<span class="sub">'+esc(item.reason)+'</span>'
    return `<button type="button" class="solid" data-propose="${item.id}">${item.role==='driver'?'申请同行':'我可以捎'}${icon('arrow-right')}</button>`
  }
  function applications(state) {
    const {requests,suggestions} = state
    const incoming = requests.filter(r => !r.outgoing)
    const outgoing = requests.filter(r => r.outgoing)
    const group = (list, heading) => !list.length ? '' :
      `<h3>${heading} · ${list.length}</h3>`+list.map(r=>routeRow(r.peer,
        `<small>${timeLabel(r.expiresAt).split(' ').at(-1)} 前有效</small>`+
        (r.outgoing ? `<button type="button" class="minor" data-decision="withdraw" data-request="${r.id}">撤回</button>` :
          `<button type="button" class="minor" data-decision="decline" data-request="${r.id}">婉拒</button>
           <button type="button" class="solid" data-decision="accept" data-request="${r.id}">同意同行</button>`)
      )).join('')
    return group(incoming,'收到的申请') + group(outgoing,'等待对方回复') +
      (suggestions.length ? '<h3>顺路推荐</h3>'+suggestions.map(item=>routeRow(item,proposal(item))).join('') : '')
  }
  function journey(state) {
    const {ride,peers,arrivalReady,meetingAt} = state
    const driving = ride.role==='driver'
    const car = driving ? ride : peers[0]
    const departed = car?.phase==='departed'
    const allAboard = peers.length && peers.every(p=>p.phase==='boarded')
    const arrived = car?.phase==='arrived'
    const booked = peers.length>0
    const inCar = driving ? allAboard : ride.phase==='boarded'
    const step = departed ? 3 : inCar ? 2 : arrived ? 1 : 0
    const phase = departed ? '行程中' : booked ? '已确认' : state.requests.length ? '待确认' : '已发布'
    let title, hint, next = ''
    if (departed) {
      title = driving ? '已出发，停止接单' : '正在前往目的地'
      hint = driving ? (peers.length?'到站后可结束整车行程。':'乘客已全部到站，请结束本车行程。') : '到站后请完成自己的行程。'
      next = '<button class="primary" id="complete">完成行程</button>'
    } else if (!booked) {
      title = state.requests.some(r=>!r.outgoing) ? '有人想和你同行' : driving ? '等顺路的同学' : '等顺路的车主'
      // 只有车主有分享链接，乘客没有链接也能发起申请或接受邀请。
      hint = driving && !state.share ? '已停止接受申请，可取消后重新发布。' : '申请不占座，双方确认后才能联系。'
    } else {
      title = driving ? (inCar?'乘客已全部上车':'已确认 '+peers.length+' 组乘客')
        : inCar ? '已上车，等待出发' : arrived ? '车主已到达' : '已找到顺路车主'
      hint = '车主计划 '+timeLabel(meetingAt)+' 出发。'
      if (!arrivalReady) hint += '出发前 10 分钟起可以报到。'
      else if (!driving && arrived && !inCar) {
        next = '<button class="primary" data-step="boarded">我已上车</button>'
      } else if (ride.phase==='open') {
        next = '<button class="primary" data-step="arrive">我已到达上车点</button>'
      } else if (driving && inCar) {
        next = '<button class="primary" data-step="depart">确认出发</button>'
      } else if (driving) hint += '请逐组确认上车，未到场可解除同行。'
      else if (!inCar) hint += '已通知车主你在上车点。'
    }
    const timeline = !booked && !departed ? '' :
      '<ol class="steps">'+['已确认','车已到','已上车','已出发'].map((text,i)=>
        `<li class="${i<=step?'reached':''}" ${i===step?'aria-current="step"':''}>${text}</li>`).join('')+'</ol>'
    return {phase,title,hint,next,timeline,departed}
  }
  function boardingPrompt(ride,peer) {
    const {seats} = peer ?? ride
    const who = peer ? esc(peer.name)+'（'+seats+' 人）' : seats===1 ? '你' : '你们一行 '+seats+' 人'
    return '请确认'+who+(seats===1 ? '已上车。' : '已经全部上车。')
  }
  function peerActions(ride,peer,departed) {
    if (departed) return ''
    const driver=ride.role==='driver'
    const phase=driver?peer.phase:ride.phase
    return `<div class="ride-actions pair-status">
      <small>${phase==='boarded'?'已上车':phase==='arrived'?'乘客已到达':'等待会合'}</small>
      <button class="minor" data-step="unpair" data-peer="${peer.id}">解除同行</button>
      ${driver && ride.phase==='arrived' && phase!=='boarded' ? `<button class="solid" data-step="boarded" data-peer="${peer.id}">确认上车</button>`:''}
    </div>`
  }
  return {routeRow,proposal,boardingAction,applications,journey,boardingPrompt,peerActions,historyRow,vehicleInfo}
}
