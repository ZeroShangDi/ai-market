const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {startTriggers}=require('../dist/triggers');
const {Integrations}=require('../dist/integrations');

test('isolated plugin validates, redacts, restarts, persists and revokes one binding',async t=>{
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'integration-'));
  const folder=path.join(root,'mock');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder,'trigger.json'),JSON.stringify({id:'test',label:'test',identity:'account',fields:[{key:'account'},{key:'key',private:true}]}));
  fs.writeFileSync(path.join(folder,'adapter.mjs'),`
    export async function check(config){if(config.key==='bad')throw Error('bad')}
    export function start({config},report){
      report({event:'connected',status:'ready',secret:config.key})
      return ()=>{}
    }`);
  const vault={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  let manager,service;
  async function start(){
    manager=new Integrations(root,root,vault);
    service=await startTriggers(root,()=>true,async()=>'',0,()=>true,manager);
    await once(service.server,'listening');
  }
  const close=async()=>{manager.close();await new Promise(r=>service.server.close(r))};
  await start();
  t.after(async()=>{await close();fs.rmSync(root,{recursive:true,force:true})});
  const input={kind:'test',name:'name',workspace:root,agentId:'test',values:{account:'user',key:'masked-secret'}};
  await assert.rejects(service.manage('check',{...input,values:{account:'user',key:'bad'}}),/验证失败/);
  await service.manage('check',input);
  assert.equal(service.list().items.length,0);
  const id=await service.manage('create',input);
  const item=()=>service.list().items[0];
  const ready=async()=>{
    for(let i=0;i<100&&item().channel!=='已连接';i++)await delay(30);
    assert.equal(item().channel,'已连接');
  };
  await ready();
  assert.equal(service.secret(id),undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'bindings.json'),'utf8'))[0].secret,undefined);
  assert.ok(!JSON.stringify(service.list()).includes(input.values.key));
  assert.ok(!fs.readFileSync(path.join(root,'bindings.json'),'utf8').includes(input.values.key));
  assert.ok(!JSON.stringify(await service.manage('logs',{id})).includes(input.values.key));
  await assert.rejects(service.manage('create',input),/已绑定/);
  await service.manage('disable',{id});
  assert.equal(item().channel,'已停用');
  await service.manage('edit',{id,values:{key:'rotated'}});
  await service.manage('enable',{id});await ready();
  await service.manage('restart',{id});await ready();
  await close();await start();await ready();
  service.remove(id);
  assert.equal(service.list().items.length,0);
});
