#!/usr/bin/env node
/** Network executes; USB only verifies. Run against the explicitly opened control-test page. */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
const root=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const args=process.argv.slice(2), flag=name=>{const i=args.indexOf('--'+name);return i<0?undefined:args[i+1];};
if(args.includes('--help')){
 console.log('node scripts/operator-control-test.mjs --config <private.json> --device <adb-serial> [--adb <path>] [--package uni.UNID608100] [--phase basic|navigation] [--output <private-dir>]');process.exit(0);
}
const config=flag('config')||process.env.MOBILE_CONTROL_CONFIG, serial=flag('device')||process.env.ANDROID_SERIAL;
if(!config)throw Error('--config is required');
const adb=flag('adb')||process.env.ADB||'adb', pkg=flag('package')||'uni.UNID608100', phase=flag('phase')||'basic';
const output=path.resolve(flag('output')||path.join(root,'.local','control-validation',`run-${Date.now()}`));
fs.mkdirSync(output,{recursive:true,mode:0o700});
const cli=path.resolve(root,'../../plugins/mobile-control/cli.mjs'), report={startedAt:new Date().toISOString(),phase,packageName:pkg,items:[]};
let halted=false;
function add(name,status,detail,receipt){
 const item={name,status,detail,...(receipt?{receipt:{requestId:receipt.requestId,status:receipt.status,error:receipt.error?.code,verified:receipt.verified}}:{})};
 report.items.push(item);console.log(`${status.padEnd(11)} ${name}: ${detail}`);save();
}
function save(){fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2),{mode:0o600});}
function runCli(command,input){
 const r=spawnSync(process.execPath,[cli,command,'--config',path.resolve(config)],{input:input?JSON.stringify(input):undefined,encoding:'utf8',timeout:70000,maxBuffer:12*1024*1024});
 if(r.status!==0)throw Error('CONTROL_CLI_FAILED');
 try{return JSON.parse(r.stdout);}catch{throw Error('CONTROL_INVALID_RESPONSE');}
}
function execute(call){const response=runCli('execute',{requestId:randomUUID(),call});return {...response.result,requestId:response.requestId};}
function act(operation,argumentsValue={}){return execute({operation:'action',action:{operation,arguments:argumentsValue}});}
function xmlDecode(s){return s.replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');}
function usb(){
 if(!serial)return {ok:false,reason:'ADB_SERIAL_REQUIRED'};
 const state=spawnSync(adb,['-s',serial,'get-state'],{encoding:'utf8',timeout:5000});
 if(state.status!==0||state.stdout.trim()!=='device')return {ok:false,reason:'ADB_UNAVAILABLE'};
 const dump=spawnSync(adb,['-s',serial,'exec-out','uiautomator','dump','/dev/tty'],{encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024});
 if(dump.status!==0)return {ok:false,reason:'USB_OBSERVATION_FAILED'};
 const nodes=[...dump.stdout.matchAll(/<node\b([^>]+)>/g)].map(m=>Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(v=>[v[1],xmlDecode(v[2])])));
 const texts=nodes.map(n=>n.text||n['content-desc']||'');
 return {ok:nodes.length>0,nodes,texts,reason:nodes.length?'':'USB_EMPTY_TREE'};
}
function testPage(snapshot){
 if(snapshot?.foregroundPackage!==pkg||!Array.isArray(snapshot.nodes))return false;
 const texts=snapshot.nodes.flatMap(n=>[n.text,n.description]).filter(Boolean);
 return texts.some(t=>t.includes('测试点击'))&&texts.some(t=>t.includes('长按计数：'))&&texts.some(t=>t.includes('输入结果：'));
}
function usbPage(value){return value.ok&&value.nodes.some(n=>n.package===pkg)&&['测试点击','长按计数：','输入结果：'].every(t=>value.texts.some(s=>s.includes(t)));}
function marker(value,label){const hits=value.texts.filter(s=>s.startsWith(label));const unique=[...new Set(hits)];return unique.length===1?unique[0].slice(label.length):undefined;}
function evidence(name,value){
 const summary={ok:value.ok,reason:value.reason,packagePresent:value.nodes?.some(n=>n.package===pkg),clickCount:marker(value,'点击计数：'),longClickCount:marker(value,'长按计数：'),inputMatchesTestValue:value.texts?.some(t=>t==='输入结果：OperatorTest123'),scrollPosition:marker(value,'滚动位置：')};
 fs.writeFileSync(path.join(output,name+'.json'),JSON.stringify(summary,null,2),{mode:0o600});
}
function observe(){const result=act('observe');if(result.status!=='completed'||!testPage(result.data))throw Error('TEST_PAGE_NOT_CONFIRMED');return result.data;}
function unique(snapshot,predicate){const rows=snapshot.nodes.filter(n=>n.visible&&n.enabled&&predicate(n));if(rows.length!==1)throw Error('TARGET_NOT_UNIQUE');const n=rows[0];return {snapshotId:snapshot.snapshotId,nodeRef:n.nodeRef};}
function accepted(receipt){return ['completed','dispatched'].includes(receipt.status);}
function stopOnUnknown(receipt){if(receipt.status==='unknown')halted=true;}
async function delay(){await new Promise(r=>setTimeout(r,700));}
async function writeCheck(name,makeAction,label,check){
 if(halted){add(name,'blocked','Previous action outcome unknown; no further writes');return;}
 try{
  const before=usb();if(!usbPage(before)){add(name,'blocked',before.reason||'USB_TEST_PAGE_NOT_CONFIRMED');return;}
  const prior=marker(before,label);if(prior===undefined){add(name,'blocked','USB marker not unique');return;}
  const snapshot=observe(), action=makeAction(snapshot);
  const receipt=act(action.operation,{expectedPackage:pkg,...action.arguments});stopOnUnknown(receipt);
  if(receipt.status==='failed'){add(name,receipt.error?.code==='UNSUPPORTED'?'unsupported':'failed',receipt.error?.code||'NATIVE_FAILED',receipt);return;}
  if(!accepted(receipt)){add(name,'blocked','Unknown action outcome; never replayed',receipt);return;}
  await delay();const after=usb();evidence(name+'-usb',after);
  if(!usbPage(after)){halted=true;add(name,'blocked',after.reason||'TEST_PAGE_CHANGED',receipt);return;}
  const next=marker(after,label);
  add(name,next!==undefined&&check(prior,next)?'passed':'failed',next===undefined?'USB marker missing':'Independent USB postcondition '+(next!==undefined&&check(prior,next)?'matched':'did not match'),receipt);
 }catch(e){add(name,'blocked',e.message);}
}
try{
 const status=runCli('status');
 if(!status.connected||!status.device)throw Error('PHONE_CONTROL_NOT_CONNECTED');
 const receipt=act('observe');
 if(receipt.status!=='completed'||!testPage(receipt.data))throw Error('Open the dedicated control-test page before running');
 add('observe','passed','Network returned test-page snapshot; '+receipt.data.nodes.length+' nodes',receipt);
 const capabilities=status.device.capabilities||[];
 if(phase==='navigation'){
  for(const name of ['back','home','recentApps','launchApp'])add(name,'blocked','Separate navigation scenario requires explicit expected destination and return verification; not run by this basic harness');
 }else if(phase==='basic'){
  if(capabilities.includes('screenshot')&&usbPage(usb())){
   observe();
   const shot=act('screenshot');
   const valid=shot.status==='completed'&&Number.isInteger(shot.data?.width)&&shot.data.width>0&&Number.isInteger(shot.data?.height)&&shot.data.height>0&&typeof shot.data?.base64==='string';
   if(valid){
    fs.writeFileSync(path.join(output,'operator-screenshot.jpg'),Buffer.from(shot.data.base64,'base64'),{mode:0o600});
    const screenState=usb();
    if(usbPage(screenState)){
     const capture=spawnSync(adb,['-s',serial,'exec-out','screencap','-p'],{timeout:10000,maxBuffer:12*1024*1024});
     if(capture.status===0&&capture.stdout?.length>8)fs.writeFileSync(path.join(output,'usb-screenshot.png'),capture.stdout,{mode:0o600});
    }
    add('screenshot','blocked','Network image received; compare private operator-screenshot.jpg and usb-screenshot.png manually if available',shot);
   }else add('screenshot',shot.error?.code==='UNSUPPORTED'?'unsupported':'failed',shot.error?.code||'Invalid screenshot',shot);
  }else add('screenshot',capabilities.includes('screenshot')?'blocked':'unsupported',capabilities.includes('screenshot')?'USB_TEST_PAGE_NOT_CONFIRMED':'Not advertised');
  await writeCheck('click-node',s=>({operation:'click',arguments:{target:unique(s,n=>n.text==='测试点击'||n.description==='测试点击')}}),'点击计数：',(a,b)=>Number(b)===Number(a)+1);
  await writeCheck('click-point',s=>{const t=unique(s,n=>n.text==='测试点击'||n.description==='测试点击'),n=s.nodes.find(n=>n.nodeRef===t.nodeRef),b=n.bounds;const point={x:Math.round((b.left+b.right)/2),y:Math.round((b.top+b.bottom)/2)};if(!Number.isInteger(point.x)||!Number.isInteger(point.y)||point.x<0||point.y<0||point.x>=s.display.width||point.y>=s.display.height)throw Error('TARGET_GEOMETRY_INVALID');return {operation:'click',arguments:{target:{point}}};},'点击计数：',(a,b)=>Number(b)===Number(a)+1);
  await writeCheck('longClick',s=>({operation:'longClick',arguments:{target:unique(s,n=>n.text==='测试长按'||n.description==='测试长按'),durationMs:700}}),'长按计数：',(a,b)=>Number(b)===Number(a)+1);
  await writeCheck('setText',s=>({operation:'setText',arguments:{target:unique(s,n=>n.editable&&!n.password),text:'OperatorTest123'}}),'输入结果：',(_a,b)=>b==='OperatorTest123');
  for(const [name,makeAction,expected] of [
   ['wrong-package',()=>({operation:'click',arguments:{expectedPackage:'invalid.test.package',target:{point:{x:1,y:1}}}}),'WRONG_APPLICATION'],
   ['out-of-bounds',s=>({operation:'click',arguments:{expectedPackage:pkg,target:{point:{x:s.display.width,y:0}}}}),'OUT_OF_BOUNDS'],
   ['password-target',s=>({operation:'setText',arguments:{expectedPackage:pkg,target:unique(s,n=>n.password&&n.editable),text:'NeverWriteThis'}}),'PASSWORD_TARGET']
  ]){
   try{if(halted)throw Error('Previous outcome unknown');const before=usb();if(!usbPage(before))throw Error('USB_TEST_PAGE_NOT_CONFIRMED');const s=observe(),a=makeAction(s),r=act(a.operation,a.arguments);stopOnUnknown(r);const after=usb();evidence(name+'-usb',after);const unchanged=usbPage(after)&&marker(before,'点击计数：')===marker(after,'点击计数：')&&marker(before,'长按计数：')===marker(after,'长按计数：')&&marker(before,'输入结果：')===marker(after,'输入结果：');add(name,r.status==='failed'&&r.error?.code===expected&&unchanged?'passed':'failed','Expected '+expected+' and unchanged test markers',r);}catch(e){add(name,'blocked',e.message);}
  }
  for(const name of ['scroll','swipe','waitFor','back','home','recentApps','launchApp'])add(name,'blocked','Not executed: needs a dedicated unique target and independent postcondition scenario');
  for(const name of ['pressKey','drag'])add(name,capabilities.includes(name)?'blocked':'unsupported',capabilities.includes(name)?'Needs dedicated scenario':'Not advertised by NativeDriver');
 }else throw Error('Unknown phase');
}catch(e){add('setup','blocked',e.message);}
report.finishedAt=new Date().toISOString();save();console.log('Private report: '+path.join(output,'report.json'));
process.exitCode=report.items.some(i=>i.status==='failed')?1:report.items.some(i=>i.status==='blocked')?2:0;
