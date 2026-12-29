import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskQueue } from '../dist/task-queue.js';

test('capacity, per-session order, cancellation and failure release', async () => {
  const queue = new TaskQueue();
  const events = [];
  const gate = Promise.withResolvers();
  const run = (id,key=id,signal) => queue.run(key,async()=>{
    events.push(id);
    if (id==='a') await gate.promise;
    if (id==='b') throw Error('failed');
  },signal);
  const abort = new AbortController();
  const jobs = [run('a'),run('next','a'),run('b'),run('c'),run('cancel','cancel',abort.signal),run('d')];
  abort.abort();
  const results = Promise.allSettled(jobs);
  await Promise.resolve();
  assert.deepEqual(events,['a','b','c']);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(events,['a','b','c','d']);
  gate.resolve();
  assert.deepEqual((await results).map(item=>item.status),['fulfilled','fulfilled','rejected','fulfilled','rejected','fulfilled']);
  assert.equal(events.at(-1),'next');
});
