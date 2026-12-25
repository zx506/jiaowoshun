import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readProfile, writeProfile } from '../public/profile.js'

test('资料与临时输入分别保存，只保留本人的昵称和联系方式', () => {
  const person={name:'小交',contact:'test_01'}
  const draft={name:'修改中',contact:''}
  const storage=()=>{
    const items=new Map()
    return {
      getItem:key=>items.get(key)??null,
      setItem:(key,value)=>items.set(key,value),
      removeItem:key=>items.delete(key)
    }
  }
  for(const key of ['localStorage','sessionStorage']){
    Object.defineProperty(globalThis,key,{value:storage(),configurable:true})
  }
  assert.equal(readProfile(),undefined)
  assert.ok(writeProfile({...person,location:{lat:31},note:'行程备注'}))
  assert.deepEqual(JSON.parse(localStorage.getItem('jiaowoshun.profile')),person)
  assert.ok(writeProfile(draft,'sessionStorage'))
  assert.deepEqual(readProfile('sessionStorage'),draft)
  assert.ok(writeProfile(null,'sessionStorage'))
  assert.equal(readProfile('sessionStorage'),undefined)
  assert.deepEqual(readProfile(),person)
  assert.ok(writeProfile(null))
  assert.equal(readProfile(),undefined)
})

test('损坏的资料或禁用网站存储不影响打开页面', () => {
  for(const raw of ['{','{"name":1,"contact":null}']){
    const storage={getItem:()=>raw}
    Object.defineProperty(globalThis,'localStorage',{value:storage,configurable:true})
    assert.equal(readProfile(),undefined)
  }
  Object.defineProperty(globalThis,'localStorage',{get(){throw new Error('blocked')}})
  assert.equal(readProfile(),undefined)
  assert.equal(writeProfile({name:'小交',contact:'test_01'}),false)
})
