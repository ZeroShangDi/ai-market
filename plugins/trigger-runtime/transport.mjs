// Channel-neutral client. Each isolated plugin supplies its WS implementation.
export function transport({WebSocket,localUrl,trigger,event,trace,disconnected}) {
  let ws,ready=false,closed=false,last,attempts=0,reconnect
  const rpc=new Map()
  function receive(e) {
    last=Date.now()
    if(e.type==='ready'){ready=true;attempts=0}
    if(rpc.has(e.requestId)&&['error','uploaded','downloaded','acknowledged'].includes(e.type))return rpc.get(e.requestId)(e)
    event(e)
  }
  function send(m) {
    if(!ready||ws.readyState!==1)throw Error('OFFLINE')
    ws.send(JSON.stringify(m))
  }
  function request(m) {
    return new Promise((resolve,reject)=>{
      send(m)
      const timer=setTimeout(()=>{rpc.delete(m.requestId);reject(Error('TIMEOUT'))},30000)
      rpc.set(m.requestId,e=>{
        clearTimeout(timer)
        rpc.delete(m.requestId)
        if(e.type==='error')reject(Error(e.code))
        else resolve(e)
      })
    })
  }
  function connect() {
    ws=new WebSocket(localUrl,{handshakeTimeout:5000})
    last=Date.now()
    ws.on('open',()=>ws.send(JSON.stringify({type:'auth',id:trigger.id,secret:trigger.secret})))
    ws.on('message',raw=>receive(JSON.parse(raw.toString())))
    ws.on('error',()=>trace('trigger.connection_error'))
    ws.on('close',code=>{
      ready=false
      disconnected()
      for(const reject of rpc.values())reject({type:'error',code:'OFFLINE'})
      if(closed)return
      trace('trigger.closed',undefined,code)
      if(![4401,4403].includes(code))reconnect=setTimeout(connect,Math.min(30000,1000*2**attempts++))
    })
  }
  const ping=setInterval(()=>{
    if(Date.now()-last>50000)ws.terminate()
    else if(ready&&ws.readyState===1)send({type:'ping'})
  },20000)
  connect()
  return {
    request,send,isOpen:()=>ready&&ws.readyState===1,
    close(){closed=true;clearTimeout(reconnect);clearInterval(ping);ws.terminate()}
  }
}
