import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { bridge } from './bridge.mjs'

test('official SDK and local WS relay one private probe, ignoring group and duplicate deliveries', { timeout: 8000 }, async t => {
  const sink = async () => {
    const server = new WebSocketServer({ port:0, host:'127.0.0.1' })
    await once(server,'listening')
    t.after(() => { for (const ws of server.clients) ws.terminate(); server.close() })
    return server
  }
  const wecom=await sink(), desktop=await sink()
  const url = s => 'ws://127.0.0.1:' + s.address().port
  let sent=0, replies=0
  let finish
  const done = new Promise(resolve=>{finish=resolve})
  desktop.on('connection',ws=>ws.on('message',raw=>{
    const m=JSON.parse(raw)
    if(m.type==='auth') {
      assert.equal(m.secret,'local-secret')
      ws.send(JSON.stringify({type:'ready',online:true}))
    }
    if(m.type==='message'){
      sent++
      ws.send(JSON.stringify({type:'reply',requestId:m.requestId,text:m.text.match(/DS-[0-9a-f]{8}/)[0]}))
    }
    if(m.type==='ack')finish()
  }))
  wecom.on('connection',ws=>ws.on('message',raw=>{
    const m=JSON.parse(raw)
    ws.send(JSON.stringify({headers:m.headers,errcode:0,errmsg:'ok'}))
    if(m.cmd==='aibot_subscribe'){
      assert.equal(m.body.secret,'test-secret')
      for(const [chattype,content] of [['group','联通 hello'],['single','other'],['single','联通 hello'],['single','联通 hello']]){
        ws.send(JSON.stringify({cmd:'aibot_msg_callback',headers:{req_id:'callback1'},body:{
          aibotid:'test',from:{userid:'demo'},msgtype:'text',msgid:'m1',text:{content},chattype
        }}))
      }
    }
    if(m.cmd==='aibot_respond_msg'){
      assert.match(m.body.markdown.content,/联通成功/)
      assert.equal(m.headers.req_id,'callback1')
      replies++
    }
  }))
  const stop=bridge({botId:'test',secret:'test-secret',wsUrl:url(wecom),localUrl:url(desktop),
    trigger:{id:'local',secret:'local-secret'},testCode:'hello',log:()=>{}})
  t.after(stop)
  await done
  assert.deepEqual([sent,replies],[1,1])
})

test('single chat relays consecutive messages without binding and excludes groups', {timeout:5000}, async t=>{
  const local=new WebSocketServer({host:'127.0.0.1',port:0})
  const bot=new WebSocketServer({host:'127.0.0.1',port:0})
  await Promise.all([once(local,'listening'),once(bot,'listening')])
  const url=s=>'ws://127.0.0.1:'+s.address().port
  const texts=[],answers=[]
  let finish
  const done=new Promise(resolve=>{finish=resolve})
  local.on('connection',ws=>ws.on('message',raw=>{
    const m=JSON.parse(raw)
    if(m.type==='auth')ws.send(JSON.stringify({type:'ready',online:true}))
    if(m.type==='message'){
      texts.push(m.text)
      ws.send(JSON.stringify({type:'reply',requestId:m.requestId,text:'echo '+m.text}))
    }
  }))
  bot.on('connection',ws=>ws.on('message',raw=>{
    const m=JSON.parse(raw)
    ws.send(JSON.stringify({headers:m.headers,errcode:0,errmsg:'ok'}))
    if(m.cmd==='aibot_subscribe'){
      let i=0
      for(const [userid,chattype,content] of [
        ['owner','group','hidden'],['owner','single','绑定 000000000000'],
        ['owner','single','first'],['owner','single','second']
      ]){
        const id='id'+ ++i
        ws.send(JSON.stringify({cmd:'aibot_msg_callback',headers:{req_id:id},body:{
          aibotid:'test',from:{userid},msgtype:'text',msgid:id,text:{content},chattype
        }}))
      }
    }
    if(m.cmd==='aibot_send_msg'){
      answers.push(m.body.markdown.content)
      if(answers.length===2)finish()
    }
  }))
  const stop=bridge({botId:'test',secret:'test-secret',wsUrl:url(bot),localUrl:url(local),
    trigger:{id:'local',secret:'local-secret'},freeChat:true,log:()=>{}})
  t.after(()=>{stop();local.close();bot.close()})
  await done
  assert.deepEqual(texts,['first','second'])
  assert.deepEqual(answers,['echo first','echo second'])
})

import { EventEmitter } from 'node:events'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { split, encode, parse } from './media.mjs'
import { setTimeout as pause } from 'node:timers/promises'

