const key='jiaowoshun.profile'

export function readProfile(storage='localStorage'){
  try{
    const value=JSON.parse(globalThis[storage].getItem(key))
    if(typeof value?.name==='string'&&value.name.length<=20&&
       typeof value.contact==='string'&&value.contact.length<=50){
      return {name:value.name,contact:value.contact}
    }
  }catch{
    // 浏览器可能禁用存储，或留下格式不完整的数据。
  }
}

export function writeProfile(person,storage='localStorage'){
  try{
    if(person){
      const {name,contact}=person
      globalThis[storage].setItem(key,JSON.stringify({name,contact}))
    }else globalThis[storage].removeItem(key)
    return true
  }catch{
    return false
  }
}
