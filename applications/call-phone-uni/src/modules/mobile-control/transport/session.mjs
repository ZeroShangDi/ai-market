import {createControlAbortController} from '../runtime/signals.mjs';

const fail = code => ({status:'failed',verified:false,error:{code}});
const unknown = code => ({status:'unknown',verified:false,error:{code}});
const validId = value => typeof value==='string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
/** Authenticated control session. It never accepts remote source code or implements native actions. */
export class ControlSession {
 constructor({deviceId,epoch,runtime,capabilities,dispatch,send,checkpoint,scope,now=Date.now}) {
  Object.assign(this,{deviceId,epoch,runtime,capabilities,dispatch,send,checkpoint,scope,now});
  this.active=new Map();this.closed=false;this.ready=false;
 }
 hello(){return {type:'hello',deviceId:this.deviceId,epoch:this.epoch,capabilities:this.capabilities};}
 result(requestId,result){if(!this.closed)this.send({type:'result',requestId,deviceEpoch:this.epoch,result});}
 async receive(value){
  if(this.closed||!value||typeof value!=='object')return;
  if(value.type==='ready'){this.ready=value.deviceId===this.deviceId&&value.deviceEpoch===this.epoch;return;}
  if(value.type==='cancel'){
   if(value.deviceEpoch!==this.epoch)return;
   this.active.get(value.requestId)?.abort();return;
  }
  if(value.type!=='execute'||!validId(value.requestId))return;
  const id=value.requestId;
  if(!this.ready||value.deviceId!==this.deviceId||value.deviceEpoch!==this.epoch)return this.result(id,fail('STALE_DEVICE_EPOCH'));
  const expiry=typeof value.expiresAt==='string'?Date.parse(value.expiresAt):NaN;
  if(!Number.isFinite(expiry)||expiry<=this.now()||expiry>this.now()+120000)return this.result(id,fail('EXPIRED'));
  if(!value.call||JSON.stringify(value.call).length>65536)return this.result(id,fail('INVALID_ARGUMENT'));
  if(this.active.size>=8)return this.result(id,fail('QUEUE_FULL'));
  let accepted;
  try{accepted=this.checkpoint(`${this.scope}#${id}`,expiry);}catch{return this.result(id,fail('CHECKPOINT_FAILED'));}
  if(!accepted)return this.result(id,unknown('REQUEST_ALREADY_ACCEPTED'));
  const abort=createControlAbortController();this.active.set(id,abort);
  const timeout=setTimeout(()=>abort.abort(),Math.max(1,expiry-this.now()));
  try{
   const result=await this.dispatch(this.runtime,value.call,{signal:abort.signal});
   this.result(id,result);
  }catch{this.result(id,unknown('EXECUTION_UNCONFIRMED'));}
  finally{clearTimeout(timeout);this.active.delete(id);}
 }
 close(){
  if(this.closed)return;
  this.closed=true;this.ready=false;
  for(const abort of this.active.values())abort.abort();
  this.runtime.stop();
  // Native calls already dispatched must settle; Runtime.close awaits the actual callback.
  return this.runtime.close();
 }
}