test('voice, mixed image, UTF-8 boundaries and PCM conversion',()=>{
  assert.equal(parse({msgtype:'voice',voice:{content:'Hi'}}).kind,'voiceText')
  assert.equal(parse({msgtype:'mixed',mixed:{msg_item:[{msgtype:'text',text:{content:'test'}},{msgtype:'image',image:{url:'https://mock'}}]}}).files.length,1)
  const text='🐶你好'.repeat(5000)
  assert.equal(split(text).join(''),text)
  assert.ok(split(text).every(s=>Buffer.byteLength(s)<=20480))
  const wav=Buffer.alloc(32044)
  wav.write('RIFF');wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16)
  wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24)
  wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(32000,40)
  assert.equal(encode(wav).toString('ascii',0,6),'#!AMR\n')
})

test('restart, same job, human-only approval, delivery before ack, attachment roundtrip', {timeout:7000},async t=>{
  const stateDir=mkdtempSync(join(tmpdir(),'wx-'))
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  const packets=[],out=[],logs=[]
  let client,stop,socket
  const until=async f=>{for(let i=0;i<250;i++){if(f())return;await pause(10)}assert.fail('event missing '+logs.map(x=>x.event))}
  const emit=e=>socket.send(JSON.stringify(e))
  server.on('connection',s=>{
    socket=s
    s.on('message',raw=>{
      const m=JSON.parse(raw)
      packets.push(m)
      const requestId=m.requestId
      if(m.type==='auth')emit({type:'ready',online:true})
      if(m.type==='upload'){assert.equal(Buffer.from(m.data,'base64').toString(),'hello');emit({type:'uploaded',requestId,file:{id:'in'}})}
      if(m.type==='download')emit({type:'downloaded',requestId,offset:0,id:'out',data:'aGVsbG8='})
      if(m.type==='ack') {
        assert.equal(out.at(-1).file.media_id,'uploaded')
        emit({type:'acknowledged',requestId})
      }
    })
  })
  function start() {
    client=Object.assign(new EventEmitter(),{
      connect(){this.emit('authenticated')},disconnect(){},reply(){},
      downloadFile(){return {buffer:Buffer.from('hello'),filename:'example.txt'}},
      uploadMedia(buffer){assert.equal(buffer.toString(),'hello');return {media_id:'uploaded'}},
      sendMessage(user,body){out.push(body)}
    })
    stop=bridge({client,stateDir,botId:'test',trigger:{id:'ds'},localUrl:'ws://127.0.0.1:'+server.address().port,freeChat:true,log:x=>logs.push(JSON.parse(x))})
  }
  t.after(()=>{stop();server.close();rmSync(stateDir,{recursive:true,force:true})})
  const input=(msgid,userid,content)=>client.emit('message',{headers:{req_id:msgid},body:{
    msgid,from:{userid},chattype:'single',aibotid:'test',...(content?{msgtype:'text',text:{content}}:{msgtype:'file',file:{url:'https://mock'}})
  }})
  start();input('a','u')
  const messages=()=>packets.filter(x=>x.type==='message')
  await until(()=>messages().length===1)
  stop();start();input('a','u')
  await until(()=>messages().length===2)
  assert.deepEqual(messages()[0],messages()[1])
  assert.deepEqual(messages()[1].attachments,['in'])
  const {requestId}=messages()[0]
  emit({type:'prompt',requestId,id:'p',prompt:{kind:'approval',title:'test'}})
  await until(()=>out.length)
  const code=out[0].markdown.content.match(/同意 [0-9a-f]+/)[0]
  input('b','other',code)
  await until(()=>out.length===2)
  assert.equal(packets.some(x=>x.type==='approval'),false)
  input('c','u',code)
  await until(()=>packets.some(x=>x.type==='approval'))
  emit({type:'submitted',requestId,id:'p'})
  emit({type:'reply',requestId,text:'result',attachments:[{name:'test.txt',mime:'text/plain',size:5,id:'out'}]})
  await until(()=>packets.some(x=>x.type==='ack'))
  assert.equal(out.filter(x=>x.markdown?.content==='result').length,1)
})


