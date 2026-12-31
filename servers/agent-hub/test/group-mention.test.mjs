import test from 'node:test';
import assert from 'node:assert/strict';
import router from '../../../plugins/conversation-router/flow.cjs';

const members = [{ id: 'a', name: '同名' }, { id: 'b', name: '同名' }];
const resolve = mentions => router.resolveGroupMention(mentions, members);

test('group mention selects by stable ID even with duplicate display names', () => {
  assert.deepEqual(resolve(['b']), { agentId: 'b' });
});

test('missing or malformed mentions never select a default agent', () => {
  assert.deepEqual(resolve([]), { error: 'MENTION_REQUIRED' });
  for (const input of [undefined, null, 'a', [{}], [''], [' a'], [1]]) {
    assert.deepEqual(resolve(input), { error: 'INVALID_MENTIONS' });
  }
});

test('multiple targets do not silently dispatch to the first member', () => {
  for (const input of [['a', 'b'], ['a', 'a']]) {
    assert.deepEqual(resolve(input), { error: 'MULTIPLE_MENTIONS' });
  }
});

test('display names, stale IDs and ambiguous membership fail closed', () => {
  for (const input of [['同名'], ['A'], ['removed']]) {
    assert.deepEqual(resolve(input), { error: 'UNKNOWN_MEMBER' });
  }
  assert.deepEqual(router.resolveGroupMention(['a'], [members[0], members[0]]), { error: 'UNKNOWN_MEMBER' });
});
