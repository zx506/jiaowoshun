import {boardResults, shareText} from './ride-ui.js'

export function setupBoard({$, icon, views, modal, dialog, content, state, login, request, propose, toast, error}) {
  let currentKey, sequence=0, entries=[], poll
  const hashKey = () => /^#ride=([a-f0-9]{32})$/.exec(location.hash)?.[1]
  function dismissLink() {
    // 部分内嵌浏览器禁用 History API，仍可正常打开邀请。
    try { if (hashKey()) history.replaceState(null,'',location.pathname+location.search) } catch {}
  }
  function render() {
    const list=$('board-list')
    if(!dialog.open || !list)return
    const items=currentKey?entries:boardResults(entries,{
      role:content.querySelector('[data-role][aria-pressed="true"]').dataset.role,
      start:$('board-from').value, end:$('board-to').value,
      time:$('board-time').value, order:$('board-order').value
    }, Date.now())
    $('board-count').textContent=currentKey?'群友分享的行程':items.length+' 条行程'
    const body=items.map(item=>views.routeRow(item,views.proposal(item))).join('') ||
      `<div class="empty">${icon('route')}<h3>${currentKey?'这条行程已失效':'暂时没有合适的行程'}</h3>
      <p>${currentKey?'行程可能已取消、完成或过期。':'换个时间或地点试试，也可以先发布自己的行程。'}</p></div>`
    if(list.rendered!==body){
      list.innerHTML=body
      list.rendered=body
    }
  }
  async function reload() {
    const revision=++sequence
    const selected=$('board-list')
    try {
      const result=await request('board',currentKey?{key:currentKey}:{})
      if(revision!==sequence || !selected || selected!==$('board-list') || !dialog.open)return
      entries=result.items
      $('error').hidden=true
      render()
    } catch(e) {
      if(revision!==sequence || !selected || selected!==$('board-list') || !dialog.open)return
      entries=[]
      $('board-list').replaceChildren()
      $('board-list').rendered=null
      $('board-count').textContent='加载失败'
      error(e.message)
    }
  }
  function stop() {
    clearInterval(poll)
    sequence++
    entries=[]
  }
  function open(key) {
    if(!state().user)return login(()=>open(key))
    if(key)dismissLink()
    stop()
    currentKey=key
    const ride=state().ride
    modal(key?'同行邀请':'顺路广场',`
      ${key?'':`<div class="roles board-roles" role="group" aria-label="筛选行程">
        <button type="button" data-role="" aria-pressed="true">全部</button>
        <button type="button" data-role="driver" aria-pressed="false">车找人</button>
        <button type="button" data-role="passenger" aria-pressed="false">人找车</button>
      </div>
      <div class="route-filter">
        <input id="board-from" aria-label="筛选出发地" placeholder="出发地">
        <button type="button" id="reverse" aria-label="交换筛选地点">${icon('arrow-up-down')}</button>
        <input id="board-to" aria-label="筛选目的地" placeholder="目的地">
      </div>
      <div class="board-filter">
        <select id="board-time" aria-label="出发时间范围"><option value="">全部时间</option><option value="hour">一小时内</option><option value="today">今天</option><option value="tomorrow">明天</option></select>
        <select id="board-order" aria-label="排序"><option value="time">出发时间优先</option><option value="match" ${ride?'selected':'disabled'}>顺路优先</option></select>
      </div>`}
      <section class="board-view">
        <div class="row"><strong id="board-count" aria-live="polite">正在加载…</strong>
        <button type="button" id="reload-board">刷新</button></div>
        <div id="board-list"></div>
      </section>
      <button type="button" class="secondary" id="board-return">${key?'浏览顺路广场':ride?'返回我的行程':'去发布行程'}</button>`)
    $('reload-board').onclick=reload
    $('board-return').onclick=()=>{
      if(key)open()
      else {dialog.close(); $('trips').focus(); $('sheet').scrollTop=0}
    }
    if(!key) {
      for(const btn of content.querySelectorAll('[data-role]'))btn.onclick=()=>{
        for(const b of content.querySelectorAll('[data-role]'))b.setAttribute('aria-pressed',b===btn)
        render()
      }
      for(const id of ['board-from','board-to','board-time','board-order'])$(id).oninput=render
      $('reverse').onclick=()=>{
        const a=$('board-from'), b=$('board-to')
        const value=a.value
        a.value=b.value
        b.value=value
        render()
      }
    }
    $('board-list').onclick=e=>{
      if(e.target.closest('[data-mine]'))return dialog.close()
      const b=e.target.closest('[data-propose]')
      if(!b)return
      const item=entries.find(x=>x.id===Number(b.dataset.propose))
      if(item){stop();propose(item)}
    }
    dialog.addEventListener('close',stop,{once:true})
    poll=setInterval(()=>{
      if(!dialog.open || !$('board-list'))stop()
      else if(!document.hidden)reload()
    },10000)
    reload()
  }
  function share() {
    const item=state().share
    if(!item)return toast('行程已停止接受申请')
    const link=location.origin+location.pathname+'#ride='+item.key
    const message=shareText(item,link)
    modal('分享到微信群',`<p>复制后粘贴到微信群。群友需登录校内邮箱才能查看和申请。</p>
      <textarea id="share-text" readonly rows="7" aria-label="微信群分享文案"></textarea>
      <div class="row"><button type="button" id="copy-link" class="secondary">仅复制链接</button>
      <button type="button" id="copy-message" class="primary">${icon('copy')}复制文案</button></div>`)
    $('share-text').value=message
    async function copy(value){
      if(state().share?.key!==item.key)return error('行程已停止接受申请')
      if(state().share.seats!==item.seats)return share()
      try {await navigator.clipboard.writeText(value); dialog.close();toast('已复制，去微信群粘贴即可')}
      catch {
        const box=$('share-text')
        if(!box)return
        box.value=value
        box.focus()
        box.select()
        error('当前浏览器不允许自动复制，请长按上方文字复制。')
      }
    }
    $('copy-link').onclick=()=>copy(link)
    $('copy-message').onclick=()=>copy(message)
  }
  function followLink() {
    const key=hashKey()
    if(!key)return
    open(key)
  }
  addEventListener('hashchange',followLink)
  return {open,share,followLink}
}