test('late result, rejected WeCom delivery and restart never re-execute or acknowledge early',{timeout:6000}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),'wx-retry-'))
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  let count=0,acks=0,sent=0,stop
  const logs=[]
  server.on('connection',s=>s.on('message',raw=>{
    const m=JSON.parse(raw)
    if(m.type==='auth')s.send(JSON.stringify({type:'ready',online:true}))
    if(m.type==='message') {
      count++
      s.send(JSON.stringify({type:'reply',requestId:m.requestId,text:'late'}))
    }
    if(m.type==='ack'){acks++;s.send(JSON.stringify({type:'acknowledged',requestId:m.requestId}))}
  }))
  const start=()=>{
    const client=Object.assign(new EventEmitter(),{
      connect(){this.emit('authenticated')},disconnect(){},reply(){},
      sendMessage(){if(++sent===1)throw {errcode:45009}}
    })
    stop=bridge({client,stateDir:dir,botId:'test',trigger:{id:'ds'},localUrl:'ws://127.0.0.1:'+server.address().port,freeChat:true,log:x=>logs.push(JSON.parse(x))})
    client.emit('message',{headers:{req_id:'m'},body:{msgid:'m',from:{userid:'owner'},chattype:'single',aibotid:'test',msgtype:'text',text:{content:'test'}}})
  }
  t.after(()=>{stop();server.close();rmSync(dir,{recursive:true,force:true})})
  const real=Date.now
  try { Date.now=()=>real()-448000;start() } finally {Date.now=real}
  for(let i=0;i<100&&!sent;i++)await pause(10)
  assert.ok(logs.some(x=>x.event==='retry'&&x.code==='45009'&&x.elapsed>=448000))
  assert.equal(acks,0)
  stop();start()
  for(let i=0;i<100&&!acks;i++)await pause(10)
  assert.deepEqual([count,acks,sent],[1,1,2])
})
import {promptCard,bindCards} from './cards.mjs'

test('SDK single chat: no canned receipt, model notice, approval callback and update', {timeout:7000},async t=>{
  const server=async()=>{
    const s=new WebSocketServer({host:'127.0.0.1',port:0})
    await once(s,'listening')
    return s
  }
  const wx=await server(),local=await server()
  const url=s=>'ws://127.0.0.1:'+s.address().port
  const outputs=[],accepted=[]
  let update
  local.on('connection',s=>s.on('message',raw=>{
    const m=JSON.parse(raw),requestId=m.requestId
    const send=e=>s.send(JSON.stringify({...e,requestId}))
    if(m.type==='auth')send({type:'ready',online:true})
    if(m.type==='message'){
      send({type:'received'})
      send({type:'queued',position:1})
      send({type:'running'})
      send({type:'notification',text:'模型动态提示'})
      send({type:'prompt',id:'p',prompt:{kind:'approval',title:'权限确认',reason:'test operation'}})
    }
    if(m.type==='approval') {
      accepted.push(m)
      send({type:'submitted',id:m.id})
    }
  }))
  wx.on('connection',s=>s.on('message',raw=>{
    const m=JSON.parse(raw)
    s.send(JSON.stringify({headers:m.headers,errcode:0,errmsg:'ok'}))
    function cb(cmd,body,userid='u'){
      s.send(JSON.stringify({cmd,headers:{req_id:body.msgid},body:{chattype:'single',aibotid:'bot',from:{userid},...body}}))
    }
    if(m.cmd==='aibot_subscribe')cb('aibot_msg_callback',{msgid:'input',msgtype:'text',text:{content:'test'}})
    if(m.cmd==='aibot_send_msg'||m.cmd==='aibot_respond_msg') {
      outputs.push(m.body)
      const card=m.body.template_card
      if(card?.main_title.title==='权限确认'){
        for(const [userid,msgid] of [['other','fake'],['u','real'],['u','real']]){
          cb('aibot_event_callback',{msgtype:'event',msgid,event:{eventtype:'template_card_event',task_id:card.task_id,event_key:userid==='other'?'allow':'deny'}},userid)
        }
      }
    }
    if(m.cmd==='aibot_respond_update_msg')update=m
  }))
  const stop=bridge({botId:'bot',secret:'test',trigger:{id:'ds'},localUrl:url(local),wsUrl:url(wx),freeChat:true,log:()=>{}})
  t.after(()=>{stop();local.close();wx.close()})
  for(let i=0;i<300&&!update;i++)await pause(10)
  assert.deepEqual(outputs.map(x=>x.template_card?.main_title.title),['模型动态提示','权限确认'])
  assert.deepEqual(accepted.map(x=>x.decision),['deny'])
  assert.equal(update.headers.req_id,'real')
  assert.equal(update.body.template_card.task_id,outputs[1].template_card.task_id)
  assert.equal(update.body.template_card.main_title.title,'已提交拒绝')
})

