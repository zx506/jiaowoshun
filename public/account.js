import {genderLabel, passwordError, readDraft, vehicleSummary, writeDraft} from './profile.js'

const carColors=['白色','黑色','灰色','银色','蓝色','红色','绿色','棕色','金色','黄色','紫色','橙色']

export function accountViews({$, icon, esc, state, modal, dialog, send, error, busy}) {
  let lastEmail='', resendAt=0

  function identity(email) {
    return `<p class="account-email">${icon('shield-check')}<span>${esc(email)}</span></p>
      <input type="hidden" autocomplete="username" value="${esc(email)}">`
  }
  function emailField(email, fixed=false) {
    return `<label for="email">交大邮箱</label>
      <input id="email" type="email" required maxlength="76" autocomplete="username" autocapitalize="none"
        spellcheck="false" placeholder="你的账号@sjtu.edu.cn" value="${esc(email)}" ${fixed?'readonly':''}>`
  }
  function passwordField(id, title, existing=false) {
    return `<label for="${id}">${title}</label>
      <div class="password-field">
        <input id="${id}" type="password" required autocomplete="${existing?'current':'new'}-password"
          placeholder="${existing?'请输入交我顺密码':id==='confirm-password'?'请再输入一次密码':'6 至 128 个字符'}">
        <button type="button" data-reveal="${id}" aria-label="显示${title}">显示</button>
      </div>`
  }
  function bindPasswords() {
    for(const button of dialog.querySelectorAll('[data-reveal]'))button.onclick=()=>{
      const field=$(button.dataset.reveal)
      const reveal=field.type==='password'
      field.type=reveal?'text':'password'
      button.textContent=reveal?'隐藏':'显示'
      button.setAttribute('aria-label',button.textContent+dialog.querySelector('label[for="'+field.id+'"]').textContent)
    }
  }
  function contactFields(person) {
    return `<label for="nickname">昵称</label>
      <input id="nickname" maxlength="20" required autocomplete="nickname" placeholder="怎么称呼你？" value="${esc(person.name)}">
      <label for="contact">微信号或手机号</label>
      <input id="contact" maxlength="20" required autocomplete="off" autocapitalize="none" placeholder="微信号或 11 位手机号" value="${esc(person.contact)}">`
  }
  function rememberContact(email) {
    $('nickname').oninput=$('contact').oninput=()=>{
      writeDraft(email,{name:$('nickname').value,contact:$('contact').value})
    }
    dialog.addEventListener('close',()=>writeDraft(email,null),{once:true})
  }
  function genderFields(value=null, early=false) {
    return `<fieldset class="gender-fields">
      <legend>性别（选填）</legend>
      <div>${[null,'male','female'].map(option=>`<label>
        <input type="radio" name="gender" value="${option||''}" ${option===value?'checked':''}>
        <span>${genderLabel(option)||'不透露'}</span></label>`).join('')}</div>
    </fieldset>
    <label class="check-line" for="early-gender">
      <input type="checkbox" id="early-gender" aria-describedby="gender-hint" ${early&&value?'checked':''} ${value?'':'disabled'}>
      <span>同意在确认同行前展示性别</span>
    </label>
    <p class="field-hint" id="gender-hint">开启后，登录用户可在大厅看到车主性别，双方可在推荐、申请和邀请中互相查看。关闭时仅在实际上车后向对应同行者展示。选「不透露」始终隐藏。</p>`
  }
  function bindGender() {
    const early=$('early-gender')
    for(const radio of dialog.querySelectorAll('input[name="gender"]'))radio.onchange=()=>{
      early.checked=false
      early.disabled=!radio.value
    }
  }
  function profileData() {
    return { name:$('nickname').value.trim(), contact:$('contact').value.trim(),
      gender:dialog.querySelector('input[name="gender"]:checked')?.value||null,
      showGenderEarly:!$('early-gender').disabled && $('early-gender').checked }
  }
  function vehicleFields(vehicle) {
    return `<div class="vehicle-fields">
      <div><label for="plate">车牌号</label>
        <input id="plate" required maxlength="16" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="沪A12345" value="${esc(vehicle?.plate||'')}"></div>
      <div><label for="car-color">车身颜色</label>
        <input id="car-color" required maxlength="10" autocomplete="off" list="colors" placeholder="如白色" value="${esc(vehicle?.color||'')}">
        <datalist id="colors">${carColors.map(c=>'<option value="'+c+'"></option>').join('')}</datalist></div>
      <div class="vehicle-model"><label for="car-model">车辆型号（选填）</label>
        <input id="car-model" maxlength="30" autocomplete="off" placeholder="如特斯拉 Model Y、比亚迪汉" value="${esc(vehicle?.model||'')}"></div>
    </div>`
  }
  function vehicleInput() {
    return { plate:$('plate').value.trim(), color:$('car-color').value.trim(), model:$('car-model').value.trim() }
  }

  function login(continueTo, email=lastEmail, notice='') {
    modal('登录交我顺',`
      ${notice?`<p class="auth-success" role="status">${notice}</p>`:''}
      ${emailField(email)}
      ${passwordField('password','登录密码',true)}
      <div class="login-links">
        <button type="button" id="forgot">忘记密码？</button>
      </div>
      <button class="primary">登录</button>
      <button type="button" class="secondary auth-secondary" id="register">用交大邮箱注册</button>
      <div class="privacy">${icon('shield-check')}请使用交我顺独立密码，勿输入学校邮箱密码。</div>`,async()=>{
      const field=$('password')
      const ok=await send('auth/login',{email:$('email').value,password:field.value})
      if(ok&&field.isConnected&&dialog.open)continueTo()
    })
    bindPasswords()
    for(const [id,mode] of [['register','register'],['forgot','reset']]){
      $(id).onclick=()=>{if(!busy())verifyEmail(mode,$('email').value,continueTo)}
    }
  }

  function verifyEmail(mode, address, continueTo) {
    const fixed=!!state().user
    const purpose=mode==='reset'?'reset':'setup'
    const [title,intro]={
      register:['用交大邮箱注册','验证邮箱后，设置交我顺密码并填写个人资料。'],
      upgrade:['首次设置密码','用原来注册的交大邮箱验证，保留已有资料和行程。'],
      reset:['找回密码','验证注册邮箱后可设置新密码，所有设备都需要重新登录。']
    }[mode]
    modal(title,`<p>${intro}</p>
      ${emailField(address,fixed)}
      <label for="code">邮箱验证码</label>
      <div class="code-entry">
        <input id="code" required inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="6 位验证码">
        <button type="button" id="send-code" class="secondary">获取验证码</button>
      </div>
      <p id="mail-status" role="status" hidden>验证码已发送，5 分钟内有效。</p>
      <button class="primary">验证并继续</button>
      <button type="button" id="back-login" class="text-action">返回${fixed?'个人中心':'登录'}</button>`,async()=>{
      const email=field.value.trim().toLowerCase()
      const result=await send('auth/verify',{email,purpose,code:code.value})
      if(result&&code.isConnected&&dialog.open){
        clearTimeout(timer)
        setPassword(result.mode,email,continueTo,result.ticket)
      }
    })
    const field=$('email'), code=$('code'), button=$('send-code')
    let timer
    function countdown() {
      clearTimeout(timer)
      if(!button.isConnected||!dialog.open)return
      const seconds=Math.ceil((resendAt-Date.now())/1000)
      button.disabled=seconds>0&&field.value.trim().toLowerCase()===lastEmail
      button.textContent=button.disabled?seconds+' 秒后重发':'获取验证码'
      if(button.disabled)timer=setTimeout(countdown,1000)
    }
    countdown()
    dialog.addEventListener('close',()=>clearTimeout(timer),{once:true})
    field.oninput=()=>{
      $('mail-status').hidden=true
      code.value=''
      countdown()
    }
    $('back-login').onclick=()=>{
      if(busy())return
      clearTimeout(timer)
      if(fixed)center()
      else login(continueTo,field.value)
    }
    button.onclick=async()=>{
      if(busy()||!field.reportValidity())return
      field.readOnly=button.disabled=true
      button.textContent='发送中…'
      $('mail-status').hidden=true
      const sent=await send('auth/code',{email:field.value,purpose})
      field.readOnly=fixed
      if(sent){
        lastEmail=field.value.trim().toLowerCase()
        resendAt=Date.now()+60000
        if(button.isConnected&&dialog.open){
          $('mail-status').hidden=false
          code.value=''
          code.focus()
        }
      }
      countdown()
    }
  }

  function setPassword(mode, email, continueTo, ticket) {
    const register=mode==='register', change=mode==='change', reset=mode==='reset'
    const title={register:'完成注册',upgrade:'设置登录密码',reset:'重置密码',change:'修改密码'}[mode]
    const route=change?'auth/change':reset?'auth/reset':'auth/setup'
    modal(title,`${identity(email)}
      ${change?passwordField('current-password','当前密码',true):''}
      ${passwordField('password',change||reset?'新密码':'登录密码')}
      ${passwordField('confirm-password','确认密码')}
      <p class="field-hint">请为交我顺设置独立密码，勿使用学校邮箱密码。</p>
      ${register?contactFields({name:'',contact:''})+genderFields():''}
      ${!register?`<p class="field-hint">${reset?'重置后所有设备需重新登录。':'保存后，其他设备需重新登录。'}已有资料和行程会保留。</p>`:''}
      <button class="primary">${register?'完成注册':change?'保存新密码':reset?'重置密码':'设置密码并继续'}</button>
      <button type="button" id="back-password" class="text-action">${change?'返回个人中心':'重新验证邮箱'}</button>`,async()=>{
      const field=$('password')
      const message=passwordError(field.value,$('confirm-password').value)
      if(message)return error(message)
      const data={email,password:field.value}
      if(change)data.currentPassword=$('current-password').value
      else data.ticket=ticket
      if(register)Object.assign(data,profileData())
      if(!await send(route,data)||!field.isConnected||!dialog.open)return
      if(reset)return login(continueTo,email,'密码已重置，请用新密码登录。')
      if(change)return center('密码已修改，其他设备已退出。')
      continueTo()
    })
    bindPasswords()
    if(register)bindGender()
    $('back-password').onclick=()=>{
      if(busy())return
      if(change)center()
      else verifyEmail(mode,email,continueTo)
    }
  }

  function editProfile() {
    const {user}=state()
    const pending=readDraft(user.email)
    modal('编辑资料',`${identity(user.email)}
      ${pending?'<p>已恢复上次未保存的昵称和联系方式。</p>':''}
      ${contactFields(pending||user)}${genderFields(user.gender,user.showGenderEarly)}
      <button class="primary">保存资料</button>
      <button type="button" id="back-center" class="text-action">返回个人中心</button>`,async()=>{
      const field=$('nickname')
      if(await send('profile',profileData())&&field.isConnected&&dialog.open){
        writeDraft(user.email,null)
        center('资料已保存。')
      }
    })
    bindGender()
    rememberContact(user.email)
    $('back-center').onclick=()=>{
      if(busy())return
      writeDraft(user.email,null)
      center()
    }
  }

  function editVehicle() {
    const {user,ride}=state()
    const current=user.vehicle
    modal('车辆信息',`${identity(user.email)}
      <p>填写后用于发车和接车时向已确认的乘客展示，下次发车免重复填写。${ride?'不会改动已发布的行程。':''}</p>
      ${vehicleFields(current)}
      <div class="privacy">${icon('shield-check')}车牌、颜色和型号只向本趟已确认的乘客展示</div>
      <button class="primary">保存车辆信息</button>
      ${current?'<button type="button" class="text-action danger-text" id="clear-vehicle">删除车辆信息</button>':''}
      <button type="button" id="back-center" class="text-action">返回个人中心</button>`,async()=>{
      const field=$('plate')
      const vehicle=vehicleInput()
      if(!vehicle.plate||!vehicle.color)return error('请填写车牌号和车身颜色。')
      if(await send('vehicle',{vehicle})&&field.isConnected&&dialog.open){
        center('车辆信息已保存。')
      }
    })
    if($('clear-vehicle'))$('clear-vehicle').onclick=async()=>{
      const field=$('plate')
      if(await send('vehicle',{vehicle:null})&&field.isConnected&&dialog.open){
        center('已删除车辆信息。')
      }
    }
    $('back-center').onclick=()=>{
      if(busy())return
      center()
    }
  }

  function center(notice='') {
    const {user,ride,canShareLocation}=state()
    if(!user)return login(()=>center())
    const action=(id,symbol,label,disabled=false)=>`<button type="button" id="${id}" ${disabled?'disabled':''}>
      ${icon(symbol)}<span>${label}</span>${icon('chevron-right')}</button>`
    modal('个人中心',`
      ${notice?`<p class="auth-success" role="status">${notice}</p>`:''}
      <section class="account-card">
        <img src="student.svg" alt="">
        <div><strong>${esc(user.name)}</strong><p>${esc(user.email)}</p></div>
      </section>
      <dl class="account-data">
        <div><dt>微信号或手机号</dt><dd>${esc(user.contact)}</dd></div>
        <div><dt>性别</dt><dd>${genderLabel(user.gender)||'不透露'}${user.gender?(user.showGenderEarly?' · 已开启提前展示':' · 仅上车后可见'):''}</dd></div>
        <div><dt>常用车辆</dt><dd>${user.vehicle?esc(vehicleSummary(user.vehicle)):'未填写'}</dd></div>
      </dl>
      ${user.needsPassword?'<p class="auth-notice">下次发布行程或从大厅上车前，请用原邮箱设置登录密码。已有行程不受影响。</p>':''}
      <div class="account-actions">
        ${action('edit-profile','user-round','编辑资料',!!ride)}
        ${action('manage-vehicle','car-front','车辆信息')}
        ${action('account-trips','clipboard-list','我的行程')}
        ${action('change-password','shield-check',user.needsPassword?'首次设置密码':'修改密码')}
      </div>
      ${ride?`<p class="field-hint">行程结束后可编辑资料。退出登录会保留行程${canShareLocation?'并停止本次位置共享':''}。</p>`:''}
      <button type="button" class="text-action" id="logout">退出登录</button>`)
    $('edit-profile').onclick=editProfile
    $('manage-vehicle').onclick=editVehicle
    $('account-trips').onclick=()=>$('trips').click()
    $('change-password').onclick=()=>user.needsPassword
      ? verifyEmail('upgrade',user.email,()=>center('登录密码已设置。'))
      : setPassword('change',user.email)
    $('logout').onclick=()=>send('auth/logout',{})
  }

  function requirePassword(continueTo) {
    const {user}=state()
    if(!user)return login(continueTo)
    if(user.needsPassword)return verifyEmail('upgrade',user.email,continueTo)
    continueTo()
  }

  return {login, center, requirePassword, contactFields, rememberContact, vehicleFields, vehicleInput}
}
