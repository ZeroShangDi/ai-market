import {transport} from '../trigger-runtime/transport.mjs'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { WSClient } from '@wecom/aibot-node-sdk'
import WebSocket from 'ws'
import fs from 'node:fs'
import { join } from 'node:path'
import { consumeCustom, bindCards, promptCard, progressCard } from './cards.mjs'
import { parse, attachment, outbound, split } from './media.mjs'

const hash=s=>createHash('sha256').update(s).digest('hex')
const noop=()=>{}
const markdown=content=>({msgtype:'markdown',markdown:{content}})
const day=86400000
const errors={
  OUTCOME_UNKNOWN:'桌面重启，执行结果未知，请核对原会话，未自动重做。',
  NEEDS_USER_INPUT:'需要在桌面原会话处理待办，请处理后核对任务状态。',
  INVALID_FILE:'附件无效或超过限制，请重新发送。',
  INVALID_MESSAGE:'消息为空、过长或附件过多，请拆分后重发。',
  EXPIRED:'排队已超时，请确认后重新发送。',
  CANCELLED:'任务已中止。',
  SESSION_NOT_READY:'会话尚未就绪，消息未提交。',
  UNSUPPORTED:'暂不支持这种消息或引用类型。',
  DOWNLOAD_FAILED:'企微附件下载失败，请重新发送原附件。',
  STALE:'待办已失效、格式不符或不属于当前发送人，请核对最新待办。'
}
function permit() {
  let times=[]
  return ()=>{
    const now=Date.now()
    times=times.filter(t=>now-t<3600000)
    if(times.length>=1000||times.at(-30)>now-60000) throw Error('LIMIT')
    times.push(now)
  }
}

