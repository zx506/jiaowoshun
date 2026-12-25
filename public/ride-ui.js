import {matchesPlace} from './places.js'

function beijingTime(ms) {
  return new Date(ms + 8 * 3600000).toISOString().slice(0,16).replace('T',' ')
}

// Public route summaries are already redacted by the server. Never format a full
// ride or peer as a share message.
export function shareText(share, link) {
  const when = beijingTime(share.departAt)
  return [
    '🚗 交我顺｜发车大厅',
    share.from.name + ' → ' + share.to.name,
    when + ' 发车 · 余 ' + share.seats + ' 座',
    '交大邮箱登录后直接上车，余座以页面为准',
    link,
    'Doc Help Doc 🥤'
  ].join('\n')
}

export function boardResults(items, filters, now) {
  const {time, start, end} = filters
  const day = ms => Math.floor((ms + 8 * 3600000) / 86400000)
  const result = items.filter(item => {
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
    const {plate,color} = car.vehicle
    return `<div class="vehicle-info">
      <span>${icon('car-front')}${driving?'我的车辆':'同行车辆'}</span>
      <strong>${esc(plate)}</strong><b>${esc(color)}</b>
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
    const seatTag = item.seats > 0 ? '余 ' + item.seats + ' 座' : '已满座'
    return `<article class="ride-row">
      <div class="schedule"><strong>${timeLabel(item.departAt)}</strong>
        <span class="offering">${seatTag}</span>
      </div>
      <div class="pair"><div>${esc(item.from.name)}</div><div>${esc(item.to.name)}</div></div>
      <div class="ride-actions">${actions}</div>
    </article>`
  }
  function boardingAction(item) {
    if (item.own) return '<button type="button" class="minor" data-mine>我的发车</button>'
    if (item.reason) return '<span class="sub">'+esc(item.reason)+'</span>'
    return `<button type="button" class="solid" data-join="${item.id}">上车${icon('arrow-right')}</button>`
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
    const phase = departed ? '行程中' : booked ? (driving?'有人上车':'已预约') : '等待上车'
    let title, hint, next = ''
    if (departed) {
      title = driving ? '已发车，停止上车' : '正在前往目的地'
      hint = driving ? (peers.length?'到站后可结束整车行程。':'乘客已全部到站，请结束本车行程。') : '到站后请完成自己的行程。'
      next = '<button class="primary" id="complete">完成行程</button>'
    } else if (!booked) {
      title = '等待同学上车'
      hint = state.share ? '已发布到发车大厅，同学可主动上车。' : '已停止接受上车，可取消后重新发布。'
    } else {
      title = driving ? (inCar?'乘客已全部上车':'已上车 '+peers.length+' 组乘客')
        : inCar ? '已上车，等待发车' : arrived ? '车主已到达' : '已上车预约'
      hint = '计划 '+timeLabel(meetingAt)+' 发车。'
      if (!arrivalReady) hint += '出发前 10 分钟起可以报到。'
      else if (!driving && arrived && !inCar) {
        next = '<button class="primary" data-step="boarded">我已上车</button>'
      } else if (ride.phase==='open') {
        next = '<button class="primary" data-step="arrive">我已到达上车点</button>'
      } else if (driving && inCar) {
        next = '<button class="primary" data-step="depart">确认发车</button>'
      } else if (driving) hint += '请逐组确认上车，未到场可请下车。'
      else if (!inCar) hint += '已通知车主你在上车点。'
    }
    const timeline = !booked && !departed ? '' :
      '<ol class="steps">'+['已预约','车已到','已上车','已发车'].map((text,i)=>
        `<li class="${i<=step?'reached':''}" ${i===step?'aria-current="step"':''}>${text}</li>`).join('')+'</ol>'
    return {phase,title,hint,next,timeline,departed}
  }
  function peerActions(ride,peer,departed) {
    if (departed) return ''
    if (ride.role!=='driver') return ''
    const phase=peer.phase
    return `<div class="ride-actions pair-status">
      <small>${phase==='boarded'?'已上车':phase==='arrived'?'乘客已到达':'等待会合'}</small>
      <button class="minor" data-step="unpair" data-peer="${peer.id}">请下车</button>
      ${ride.phase==='arrived' && phase!=='boarded' ? `<button class="solid" data-step="boarded" data-peer="${peer.id}">确认上车</button>`:''}
    </div>`
  }
  return {routeRow,boardingAction,journey,peerActions,historyRow,vehicleInfo}
}
