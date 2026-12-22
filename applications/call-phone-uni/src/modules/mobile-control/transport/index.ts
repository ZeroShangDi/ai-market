import {reactive} from 'vue';
import {bindingBases,currentLinkBinding,forgetLinkAddress,loadBindings,rememberLinkAddress,saveLinkAddresses,type AgentLinkBinding} from '@/services/agent-link';
import {createAppRuntime} from '../runtime/app';
import {dispatchRuntimeCall} from '../runtime/calls.mjs';
import {ControlSession} from './session.mjs';

const DEVICE_KEY='mobile-control.device.v1', RECEIPTS_KEY='mobile-control.accepted.v1';
export const controlState=reactive({enabled:false,status:'未开启',desktop:'',background:false});
let active: { close: () => void; verify: () => void } | undefined;
const failedAddresses = new Set<string>();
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
export async function startMobileControl(binding: AgentLinkBinding) {
 const stopping = stopMobileControl();
 const version = generation;
 await stopping;
 if (version !== generation) return;
 const runtime = createAppRuntime();
 const available = runtime.available();
 await runtime.runtime.close();
 if (version !== generation) return;
 if (!available) throw Error('ACCESSIBILITY_UNAVAILABLE');

 target = binding;
 controlState.enabled = true;
 controlState.desktop = binding.desktopName || binding.name;
 uni.onNetworkStatusChange?.(networkChanged);
 await connect(++generation);
}

function retry(version: number, delay: number) {
 if (!controlState.enabled || version !== generation) return;
 clearTimeout(reconnect);
 reconnect = setTimeout(() => {
  reconnect = undefined;
  void connect(version);
 }, delay);
}

async function connect(version: number) {
 await closing;
 if (!controlState.enabled || version !== generation || !target || active) return;
 const binding = currentLinkBinding(target);
 if (!binding) {
  await stopMobileControl();
  return;
 }

 const base = bindingBases(binding).find(address => !failedAddresses.has(address));
 if (!base) {
  controlState.status = '电脑地址不可达，正在重连';
  failedAddresses.clear();
  retry(version, 2000);
  return;
 }

 const failure = () => {
  if (version !== generation || !controlState.enabled) return;
  forgetLinkAddress(binding, base);
  failedAddresses.add(base);
  controlState.status = '正在重连';
  retry(version, 0);
 };

 let local: ReturnType<typeof createAppRuntime>;
 try {
  local = createAppRuntime();
 } catch {
  controlState.status = '手机控制启动失败';
  return;
 }
 if (!local.available()) {
  await local.runtime.close();
  if (version !== generation) return;
  controlState.status = '无障碍服务未连接';
  retry(version, 2000);
  return;
 }

 controlState.status = '连接中';
 const epoch = id('epoch'), device = deviceId();
 const url = base.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
 let current: UniApp.SocketTask;
 try {
  current = uni.connectSocket({ url: `${url}/api/control/socket`, header: { Authorization: `Bearer ${binding.token}` }, complete() {} });
 } catch {
  closing = local.runtime.close().catch(() => {});
  failure();
  return;
 }
 const currentSession = new ControlSession({
  deviceId: device, epoch, runtime: local.runtime, capabilities: local.operations(),
  dispatch: dispatchRuntimeCall, scope: binding.baseUrl, checkpoint,
  send: (value: unknown) => current.send({ data: JSON.stringify(value), fail: () => disconnect(true) })
 });
 let ready = false, canVerify = false, disposed = false;
 let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => disconnect(true), 6000);
 active = { close: () => disconnect(false), verify };

 function disconnect(retryAddress: boolean) {
  if (disposed) return;
  disposed = true;
  clearTimeout(timer);
  active = undefined;
  closing = Promise.allSettled([closing, currentSession.close()]);
  current.close({});
  if (retryAddress) failure();
 }

 function verify() {
  if (!ready || !canVerify || timer) return;
  timer = setTimeout(() => disconnect(true), 4000);
  current.send({ data: JSON.stringify({ type: 'ping' }), fail: () => disconnect(true) });
 }

 current.onOpen(() => {
  if (disposed || version !== generation) return;
  current.send({ data: JSON.stringify(currentSession.hello()), fail: () => disconnect(true) });
 });
 current.onMessage(event => {
  if (disposed || version !== generation) return;
  try {
   if (typeof event.data !== 'string' || event.data.length > 65536) {
    disconnect(true);
    return;
   }
   const message = JSON.parse(event.data);
   if (message.type === 'ready' && message.deviceId === device && message.deviceEpoch === epoch) {
    clearTimeout(timer);
    timer = undefined;
    ready = true;
    canVerify = Boolean(message.addresses);
    if (message.addresses) saveLinkAddresses(binding, message.addresses);
    rememberLinkAddress(binding, base);
    failedAddresses.clear();
    controlState.status = '已连接';
   } else if (ready && message.type === 'addresses' && message.addresses) {
    saveLinkAddresses(binding, message.addresses);
   } else if (ready && message.type === 'pong') {
    clearTimeout(timer);
    timer = undefined;
   }
   void currentSession.receive(message).catch(() => disconnect(true));
  } catch {
   disconnect(true);
  }
 });
 current.onClose(() => disconnect(true));
 current.onError(() => disconnect(true));
}

function networkChanged(result: { isConnected: boolean }) {
 if (!controlState.enabled || !target) return;
 clearTimeout(reconnect);
 reconnect = undefined;
 const version = ++generation;
 active?.close();
 forgetLinkAddress(target);
 failedAddresses.clear();
 controlState.status = result.isConnected ? '正在重连' : '网络未连接';
 if (result.isConnected) void connect(version);
}

export async function stopMobileControl() {
 controlState.enabled = false;
 controlState.status = '未开启';
 controlState.desktop = '';
 generation++;
 clearTimeout(reconnect);
 reconnect = undefined;
 failedAddresses.clear();
 target = undefined;
 uni.offNetworkStatusChange?.(networkChanged);
 active?.close();
 await closing;
}

export function mobileControlForeground() {
 controlState.background = false;
 if (!controlState.enabled) return;
 if (active) active.verify();
 else if (!reconnect) void connect(generation);
}

export function mobileControlBackground() {
 // Accessibility controls other apps, so an ordinary onHide keeps the control session.
 controlState.background = true;
}
