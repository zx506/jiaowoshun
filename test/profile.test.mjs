import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readDraft, writeDraft } from '../public/profile.js'

const email='student@sjtu.edu.cn'

test('仅同一账号可恢复本页未保存的昵称和联系方式，关闭表单时清除', () => {
  const items=new Map()
  const storage={
    getItem:key=>items.get(key)??null,
    setItem:(key,value)=>items.set(key,value),
    removeItem:key=>items.delete(key)
  }
  Object.defineProperty(globalThis,'sessionStorage',{value:storage,configurable:true})
  const draft={name:'修改中',contact:''}
  assert.equal(readDraft(email),undefined)
  assert.ok(writeDraft(email,{...draft,location:{lat:31},note:'行程备注'}))
  assert.deepEqual(JSON.parse(items.get('jiaowoshun.draft')),{email,...draft})
  assert.deepEqual(readDraft(email),draft)
  assert.equal(readDraft('other@sjtu.edu.cn'),undefined)
  assert.ok(writeDraft(email,null))
  assert.equal(readDraft(email),undefined)
})

test('损坏的草稿或禁用网站存储不影响打开页面', () => {
  for(const raw of ['{',JSON.stringify({email,name:1,contact:null})]){
    const storage={getItem:()=>raw}
    Object.defineProperty(globalThis,'sessionStorage',{value:storage,configurable:true})
    assert.equal(readDraft(email),undefined)
  }
  Object.defineProperty(globalThis,'sessionStorage',{get(){throw new Error('blocked')}})
  assert.equal(readDraft(email),undefined)
  assert.equal(writeDraft(email,{name:'小交',contact:'test_01'}),false)
})
