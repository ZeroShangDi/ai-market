import {randomUUID} from 'node:crypto'

const button=(text,key,style=1)=>({text,key,style})
const card=(task_id,title,desc,button_list)=>({
  card_type:'button_interaction',task_id,main_title:{title,desc},button_list
})

export function promptCard(p) {
  if(!p.details)return
  const {title,reason,questions=[]}=p.details
  const buttons=[]
  let desc,body
  if(p.kind==='approval') {
    desc=reason
    if(!desc||desc.length>110)return
    buttons.push(button('允许本次','allow'),button('拒绝','deny',2))
  } else {
    const q=questions[0]
    if(questions.length!==1||!q.options?.length||q.options.length>(q.multiSelect?5:6))return
    const labels=q.options.map(o=>o.label)
    if(labels.some(s=>typeof s!=='string'||!s.trim())||new Set(labels).size!==labels.length)return
    const hint='文字回答可发「回答 '+p.code+' 内容」'
    const details=q.options.map((o,i)=>(i+1)+'. '+o.label+(o.description?' · '+o.description:''))
    const full=[q.question,q.detail,...details,hint].filter(Boolean).join('\n')
    // Mobile clients truncate even short labels when several buttons share a row.
    p.extra=full
    const question=[q.question,q.detail].filter(Boolean).join('\n')
    const rows=q.options.map((o,i)=>({keyname:String(i+1),value:o.label}))
    const expanded=rows.flatMap((row,i)=>q.options[i].description?
      [row,{keyname:'说明',value:q.options[i].description}]:[row])
    const fits=expanded.length<=6&&expanded.every(row=>row.value.length<=26)
    body={
      sub_title_text:question.length<=112?question:'完整题目见配套消息',
      horizontal_content_list:fits?expanded:rows.map(row=>row.value.length<=26?row:{...row,value:'详见配套消息'})
    }
    desc=q.multiSelect?'多选后提交':'单选'

    labels.forEach((_,i)=>buttons.push(button(String(i+1)+(p.selected?.includes(i)?'✓':''),'opt'+i)))
    if(q.multiSelect)buttons.push(button('提交','submit',2))
    if(buttons.length<6) {
      buttons.push(button('自填','custom',2))
      desc+=' · 自填即自定义回答'
    }
  }
  p.task ||= randomUUID()
  return {...card(p.task,title||'Agent 待办',desc,buttons),...body}
}

export function progressCard(j,text) {
  j.progress ||= randomUUID()
  return card(j.progress,text,'任务 '+j.id.slice(-6),[button('查看状态','status'),button('查看排队','queue'),button('中断任务','cancel',2)])
}

