import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readDraft, writeDraft, passwordError, genderLabel, vehicleSummary } from '../public/profile.js'

const email='student@sjtu.edu.cn'

test('新密码确认支持中文和空格，不接受过短、过长、纯空格或两次不一致的值', () => {
  const value = '欢迎来到交我顺 一起出发吧'
  assert.equal(passwordError(value,value),'')
  assert.equal(passwordError('🚗'.repeat(6),'🚗'.repeat(6)),'')
  assert.match(passwordError(value,value+' '),/不一致/)
  for (const invalid of ['short',' '.repeat(6),'🚗'.repeat(5),'a'.repeat(129)]) {
    assert.ok(passwordError(invalid,invalid))
  }
})

test('仅显示服务器提供的已确认同行性别，未填写时不展示标签', () => {
  assert.equal(genderLabel('male'),'男')
  assert.equal(genderLabel('female'),'女')
  for (const item of [null,undefined,'', '<unknown>', 'constructor']) assert.equal(genderLabel(item),'')
})

test('车辆摘要兼容有无型号，未填写时返回空字符串', () => {
  assert.equal(vehicleSummary(null),'')
  assert.equal(vehicleSummary({plate:'沪A12345',color:'白色'}),'沪A12345 · 白色')
  assert.equal(vehicleSummary({plate:'沪AD12345',color:'黑色',model:'特斯拉 Model Y'}),'沪AD12345 · 黑色 · 特斯拉 Model Y')
})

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
  assert.ok(writeDraft(email,{...draft,location:{lat:31},note:'行程备注',gender:'female',
    vehicle:{plate:'沪A12345',color:'白色',model:'Model Y'},
    password:'example',currentPassword:'secret',code:'123456',ticket:'verification'}))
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
