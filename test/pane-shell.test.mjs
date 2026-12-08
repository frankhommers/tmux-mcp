import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  classifyPrompt,
  classifyTitle,
  dialectForMode,
  forgetDetectedShell,
  initShellMode,
  parseProbe,
  parseShellMode,
  probeLine,
  probePane,
  resolvePaneShell,
  ShellUnknownError,
} from '../build/pane-shell.js';
import { buildPowerShellScript, executeTmux, psQuote, runBlocking } from '../build/tmux.js';
import { shellHint } from '../build/requests.js';

async function withFreshPane(run) {
  const sessionName = `tmux-mcp-shell-${process.pid}-${randomUUID()}`;
  const paneId = await executeTmux(['new-session', '-d', '-s', sessionName, '-P', '-F', '#{pane_id}']);
  try {
    await run(paneId);
  } finally {
    await executeTmux(['kill-session', '-t', sessionName]);
    forgetDetectedShell();
    initShellMode('detect');
  }
}

test('modes accept what a human would type', () => {
  assert.equal(parseShellMode('Windows'), 'windows');
  assert.equal(parseShellMode('cmd'), 'windows');
  assert.equal(parseShellMode('powershell'), 'windows');
  assert.equal(parseShellMode('macOS'), 'macos');
  assert.equal(parseShellMode('posix'), 'linux');
  assert.equal(parseShellMode('pwsh'), 'pwsh');
  assert.equal(parseShellMode('auto'), 'detect');
  assert.equal(parseShellMode('nushell'), null);
  assert.equal(dialectForMode('macos'), 'posix');
  assert.equal(dialectForMode('linux'), 'posix');
  assert.equal(dialectForMode('windows'), 'windows');
  assert.equal(dialectForMode('ask'), null);
});

test('the title ConPTY sets marks a Windows pane', () => {
  // As tmux reported it for a real SSH session into Windows.
  assert.equal(classifyTitle('C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe'), 'windows');
  assert.equal(classifyTitle('C:\\Windows\\system32\\cmd.exe'), 'windows');
  assert.equal(classifyTitle('Administrator: Windows PowerShell'), 'windows');
  assert.equal(classifyTitle('Franks-MBP16.hommers.local'), null);
  assert.equal(classifyTitle('ssh admin@10.0.0.10'), null);
});

test('default Windows prompts are recognised, POSIX ones are left alone', () => {
  assert.equal(classifyPrompt('Windows PowerShell\nPS C:\\Users\\User>\n\n'), 'windows');
  assert.equal(classifyPrompt('Microsoft Windows [Version 10.0.26100]\n\nC:\\Users\\User>'), 'windows');
  assert.equal(classifyPrompt('PS /home/frank> '), 'pwsh');
  assert.equal(classifyPrompt('frank@box:~$ '), null);
  assert.equal(classifyPrompt(''), null);
});

test('the probe tells sh, cmd and PowerShell apart', () => {
  const nonce = 'abc123';
  assert.equal(probeLine(nonce), ' echo TMUXMCPabc123_%OS%_$PSVersionTable');
  // Outputs as captured from real panes, echoed command line included.
  assert.equal(parseProbe('$  echo TMUXMCPabc123_%OS%_$PSVersionTable\nTMUXMCPabc123_%OS%_\n$ ', nonce), 'posix');
  assert.equal(parseProbe('C:\\Users\\User>echo TMUXMCPabc123_%OS%_$PSVersionTable\nTMUXMCPabc123_Windows_NT_$PSVersionTable\r\n', nonce), 'windows');
  assert.equal(parseProbe('PS C:\\Users\\User> echo TMUXMCPabc123_%OS%_$PSVersionTable\nTMUXMCPabc123_%OS%_System.Collections.Hashtable\n', nonce), 'windows');
  // The typed line alone, or an answer to another probe, settles nothing.
  assert.equal(parseProbe('$  echo TMUXMCPabc123_%OS%_$PSVersionTable\n', nonce), null);
  assert.equal(parseProbe('TMUXMCPffffff_%OS%_\n', nonce), null);
});

test('PowerShell literals survive quotes of every kind', () => {
  assert.equal(psQuote("it's"), "'it''s'");
  assert.equal(psQuote('a\u2019b'), "'a\u2019\u2019b'");
});

test('the PowerShell script prints split markers and passes the exit code on', () => {
  const script = buildPowerShellScript('deadbeef', "Write-Output 'hi'", 5, undefined);
  assert.match(script, /\$U = 'Write-Output ''hi'''/);
  assert.match(script, /'TMUX' \+ '_MCP_START_deadbeef'/);
  assert.match(script, /'TMUX' \+ '_MCP_DONE_deadbeef_' \+ \$c/);
  assert.match(script, /timeout: 5s via Ctrl-C/);
  assert.match(script, /exit \$c$/);
  // The contiguous marker must only ever appear in output, never in source.
  assert.doesNotMatch(script, /TMUX_MCP_START_deadbeef/);
});