export function bindCards({bot,botId,jobs,save,send,online,trace}) {
  const pending=new Map()
  function update(frame,j,template) {
    void Promise.resolve().then(()=>bot.updateTemplateCard(frame,template,[j.user]))
      .catch(()=>trace('card.update_failed',j))
  }
  const status=(frame,j,title)=>update(frame,j,card(frame.body.event.task_id,title,'任务 '+j.id.slice(-6),[button('已处理','closed',4)]))
  function submitted(j,e) {
    const item=pending.get(j.id)
    if(!item||e.id&&item.id!==e.id)return false
    pending.delete(j.id)
    clearTimeout(item.timer)
    status(item.frame,j,e.type==='submitted'?item.title:'待办已失效')
    return true
  }
  bot.on('event.template_card_event',frame=>{
    const b=frame.body,outer=b?.event
    const nested=outer?.template_card_event||b?.template_card_event
    const data=nested||outer
    const task=data?.task_id||outer?.task_id||b?.task_id
    const keyValue=data?.event_key||outer?.event_key||b?.event_key
    const e={task_id:task,event_key:keyValue}
    const msgid=b?.msgid||frame.headers?.req_id
    trace('card.callback',undefined,[nested?'nested':'flat',task?'task':'no_task',keyValue?'key':'no_key',msgid?'id':'no_id'].join('.'))
    if(b?.aibotid!==botId||!b.from?.userid||(b.chatid&&b.chattype!=='single')||b.compat_info||
       (b.chattype&&b.chattype!=='single')||!msgid||!task||!keyValue)return trace('card.rejected',undefined,'INVALID_EVENT')
    frame={...frame,body:{...b,event:{...outer,...e}}}
    const j=[...jobs.values()].find(x=>x.user===b.from.userid&&!x.done&&!x.result&&
      (x.prompt?.task===e.task_id||x.progress===e.task_id))
    if(!j||j.clicks?.includes(msgid)||!online())return trace('card.ignored',j,!j?'NO_MATCH':!online()?'OFFLINE':'DUPLICATE')
    const key=e.event_key,p=j.prompt
    if(key==='closed')return
    const record=()=>{
      j.clicks=[...(j.clicks||[]),msgid].slice(-100)
      save(j)
    }
    if(j.progress===e.task_id) {
      if(key==='queue') {
        const waiting=[...jobs.values()].filter(x=>x.user===j.user&&x!==j&&!x.done&&!x.result&&['queued','waiting_agent'].includes(x.phase))
        j.queueKeys={}
        const rows=waiting.slice(0,5).map(x=>{
          const action=randomUUID()
          j.queueKeys[action]=x.id
          return button('取消 '+x.id.slice(-6),action,2)
        })
        record()
        return update(frame,j,card(j.progress,'排队任务 · '+waiting.length,
          waiting.slice(0,5).map(x=>x.id.slice(-6)+' '+x.packet.text.slice(0,10)).join('\n')||'队列为空',
          [...rows,button('返回','status')]))
      }
      if(j.queueKeys&&Object.hasOwn(j.queueKeys,key)) {
        const target=jobs.get(j.queueKeys[key])
        delete j.queueKeys;record()
        if(target?.user===j.user&&!target.result&&['queued','waiting_agent'].includes(target.phase)) {
          send({type:'cancel',requestId:target.id,onlyQueued:true})
          return update(frame,j,progressCard(j,'已请求取消排队'))
        }
        return update(frame,j,progressCard(j,'队列已变化'))
      }
      if(!['status','cancel'].includes(key))return
      delete j.queueKeys
      record()
      if(key==='status') {
        const title=p?'等待答复':({running:'执行中',accepted:'已受理',queued:'排队中',waiting_agent:'等待上线'})[j.phase]||'等待执行'
        return update(frame,j,progressCard(j,title))
      }
      if(j.stopping)return
      j.stopping=true;save(j)
      send({type:'cancel',requestId:j.id})
      return status(frame,j,'已请求中断')
    }
    if(!p?.details||pending.has(j.id)||p.textOnly)return
    if(p.kind==='question'&&p.details.questions?.length===1&&key==='custom'){
      trace('custom.open',j)
      p.customUntil=Date.now()+300000
      record()
      return update(frame,j,card(p.task,'自定义回答','5 分钟内在聊天框直接发送答案',[button('返回','back')]))
    }
    if(key==='back'&&p.customUntil){
      delete p.customUntil
      record()
      return update(frame,j,promptCard(p))
    }
    const m={id:p.id,requestId:j.id}
    let title
    if(p.kind==='approval') {
      if(!['allow','deny'].includes(key))return
      Object.assign(m,{type:'approval',decision:key})
      title=key==='allow'?'已提交允许本次':'已提交拒绝'
    } else {
      const q=p.details.questions[0]
      const index=/^opt[0-5]$/.test(key)?Number(key.slice(3)):-1
      if(index>=0&&q.options[index]&&q.multiSelect) {
        const selected=new Set(p.selected)
        if(selected.has(index))selected.delete(index);else selected.add(index)
        p.selected=[...selected];record()
        return update(frame,j,promptCard(p))
      }
      const chosen=q.multiSelect&&key==='submit'?p.selected:!q.multiSelect&&q.options[index]?[index]:[]
      if(!chosen?.length)return
      Object.assign(m,{type:'answer',answers:[{id:q.id,selected:chosen.map(i=>q.options[i].label)}]})
      title='已提交回答'
    }
    delete p.customUntil
    record()
    const timer=setTimeout(()=>{
      pending.delete(j.id)
      status(frame,j,'提交状态待核对')
      if(j.prompt===p){p.notified=false;p.textOnly=true;save(j)}
    },3200)
    timer.unref()
    pending.set(j.id,{frame,id:p.id,title,timer})
    send(m)
    trace('card.submitted',j)
  })
  return submitted
}


export function consumeCustom(jobs,user,text,save) {
  const target=[...jobs.values()].find(j=>j.user===user&&!j.done&&!j.result&&
    j.prompt?.kind==='question'&&j.prompt.ids?.length===1&&j.prompt.customUntil)
  if(!target)return
  const p=target.prompt
  const expired=Date.now()>=p.customUntil
  delete p.customUntil
  save(target)
  return {target,expired,cancel:text==='取消自填'}
}