test('multi-choice card maps only original options; oversized approval stays textual',async()=>{
  const bot=new EventEmitter(),sent=[]
  bot.updateTemplateCard=async()=>{}
  const p={notified:true,id:'pending',kind:'question',code:'abcd1234',details:{questions:[
    {id:'q',question:'选择',multiSelect:true,options:[{label:'甲'},{label:'乙'}]}]}}
  const {task_id}=promptCard(p)
  const j={prompt:p,id:'job',user:'u'}
  const submit=bindCards({bot,botId:'bot',jobs:new Map([['job',j]]),online:()=>true,send:x=>sent.push(x),save:()=>{},trace:()=>{}})
  for(const event_key of ['opt0','opt0','opt1','submit']){
    bot.emit('event.template_card_event',{body:{from:{userid:'u'},msgid:event_key,aibotid:'bot',event:{task_id,event_key}}})
  }
  assert.deepEqual(sent,[{id:'pending',requestId:'job',type:'answer',answers:[{id:'q',selected:['甲','乙']}]}])
  submit(j,{type:'submitted',id:'pending'})
  assert.equal(promptCard({kind:'approval',details:{reason:'x'.repeat(300)}}),undefined)
})


test('queue controls restrict recipient and issue a queue-only cancellation',async()=>{
  const bot=new EventEmitter(),sent=[],cards=[]
  bot.updateTemplateCard=async(_,card)=>cards.push(card)
  const j={id:'active',user:'u',progress:'task'}
  const queued={id:'queued',user:'u',phase:'queued',packet:{text:'test'}}
  const other={...queued,id:'hidden',user:'other'}
  bindCards({bot,botId:'bot',jobs:new Map([j,queued,other].map(x=>[x.id,x])),online:()=>true,send:x=>sent.push(x),save:()=>{},trace:()=>{}})
  const click=event_key=>bot.emit('event.template_card_event',{body:{from:{userid:'u'},msgid:event_key,aibotid:'bot',event:{task_id:'task',event_key}}})
  click('queue')
  await pause(1)
  assert.equal(cards[0].button_list.length,2)
  click(cards[0].button_list[0].key)
  assert.deepEqual(sent,[{type:'cancel',requestId:'queued',onlyQueued:true}])
})

test('long question keeps all explanations and original button indexes',()=>{
  const options=[9,9,7].map((n,i)=>({label:String(i).repeat(n),description:'详'.repeat([17,12,7][i])}))
  const p={code:'12345678',kind:'question',details:{questions:[{question:'问'.repeat(42),options}]}}
  const card=promptCard(p)
  assert.ok(card.main_title.desc.length<=110)
  assert.deepEqual(card.button_list.map(b=>b.text),['1','2','3','自填'])
  assert.deepEqual(card.button_list.map(b=>b.key),['opt0','opt1','opt2','custom'])
  assert.ok(card.main_title.desc.length<=16)
  assert.equal(card.sub_title_text,p.details.questions[0].question)
  assert.deepEqual(card.horizontal_content_list.map(x=>x.value),options.flatMap(o=>[o.label,o.description]))
  assert.deepEqual(card.horizontal_content_list.map(x=>x.keyname),['1','说明','2','说明','3','说明'])
  options.forEach((o,i)=>assert.ok(p.extra.includes((i+1)+'. '+o.label)))
  for(const o of options)assert.ok(p.extra.includes(o.label+' · '+o.description))
  options[0].label='长'.repeat(20)
  assert.equal(promptCard(p).button_list[0].text,'1')
  assert.ok(p.extra.includes(options[0].label))
})

test('custom question input is owner only, cancellable, expiring and single-use',async()=>{
  const {consumeCustom}=await import('./cards.mjs')
  const bot=new EventEmitter()
  bot.updateTemplateCard=async()=>{}
  const p={id:'p',kind:'question',ids:['q'],details:{questions:[{question:'test',options:[{label:'A'}]}]}}
  const j={id:'job',user:'u',prompt:p},jobs=new Map([[j.id,j]])
  const task_id=promptCard(p).task_id,save=()=>{}
  bindCards({bot,botId:'bot',jobs,online:()=>true,send:()=>assert.fail(),save,trace:()=>{}})
  let i=0
  const click=event_key=>bot.emit('event.template_card_event',{body:{from:{userid:'u'},msgid:String(++i),aibotid:'bot',event:{task_id,event_key}}})
  bot.emit('event.template_card_event',{headers:{req_id:'click'},body:{from:{userid:'u'},aibotid:'bot',chattype:'single',chatid:'u',event:{eventtype:'template_card_event',template_card_event:{task_id,event_key:'custom'}}}})
  assert.ok(p.customUntil>Date.now())
  assert.equal(consumeCustom(jobs,'v','test',save),undefined)
  click('back')
  assert.equal(consumeCustom(jobs,'u','test',save),undefined)
  click('custom')
  assert.equal(consumeCustom(jobs,'u','test',save).target,j)
  assert.equal(consumeCustom(jobs,'u','test',save),undefined)
  click('custom')
  p.customUntil=1
  assert.equal(consumeCustom(jobs,'u','test',save).expired,true)
})
