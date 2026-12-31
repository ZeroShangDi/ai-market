import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskQueue } from '../dist/task-queue.js';

test('explicit capacity, per-session order, cancellation and failure release', async () => {
  const queue = new TaskQueue(3);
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

test('default capacity admits independent sessions while same-window work waits in order', async () => {
  const queue = new TaskQueue();
  const gate = Promise.withResolvers();
  const started = [], queued = [];
  const run = (id, key = id, signal) => queue.run(key, async () => {
    started.push(id);
    await gate.promise;
  }, signal, () => queued.push(id));
  const cancel = new AbortController();
  const sessions = Array.from({length: 32}, (_, i) => 'root-' + i);
  const jobs = Promise.allSettled([
    run(sessions[0]), run('followup', sessions[0]), run('cancelled', sessions[0], cancel.signal),
    run('last', sessions[0]), ...sessions.slice(1).map(id => run(id))
  ]);
  cancel.abort();
  await Promise.resolve();
  const beforeRelease = started.slice();
  gate.resolve();
  const results = await jobs;
  assert.deepEqual(beforeRelease, sessions);
  assert.deepEqual(queued, ['followup','cancelled','last']);
  assert.deepEqual(started, [...sessions, 'followup','last']);
  assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason), [cancel.signal.reason]);
});

test('only an omitted capacity leaves independent sessions uncapped', () => {
  for (const capacity of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => new TaskQueue(capacity), /INVALID_TASK_CAPACITY/);
  }
});
