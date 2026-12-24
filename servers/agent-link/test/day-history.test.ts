import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PhoneStore } from '../src/store.js';

const hour = 3600000;
function seed(file: string, count: number, width = 20) {
  const store = new PhoneStore(file);
  const at = Date.now() - 20 * hour;
  store.data.messages = Array.from({length:count}, (_, i) => ({
    id:String(i+1), seq:i+1, at, direction:'in' as const, agent:'@workgroup',
    text:'甲'.repeat(width), type:'text' as const, read:true, clientId:null
  }));
  store.data.nextSeq = count + 1;
  return store;
}

it('keeps early workday messages across restart but ages the extension out after a day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'workday-'));
  try {
    const file = path.join(dir,'history.json');
    const store = seed(file,1200);
    store.data.messages[0].text = '晨会编号';
    store.append({direction:'out',agent:'@workgroup',text:'晚间结果',type:'text'});
    const restored = new PhoneStore(file).load();
    expect(restored.after(0)[0].text).toBe('晨会编号');
    expect(restored.after(1200)).toHaveLength(1);
    for (const row of restored.data.messages) row.at -= 5 * hour;
    restored.prune();
    expect(restored.data.messages).toHaveLength(500);
    expect(restored.data.messages[0].seq).toBe(702);
    restored.data.messages[0].at -= 7 * 24 * hour;
    restored.prune();
    expect(restored.data.messages).toHaveLength(499);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

it('bounds the extra workday history by count and text volume without dropping the newest 500', () => {
  const short = seed('',3000);
  short.prune();
  expect(short.data.messages).toHaveLength(2500);
  const long = seed('',900,4000);
  long.prune();
  expect(long.data.messages).toHaveLength(500);
  expect(long.data.messages.at(-1)?.seq).toBe(900);
});
