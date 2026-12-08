import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { executeTmux } from '../build/tmux.js';
import { grantOptionName } from '../build/grant-store.js';

/** What the server kept in tmux for a session, or '' when nothing. */
async function stored(sessionId) {
  return executeTmux(['show-options', '-gqv', grantOptionName(sessionId)]);
}

function resultText(result) {
  return result.content[0]?.text ?? '';
}

/** One MCP server process, as a harness starts it for an agent session. */
async function startServer({ requestsDir, sessionId }) {
  const client = new Client({ name: 'grant-restore-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      'build/index.js', '--human-assigned', `--requests-dir=${requestsDir}`,
      ...(sessionId ? [`--session-id=${sessionId}`] : []),
    ],
    env: { ...process.env, TMUX_MCP_SESSION_ID: '', TMUX_MCP_SESSION_ID_ENV: '' },
    cwd: process.cwd(),
    stderr: 'pipe',
  });
  await client.connect(transport);
  return client;
}

async function waitFor(check, what) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Ask for a pane and hand it over through the requests directory, as the CLI does. */
async function grantPane(client, requestsDir, paneId) {
  const pending = client.callTool({ name: 'request-pane', arguments: { reason: 'build it', timeoutSeconds: 20 } });
  const requestId = await waitFor(async () => {
    const file = (await readdir(requestsDir)).find(entry => entry.endsWith('.json'));
    return file?.slice(0, -'.json'.length);
  }, 'a request file');
  await writeFile(join(requestsDir, `${requestId}.grant`), paneId, { mode: 0o600 });
  assert.match(resultText(await pending), /granted/i);
}

async function capture(client, paneId) {
  return client.callTool({ name: 'capture-pane', arguments: { paneId, lines: '5' } });
}

test('a server restarted for the same session keeps the panes it was handed', async () => {
  const sessionName = `tmux-mcp-restore-${process.pid}-${randomUUID()}`;
  const paneId = await executeTmux(['new-session', '-d', '-s', sessionName, '-P', '-F', '#{pane_id}']);
  const requestsDir = await mkdtemp(join(tmpdir(), 'tmux-mcp-req-'));
  const sessionId = `thread-${randomUUID()}`;
  const opts = { requestsDir, sessionId };

  try {
    const first = await startServer(opts);
    await grantPane(first, requestsDir, paneId);
    assert.notEqual((await capture(first, paneId)).isError, true);
    const saved = JSON.parse(await waitFor(() => stored(sessionId), 'the grant to be kept in tmux'));
    assert.equal(saved.grants[0].id, paneId);
    assert.equal(saved.grants[0].reason, 'build it');
    // What T3's stop button does: the process is gone, no goodbye.
    await first.close();

    const second = await startServer(opts);
    try {
      const again = await capture(second, paneId);
      assert.notEqual(again.isError, true, resultText(again));
      const sessions = JSON.parse(resultText(await second.callTool({ name: 'list-sessions', arguments: {} })));
      assert.ok(sessions.some(session => session.name === sessionName));
    } finally {
      await second.close();
    }

    // Another conversation gets nothing from it.
    const stranger = await startServer({ ...opts, sessionId: `thread-${randomUUID()}` });
    try {
      assert.equal((await capture(stranger, paneId)).isError, true);
    } finally {
      await stranger.close();
    }
  } finally {
    await executeTmux(['kill-session', '-t', sessionName]).catch(() => {});
    await executeTmux(['set-option', '-gu', grantOptionName(sessionId)]).catch(() => {});
    await rm(requestsDir, { recursive: true, force: true });
  }
});

test('a pane closed while no server ran is not restored, and is forgotten', async () => {
  const sessionName = `tmux-mcp-restore-gone-${process.pid}-${randomUUID()}`;
  const paneId = await executeTmux(['new-session', '-d', '-s', sessionName, '-P', '-F', '#{pane_id}']);
  // Keep the session alive once the granted pane is gone.
  await executeTmux(['split-window', '-t', sessionName]);
  const requestsDir = await mkdtemp(join(tmpdir(), 'tmux-mcp-req-'));
  const opts = { requestsDir, sessionId: `thread-${randomUUID()}` };

  try {
    const first = await startServer(opts);
    await grantPane(first, requestsDir, paneId);
    await waitFor(() => stored(opts.sessionId), 'the grant to be kept in tmux');
    await first.close();
    await executeTmux(['kill-pane', '-t', paneId]);

    const second = await startServer(opts);
    try {
      const sessions = JSON.parse(resultText(await second.callTool({ name: 'list-sessions', arguments: {} })));
      assert.equal(sessions.length, 0);
      await waitFor(async () => (await stored(opts.sessionId)) === '', 'the stale value to go');
    } finally {
      await second.close();
    }
  } finally {
    await executeTmux(['kill-session', '-t', sessionName]).catch(() => {});
    await executeTmux(['set-option', '-gu', grantOptionName(opts.sessionId)]).catch(() => {});
    await rm(requestsDir, { recursive: true, force: true });
  }
});

test('without a session id nothing is kept', async () => {
  const sessionName = `tmux-mcp-restore-anon-${process.pid}-${randomUUID()}`;
  const paneId = await executeTmux(['new-session', '-d', '-s', sessionName, '-P', '-F', '#{pane_id}']);
  const requestsDir = await mkdtemp(join(tmpdir(), 'tmux-mcp-req-'));
  try {
    const client = await startServer({ requestsDir });
    await grantPane(client, requestsDir, paneId);
    await new Promise(resolve => setTimeout(resolve, 200));
    await client.close();
    // Live agents on this tmux server may keep their own; none may name our pane.
    const kept = (await executeTmux(['show-options', '-g'])).split('\n').filter(line => line.startsWith('@mcp_grants_'));
    assert.equal(kept.filter(line => line.includes(`\\"id\\":\\"${paneId}\\"`)).length, 0);
  } finally {
    await executeTmux(['kill-session', '-t', sessionName]).catch(() => {});
    await rm(requestsDir, { recursive: true, force: true });
  }
});

test('asking again for a pane already held answers at once, without a new request', async () => {
  const sessionName = `tmux-mcp-held-${process.pid}-${randomUUID()}`;
  const paneId = await executeTmux(['new-session', '-d', '-s', sessionName, '-P', '-F', '#{pane_id}']);
  const requestsDir = await mkdtemp(join(tmpdir(), 'tmux-mcp-req-'));
  try {
    const client = await startServer({ requestsDir });
    try {
      await grantPane(client, requestsDir, paneId);
      const again = await client.callTool({
        name: 'request-pane',
        arguments: { reason: 'build it again', suggest: paneId, timeoutSeconds: 2 },
      });
      assert.notEqual(again.isError, true, resultText(again));
      assert.match(resultText(again), /Status: granted/);
      assert.match(resultText(again), new RegExp(`Pane: ${paneId}\\b`));
      assert.match(resultText(again), /already/i);
      const files = (await readdir(requestsDir)).filter(entry => entry.endsWith('.json'));
      assert.deepEqual(files, []);
    } finally {
      await client.close();
    }
  } finally {
    await executeTmux(['kill-session', '-t', sessionName]).catch(() => {});
    await rm(requestsDir, { recursive: true, force: true });
  }
});
