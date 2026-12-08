import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  decodeGrants,
  encodeGrants,
  grantOptionName,
  loadSessionGrants,
  restorableGrants,
  saveSessionGrants,
} from '../build/grant-store.js';
import { addGrant, listGrants, onGrantsChanged, pruneGrants, resetGrants, revokeGrant } from '../build/grants.js';
import { executeTmux } from '../build/tmux.js';

const SERVER = '/private/tmp/tmux-501/default:16186:1788462695';
const SESSION = 'f3b0c2de-1111-2222-3333-444455556666';

const pane = { kind: 'pane', id: '%16', windowId: '@4', sessionId: '$1', since: 1000, label: '%16  win:ps.0  "C:\\\\x" #{pane_id}', reason: 'run the build; it\'s "quick"', shell: 'windows' };
const window = { kind: 'window', id: '@7', windowId: '@7', sessionId: '$2', since: 2000, label: '@7  ops:logs', reason: 'tail logs' };

test('the option name is fixed per session and gives nothing away', () => {
  assert.equal(grantOptionName(SESSION), grantOptionName(SESSION));
  assert.notEqual(grantOptionName(SESSION), grantOptionName('another'));
  assert.match(grantOptionName('../../etc/passwd; rm -rf ~'), /^@mcp_grants_[0-9a-f]{32}$/);
});

test('a value only restores for the session that wrote it', () => {
  const raw = encodeGrants(SESSION, [pane, window]);
  assert.deepEqual(decodeGrants(SESSION, raw), [pane, window]);
  assert.deepEqual(decodeGrants('another-session', raw), []);
});

test('a damaged value restores nothing', () => {
  assert.deepEqual(decodeGrants(SESSION, '{ not json'), []);
  assert.deepEqual(decodeGrants(SESSION, JSON.stringify({ version: 2, sessionId: SESSION, grants: [pane] })), []);
  const odd = JSON.stringify({ version: 1, sessionId: SESSION, grants: [{ kind: 'pane', id: 'rm -rf' }, pane] });
  assert.deepEqual(decodeGrants(SESSION, odd), [pane]);
});

test('only targets that still exist come back', () => {
  assert.deepEqual(restorableGrants([pane, window], new Set(['%16']), new Set(['@4', '@7'])), [pane, window]);
  assert.deepEqual(restorableGrants([pane, window], new Set([]), new Set(['@7'])), [window]);
});

test('kept in tmux, read back unchanged, and gone when nothing is held', async () => {
  const session = `test-${randomUUID()}`;
  const name = grantOptionName(session);
  try {
    await saveSessionGrants(session, [pane, window]);
    assert.ok((await executeTmux(['show-options', '-g'])).includes(name));
    // Quotes, backslashes, `#{…}` and `;` survive the trip through tmux.
    assert.deepEqual(await loadSessionGrants(session), [pane, window]);
    await saveSessionGrants(session, []);
    assert.equal(await executeTmux(['show-options', '-gqv', name]), '');
    assert.deepEqual(await loadSessionGrants(session), []);
  } finally {
    await executeTmux(['set-option', '-gu', name]).catch(() => {});
  }
});

test('every change to the grants is announced, and only real changes', () => {
  resetGrants();
  let changes = 0;
  onGrantsChanged(() => { changes += 1; });
  addGrant({ kind: 'pane', id: '%1', windowId: '@1', sessionId: '$0' }, SERVER);
  assert.equal(changes, 1);
  assert.equal(revokeGrant('%99'), false);
  assert.equal(changes, 1);
  revokeGrant('%1');
  assert.equal(changes, 2);
  addGrant({ kind: 'pane', id: '%2', windowId: '@1', sessionId: '$0' }, SERVER);
  pruneGrants(new Set(['%2']), new Set(['@1']));
  assert.equal(changes, 3);
  pruneGrants(new Set([]), new Set(['@1']));
  assert.equal(changes, 4);
  assert.deepEqual(listGrants(), []);
  resetGrants();
});
