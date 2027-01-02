import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PhoneStore } from '../src/store.js';

it('imports all legacy rows exactly once and preserves old history, receipts and ids', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'workday-'));
  try {
    const file = path.join(dir,'history.json');
    const messages = Array.from({length:3000}, (_,i) => ({
      id:String(i+1), seq:i+1, at:Date.now()-35*86400000, direction:'in', agent:'@workgroup',
      text:'甲'.repeat(800), type:'text', read:false, clientId:'user-'+i
    }));
    const original = JSON.stringify({version:2, messages, nextSeq:3050});
    fs.writeFileSync(file,original);
    const store = new PhoneStore(file).load();
    expect(store.after(0)).toHaveLength(3000);
    expect(store.markRead(['1'])).toBe(true);
    const event = store.append({direction:'out',agent:'@workgroup',text:'晚间结果',type:'text',
      source:{target:'agent',taskId:'1',taskStatus:'completed'}});
    expect(event.seq).toBe(3050);
    store.close();
    const restored = new PhoneStore(file).load();
    expect(restored.after(0)[0]).toEqual({...messages[0], read:true});
    expect(restored.after(3000)).toEqual([event]);
    expect(restored.append(messages[0] as any).seq).toBe(1);
    expect(fs.readFileSync(file,'utf8')).toBe(original);
    restored.close();
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

it('rolls back invalid migrations and permits a corrected import', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'migration-'));
  try {
    const file = path.join(dir,'history.json');
    const row = {id:'a',seq:1,at:1,text:'earliest'};
    fs.writeFileSync(file,JSON.stringify({messages:[row,row]}));
    expect(()=>new PhoneStore(file).load()).toThrow();
    fs.writeFileSync(file,JSON.stringify({messages:[row]}));
    const store = new PhoneStore(file).load();
    expect(store.after(0)).toEqual([row]);
    store.close();
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

it('retains transcripts and call messages without requeueing speech or losing attachments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'speech-'));
  try {
    const file = path.join(dir,'history.json');
    const store = new PhoneStore(file).load();
    const media = store.append({direction:'in', agent:'a', text:'', type:'audio', attachments:[{id:'audio1'}]});
    expect(store.recordSpeech(media.id,'b','wrong')).toBe(false);
    expect(store.recordSpeech(media.id,'a','我的项目')).toBe(true);
    store.recordSpeech('c1','b','记住喜好','call','in');
    store.recordSpeech('c1','b','记住喜好','call','in');
    store.recordSpeech('c2','b','好','call','out');
    store.close();
    const restored = new PhoneStore(file).load();
    expect(restored.context(0).map(m=>m.text)).toEqual(['我的项目','记住喜好','好']);
    expect(restored.context(Date.now()+1)).toEqual([]);
    expect(restored.after(0)).toEqual([{...media,text:'我的项目'}]);
    restored.close();
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

it('retrieves bounded literal matches and adjacent corrections across messages and calls',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'archive-search-'));
  const store=new PhoneStore(path.join(dir,'history.json')).load();
  try {
    const append=(text:string,agent='a')=>store.append({type:'text',direction:'in',text,agent});
    for(let i=0;i<12;i++) append('匹配%_编号'+i);
    append('跨窗口','b');
    store.recordSpeech('call1','a','更正原值','voice','in');
    append('实际编号');
    const last=append('匹配%_编号12');
    const params={keyword:'%_',window:'a',hits:2,following:2,spanMs:900000,since:0,before:last.seq};
    const search=(overrides={})=>store.searchContext({...params,...overrides}).map(row=>row.text);
    expect(search()).toEqual(['匹配%_编号10','匹配%_编号11','更正原值','实际编号']);
    expect(search({excludeCall:'voice'})).not.toContain('更正原值');
    expect(search({keyword:'更正'})).toEqual(['更正原值','实际编号']);
    expect(search({window:'b'})).toEqual([]);
    expect(search({keyword:"' OR 1=1 --"})).toEqual([]);
    expect(search({keyword:'',before:undefined})).toHaveLength(2);
    expect(store.after(0)).toHaveLength(15);
  } finally {store.close();fs.rmSync(dir,{recursive:true,force:true});}
});
