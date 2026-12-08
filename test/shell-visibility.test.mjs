import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { peekPaneShell, shellNote, forgetDetectedShell } from '../build/pane-shell.js';
import { executeTmux } from '../build/tmux.js';

function text(result) {
  return result.content[0]?.text ?? '';
}

async function startServer(args = []) {
  const client = new Client({ name: 'shell-visibility-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['build/index.js', ...args],
    env: { ...process.env, TMUX_MCP_SESSION_ID: '', TMUX_MCP_SESSION_ID_ENV: '', TMUX_MCP_SHELL: '' },
    cwd: process.cwd(),
    stderr: 'pipe',
  });
  await client.connect(transport);
  return client;
}

async function freshSession() {
  const name = `tmux-mcp-shellvis-${process.pid}-${randomUUID()}`;
  const paneId = await executeTmux(['new-session', '-d', '-s', name, '-P', '-F', '#{pane_id}']);
  const windowId = await executeTmux(['display-message', '-p', '-t', paneId, '#{window_id}']);
  return { name, paneId, windowId };
}

test('the note says what to write, and admits when it does not know', () => {
  assert.match(shellNote({ dialect: 'windows', source: 'pane title' }), /^Shell: Windows: write commands in PowerShell.*\(from pane title\)\.$/);
  assert.match(shellNote({ dialect: 'posix', source: 'local shell' }), /POSIX \(macOS\/Linux\): write sh commands/);
  assert.match(shellNote(null), /unknown until the first command.*shell=windows\|macos\|linux\|pwsh/);
});

test('peeking never types into a pane', async () => {
  const { name, paneId } = await freshSession();
  try {
    // Not a shell in the foreground: only the probe could tell, and peeking may not use it.
    await executeTmux(['send-keys', '-t', paneId, '-l', 'exec script -q /dev/null /bin/sh']);
    await executeTmux(['send-keys', '-t', paneId, 'Enter']);
    for (let i = 0; i < 100; i += 1) {
      if (await executeTmux(['display-message', '-p', '-t', paneId, '#{pane_current_command}']) === 'script') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(await peekPaneShell(paneId), null);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.doesNotMatch(await executeTmux(['capture-pane', '-p', '-t', paneId]), /TMUXMCP/);
  } finally {
    await executeTmux(['kill-session', '-t', name]).catch(() => {});
    forgetDetectedShell();
  }
});

test('list-panes and command results tell the agent which shell it is writing for', async () => {
  const { name, paneId, windowId } = await freshSession();
  const client = await startServer();
  try {
    let panes = JSON.parse(text(await client.callTool({ name: 'list-panes', arguments: { windowId } })));
    assert.equal(panes.find(pane => pane.id === paneId).shell, 'posix');

    const ran = await client.callTool({ name: 'execute-command-wait-for-exit', arguments: { paneId, command: 'echo hi' } });
    assert.match(text(ran), /^Status: completed\nShell: POSIX \(macOS\/Linux\): write sh commands \(from local shell\)\./);

    const started = await client.callTool({ name: 'execute-command-async', arguments: { paneId, command: 'echo later' } });
    assert.match(text(started), /Shell: POSIX/);
    const commandId = text(started).match(/Command ID: (\S+)/)[1];
    let result = '';
    for (let i = 0; i < 50 && !/Status: completed/.test(result); i += 1) {
      result = text(await client.callTool({ name: 'get-command-result', arguments: { commandId } }));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.match(result, /Status: completed\nShell: POSIX/);

    // A human says the pane is Windows: the listing follows without running anything.
    await executeTmux(['set-option', '-p', '-t', paneId, '@mcp_shell', 'windows']);
    panes = JSON.parse(text(await client.callTool({ name: 'list-panes', arguments: { windowId } })));
    assert.equal(panes.find(pane => pane.id === paneId).shell, 'windows');

    // rawMode bypasses the wrapper, so no shell is claimed for it.
    const raw = await client.callTool({ name: 'execute-command-async', arguments: { paneId, command: 'true', rawMode: true } });
    assert.doesNotMatch(text(raw), /Shell:/);
  } finally {
    await client.close();
    await executeTmux(['kill-session', '-t', name]).catch(() => {});
  }
});

test('a granted pane comes with its shell', async () => {
  const { name, paneId } = await freshSession();
  const requestsDir = await mkdtemp(join(tmpdir(), 'tmux-mcp-req-'));
  const client = await startServer(['--human-assigned', `--requests-dir=${requestsDir}`]);
  try {
    await executeTmux(['set-option', '-p', '-t', paneId, '@mcp_shell', 'windows']);
    const pending = client.callTool({ name: 'request-pane', arguments: { reason: 'run the build', timeoutSeconds: 20 } });
    let requestId;
    for (let i = 0; i < 200 && !requestId; i += 1) {
      requestId = (await readdir(requestsDir)).find(entry => entry.endsWith('.json'))?.slice(0, -'.json'.length);
      if (!requestId) await new Promise(resolve => setTimeout(resolve, 25));
    }
    await writeFile(join(requestsDir, `${requestId}.grant`), paneId, { mode: 0o600 });
    const granted = text(await pending);
    assert.match(granted, /Status: granted/);
    assert.match(granted, /Shell: Windows: write commands in PowerShell, even if the pane shows cmd \(from pane option @mcp_shell\)\./);
  } finally {
    await client.close();
    await executeTmux(['kill-session', '-t', name]).catch(() => {});
    await rm(requestsDir, { recursive: true, force: true });
  }
});