test('candidate hints never guess over what a human set', () => {
  assert.deepEqual(shellHint('linux', 'ssh', 'C:\\Windows\\System32\\cmd.exe'), { shell: 'linux' });
  assert.deepEqual(shellHint('', 'ssh', 'C:\\Windows\\System32\\cmd.exe'), { shellGuess: 'windows' });
  assert.deepEqual(shellHint('', 'ssh', 'deploy'), {});
});

test('a local shell resolves to POSIX without typing anything', async () => {
  await withFreshPane(async paneId => {
    const resolved = await resolvePaneShell(paneId, undefined, {
      probe: async () => { throw new Error('must not probe a local shell'); },
    });
    assert.deepEqual(resolved, { dialect: 'posix', source: 'local shell' });
  });
});

test('the pane option beats detection, and the tool argument beats both', async () => {
  await withFreshPane(async paneId => {
    await executeTmux(['set-option', '-p', '-t', paneId, '@mcp_shell', 'windows']);
    assert.deepEqual(await resolvePaneShell(paneId), { dialect: 'windows', source: 'pane option @mcp_shell' });
    assert.deepEqual(await resolvePaneShell(paneId, 'linux'), { dialect: 'posix', source: 'tool argument' });
    await assert.rejects(resolvePaneShell(paneId, 'klingon'), /Invalid shell/);
  });
});

test('a window option covers the panes inside it', async () => {
  await withFreshPane(async paneId => {
    const windowId = await executeTmux(['display-message', '-p', '-t', paneId, '#{window_id}']);
    await executeTmux(['set-option', '-w', '-t', windowId, '@mcp_shell', 'cmd']);
    assert.equal((await resolvePaneShell(paneId)).dialect, 'windows');
  });
});

test('--shell=ask refuses to guess and tells the agent what to do', async () => {
  await withFreshPane(async paneId => {
    initShellMode('ask');
    await assert.rejects(resolvePaneShell(paneId), error => {
      assert.ok(error instanceof ShellUnknownError);
      assert.match(error.message, /call again with shell set to/);
      assert.match(error.message, new RegExp(`tmux set -p -t ${paneId.replace('%', '%')} @mcp_shell`));
      return true;
    });
    assert.equal((await resolvePaneShell(paneId, 'macos')).dialect, 'posix');
  });
});

test('a fixed --shell applies when the pane says nothing', async () => {
  await withFreshPane(async paneId => {
    initShellMode('windows');
    assert.deepEqual(await resolvePaneShell(paneId), { dialect: 'windows', source: 'server --shell' });
    assert.throws(() => initShellMode('amiga'), /Invalid --shell/);
  });
});

test('the probe gets its answer from a real POSIX shell', async () => {
  await withFreshPane(async paneId => {
    assert.equal(await probePane(paneId), 'posix');
  });
});

test('detection falls back to the probe when the foreground is not a shell', async () => {
  // Like `ssh` into a box: tmux sees some program (here script(1), which runs
  // sh on a pty of its own), while a POSIX shell reads what we type.
  await withFreshPane(async paneId => {
    await executeTmux(['send-keys', '-t', paneId, '-l', 'exec script -q /dev/null /bin/sh']);
    await executeTmux(['send-keys', '-t', paneId, 'Enter']);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await executeTmux(['display-message', '-p', '-t', paneId, '#{pane_current_command}']) === 'script') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    let probed = 0;
    const probe = async id => { probed += 1; return probePane(id); };
    assert.deepEqual(await resolvePaneShell(paneId, undefined, { probe }), { dialect: 'posix', source: 'probe' });
    // Cached while the pane's process stays the same.
    await resolvePaneShell(paneId, undefined, { probe });
    assert.equal(probed, 1);
  });
});

test('a command typed for the wrong shell fails fast instead of hanging', { timeout: 30_000 }, async () => {
  await withFreshPane(async paneId => {
    // A POSIX pane told it is Windows: `powershell` is not there, nothing starts.
    const started = Date.now();
    const result = await runBlocking(paneId, 'Write-Output hi', {
      dialect: 'windows',
      shellSource: 'tool argument',
      pollIntervalMs: 200,
    });
    assert.equal(result.status, 'error');
    assert.equal(result.exitCode, null);
    assert.match(result.output, /did not start within 10s/);
    assert.match(result.output, /shell chosen by: tool argument/);
    assert.ok(Date.now() - started < 20_000);
  });
});
