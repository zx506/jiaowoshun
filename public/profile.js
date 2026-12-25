const key='jiaowoshun.draft'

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
