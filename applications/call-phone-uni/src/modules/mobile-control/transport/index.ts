import {reactive} from 'vue';
import {loadBindings,type AgentLinkBinding} from '@/services/agent-link';
import {createAppRuntime} from '../runtime/app';
import {dispatchRuntimeCall} from '../runtime/calls.mjs';
import {ControlSession} from './session.mjs';

const DEVICE_KEY='mobile-control.device.v1', RECEIPTS_KEY='mobile-control.accepted.v1';
export const controlState=reactive({enabled:false,status:'未开启',desktop:'',background:false});
let socket:UniApp.SocketTask|undefined,session:ControlSession|undefined;
let target:AgentLinkBinding|undefined, reconnect:ReturnType<typeof setTimeout>|undefined,generation=0;
let closing:Promise<unknown>=Promise.resolve();
function id(prefix:string){return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,14)}`;}
function deviceId(){let value=uni.getStorageSync(DEVICE_KEY);if(typeof value!=='string'||!/^phone-[a-z0-9-]+$/.test(value)){value=id('phone');uni.setStorageSync(DEVICE_KEY,value);}return value;}
function checkpoint(key:string,expiry:number){
 const now=Date.now(),raw=uni.getStorageSync(RECEIPTS_KEY);
 const rows:Array<{key:string;until:number}>=Array.isArray(raw)?raw.filter(item=>item&&typeof item.key==='string'&&item.until>now):[];
 if(rows.some(item=>item.key===key))return false;
 if(rows.length>=2000)throw Error('CHECKPOINT_FULL');
 // Retain at least a day, including across connection epochs and app restarts.
 rows.push({key,until:Math.max(expiry,now+86400000)});uni.setStorageSync(RECEIPTS_KEY,rows);return true;
}
export function controlDesktops(){
 const seen=new Set<string>();
 return loadBindings().filter(binding=>{if(seen.has(binding.baseUrl))return false;seen.add(binding.baseUrl);return true;});
}
export async function startMobileControl(binding:AgentLinkBinding){
 await stopMobileControl();
 const runtime=createAppRuntime();
 if(!runtime.available()){await runtime.runtime.close();throw Error('ACCESSIBILITY_UNAVAILABLE');}
 await runtime.runtime.close();
 target={...binding};controlState.enabled=true;controlState.desktop=binding.desktopName||binding.name;
 try{await connect(++generation);}catch{await stopMobileControl();throw Error('CONTROL_START_FAILED');}
}
async function connect(version:number){
 reconnect=undefined;
 if(!controlState.enabled||version!==generation||!target)return;
 await closing;
 if(!controlState.enabled||version!==generation||!target)return;
 if(!loadBindings().some(row=>row.baseUrl===target!.baseUrl&&row.token===target!.token)){await stopMobileControl();return;}
 const local=createAppRuntime();
 if(!local.available()){await local.runtime.close();controlState.status='无障碍服务未连接';clearTimeout(reconnect);reconnect=setTimeout(()=>void connect(version),2000);return;}
 const epoch=id('epoch'),device=deviceId();
 const base=target.baseUrl.replace(/\/+$/,'').replace(/^http:/,'ws:').replace(/^https:/,'wss:');
 controlState.status='连接中';
 const current=uni.connectSocket({url:`${base}/api/control/socket`,header:{Authorization:`Bearer ${target.token}`},complete() {}});
 socket=current;
 const currentSession=new ControlSession({deviceId:device,epoch,runtime:local.runtime,capabilities:local.operations(),dispatch:dispatchRuntimeCall,scope:target.baseUrl,checkpoint,send:(value:unknown)=>{current.send({data:JSON.stringify(value),fail:()=>disconnect()});}});
 session=currentSession;
 let disconnected=false;
 function disconnect(){
  if(disconnected)return;disconnected=true;
  current.close({});
  closing=Promise.resolve(currentSession.close()).catch(()=>{});
  if(socket===current){socket=undefined;session=undefined;}
  if(version===generation&&controlState.enabled){controlState.status='已断线';clearTimeout(reconnect);reconnect=setTimeout(()=>void connect(version),2000);}
 }
 current.onOpen(()=>{if(version!==generation){current.close({});return;}current.send({data:JSON.stringify(currentSession.hello())});});
 current.onMessage(event=>{
  if(version!==generation)return;
  try{
   if(typeof event.data!=='string'||event.data.length>65536){current.close({});return;}
   const message=JSON.parse(event.data);
   if(message.type==='ready'&&message.deviceId===device&&message.deviceEpoch===epoch)controlState.status='已连接';
   void currentSession.receive(message).catch(()=>disconnect());
  }catch{current.close({});}
 });
 current.onClose(disconnect);current.onError(disconnect);
}
export async function stopMobileControl(){
 controlState.enabled=false;controlState.status='未开启';controlState.desktop='';generation++;
 clearTimeout(reconnect);reconnect=undefined;
 const oldSocket=socket,oldSession=session;socket=undefined;session=undefined;
 oldSocket?.close({});closing=Promise.allSettled([closing,Promise.resolve(oldSession?.close())]);await closing;
}
export function mobileControlForeground(){controlState.background=false;if(controlState.enabled&&!socket&&!reconnect)void connect(generation);}
export function mobileControlBackground(){
 // Accessibility controls other apps; leaving this App is expected and must not destroy the active runtime.
 controlState.background=true;
}
