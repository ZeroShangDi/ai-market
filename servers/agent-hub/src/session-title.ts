import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';

type Counter = { session: number; task: number; groups: Record<string, number> };

// All adapters in the Hub reserve from one local-day sequence before the native write.
// Synchronous atomic replacement prevents interleaved reservations in this process.
export function sessionTitle(subject:string, group?:string,
  dir=path.join(os.homedir(),'.ai-market','agent-hub'), now=new Date()) {
  const day = [now.getFullYear(), now.getMonth()+1, now.getDate()].join('-');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file = path.join(dir,'session-numbers-'+day+'.json');
  const state:Counter = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8'))
    : {session:0,task:0,groups:{}};
  if (![state.task,state.session].every(n=>Number.isSafeInteger(n)&&n>=0) || !state.groups)
    throw Error('INVALID_SESSION_COUNTER');
  const key = group && 'g:'+group;
  const task = key ? (Object.hasOwn(state.groups,key) ? state.groups[key] : ++state.task) : undefined;
  if (key && task) state.groups[key]=task;
  const session = ++state.session;
  const tmp = file+'.'+randomUUID();
  fs.writeFileSync(tmp,JSON.stringify(state),{mode:0o600,flag:'wx'});
  fs.renameSync(tmp,file);
  const title = Array.from(subject.replace(/\s+/gu,' ').trim()).slice(0,32).join('');
  return [task && 'T'+task, 'S'+session, title].filter(Boolean).join(' · ');
}
