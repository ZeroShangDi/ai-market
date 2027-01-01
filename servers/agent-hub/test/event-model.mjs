import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {skill} from '../../../plugins/conversation-router/skills.cjs';

// Only a response actually returned by the fixture can be traced to its input.
const events = new Map();
export function narrate(input) {
  const text = randomUUID();
  events.set(text, JSON.parse(input));
  return text;
}
export const eventOf = text => events.get(text);
export function narrated(text) {
  assert.ok(events.has(text), 'expected a generated event response');
  return events.get(text);
}
export const isEvent = system => system.startsWith(skill('event-response'));
export function withEvents(request) {
  return async (rows, tools, ...args) => {
    if (!isEvent(rows[0].content)) return request(rows, tools, ...args);
    assert.deepEqual(rows.map(row => row.role), ['system','user']);
    assert.equal(tools, undefined);
    return {content:narrate(rows[1].content)};
  };
}
export const reported = text => ({content:JSON.stringify({state:'reported',text})});
