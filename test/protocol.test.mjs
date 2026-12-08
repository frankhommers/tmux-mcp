import assert from 'node:assert/strict';
import test from 'node:test';

import { parseDispatchMessage, supportsProtocol } from '../build/protocol.js';

test('a revoke frame naming a target is understood', () => {
  const message = parseDispatchMessage(JSON.stringify({ type: 'revoke', target: '%3' }));
  assert.deepEqual(message, { type: 'revoke', target: '%3' });
});

test('inventory validation only accepts concrete tmux ids', () => {
  const message = { type: 'validate', id: 'v-1', tmuxServer: '/socket:1:100', targets: ['%3', '@4'] };
  assert.deepEqual(parseDispatchMessage(JSON.stringify(message)), message);
  for (const targets of [['*agents:*'], [null], ['%3', 4], '%3']) {
    assert.equal(parseDispatchMessage(JSON.stringify({ ...message, targets })), null);
  }
});

test('acquired frames and protocol version helpers validate cleanly', () => {
  assert.deepEqual(
    parseDispatchMessage(JSON.stringify({ type: 'acquired', id: 'a-1', status: 'granted' })),
    { type: 'acquired', id: 'a-1', status: 'granted' },
  );
  assert.deepEqual(
    parseDispatchMessage(JSON.stringify({ type: 'acquired', id: 'a-2', status: 'revoked' })),
    { type: 'acquired', id: 'a-2', status: 'revoked' },
  );
  const busy = {
    type: 'acquired',
    id: 'a-3',
    status: 'busy',
    busyBy: { host: 'mbp', cwd: '/repo', operation: 'execute-command-wait-for-exit', since: 1234 },
  };
  assert.deepEqual(parseDispatchMessage(JSON.stringify(busy)), busy);
  assert.equal(parseDispatchMessage(JSON.stringify({ type: 'acquired', id: 'a-4', status: 'busy' })), null);
  assert.equal(parseDispatchMessage(JSON.stringify({ type: 'acquired', id: 'a-5', status: 'unknown' })), null);

  assert.equal(supportsProtocol('1.11', 11), true);
  assert.equal(supportsProtocol('1.12', 11), true);
  assert.equal(supportsProtocol('1.10', 11), false);
  assert.equal(supportsProtocol('2.0', 11), false);
});
