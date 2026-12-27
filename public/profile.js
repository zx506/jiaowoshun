const key='jiaowoshun.draft'

export function passwordError(value, confirm){
  const length=[...value].length
  if(!value.trim()||length<12||length>128)return '登录密码请填写 12 至 128 个字符，不能全是空格。'
  return value===confirm?'':'两次输入的密码不一致，请重新确认。'
}

export function genderLabel(value){
  return value==='male'?'男':value==='female'?'女':''
}

export function vehicleSummary(vehicle){
  return vehicle?[vehicle.plate,vehicle.color,vehicle.model].filter(Boolean).join(' · '):''
}

export function readDraft(email){
  try{
    const value=JSON.parse(sessionStorage.getItem(key))
    if(value?.email===email&&typeof value.name==='string'&&value.name.length<=20&&
       typeof value.contact==='string'&&value.contact.length<=20){
      return {name:value.name,contact:value.contact}
    }
  }catch{
    // 浏览器可能禁用存储，或留下格式不完整的数据。
  }
}

export function writeDraft(email,person){
  try{
    if(person){
      const {name,contact}=person
      sessionStorage.setItem(key,JSON.stringify({email,name,contact}))
    }else sessionStorage.removeItem(key)
    return true
  }catch{
    return false
  }
}
