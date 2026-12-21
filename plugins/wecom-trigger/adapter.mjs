import {WSClient} from '@wecom/aibot-node-sdk'
import {bridge} from './bridge.mjs'

export function check({botId,secret}) {
  const silent=()=>{}
  const bot=new WSClient({botId,secret,maxReconnectAttempts:0,maxAuthFailureAttempts:1,
    logger:{info:silent,debug:silent,warn:silent,error:silent}})
  return new Promise((resolve,reject)=>{
    bot.on('authenticated',resolve)
    bot.on('error',reject)
    bot.on('disconnected',reject)
    bot.connect()
  }).finally(()=>bot.disconnect())
}

export function start({config,trigger,localUrl,stateDir},report) {
  const statuses={'wecom.authenticated':'ready','wecom.disconnected':'offline','wecom.error':'failed'}
  return bridge({...config,trigger,localUrl,stateDir,freeChat:true,log:line=>{
    const row=JSON.parse(line)
    report({...row,status:statuses[row.event]})
  }})
}