export function bridge({botId,secret,trigger,freeChat=false,log=console.log,wsUrl,
  localUrl='ws://127.0.0.1:34210/v1/triggers',testCode=randomBytes(6).toString('hex'),stateDir,client}) {
  const bot=client||new WSClient({botId,secret,wsUrl,logger:{debug:noop,info:noop,warn:noop,error:noop},
    maxReconnectAttempts:-1,maxAuthFailureAttempts:2})
  const dir=stateDir&&join(stateDir,hash(JSON.stringify([botId,trigger.id,freeChat])))
  const jobs=new Map(),limits=new Map(),uploadLimit=permit()
  const busy=new Set(),sent=new Set(),retry=new Map()
  let ready=false,online=false,subscribed=false,closed=false,used=false
  const challenge='联通 '+testCode
  function trace(event,j,code) {
    const at=Date.now()
    const line=JSON.stringify({at,event,ref:j&&hash(j.id).slice(0,12),elapsed:j&&at-j.at,code})
    log(line)
    if(dir) try {
      const file=join(dir,'events.ndjson')
      if(fs.existsSync(file)&&fs.statSync(file).size>1048576)fs.renameSync(file,file+'.old')
      fs.appendFileSync(file,line+'\n',{mode:0o600})
    } catch {}
  }
  function save(j) {
    if(!dir)return
    const path=join(dir,j.id+'.json')
    fs.writeFileSync(path+'.tmp',JSON.stringify(j),{mode:0o600,flush:true})
    fs.renameSync(path+'.tmp',path)
  }
  function finish(j) {
    retry.delete(j.id)
    for(const key of Object.keys(j)) if(!['id','at'].includes(key)) delete j[key]
    j.done=true
    save(j)
    sent.delete(j.id)
    trace('complete',j)
  }
  if(dir) {
    fs.mkdirSync(dir,{recursive:true,mode:0o700})
    const rows=fs.readdirSync(dir).filter(n=>/^wecom-[a-f0-9]{64}\.json$/.test(n))
      .map(n=>JSON.parse(fs.readFileSync(join(dir,n),'utf8')))
    for(const j of rows.sort((a,b)=>a.at-b.at||a.order-b.order)) jobs.set(j.id,j)
  }
  async function tell(j,body,receipt=false) {
    if(!subscribed||closed)throw Error('OFFLINE')
    if(!limits.has(j.user))limits.set(j.user,permit())
    limits.get(j.user)()
    const res=receipt?await bot.reply({headers:{req_id:j.req}},body):await bot.sendMessage(j.user,{chat_type:1,...body})
    if(res?.errcode)throw Error(String(res.errcode))
  }
  function result(j,e,ack=false) {
    if(j.result||j.done)return
    delete j.prompt
    delete j.files
    delete j.packet
    const text=j.expected?(e.text?.trim()===j.expected?'联通成功 · '+j.expected:'Agent 已回复，但校验未通过'):
      e.text||errors[e.code]||('任务未能完成，请核对桌面会话（'+(e.code||'AGENT_FAILED')+'）。')
    j.result=[...split(text),...(e.attachments||[])]
    j.ack=ack
    save(j)
    trace('result',j,e.code)
    tick()
  }
  async function deliver(j) {
    while(j.result.length) {
      const part=j.result[0]
      if(typeof part==='string')await tell(j,markdown(part),!!j.expected)
      else {
        if(!ready)return
        const chunks=[]
        for(let offset=0;offset<part.size;) {
          const e=await request({type:'download',requestId:j.id,id:part.id,offset})
          const data=Buffer.from(e.data,'base64')
          if(e.offset!==offset||e.id!==part.id||!data.length)throw Error('MISMATCH')
          chunks.push(data)
          offset+=data.length
        }
        const {buffer,type,filename}=outbound(part,Buffer.concat(chunks))
        if(buffer.length<5)await tell(j,markdown('附件小于企微上传下限 5 字节，请在桌面查看。'))
        else {
          uploadLimit()
          const media=await bot.uploadMedia(buffer,{type,filename})
          if(!media.media_id)throw Error('UPLOAD')
          const body={msgtype:type,[type]:{media_id:media.media_id}}
          try { await tell(j,body) }
          catch(error) {
            // Only switch APIs on an explicit rejection, never on an unknown outcome.
            if(!Number.isInteger(error?.errcode)||Date.now()-j.at>=day||error.errcode===45009)throw error
            await tell(j,body,true)
          }
        }
      }
      j.result.shift()
      delete j.mediaFailures
      save(j)
      trace('delivered',j)
    }
    if(!j.ack)return finish(j)
    if(ready) {
      queueMicrotask(tick)
      await request({type:'ack',requestId:j.id})
      finish(j)
    }
  }
  async function prepare(j) {
    for(const [i,f] of j.files.entries()) {
      if(f.data||f.id)continue
      if(Date.now()-j.at>285000)return result(j,{code:'DOWNLOAD_FAILED'})
      const data=await bot.downloadFile(f.url,f.key)
      if(closed)return
      j.files[i]=attachment(f,data)
      save(j)
      trace('downloaded',j)
    }
    if(!ready||closed)return
    for(const f of j.files) {
      if(f.id)continue
      const e=await request({...f,type:'upload',requestId:randomUUID()})
      f.id=e.file.id
      delete f.data
      save(j)
    }
    j.packet.attachments=j.files.map(f=>f.id)
    delete j.files
    save(j)
  }
  function run(j,fn) {
    busy.add(j.id)
    fn().catch(err=>{
      const code=Number.isInteger(err?.errcode)?String(err.errcode):
        /^[A-Z_0-9]+$/.test(err?.message)?err.message:'UNCONFIRMED'
      trace('retry',j,code)
      if(j.result&&code==='NOT_FOUND'&&!j.result.length)return finish(j)
      if(!j.result&&code==='INVALID_FILE')return result(j,{code})
      if(j.result&&typeof j.result[0]==='object'&&/^\d+$/.test(code)&&!['45009','45033'].includes(code)) {
        j.mediaFailures=(j.mediaFailures||0)+1
        if(j.mediaFailures>=3) {
          j.result[0]='企微未接收附件，请在桌面查看（'+code+'）。'
          j.mediaFailures=0
        }
        save(j)
      }
      if(j.result&&code==='INVALID_FILE') {
        j.result[0]='附件已失效，请在桌面查看。'
        save(j)
      }
      retry.set(j.id,Date.now()+(code==='LIMIT'?30000:5000))
    }).finally(()=>{busy.delete(j.id);if(!closed)queueMicrotask(tick)})
  }
  function tick() {
    if(closed)return
    let blocked=false, delivering=false
    for(const j of jobs.values()) {
      if(j.done)continue
      const wait=busy.has(j.id)||retry.get(j.id)>Date.now()
      if(j.result) {
        if((!delivering||!j.result.length)&&!wait&&subscribed&&(ready||typeof j.result[0]==='string'||!j.ack))run(j,()=>deliver(j))
        if(j.result.length&&!(retry.get(j.id)>Date.now()))delivering=true
        continue
      }
      if(j.prompt&&!j.prompt.notified&&subscribed&&!wait) {
        const p=j.prompt
        run(j,async()=>{
          const template=!p.textOnly&&promptCard(p)
          if(template) {
            save(j)
            const pages=p.extra?split(p.extra):[]
            for(let i=p.pagesSent||0;i<pages.length;i++){
              if(j.prompt!==p)return
              await tell(j,markdown(pages[i]))
              p.pagesSent=i+1
              save(j)
            }
            if(j.prompt!==p)return
            try {
              await tell(j,{msgtype:'template_card',template_card:template})
              trace('card.delivered',j)
            } catch(error) {
              trace('card.fallback',j,Number.isInteger(error?.errcode)?error.errcode:undefined)
              p.textOnly=true
              save(j)
              if(j.prompt===p)await tell(j,markdown(p.content))
            }
          } else await tell(j,markdown(p.content))
          p.notified=true;save(j)
        })
      }
      if(sent.has(j.id))continue
      if(Date.now()-j.at>6*day||(!j.dispatched&&Date.now()-j.at>day)){result(j,{code:'OUTCOME_UNKNOWN'});return}
      if(j.files) {
        if(!wait&&(ready||j.files.some(f=>!f.id&&!f.data)))run(j,()=>prepare(j))
        blocked=true
      } else if(!blocked&&ready&&isOpen()&&!wait) {
        if(!j.dispatched){j.dispatched=true;save(j)}
        send(j.packet)
        sent.add(j.id)
        trace('dispatch',j)
      } else blocked=true
    }
  }
  const {send,request,isOpen,close}=transport({WebSocket,localUrl,trigger,event,trace,
    disconnected(){ready=described=false;sent.clear()}})
  const submitted=bindCards({bot,botId,jobs,save,send,trace,online:()=>ready&&!closed&&isOpen()})
  function event(e) {
    if(e.type==='ready'||e.type==='status') {
      if(!ready||online!==e.online)trace(e.online?'trigger.ready':'trigger.offline')
      ready=true;online=e.online
      describe();tick()
      return
    }
    const j=jobs.get(e.requestId)
    if(e.type==='submitted'||(e.type==='error'&&['INVALID_ANSWER','NO_PENDING_INPUT','STALE_PROMPT'].includes(e.code))) {
      if(j?.prompt&&(!e.id||j.prompt.id===e.id)) {
        const updated=submitted(j,e)
        delete j.prompt;save(j)
        trace(e.type,j,e.code)
        if(!updated)void tell(j,markdown(e.type==='submitted'?'已提交待办答复。':errors.STALE)).catch(()=>trace('notice.failed',j))
      }
      return
    }
    if(!j||j.done||j.result)return
    trace(e.type,j,e.code)
    if(['received','queued','waiting_agent','running','accepted'].includes(e.type))j.phase=e.type
    if(e.type==='notification'&&freeChat&&e.text&&!j.progress) {
      const template=progressCard(j,e.text)
      save(j)
      void tell(j,{msgtype:'template_card',template_card:template}).catch(()=>{
        if(!j.done&&!j.result)return tell(j,markdown(e.text))
      }).catch(()=>trace('notice.failed',j))
      return
    }
    if(e.type==='error'&&e.code==='NOT_QUEUED')return
    if(e.type==='error'&&e.code==='STOP_UNCONFIRMED'){
      delete j.stopping;save(j)
      void tell(j,markdown('中断未确认，请核对桌面任务状态。')).catch(()=>trace('notice.failed',j))
      return
    }
    if(e.type==='prompt'&&j.prompt?.id!==e.id) {
      const p=e.prompt,code=randomBytes(4).toString('hex')
      const qs=p.questions||[]
      const content=p.kind==='approval'?[p.title,p.reason,'请明确回复「同意 '+code+'」或「拒绝 '+code+'」。'].join('\n'):
        [p.title,...qs.map((q,i)=>(i+1)+'. '+q.question+' '+(q.options||[]).map(o=>o.label||o).join(' / ')),
          '请回复「回答 '+code+' 答案」'+(qs.length>1?'，多题按顺序用 | 分隔':'')].join('\n')
      j.prompt={details:p,id:e.id,kind:p.kind,code,ids:qs.map(q=>q.id),content:Buffer.byteLength(content)>20480?'待办过长，请在桌面原会话核对处理。':content}
      save(j);tick()
    }
    if(e.type==='prompt_closed'&&j.prompt?.id===e.id){submitted(j,e);delete j.prompt;save(j)}
    if(e.type==='error'&&e.code==='QUEUE_FULL') {
      sent.delete(j.id);retry.set(j.id,Date.now()+10000);return
    }
    if(e.type==='reply'||e.type==='error')result(j,e,!['ID_CONFLICT','INVALID_MESSAGE','INVALID_FILE','REQUEST_FAILED'].includes(e.code))
  }
  function command(j,text) {
    const [,verb,code,answer]=text.match(/^(同意|拒绝|回答)\s+([0-9a-f]{8})(?:\s+([\s\S]+))?$/i)||[]
    const target=code&&[...jobs.values()].find(x=>x.user===j.user&&x.prompt?.code===code.toLowerCase())
    const p=target?.prompt
    const values=answer&&(p?.ids.length===1?[answer.trim()]:answer.split('|').map(x=>x.trim()))
    if(!ready||!isOpen()||!p||!p.notified)return result(j,{code:'STALE'})
    const m={requestId:target.id,id:p.id}
    if(verb==='回答'&&p.kind==='question'&&values?.length===p.ids.length&&values.every(Boolean))
      send({...m,type:'answer',answers:p.ids.map((id,i)=>({id,selected:[],custom:values[i]}))})
    else if(verb!=='回答'&&!answer&&p.kind==='approval')
      send({...m,type:'approval',decision:verb==='同意'?'allow':'deny'})
    else return result(j,{code:'STALE'})
    finish(j)
  }
  bot.on('message',frame=>{
    const b=frame.body,user=b?.from?.userid
    if(closed||b?.chattype!=='single'||!user||!b.msgid||b.aibotid!==botId||b.compat_info)return
    const input=b.text?.content?.trim()||''
    if(!freeChat&&(used||input!==challenge)||/^绑定 [a-f0-9]{12}$/i.test(input))return
    const id='wecom-'+hash(JSON.stringify([botId,user,b.msgid]))
    if(jobs.has(id))return
    used=true
    const j={id,user,req:frame.headers.req_id,at:Date.now(),order:jobs.size}
    jobs.set(id,j)
    trace('received',j)
    if(/^(同意|拒绝|回答)\s+[a-f0-9]{8}/i.test(input))return command(j,input)
    if(freeChat&&b.msgtype==='text'&&input&&!b.quote){
      const custom=consumeCustom(jobs,user,input,save)
      if(custom){
        const p=custom.target.prompt
        if(custom.cancel||custom.expired||!ready||!isOpen()||input.length>20000){
          return result(j,{text:(custom.cancel?'已取消自填。':'自填未提交。')+'仍可回复「回答 '+p.code+' 内容」。'})
        }
        send({type:'answer',requestId:custom.target.id,id:p.id,answers:[{id:p.ids[0],selected:[],custom:input}]})
        trace('custom.submitted',custom.target)
        return finish(j)
      }
    }
    let turn
    try {turn=parse(b)} catch {return result(j,{code:'UNSUPPORTED'})}
    if(!freeChat) {
      j.expected='DS-'+randomBytes(4).toString('hex')
      turn.text='仅进行连通性测试。请勿使用工具、读写文件或执行操作。只回复随机码 '+j.expected
    }
    j.packet={type:'message',requestId:id,text:turn.text,kind:turn.kind}
    if(turn.files.length)j.files=turn.files
    save(j)
    tick()
  })
  let described=false
  function describe() {
    if(!described&&ready&&online&&subscribed){trace('both.ready');if(!freeChat)log(challenge);described=true}
    if(!online)described=false
  }
  bot.on('authenticated',()=>{subscribed=true;trace('wecom.authenticated');describe();tick()})
  bot.on('disconnected',()=>{subscribed=described=false;trace('wecom.disconnected')})
  bot.on('error',()=>trace('wecom.error'))
  const timer=setInterval(tick,1000)
  const purge=setInterval(()=>{
    for(const j of jobs.values())if(j.done&&Date.now()-j.at>7*day) {
      if(dir)fs.rmSync(join(dir,j.id+'.json'),{force:true})
      jobs.delete(j.id);retry.delete(j.id)
    }
  },3600000)
  bot.connect()
  return ()=>{
    closed=true
    for(const timerId of [timer,purge])clearInterval(timerId)
    close();bot.disconnect()
  }
}
