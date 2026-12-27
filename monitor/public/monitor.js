const $ = id => document.getElementById(id)

let selectedDays = 14
let autoRefresh = true
let refreshTimer = null
let toastTimer = null
let busy = false

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]))
}

function num(value) {
  return Number(value || 0).toLocaleString('zh-CN')
}

function pct(value) {
  return value == null ? '—' : `${value}%`
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = bytes / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d > 0) return `${d} 天 ${h} 小时`
  if (h > 0) return `${h} 小时 ${m} 分`
  return `${m} 分钟`
}

function beijingDateTime(ms) {
  if (!ms) return '—'
  const d = new Date(ms + 8 * 3600000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`
}

function beijingShortTime(ms) {
  if (!ms) return '—'
  const d = new Date(ms + 8 * 3600000)
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

function toast(text) {
  const el = $('toast')
  el.textContent = text
  el.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800)
}

async function api(path, body) {
  const options = body !== undefined
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { method: 'GET' }
  const res = await fetch('/api/' + path, options)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || `请求失败 (${res.status})`), { status: res.status })
  return data
}

function renderLineChart(container, series, defs) {
  if (!series.length) {
    container.innerHTML = '<div class="chart-empty">暂无趋势数据</div>'
    return
  }
  const width = 560, height = 175
  const pad = { top: 14, right: 14, bottom: 26, left: 36 }
  const innerW = width - pad.left - pad.right
  const innerH = height - pad.top - pad.bottom

  const allValues = series.flatMap(d => defs.map(def => d[def.key] || 0))
  const maxVal = Math.max(1, ...allValues)
  const stepX = series.length > 1 ? innerW / (series.length - 1) : 0
  const xAt = i => series.length === 1 ? pad.left + innerW / 2 : pad.left + i * stepX
  const yAt = v => pad.top + innerH - (v / maxVal) * innerH

  const gridLines = [0, 0.5, 1].map(ratio => {
    const y = pad.top + innerH * (1 - ratio)
    const val = Math.round(maxVal * ratio)
    return `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="#e5eaf2" stroke-dasharray="3 3"/>
      <text x="${pad.left - 6}" y="${y + 4}" text-anchor="end" font-size="10" fill="#647189">${val}</text>`
  }).join('')

  const labelStep = series.length <= 7 ? 1 : series.length <= 14 ? 2 : 5
  const xLabels = series.map((d, i) => {
    if (i !== 0 && i !== series.length - 1 && i % labelStep !== 0) return ''
    return `<text x="${xAt(i)}" y="${height - 6}" text-anchor="middle" font-size="10" fill="#647189">${esc(d.label)}</text>`
  }).join('')

  const paths = defs.map(def => {
    const pts = series.map((d, i) => [xAt(i), yAt(d[def.key] || 0)])
    if (def.type === 'bar') {
      const barW = Math.min(20, Math.max(4, (innerW / Math.max(series.length, 1)) * 0.42))
      return pts.map(([x, y]) => {
        const h = Math.max(0, pad.top + innerH - y)
        return `<rect x="${x - barW / 2}" y="${y}" width="${barW}" height="${h}" rx="3" fill="${def.color}" opacity="0.28"/>`
      }).join('')
    }
    const lineD = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
    const areaD = def.area && pts.length > 1
      ? `${lineD} L${pts[pts.length - 1][0].toFixed(1)},${(pad.top + innerH).toFixed(1)} L${pts[0][0].toFixed(1)},${(pad.top + innerH).toFixed(1)} Z`
      : ''
    const dots = pts.map(([x, y]) =>
      `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${series.length > 20 ? 2.5 : 3.4}" fill="#fff" stroke="${def.color}" stroke-width="2"/>`
    ).join('')
    return `${areaD ? `<path d="${areaD}" fill="${def.color}" opacity="0.09"/>` : ''}
      <path d="${lineD}" fill="none" stroke="${def.color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      ${dots}`
  }).join('')

  const hitW = series.length > 1 ? innerW / series.length : innerW
  const hits = series.map((d, i) => {
    const x = Math.max(pad.left, xAt(i) - hitW / 2)
    return `<rect x="${x.toFixed(1)}" y="${pad.top}" width="${hitW.toFixed(1)}" height="${innerH}" fill="transparent" data-idx="${i}"/>`
  }).join('')

  const last = series[series.length - 1]
  const tipHtml = item => `<span><strong>${esc(item.day)}</strong></span>` +
    defs.map(def => `<span>${esc(def.label)}：<strong>${num(item[def.key])}</strong></span>`).join('')

  container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" aria-hidden="true">${gridLines}${xLabels}${paths}${hits}</svg>
    <div class="chart-tip">${tipHtml(last)}</div>`

  const tip = container.querySelector('.chart-tip')
  for (const rect of container.querySelectorAll('[data-idx]')) {
    const show = () => { tip.innerHTML = tipHtml(series[Number(rect.dataset.idx)]) }
    rect.addEventListener('mouseenter', show)
    rect.addEventListener('click', show)
  }
}

function renderHourlyChart(container, hourly) {
  if (!hourly.length) {
    container.innerHTML = '<div class="chart-empty">暂无历史时段数据</div>'
    return
  }
  const width = 560, height = 175
  const pad = { top: 14, right: 10, bottom: 26, left: 32 }
  const innerW = width - pad.left - pad.right
  const innerH = height - pad.top - pad.bottom
  const maxVal = Math.max(1, ...hourly.map(h => h.people))
  const totalPeople = hourly.reduce((sum, h) => sum + h.people, 0)
  const slotW = innerW / 24
  const barW = Math.max(6, slotW - 5)

  const gridLines = [0, 0.5, 1].map(r => {
    const y = pad.top + innerH * (1 - r)
    return `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="#e5eaf2" stroke-dasharray="3 3"/>
      <text x="${pad.left - 5}" y="${y + 4}" text-anchor="end" font-size="10" fill="#647189">${Math.round(maxVal * r)}</text>`
  }).join('')

  const peak = hourly.reduce((best, item) => item.people > best.people ? item : best, hourly[0])

  const bars = hourly.map((item, i) => {
    const h = totalPeople ? (item.people / maxVal) * innerH : 0
    const x = pad.left + i * slotW + (slotW - barW) / 2
    const y = pad.top + innerH - h
    const isPeak = totalPeople > 0 && item.people === peak.people
    const label = i % 3 === 0 ? `<text x="${x + barW / 2}" y="${height - 6}" text-anchor="middle" font-size="10" fill="#647189">${String(i).padStart(2, '0')}</text>` : ''
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, h).toFixed(1)}" rx="3" fill="${isPeak ? '#f5723c' : '#2164f6'}" opacity="${item.people ? 0.85 : 0.16}" data-hour="${i}"/>${label}`
  }).join('')

  const tipHtml = item => `<span><strong>${String(item.hour).padStart(2, '0')}:00–${String(item.hour).padStart(2, '0')}:59</strong></span>
    <span>累计完成车次：<strong>${num(item.trips)}</strong></span>
    <span>累计互助人次：<strong>${num(item.people)}</strong></span>`

  container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" aria-hidden="true">${gridLines}${bars}</svg>
    <div class="chart-tip">${totalPeople ? tipHtml(peak) : '暂无已完成行程，成单后将自动统计 24 小时高峰时段'}</div>`

  const tip = container.querySelector('.chart-tip')
  for (const bar of container.querySelectorAll('[data-hour]')) {
    const show = () => { tip.innerHTML = tipHtml(hourly[Number(bar.dataset.hour)]) }
    bar.addEventListener('mouseenter', show)
    bar.addEventListener('click', show)
  }
}

function renderProbeChart(container, history) {
  if (!history || !history.length) {
    container.innerHTML = '<div class="chart-empty" style="height:96px">尚无历史探测样本</div>'
    return
  }
  const width = 520, height = 92
  const pad = { top: 10, right: 8, bottom: 18, left: 32 }
  const innerW = width - pad.left - pad.right
  const innerH = height - pad.top - pad.bottom
  const maxMs = Math.max(20, ...history.map(h => h.latencyMs || 0))
  const slotW = innerW / Math.max(history.length, 10)
  const barW = Math.max(4, Math.min(12, slotW - 3))

  const bars = history.map((item, i) => {
    const h = Math.max(4, ((item.latencyMs || 0) / maxMs) * innerH)
    const x = pad.left + i * slotW
    const y = pad.top + innerH - h
    const color = item.ok ? '#0ea674' : '#d64545'
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${color}" opacity="0.88">
      <title>${beijingDateTime(item.checkedAt)} · ${item.ok ? '正常' : '异常'} · ${item.latencyMs}ms</title></rect>`
  }).join('')

  container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" aria-hidden="true">
    <line x1="${pad.left}" y1="${pad.top}" x2="${width - pad.right}" y2="${pad.top}" stroke="#e5eaf2" stroke-dasharray="3 3"/>
    <text x="${pad.left - 5}" y="${pad.top + 4}" text-anchor="end" font-size="9" fill="#647189">${maxMs}ms</text>
    <text x="${pad.left - 5}" y="${pad.top + innerH}" text-anchor="end" font-size="9" fill="#647189">0</text>
    ${bars}
    <text x="${pad.left}" y="${height - 3}" font-size="9" fill="#647189">最近 ${history.length} 次定时探测（绿=正常 / 红=异常）</text>
  </svg>`
}

function renderRankList(container, items, isRoute) {
  if (!items.length) {
    container.innerHTML = '<div class="empty-note">当前周期暂无路线统计</div>'
    return
  }
  const max = Math.max(1, ...items.map(i => isRoute ? i.total : i.count))
  container.innerHTML = items.map(item => {
    if (isRoute) {
      const driverPct = (item.driver / max) * 100
      const passPct = (item.passenger / max) * 100
      return `<div class="rank-item">
        <div class="rank-top">
          <span class="rank-name" title="${esc(item.fromName)} → ${esc(item.toName)}">${esc(item.fromName)} → ${esc(item.toName)}</span>
          <span class="rank-count"><b>${num(item.total)}</b> 次（车 ${num(item.driver)} / 客 ${num(item.passenger)}）</span>
        </div>
        <div class="rank-bar">
          <div class="bar-seg blue" style="width:${driverPct.toFixed(1)}%"></div>
          <div class="bar-seg orange" style="width:${passPct.toFixed(1)}%"></div>
        </div>
      </div>`
    }
    const width = (item.count / max) * 100
    return `<div class="rank-item">
      <div class="rank-top">
        <span class="rank-name" title="${esc(item.name)}">${esc(item.name)}</span>
        <span class="rank-count"><b>${num(item.count)}</b></span>
      </div>
      <div class="rank-bar"><div class="bar-seg blue" style="width:${width.toFixed(1)}%"></div></div>
    </div>`
  }).join('')
}

function phaseLabel(phase, role, matched) {
  if (phase === 'departed') return '已出发'
  if (phase === 'boarded') return '已上车'
  if (phase === 'arrived') return '已到达'
  if (matched) return role === 'driver' ? '已接单' : '已上车/配对'
  return role === 'driver' ? '等待上车' : '寻找车主'
}

function renderDashboard(data) {
  const rangeText = data.days === 1 ? `今日（${data.today}）` : `近 ${data.days} 天（${data.range.from} ~ ${data.range.to}）`
  $('meta-line').textContent = `更新时间 ${beijingDateTime(data.generatedAt)} · 北京时间`
  $('traffic-range').textContent = rangeText
  $('ops-range').textContent = rangeText
  $('auth-range').textContent = rangeText

  // Top health pill
  const health = data.health
  const pill = $('health-pill')
  if (health?.status === 'up') {
    pill.className = 'pill ok'
    pill.textContent = `主站在线 · ${health.latencyMs}ms`
  } else if (health?.status === 'down') {
    pill.className = 'pill down'
    pill.textContent = `主站异常 · ${health.error || '不可达'}`
  } else {
    pill.className = 'pill neutral'
    pill.textContent = '状态未知'
  }

  // DB alert
  const alertEl = $('global-alert')
  if (!data.dbAvailable) {
    alertEl.hidden = false
    alertEl.textContent = `数据库只读连接失败：${data.dbError || '文件不存在或无权限'}。仅展示系统与主站探针信息。`
  } else {
    alertEl.hidden = true
  }

  const t = data.traffic || {}
  const u = data.users || { gender: {} }
  const o = data.operations || {}
  const a = data.authHealth || {}

  // Section 1: KPIs
  $('kpi-grid').innerHTML = `
    <div class="kpi">
      <div class="kpi-label"><span>今日访问 PV / UV</span><span>累计 ${num(t.totalPv)} PV</span></div>
      <div class="kpi-val">${num(t.todayPv)}<small>/ ${num(t.todayUv)} UV</small></div>
      <div class="kpi-sub">
        <span>今日 DAU <b>${num(t.todayDau)}</b></span>
        <span>30天活跃 <b>${num(t.activeSessions30d)}</b></span>
      </div>
    </div>
    <div class="kpi">
      <div class="kpi-label"><span>累计注册用户</span><span>有车 ${pct(u.vehicleRate)}</span></div>
      <div class="kpi-val">${num(u.total)}<small>人</small></div>
      <div class="kpi-sub">
        <span>今日新增 <b class="${u.todayNew ? 'tag-up' : ''}">+${num(u.todayNew)}</b></span>
        <span>周期新增 <b>+${num(u.periodNew)}</b></span>
      </div>
    </div>
    <div class="kpi">
      <div class="kpi-label"><span>累计互助成果</span><span>场均 ${o.avgSeatsPerTrip || 0} 人</span></div>
      <div class="kpi-val">${num(o.allTimeTrips)}<small>趟 / ${num(o.allTimePeople)} 人次</small></div>
      <div class="kpi-sub">
        <span>今日 <b>${num(o.todayTrips)} 趟 · ${num(o.todayPeople)} 人次</b></span>
        <span>成单率 <b>${pct(o.driverFulfillmentRate)}</b></span>
      </div>
    </div>
    <div class="kpi">
      <div class="kpi-label"><span>主站运行健康</span><span>${health?.version ? 'v ' + esc(health.version) : '本地/未标版本'}</span></div>
      <div class="kpi-val ${health?.status === 'down' ? 'tag-bad' : ''}">${health?.uptimePercent1h != null ? health.uptimePercent1h + '%' : '—'}<small>${health?.avgLatencyMs1h != null ? health.avgLatencyMs1h + 'ms' : ''}</small></div>
      <div class="kpi-sub">
        <span>周期 5xx <b class="${a.periodApi5xx ? 'tag-bad' : 'tag-up'}">${num(a.periodApi5xx)}</b></span>
        <span>发信失败 <b class="${a.periodMailFail ? 'tag-warn' : ''}">${num(a.periodMailFail)}</b></span>
      </div>
    </div>`

  // Section 2: Traffic & Users
  const series = data.series || []
  renderLineChart($('chart-traffic'), series, [
    { key: 'pv', label: 'PV', color: '#2164f6', area: true },
    { key: 'uv', label: 'UV', color: '#0ea674', area: false }
  ])
  renderLineChart($('chart-users'), series, [
    { key: 'register', label: '新增注册', color: '#f5723c', type: 'bar' },
    { key: 'dau', label: '日活 DAU', color: '#7c52e8', area: true }
  ])

  const totalUsers = Math.max(1, u.total || 0)
  const vehPct = u.total ? (u.withVehicle / totalUsers) * 100 : 0
  const malePct = u.total ? ((u.gender?.male || 0) / totalUsers) * 100 : 0
  const femalePct = u.total ? ((u.gender?.female || 0) / totalUsers) * 100 : 0
  const pwdPct = u.total ? (u.withPassword / totalUsers) * 100 : 0
  const activeRatio = u.total ? Math.min(100, ((t.activeSessions30d || 0) / totalUsers) * 100) : 0

  $('user-profile').innerHTML = `
    <div class="bar-block">
      <h4><span>常用车辆填写</span><span>${pct(u.vehicleRate)}</span></h4>
      <div class="bar-track"><div class="bar-seg blue" style="width:${vehPct.toFixed(1)}%"></div></div>
      <div class="bar-meta"><span>已保存车辆 ${num(u.withVehicle)}</span><span>未填写 ${num((u.total || 0) - (u.withVehicle || 0))}</span></div>
    </div>
    <div class="bar-block">
      <h4><span>性别填写分布</span><span>${num(u.total)} 人</span></h4>
      <div class="bar-track">
        <div class="bar-seg blue" style="width:${malePct.toFixed(1)}%"></div>
        <div class="bar-seg orange" style="width:${femalePct.toFixed(1)}%"></div>
        <div class="bar-seg gray" style="width:${Math.max(0, 100 - malePct - femalePct).toFixed(1)}%"></div>
      </div>
      <div class="bar-meta"><span>男 ${num(u.gender?.male)}</span><span>女 ${num(u.gender?.female)}</span><span>不透露 ${num(u.gender?.undisclosed)}</span></div>
    </div>
    <div class="bar-block">
      <h4><span>账号设密进度</span><span>${num(u.withPassword)} / ${num(u.total)}</span></h4>
      <div class="bar-track"><div class="bar-seg green" style="width:${pwdPct.toFixed(1)}%"></div></div>
      <div class="bar-meta"><span>已设密码 ${num(u.withPassword)}</span><span>待设密旧号 ${num(u.legacyNoPassword)}</span></div>
    </div>
    <div class="bar-block">
      <h4><span>近 30 天登录活跃</span><span>${num(t.activeSessions30d)} 账号</span></h4>
      <div class="bar-track"><div class="bar-seg purple" style="width:${activeRatio.toFixed(1)}%"></div></div>
      <div class="bar-meta"><span>有效登录设备 ${num(t.activeSessionCount)}</span><span>周期访问 ${num(t.periodPv)} PV / ${num(t.periodUv)} UV</span></div>
    </div>`

  // Section 3: Carpool Operations
  $('ops-metrics').innerHTML = `
    <div class="mini"><div class="mini-label">车主发车</div><div class="mini-val">${num(o.periodDriverRides)}</div><div class="mini-note">已出发 ${num(o.periodDeparts)} 趟</div></div>
    <div class="mini"><div class="mini-label">大厅直接上车</div><div class="mini-val">${num(o.periodBoardJoins)}</div><div class="mini-note">免审批快速占座</div></div>
    <div class="mini"><div class="mini-label">乘客发布找车</div><div class="mini-val">${num(o.periodPassengerRides)}</div><div class="mini-note">顺路申请 ${num(o.periodMatchRequests)} / 同意 ${num(o.periodMatchAccepts)}</div></div>
    <div class="mini"><div class="mini-label">周期完成</div><div class="mini-val">${num(o.periodTrips)}</div><div class="mini-note">互助 ${num(o.periodPeople)} 人次</div></div>
    <div class="mini"><div class="mini-label">车主成单率</div><div class="mini-val">${pct(o.driverFulfillmentRate)}</div><div class="mini-note">已出发/完成 ÷ 发车数</div></div>
    <div class="mini"><div class="mini-label">取消 / 过期</div><div class="mini-val">${num((o.periodCancelDriver || 0) + (o.periodCancelPassenger || 0))} / ${num((o.periodExpireDriver || 0) + (o.periodExpirePassenger || 0))}</div><div class="mini-note">解除同行 ${num(o.periodUnpairs)} 次</div></div>`

  const opsSeries = series.map(item => ({
    ...item,
    passengerTotal: (item.passengerRides || 0) + (item.boardJoins || 0)
  }))
  renderLineChart($('chart-ops'), opsSeries, [
    { key: 'driverRides', label: '车主发车', color: '#2164f6' },
    { key: 'passengerTotal', label: '乘客需求/直上', color: '#f5723c' },
    { key: 'completedPeople', label: '完成人次', color: '#0ea674', area: true }
  ])
  renderHourlyChart($('chart-hourly'), data.hourly || [])

  // Live rides
  const live = data.live || { rides: [] }
  $('live-summary').innerHTML = `
    <span class="chip blue">可上车空座<b>${num(live.openDrivers)}</b></span>
    <span class="chip">已满座/待出发<b>${num(live.fullDrivers)}</b></span>
    <span class="chip green">行驶中<b>${num(live.departedDrivers)}</b></span>
    <span class="chip">待车乘客<b>${num(live.waitingPassengers)}</b></span>
    <span class="chip">已配对乘客<b>${num(live.matchedPassengers)}</b></span>
    <span class="chip">待处理申请<b>${num(live.pendingRequests)}</b></span>
    <span class="chip">当前私聊消息<b>${num(live.activeChatMessages)}</b></span>`

  if (!live.rides.length) {
    $('live-table-wrap').innerHTML = '<div class="empty-note">当前没有进行中的行程</div>'
  } else {
    $('live-table-wrap').innerHTML = `<table>
      <thead><tr><th>身份</th><th>状态</th><th>起终点（脱敏）</th><th>发车时间</th><th>座位</th></tr></thead>
      <tbody>${live.rides.map(r => `<tr>
        <td><span class="badge ${r.role === 'driver' ? 'driver' : 'passenger'}">${r.role === 'driver' ? '车主' : '乘客'}</span></td>
        <td><span class="badge phase ${r.phase === 'departed' ? 'departed' : ''}">${phaseLabel(r.phase, r.role, r.matched)}</span></td>
        <td>${esc(r.from)} → ${esc(r.to)}</td>
        <td>${beijingShortTime(r.departAt)}</td>
        <td>${r.role === 'driver' ? `余 ${r.remaining}/${r.seats}` : `${r.seats} 人`}</td>
      </tr>`).join('')}</tbody>
    </table>`
  }

  // Popular routes
  const pop = data.popular || { routes: [], origins: [], destinations: [] }
  renderRankList($('popular-routes'), pop.routes, true)
  renderRankList($('popular-origins'), pop.origins, false)
  renderRankList($('popular-dests'), pop.destinations, false)

  // Section 4: Health & System
  $('health-detail').innerHTML = `<div class="kv-grid">
    <div class="kv"><div class="kv-k">主站状态</div><div class="kv-v ${health?.status === 'up' ? 'tag-up' : 'tag-bad'}">${health?.status === 'up' ? '在线正常' : health?.status === 'down' ? '连接异常' : '未知'}</div></div>
    <div class="kv"><div class="kv-k">实时延迟</div><div class="kv-v">${health?.latencyMs != null ? health.latencyMs + ' ms' : '—'}</div></div>
    <div class="kv"><div class="kv-k">近 1h 可用率</div><div class="kv-v">${health?.uptimePercent1h != null ? health.uptimePercent1h + '%' : '—'}</div></div>
    <div class="kv"><div class="kv-k">线上版本 SHA</div><div class="kv-v">${esc(health?.version || '—')}</div></div>
    <div class="kv"><div class="kv-k">探测目标</div><div class="kv-v">${esc(health?.targetUrl || '未配置')}</div></div>
    <div class="kv"><div class="kv-k">最近探测</div><div class="kv-v">${health?.checkedAt ? beijingShortTime(health.checkedAt) : '—'}</div></div>
  </div>`
  renderProbeChart($('chart-probe'), health?.history || [])

  $('auth-health').innerHTML = `
    <div class="mini"><div class="mini-label">验证码发信成功</div><div class="mini-val">${num(a.periodMailSent)}</div><div class="mini-note">今日 ${num(a.todayMailSent)} · 成功率 ${pct(a.mailSuccessRate)}</div></div>
    <div class="mini ${a.periodMailFail ? 'alert' : ''}"><div class="mini-label">验证码发信失败</div><div class="mini-val">${num(a.periodMailFail)}</div><div class="mini-note">今日 ${num(a.todayMailFail)}</div></div>
    <div class="mini"><div class="mini-label">发信触发限流(429)</div><div class="mini-val">${num(a.periodMailLimited)}</div><div class="mini-note">防刷保护生效次数</div></div>
    <div class="mini"><div class="mini-label">密码登录成功</div><div class="mini-val">${num(a.periodLoginOk)}</div><div class="mini-note">正常登录次数</div></div>
    <div class="mini ${a.todayLoginFail >= 20 ? 'alert' : ''}"><div class="mini-label">密码错误次数</div><div class="mini-val">${num(a.periodLoginFail)}</div><div class="mini-note">今日 ${num(a.todayLoginFail)}</div></div>
    <div class="mini ${a.periodApi5xx ? 'alert' : ''}"><div class="mini-label">服务端 5xx 错误</div><div class="mini-val">${num(a.periodApi5xx)}</div><div class="mini-note">今日 ${num(a.todayApi5xx)}</div></div>`

  const sys = data.system
  $('host-meta').textContent = `${sys.hostname} · ${sys.platform} · Node ${sys.nodeVersion}`
  const memPct = sys.memory?.usedPercent ?? 0
  const diskPct = sys.disk?.usedPercent ?? 0
  const loadPct = Math.min(100, ((sys.loadAvg?.[0] || 0) / Math.max(1, sys.cpus || 1)) * 100)
  const tables = sys.database?.tables || {}

  $('system-detail').innerHTML = `
    <div class="sys-bars">
      <div class="bar-block">
        <h4><span>CPU 负载（${sys.cpus} 核）</span><span>${(sys.loadAvg || []).join(' / ')}</span></h4>
        <div class="bar-track"><div class="bar-seg ${loadPct > 85 ? 'red' : loadPct > 65 ? 'orange' : 'blue'}" style="width:${loadPct.toFixed(1)}%"></div></div>
        <div class="bar-meta"><span>1 / 5 / 15 分钟平均负载</span></div>
      </div>
      <div class="bar-block">
        <h4><span>内存使用率</span><span>${memPct}%</span></h4>
        <div class="bar-track"><div class="bar-seg ${memPct > 85 ? 'red' : memPct > 70 ? 'orange' : 'green'}" style="width:${memPct.toFixed(1)}%"></div></div>
        <div class="bar-meta"><span>已用 ${formatBytes(sys.memory?.usedBytes)}</span><span>总计 ${formatBytes(sys.memory?.totalBytes)}</span></div>
      </div>
      <div class="bar-block">
        <h4><span>磁盘使用率</span><span>${sys.disk ? diskPct + '%' : '—'}</span></h4>
        <div class="bar-track"><div class="bar-seg ${diskPct > 85 ? 'red' : diskPct > 75 ? 'orange' : 'purple'}" style="width:${diskPct.toFixed(1)}%"></div></div>
        <div class="bar-meta">${sys.disk ? `<span>可用 ${formatBytes(sys.disk.freeBytes)}</span><span>总计 ${formatBytes(sys.disk.totalBytes)}</span>` : '<span>暂不支持读取</span>'}</div>
      </div>
    </div>
    <div class="kv-grid">
      <div class="kv"><div class="kv-k">服务器连续运行</div><div class="kv-v">${formatDuration(sys.uptimeSeconds)}</div></div>
      <div class="kv"><div class="kv-k">监测进程运行</div><div class="kv-v">${formatDuration(sys.processUptimeSeconds)}</div></div>
      <div class="kv"><div class="kv-k">数据库体积（${esc(sys.database?.path)}）</div><div class="kv-v">${sys.database?.exists ? formatBytes(sys.database.sizeBytes) : '未找到'}</div></div>
    </div>
    <div class="db-tables">
      ${Object.entries(tables).map(([name, count]) => `<span class="chip">${esc(name)}<b>${num(count)}</b></span>`).join('')}
    </div>`
}

function showLogin(configured = true) {
  stopAuto()
  $('app-view').hidden = true
  $('login-view').hidden = false
  $('unconfigured-tip').hidden = configured
  $('admin-password').value = ''
  $('login-error').hidden = true
  ($('admin-username').value ? $('admin-password') : $('admin-username')).focus()
}

function showApp() {
  $('login-view').hidden = true
  $('app-view').hidden = false
  scheduleAuto()
}

function stopAuto() {
  clearInterval(refreshTimer)
  refreshTimer = null
}

function scheduleAuto() {
  stopAuto()
  if (!autoRefresh) return
  refreshTimer = setInterval(() => {
    if (!document.hidden && !$('app-view').hidden) loadOverview(true)
  }, 30000)
}

async function loadOverview(silent = false) {
  if (busy) return
  busy = true
  if (!silent) $('refresh-btn').disabled = true
  try {
    const data = await api(`overview?days=${selectedDays}`)
    renderDashboard(data)
  } catch (err) {
    if (err.status === 401) {
      showLogin(true)
      toast('登录已失效，请重新登录')
    } else if (!silent) {
      toast(err.message)
    }
  } finally {
    busy = false
    $('refresh-btn').disabled = false
  }
}

$('toggle-pwd').onclick = () => {
  const input = $('admin-password')
  const show = input.type === 'password'
  input.type = show ? 'text' : 'password'
  $('toggle-pwd').textContent = show ? '隐藏' : '显示'
}

$('login-form').onsubmit = async event => {
  event.preventDefault()
  const btn = $('login-submit')
  const errEl = $('login-error')
  btn.disabled = true
  errEl.hidden = true
  try {
    await api('login', { username: $('admin-username').value.trim(), password: $('admin-password').value })
    $('admin-password').value = ''
    showApp()
    await loadOverview()
  } catch (err) {
    errEl.textContent = err.message
    errEl.hidden = false
  } finally {
    btn.disabled = false
  }
}

for (const btn of document.querySelectorAll('[data-days]')) {
  btn.onclick = () => {
    const days = Number(btn.dataset.days)
    if (days === selectedDays) return
    selectedDays = days
    for (const item of document.querySelectorAll('[data-days]')) {
      item.setAttribute('aria-pressed', String(Number(item.dataset.days) === selectedDays))
    }
    loadOverview()
  }
}

$('refresh-btn').onclick = () => loadOverview()

$('auto-btn').onclick = () => {
  autoRefresh = !autoRefresh
  $('auto-btn').setAttribute('aria-pressed', String(autoRefresh))
  $('auto-btn').textContent = `自动刷新: ${autoRefresh ? '开' : '关'}`
  scheduleAuto()
}

$('probe-btn').onclick = async () => {
  $('probe-btn').disabled = true
  try {
    await api('probe', {})
    await loadOverview(true)
    toast('主站探测完成')
  } catch (err) {
    toast(err.message)
  } finally {
    $('probe-btn').disabled = false
  }
}

$('logout-btn').onclick = async () => {
  try { await api('logout', {}) } catch {}
  showLogin(true)
  toast('已退出监测后台')
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !$('app-view').hidden && autoRefresh) loadOverview(true)
})

async function boot() {
  try {
    const { authenticated, configured } = await api('session')
    if (authenticated) {
      showApp()
      await loadOverview()
    } else {
      showLogin(configured)
    }
  } catch (err) {
    showLogin(true)
    $('login-error').textContent = err.message
    $('login-error').hidden = false
  }
}

boot()
