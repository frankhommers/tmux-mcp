#!/usr/bin/env node

import { parseArgs } from 'node:util';
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as tmux from "./tmux.js";
import { setGrantsReady, initScope, assertInScope, acquirePaneAccess, setActionConfirmer, setPaneLocker, PaneBusyError, isScopeActive, isInScope, isWindowScope, getScopeMode, initExcludeSelf, isExcludedPane, getExcludedPaneId, getSelfPaneId, ensureScopeResolved, initHumanAssigned, isHumanAssigned, isVisibleInScope } from "./scope.js";
import { createProgressEmitter } from './progress.js';
import { ResourceChangeWatcher } from './control-mode.js';
import { isGrantCliCommand, runGrantCli } from './cli-grant.js';
import { addGrant, listGrants, revokeGrant, pruneGrants, grantsServer, forgetGrantsOn, onGrantsChanged } from './grants.js';
import { loadSessionGrants, listAllSessionGrants, restorableGrants, saveSessionGrants } from './grant-store.js';
import { buildCandidates, wireCandidate, createRequest, getRequest, answerRequest, waitForAnswer, onRequestSettled, onRequestExpired, expireRequests, getLastRefusal } from './requests.js';
import type { Answer, PaneRequest } from './requests.js';
import { resolveRequestsDir, writeRequestFile, removeRequestFiles, startAnswerWatcher } from './requests-dir.js';
import { spawnAssignHook } from './assign-hook.js';
import { AgentSocket } from './agent-socket.js';
import { TmuxServerWatch } from './tmux-watch.js';
import { sessionIdSource } from './t3-session.js';
import { isPairCliCommand, runPairCli } from './cli-pair.js';
import { tokenFor } from './credentials.js';
import { initShellMode, resolvePaneShell, peekPaneShell, shellName, shellNote, parseShellMode, dialectForMode, SHELL_MODES, SHELL_OPTION } from './pane-shell.js';
import type { ShellDialect, ShellSource } from './pane-shell.js';

// Default split direction for split-pane and new-pane tools
let defaultSplitDirection: 'horizontal' | 'vertical' = 'horizontal';

// Client request timeout (seconds). The MCP client/transport between this
// server and the agent typically enforces a request timeout. We expose it as
// a hard cap so agents cannot request blocking waits that will be aborted by
// the client. 0 disables the cap. Resolved at module load (before tool
// registration) so that tool descriptions can embed the configured value.
const CLIENT_TIMEOUT_DEFAULT = 60;
const clientTimeoutSeconds: number = (() => {
  // Lightweight CLI peek: parseArgs is run again in main() for full validation.
  const argv = process.argv.slice(2);
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--client-timeout-seconds' && i + 1 < argv.length) { raw = argv[i + 1]; break; }
    if (a.startsWith('--client-timeout-seconds=')) { raw = a.slice('--client-timeout-seconds='.length); break; }
  }
  if (raw === undefined) raw = process.env.TMUX_MCP_CLIENT_TIMEOUT_SECONDS;
  if (raw === undefined) return CLIENT_TIMEOUT_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return CLIENT_TIMEOUT_DEFAULT;
  return Math.floor(n);
})();
const clientTimeoutIsDefault = clientTimeoutSeconds === CLIENT_TIMEOUT_DEFAULT;


// Human-assigned mode. Peeked at module load (like clientTimeoutSeconds)
// because tool registration and tool descriptions depend on it.
const humanAssigned: boolean = (() => {
  const argv = process.argv.slice(2);
  if (argv.includes('--human-assigned')) return true;
  const env = process.env.TMUX_MCP_HUMAN_ASSIGNED;
  return env === '1' || env === 'true';
})();
const clientTimeoutDisabled = clientTimeoutSeconds <= 0;

function getMaxBlockingSeconds(): number {
  return clientTimeoutDisabled ? Infinity : clientTimeoutSeconds - 1;
}

function checkBlockingTimeout(seconds: number): { ok: true } | { ok: false; message: string } {
  if (clientTimeoutDisabled) return { ok: true };
  const max = getMaxBlockingSeconds();
  if (seconds > max) {
    return {
      ok: false,
      message: `Requested ${seconds}s exceeds the server's blocking-call cap (max allowed: ${max}s, set to stay under the MCP client's ${clientTimeoutSeconds}s request timeout). The client would abort the request before this tool returns. For longer operations, use 'execute-command-async' and poll with 'get-command-result'.`,
    };
  }
  return { ok: true };
}

// Phrase describing the client timeout for embedding in tool descriptions.
function clientTimeoutPhrase(): string {
  if (clientTimeoutDisabled) {
    return "the MCP client/transport may enforce its own request timeout";
  }
  if (clientTimeoutIsDefault) {
    return `the MCP client/transport typically enforces a request timeout (often ${clientTimeoutSeconds}s)`;
  }
  return `the MCP client enforces a ${clientTimeoutSeconds}s request timeout`;
}

function maxSecondsPhrase(): string {
  if (clientTimeoutDisabled) return "no server-side cap";
  return `max allowed: ${getMaxBlockingSeconds()}s`;
}

function progressTokenNote(): string {
  return "When the client sends a `progressToken` (per the MCP spec), the cap above does NOT apply — `timeoutSeconds`/`seconds` is honored as-is. The first `notifications/progress` message is emitted after the first successful poll that leaves the operation pending (or the first sleep tick), then approximately every 25s after successful pending polls/ticks. If polling fails or hangs, no notification is emitted. When the client does not send a token, the cap is enforced.";
}

// Optional per-call shell override, shared by every tool that types a wrapped command.
const shellArg = z.string().optional().describe(
  `Which system the pane's shell belongs to: ${SHELL_MODES.join(', ')}. Usually omit it: the server uses the pane's ${SHELL_OPTION} option, its --shell setting, or detection. ` +
  "Pass it when the user told you, or when an earlier call said the shell is unknown. On 'windows' and 'pwsh' panes the command is PowerShell, not sh."
);

/** The wrapper a pane needs, as options for the tmux helpers. */
async function shellOptions(paneId: string, requested?: string): Promise<{ dialect: ShellDialect; shellSource: ShellSource }> {
  const resolved = await resolvePaneShell(paneId, requested);
  return { dialect: resolved.dialect, shellSource: resolved.source };
}

/** The `Shell:` line for a result, from the options a command was typed with. */
function noteFor(opts: { dialect: ShellDialect; shellSource: ShellSource }): string {
  return shellNote({ dialect: opts.dialect, source: opts.shellSource });
}

/** `\nShell: …` for a tracked command; nothing for rawMode, which no wrapper touched. */
function commandShellLine(command: { rawMode?: boolean; dialect?: ShellDialect; shellSource?: ShellSource }): string {
  if (command.rawMode || !command.dialect) return '';
  return `\n${shellNote({ dialect: command.dialect, source: command.shellSource ?? 'server --shell' })}`;
}

// Create MCP server
const server = new McpServer({
  name: "tmux-mcp",
  version: "0.3.0"
}, {
  capabilities: {
    resources: {
      subscribe: true,
      listChanged: true
    },
    tools: {
      listChanged: true
    },
    logging: {}
  }
});

// --- Human-assigned mode state ------------------------------------------
// Resolved in main(); the request-pane tool only runs after connect().
let requestsDir = '';
let assignHookPath: string | undefined;
/**
 * What a granted target looked like when it was handed over, and why it was
 * asked for. Kept beside the grant itself so dispatch can show a name and a
 * purpose rather than a bare `%3`, without the grant store learning anything
 * about tmux. The reason outlives the request, which is deleted once answered.
 */
const grantContext = new Map<string, { label: string; reason: string; tag?: string; shell?: string }>();

function describeTarget(target: string, request: PaneRequest): string {
  return request.candidates.find(candidate => candidate.id === target)?.label ?? target;
}

/**
 * A target typed in by hand is not in the offered list, so ask tmux what it is
 * rather than showing a bare `%3`. Runs after the grant is recorded, hence
 * asking tmux directly instead of rebuilding the candidate list, which skips
 * everything already granted.
 */
async function describeGrantedTarget(target: string, kind: 'pane' | 'window'): Promise<string | null> {
  try {
    const panes = await tmux.listAllPanes();
    if (kind === 'pane') {
      const pane = panes.find(p => p.paneId === target);
      return pane
        ? `${pane.paneId}  ${pane.sessionName}:${pane.windowName}.${pane.paneIndex}  ${pane.currentCommand}  "${pane.title}"`
        : null;
    }
    const inWindow = panes.find(p => p.windowId === target);
    return inWindow ? `${inWindow.windowId}  ${inWindow.sessionName}:${inWindow.windowName}` : null;
  } catch {
    return null;
  }
}

// The dispatch service, when one is configured. Null means every request is
// answered through the requests directory and the grant CLI.
let agentSocket: AgentSocket | null = null;

/** The agent session this server serves, when configured; see session-id.ts. */
let sessionIdOf: (() => Promise<string | undefined>) | null = null;
let persistQueued = false;
let persistChain: Promise<void> = Promise.resolve();

/**
 * Keep what this session holds in tmux (see grant-store.ts), so a server
 * started for the same session after this one is killed picks it up again.
 * Only with a configured session id. Coalesced: a grant and its context are
 * set in the same tick.
 */
function persistGrants(): void {
  if (!humanAssigned || !sessionIdOf || persistQueued) return;
  persistQueued = true;
  setImmediate(() => {
    persistQueued = false;
    persistChain = persistChain.then(async () => {
      const sessionId = await sessionIdOf!();
      if (!sessionId) return;
      const grants = listGrants().map(grant => ({ ...grantContext.get(grant.id), ...grant }));
      await saveSessionGrants(sessionId, grants);
    }).catch(error => logToClient('warning', `could not save grants: ${error}`));
  });
}

/** Take back what an earlier server of this same agent session was handed. */
async function restoreGrants(): Promise<void> {
  const sessionId = await sessionIdOf?.().catch(() => undefined);
  if (!sessionId) return;
  // Stored on the tmux server itself, so whatever is found was made on this one.
  const stored = await loadSessionGrants(sessionId);
  if (stored.length === 0) return;
  let current: string;
  try {
    current = await tmux.tmuxServerFingerprint();
  } catch {
    return;
  }
  const panes = await tmux.listAllPanes();
  const windowIds = await tmux.listAllWindowIds();
  const restored: string[] = [];
  for (const grant of restorableGrants(stored, new Set(panes.map(pane => pane.paneId)), new Set(windowIds))) {
    if (grant.kind === 'pane' && isExcludedPane(grant.id)) continue;
    const { label, reason, tag, shell, ...record } = grant;
    addGrant(record, current);
    grantContext.set(grant.id, { label: label ?? grant.id, reason: reason ?? '', ...(tag ? { tag } : {}), ...(shell ? { shell } : {}) });
    restored.push(grant.id);
  }
  if (restored.length > 0) {
    logToClient('info', `restored ${restored.join(', ')}, handed to this session before the server restarted`);
    agentSocket?.reportGrants();
    try { server.sendResourceListChanged(); } catch { /* ignore */ }
  }
  // Rewrite: what no longer exists should not be tried again.
  persistGrants();
}
const REQUEST_EXPIRY_MS = 30 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_SECONDS = 30;
// Channel teardown functions per request id, run once the request settles.
const requestCleanups = new Map<string, Array<() => void>>();

// Active busy-lease watchers for tracked commands that remain running after
// their MCP tool returns (async commands, early content matches, unkilled timeouts).
const commandLeases = new Map<string, { paneId: string; stop: () => void }>();

function releaseTrackedCommandLeasesForPane(paneId: string): void {
  for (const [id, entry] of [...commandLeases]) {
    if (entry.paneId === paneId) {
      commandLeases.delete(id);
      entry.stop();
    }
  }
}

function watchCommandLease(commandId: string, paneId: string, release: () => void): void {
  let done = false;
  let checking = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(timer);
    commandLeases.delete(commandId);
    release();
  };
  const timer = setInterval(() => {
    if (done || checking) return;
    checking = true;
    void tmux.checkCommandStatus(commandId).then(cmd => {
      if (!cmd || cmd.status !== 'pending' || cmd.startMissing) finish();
    }).catch(() => {
      // Pane closed or tmux unreachable: never leave a lease stuck.
      finish();
    }).finally(() => {
      checking = false;
    });
  }, 500);
  timer.unref?.();
  commandLeases.set(commandId, { paneId, stop: finish });
}

function toolErrorText(prefix: string, error: unknown): string {
  return error instanceof PaneBusyError ? error.message : `${prefix}: ${error}`;
}

function logToClient(level: 'info' | 'warning', message: string): void {
  void server.server.sendLoggingMessage({ level, data: `[human-assigned] ${message}` }).catch(() => { /* ignore */ });
}

/** Best-effort human-visible ping on every attached tmux client. */
async function notifyAttachedClients(request: PaneRequest): Promise<void> {
  const how = `tmux-mcp grant ${request.id} <target>`;
  try {
    await tmux.executeTmux([
      'display-message', '-a',
      `tmux-mcp: agent requests a ${request.kind} (${request.reason}) - ${how}`,
    ]);
  } catch {
    // No tmux server or no attached client: the other channels still work.
  }
}

/**
 * Answer a request on behalf of the dispatch service. Dispatch can only name a
 * target; whether that target may be assigned is decided here, by the same
 * answerRequest() the CLI and the hooks go through.
 */
async function answerFromDispatch(
  id: string,
  answer: { target: string; shell?: string; sharedWith?: string[] } | { deny: true; reason?: string }
): Promise<{ ok: true; target: string } | { ok: false; error: string }> {
  let shell: ReturnType<typeof parseShellMode> = null;
  if ('target' in answer && answer.shell !== undefined) {
    shell = parseShellMode(answer.shell);
    if (!shell) return { ok: false, error: `unknown shell '${answer.shell}'; use one of ${SHELL_MODES.join(', ')}` };
  }
  const accepted = await answerRequest(id, 'target' in answer
    ? {
        status: 'granted',
        target: answer.target,
        via: 'ui',
        ...(shell ? { shell } : {}),
        ...(answer.sharedWith && answer.sharedWith.length > 0 ? { sharedWith: answer.sharedWith } : {}),
      }
    : { status: 'denied', reason: answer.reason, via: 'ui' });

  if (accepted) {
    return 'target' in answer
      ? { ok: true, target: answer.target }
      : { ok: true, target: '' };
  }
  return { ok: false, error: getLastRefusal() ?? 'the request is no longer open' };
}

function cleanupRequest(id: string): void {
  for (const stop of requestCleanups.get(id) ?? []) {
    try { stop(); } catch { /* already stopped */ }
  }
  requestCleanups.delete(id);
  void removeRequestFiles(requestsDir, id).catch(() => { /* ignore */ });
}

/**
 * A pane split off a granted pane lives inside what the human handed over,
 * so it inherits the grant. Without this the agent would have to ask again
 * for a pane it just created.
 */
async function autoGrantNewPane(paneId: string): Promise<void> {
  if (!humanAssigned) return;
  try {
    const { windowId, sessionId } = await tmux.getPaneLocation(paneId);
    addGrant({ kind: 'pane', id: paneId, windowId, sessionId }, await tmux.tmuxServerFingerprint());
  } catch {
    logToClient('warning', `could not auto-grant new pane ${paneId}`);
  }
}

const tmuxWatch = new TmuxServerWatch({ fingerprint: () => tmux.tmuxServerFingerprint() });

/**
 * A tmux server that is gone takes every assignment made on it along: its ids
 * point at nothing, or at panes nobody handed over. Dropped here at once rather
 * than at the next action, and dispatch is told so it can clear what agents
 * that are no longer around held there too.
 */
async function forgetDeadTmuxServer(): Promise<void> {
  const held = grantsServer();
  if (held && tmuxWatch.current === null) tmuxWatch.saw(held);
  const gone = await tmuxWatch.poll();
  if (!gone) return;
  const dropped = forgetGrantsOn(gone);
  for (const id of dropped) grantContext.delete(id);
  logToClient('info', dropped.length > 0
    ? `tmux server ${gone} is gone; dropped ${dropped.join(', ')}`
    : `tmux server ${gone} is gone`);
  agentSocket?.reportTmuxGone(gone);
  if (dropped.length > 0) {
    agentSocket?.reportGrants();
    try { server.sendResourceListChanged(); } catch { /* ignore */ }
  }
}

/** Forget grants whose pane or window has disappeared. */
async function pruneStaleGrants(): Promise<void> {
  try {
    const panes = await tmux.listAllPanes();
    const windowIds = await tmux.listAllWindowIds();
    const removed = pruneGrants(
      new Set(panes.map(pane => pane.paneId)),
      new Set(windowIds)
    );
    if (removed.length > 0) {
      for (const id of removed) grantContext.delete(id);
      logToClient('info', `dropped grants for closed resources: ${removed.join(', ')}`);
      agentSocket?.reportGrants();
    }
  } catch {
    // tmux unavailable: keep the grants; every tool still validates on use.
  }
}

// List all tmux sessions - Tool
server.tool(
  "list-sessions",
  "List all active tmux sessions",
  {},
  async () => {
    try {
      let sessions = await tmux.listSessions();
      if (isScopeActive()) {
        const filtered = [];
        for (const s of sessions) {
          if (await isInScope(s.id, 'session')) filtered.push(s);
        }
        sessions = filtered;
      }
      return {
        content: [{
          type: "text",
          text: JSON.stringify(sessions, null, 2)
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error listing tmux sessions: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Find session by name - Tool
server.tool(
  "find-session",
  "Find a tmux session by name",
  {
    name: z.string().describe("Name of the tmux session to find")
  },
  async ({ name }) => {
    try {
      const session = await tmux.findSessionByName(name);
      if (session && !(await isInScope(session.id, 'session'))) {
        return {
          content: [{
            type: "text",
            text: `Session not found or not in scope: ${name}`
          }]
        };
      }
      return {
        content: [{
          type: "text",
          text: session ? JSON.stringify(session, null, 2) : `Session not found: ${name}`
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error finding tmux session: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Get current session - Tool
server.tool(
  "get-current-session",
  "Get the tmux session that the MCP server is running in (if any). Uses the $TMUX environment variable or tmux display-message to detect the current session.",
  {},
  async () => {
    try {
      const session = await tmux.getCurrentSession();
      if (session) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify(session, null, 2)
          }]
        };
      } else {
        return {
          content: [{
            type: "text",
            text: "Not running inside a tmux session"
          }]
        };
      }
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error getting current session: ${error}`
        }],
        isError: true
      };
    }
  }
);

// List windows in a session - Tool
server.tool(
  "list-windows",
  "List windows in a tmux session",
  {
    sessionId: z.string().describe("ID of the tmux session")
  },
  async ({ sessionId }) => {
    try {
      await assertInScope(sessionId, 'session');
      let windows = await tmux.listWindows(sessionId);
      if (isWindowScope() || isHumanAssigned()) {
        const filtered = [];
        for (const w of windows) {
          if (await isVisibleInScope(w.id, 'window')) filtered.push(w);
        }
        windows = filtered;
      }
      return {
        content: [{
          type: "text",
          text: JSON.stringify(windows, null, 2)
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error listing windows: ${error}`
        }],
        isError: true
      };
    }
  }
);

// List panes in a window - Tool
server.tool(
  "list-panes",
  "List panes in a tmux window",
  {
    windowId: z.string().describe("ID of the tmux window")
  },
  async ({ windowId }) => {
    try {
      await assertInScope(windowId, 'window');
      let panes = await tmux.listPanes(windowId);
      // Mark the agent's own pane so agents know it exists (e.g. for splitting),
      // even though they cannot interact with its content (capture, execute, etc.).
      // Which shell each pane runs, as far as is known without typing into it,
      // so commands can be written for it from the start. null: unknown yet.
      const result = await Promise.all(panes.map(async p => {
        if (isExcludedPane(p.id)) {
          return { ...p, self: true };
        }
        const shell = await peekPaneShell(p.id);
        return { ...p, shell: shell ? shellName(shell.dialect) : null };
      }));
      return {
        content: [{
          type: "text",
          text: JSON.stringify(result, null, 2)
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error listing panes: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Capture pane content - Tool
server.tool(
  "capture-pane",
  "Capture content from a tmux pane with configurable lines count and optional color preservation",
  {
    paneId: z.string().describe("ID of the tmux pane"),
    lines: z.string().optional().describe("Number of lines to capture"),
    colors: z.boolean().optional().describe("Include color/escape sequences for text and background attributes in output")
  },
  async ({ paneId, lines, colors }) => {
    try {
      if (isExcludedPane(paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      await assertInScope(paneId, 'pane');
      // Parse lines parameter if provided
      const linesCount = lines ? parseInt(lines, 10) : undefined;
      const includeColors = colors || false;
      const content = await tmux.capturePaneContent(paneId, linesCount, includeColors);
      return {
        content: [{
          type: "text",
          text: content || "No content captured"
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error capturing pane content: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Create new session - Tool
const createSessionTool = server.tool(
  "create-session",
  "Create a new tmux session",
  {
    name: z.string().describe("Name for the new tmux session")
  },
  async ({ name }) => {
    try {
      const session = await tmux.createSession(name);
      return {
        content: [{
          type: "text",
          text: session
            ? `Session created: ${JSON.stringify(session, null, 2)}`
            : `Failed to create session: ${name}`
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error creating session: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Create new window - Tool
const createWindowTool = server.tool(
  "create-window",
  "Create a new window in a tmux session",
  {
    sessionId: z.string().describe("ID of the tmux session"),
    name: z.string().describe("Name for the new window"),
    background: z.boolean().optional().describe("Create window in the background without switching focus to it (default: false)")
  },
  async ({ sessionId, name, background }) => {
    try {
      await assertInScope(sessionId, 'session');
      const window = await tmux.createWindow(sessionId, name, background);
      return {
        content: [{
          type: "text",
          text: window
            ? `Window created: ${JSON.stringify(window, null, 2)}`
            : `Failed to create window: ${name}`
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error creating window: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Kill session - Tool
server.tool(
  "kill-session",
  "Kill a tmux session by ID",
  {
    sessionId: z.string().describe("ID of the tmux session to kill")
  },
  async ({ sessionId }) => {
    try {
      await assertInScope(sessionId, 'session');
      await tmux.killSession(sessionId);
      return {
        content: [{
          type: "text",
          text: `Session ${sessionId} has been killed`
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error killing session: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Kill window - Tool
const killWindowTool = server.tool(
  "kill-window",
  "Kill a tmux window by ID",
  {
    windowId: z.string().describe("ID of the tmux window to kill")
  },
  async ({ windowId }) => {
    try {
      await assertInScope(windowId, 'window');
      await tmux.killWindow(windowId);
      return {
        content: [{
          type: "text",
          text: `Window ${windowId} has been killed`
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error killing window: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Rename window - Tool
server.tool(
  "rename-window",
  "Rename a tmux window",
  {
    windowId: z.string().describe("ID of the tmux window to rename"),
    name: z.string().describe("New name for the window")
  },
  async ({ windowId, name }) => {
    try {
      await assertInScope(windowId, 'window');
      await tmux.renameWindow(windowId, name);
      return {
        content: [{
          type: "text",
          text: `Window ${windowId} renamed to "${name}"`
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error renaming window: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Rename pane - Tool
server.tool(
  "rename-pane",
  "Rename a tmux pane (set pane title)",
  {
    paneId: z.string().describe("ID of the tmux pane to rename"),
    name: z.string().describe("New title for the pane")
  },
  async ({ paneId, name }) => {
    try {
      if (isExcludedPane(paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const release = await acquirePaneAccess(paneId, 'rename-pane');
      try {
        await tmux.renamePane(paneId, name);
      } finally {
        release();
      }
      return {
        content: [{
          type: "text",
          text: `Pane ${paneId} renamed to "${name}"`
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: toolErrorText('Error renaming pane', error)
        }],
        isError: true
      };
    }
  }
);

// Kill pane - Tool
server.tool(
  "kill-pane",
  "Kill a tmux pane by ID",
  {
    paneId: z.string().describe("ID of the tmux pane to kill")
  },
  async ({ paneId }) => {
    try {
      if (isExcludedPane(paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const release = await acquirePaneAccess(paneId, 'kill-pane');
      try {
        releaseTrackedCommandLeasesForPane(paneId);
        await tmux.killPane(paneId);
      } finally {
        release();
      }
      return {
        content: [{
          type: "text",
          text: `Pane ${paneId} has been killed`
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: toolErrorText('Error killing pane', error)
        }],
        isError: true
      };
    }
  }
);

// Split pane - Tool
server.tool(
  "split-pane",
  "Split a tmux pane horizontally or vertically",
  {
    paneId: z.string().describe("ID of the tmux pane to split"),
    direction: z.enum(["horizontal", "vertical"]).optional().describe("Split direction: 'horizontal' (side by side) or 'vertical' (top/bottom). Defaults to server's --default-split-direction (horizontal if not set)"),
    size: z.number().min(1).max(99).optional().describe("Size of the new pane as percentage (1-99). Default is 50%")
  },
  async ({ paneId, direction, size }) => {
    try {
      // Allow splitting the excluded (self) pane: splitting doesn't interact
      // with the pane's content — it only creates a new sibling pane in the
      // same window. This is essential for scope=window when the agent's pane
      // is the only pane in the window (otherwise the agent has no pane to split).
      await assertInScope(paneId, 'pane');
      const newPane = await tmux.splitPane(paneId, direction || defaultSplitDirection, size);
      if (newPane) await autoGrantNewPane(newPane.id);
      return {
        content: [{
          type: "text",
          text: newPane
            ? `Pane split successfully. New pane: ${JSON.stringify(newPane, null, 2)}`
            : `Failed to split pane ${paneId}`
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error splitting pane: ${error}`
        }],
        isError: true
      };
    }
  }
);

// New pane - Tool
// Convenience tool that creates a new pane without requiring a target pane ID.
// When no target is specified, it splits the agent's own pane (detected via
// $TMUX_PANE). This solves the bootstrapping problem in scope=window: the agent
// can always create a new pane even when its own pane is the only one in the window.
server.tool(
  "new-pane",
  "Create a new tmux pane by splitting an existing pane. When no target pane is specified, splits the agent's own pane. Returns the new pane's ID. This is the easiest way to create a new pane, especially when running in scoped mode.",
  {
    targetPaneId: z.string().optional().describe("ID of the pane to split. If omitted, splits the agent's own pane (detected via $TMUX_PANE)."),
    direction: z.enum(["horizontal", "vertical"]).optional().describe("Split direction: 'horizontal' (side by side) or 'vertical' (top/bottom). Defaults to server's --default-split-direction (horizontal if not set)"),
    size: z.number().min(1).max(99).optional().describe("Size of the new pane as percentage (1-99). Default is 50%")
  },
  async ({ targetPaneId, direction, size }) => {
    try {
      // Determine which pane to split
      let paneToSplit: string;
      if (targetPaneId) {
        // Explicit target: must be in scope (but allow excluded/self pane for splitting)
        await assertInScope(targetPaneId, 'pane');
        paneToSplit = targetPaneId;
      } else {
        // No target: use the agent's own pane from $TMUX_PANE
        const selfPane = getSelfPaneId();
        if (!selfPane) {
          return {
            content: [{ type: "text", text: "Cannot determine own pane: $TMUX_PANE is not set. Specify targetPaneId explicitly." }],
            isError: true
          };
        }
        paneToSplit = selfPane;
      }

      const newPane = await tmux.splitPane(paneToSplit, direction || defaultSplitDirection, size);
      if (newPane) {
        await autoGrantNewPane(newPane.id);
        return {
          content: [{
            type: "text",
            text: `New pane created successfully: ${JSON.stringify(newPane, null, 2)}`
          }]
        };
      } else {
        return {
          content: [{ type: "text", text: `Failed to create new pane (split of ${paneToSplit} returned no result).` }],
          isError: true
        };
      }
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error creating new pane: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Smart new pane - Tool
// Picks the best target pane and direction automatically; falls back to a new
// window when nothing in the current window has enough room. In scope=window
// the fallback is disabled (creating windows is blocked by scope) and the tool
// returns an error instead.
//
// Thresholds (incl. 1-cell border): width >= 20 to split horizontally,
// height >= 6 to split vertically. The pane is chosen by the largest resulting
// dimension after split, so the new pane is as usable as possible.
const NEW_PANE_SMART_MIN_WIDTH = 20;
const NEW_PANE_SMART_MIN_HEIGHT = 6;

server.tool(
  "new-pane-smart",
  "Create a new tmux pane in a smart location: picks the pane with the most room in the current window and splits in the direction that leaves the most space. Falls back to creating a new window in the same session when no pane has enough room. Use this when you don't care exactly where the new pane lands and just need a working space. Returns the new pane with strategy info.",
  {},
  async () => {
    try {
      // Determine target window: start from agent's own pane if available,
      // otherwise the active pane of the first in-scope session.
      const selfPane = getSelfPaneId();
      let targetWindowId: string;
      let targetSessionId: string;

      if (selfPane) {
        const loc = await tmux.getPaneLocation(selfPane);
        targetWindowId = loc.windowId;
        targetSessionId = loc.sessionId;
      } else {
        // Fall back to the first available session/window in scope.
        let sessions = await tmux.listSessions();
        if (isScopeActive()) {
          const filtered = [];
          for (const s of sessions) {
            if (await isInScope(s.id, 'session')) filtered.push(s);
          }
          sessions = filtered;
        }
        if (sessions.length === 0) {
          return { content: [{ type: "text", text: "No tmux sessions available." }], isError: true };
        }
        targetSessionId = sessions[0].id;
        let windows = await tmux.listWindows(targetSessionId);
        if (isWindowScope()) {
          const filtered = [];
          for (const w of windows) {
            if (await isInScope(w.id, 'window')) filtered.push(w);
          }
          windows = filtered;
        }
        if (windows.length === 0) {
          return { content: [{ type: "text", text: "No tmux windows available in scope." }], isError: true };
        }
        const active = windows.find(w => w.active) ?? windows[0];
        targetWindowId = active.id;
      }

      await assertInScope(targetWindowId, 'window');

      // Inventory panes in the target window with sizes.
      const panes = await tmux.listPanesWithSize(targetWindowId);

      // For each pane (excluding self), compute the best split-direction and
      // the resulting "score" = larger of (width_after_h_split, height_after_v_split).
      type Candidate = { paneId: string; direction: 'horizontal' | 'vertical'; score: number };
      const candidates: Candidate[] = [];
      for (const p of panes) {
        // Splitting any pane (including the agent's own self-pane) is safe:
        // tmux creates a new sibling and only resizes the target. We do not
        // write to or execute commands in the target pane.
        // Estimate post-split dimension: tmux splits evenly by default and
        // consumes 1 cell for the new border between the two resulting panes.
        const hAfter = Math.floor((p.width - 1) / 2);
        const vAfter = Math.floor((p.height - 1) / 2);
        const canH = p.width >= NEW_PANE_SMART_MIN_WIDTH;
        const canV = p.height >= NEW_PANE_SMART_MIN_HEIGHT;
        if (canH) candidates.push({ paneId: p.id, direction: 'horizontal', score: hAfter });
        if (canV) candidates.push({ paneId: p.id, direction: 'vertical', score: vAfter });
      }

      if (candidates.length > 0) {
        // Largest resulting dimension wins.
        candidates.sort((a, b) => b.score - a.score);
        const winner = candidates[0];
        const newPane = await tmux.splitPane(winner.paneId, winner.direction);
        if (newPane) {
          await autoGrantNewPane(newPane.id);
          return {
            content: [{
              type: "text",
              text: `New pane created: ${JSON.stringify({
                ...newPane,
                strategy: 'split',
                splitOf: winner.paneId,
                direction: winner.direction,
                reason: `largest available dimension after split (${winner.score} cells)`,
              }, null, 2)}`
            }]
          };
        }
        // splitPane returned null: fall through to new-window fallback.
      }

      // No splittable pane found (or split returned null). Try new-window
      // fallback unless scope forbids it.
      if (getScopeMode() === 'window' || isHumanAssigned()) {
        return {
          content: [{
            type: "text",
            text: isHumanAssigned()
              ? `No assigned pane has enough room to split (min ${NEW_PANE_SMART_MIN_WIDTH}x${NEW_PANE_SMART_MIN_HEIGHT}). Ask a human for another pane with request-pane.`
              : `No pane in window ${targetWindowId} has enough room to split (min ${NEW_PANE_SMART_MIN_WIDTH}x${NEW_PANE_SMART_MIN_HEIGHT}), and scope=window blocks creating new windows. Resize the window or use a different scope.`
          }],
          isError: true
        };
      }

      const windowName = `pane-${Date.now().toString(36)}`;
      const newWin = await tmux.createWindow(targetSessionId, windowName, false);
      if (!newWin) {
        return {
          content: [{ type: "text", text: `Failed to create fallback window in session ${targetSessionId}.` }],
          isError: true
        };
      }
      const winPanes = await tmux.listPanes(newWin.id);
      if (winPanes.length === 0) {
        return {
          content: [{ type: "text", text: `Fallback window ${newWin.id} reports no panes.` }],
          isError: true
        };
      }
      return {
        content: [{
          type: "text",
          text: `New pane created: ${JSON.stringify({
            id: winPanes[0].id,
            windowId: newWin.id,
            sessionId: targetSessionId,
            title: winPanes[0].title,
            active: winPanes[0].active,
            strategy: 'new-window',
            reason: 'no pane in target window had enough room to split',
          }, null, 2)}`
        }]
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error creating smart new pane: ${error}` }],
        isError: true
      };
    }
  }
);

/**
 * What a freshly granted target runs. The human's own answer wins: storing it
 * as @mcp_shell happens in the background and may not have landed yet. A
 * window gets a line per pane.
 */
async function grantedShellNote(answer: Answer, kind: 'pane' | 'window'): Promise<string> {
  if (answer.status !== 'granted') return '';
  const named = answer.shell ? dialectForMode(answer.shell) : null;
  if (kind === 'pane') {
    return shellNote(named ? { dialect: named, source: 'pane option @mcp_shell' } : await peekPaneShell(answer.target));
  }
  try {
    const panes = await tmux.listPanes(answer.target);
    const lines = await Promise.all(panes.map(async pane =>
      `${pane.id}: ${shellNote(named ? { dialect: named, source: 'pane option @mcp_shell' } : await peekPaneShell(pane.id))}`));
    return lines.join('\n');
  } catch {
    return shellNote(null);
  }
}

/**
 * Whether this target is usable right now: granted, on this tmux server, and
 * not taken back in dispatch. Any doubt means no, so a real request goes out.
 */
async function alreadyHeld(target: string, kind: 'pane' | 'window'): Promise<boolean> {
  try {
    await assertInScope(target, kind);
    return true;
  } catch {
    return false;
  }
}

// Request a pane from a human - Tool (only in --human-assigned mode)
if (humanAssigned) {
  server.tool(
    "request-pane",
    "Ask a human to assign you a tmux pane (or window). In human-assigned mode you start with access to nothing: no pane is visible or usable until a human hands you one with this tool. Give a short, honest `reason` — the human reads it verbatim before deciding. Returns Status: granted with the pane id, Status: denied, or Status: pending with a Request ID when the human has not answered yet. On pending, call this tool again with that requestId to keep waiting; the request stays open for 30 minutes.",
    {
      reason: z.string().min(1).max(200).describe("Why you need the pane. Shown to the human verbatim, so be specific: 'run the test suite', 'tail the dev server log'."),
      kind: z.enum(["pane", "window"]).optional().describe("Ask for a single pane (default) or a whole window (every pane inside it becomes usable)."),
      timeoutSeconds: z.number().min(1).optional().describe(`How long to wait for the human before returning Status: pending. Default ${DEFAULT_REQUEST_TIMEOUT_SECONDS}s.`),
      suggest: z.string().regex(/^[%@]?\d+$/).optional().describe("A pane id like '%56' you already know you want, e.g. because the human named it. Shown to them as a suggestion; they still choose, and this grants nothing by itself. Pass it whenever the human named a pane: a standing rule then only hands over that one, never another that happens to match."),
      requestId: z.string().optional().describe("Poll an earlier request that returned Status: pending. When set, `reason` is ignored and no new request is created."),
    },
    async ({ reason, kind, timeoutSeconds, requestId, suggest }) => {
      try {
        expireRequests(REQUEST_EXPIRY_MS);
        const waitSeconds = timeoutSeconds ?? DEFAULT_REQUEST_TIMEOUT_SECONDS;
        const timeoutCheck = checkBlockingTimeout(waitSeconds);
        if (!timeoutCheck.ok) {
          return { content: [{ type: "text", text: timeoutCheck.message }], isError: true };
        }

        let request: PaneRequest;
        if (requestId) {
          const existing = getRequest(requestId);
          if (!existing) {
            return {
              content: [{ type: "text", text: `Status: expired\nRequest ID: ${requestId}\nThe request is no longer pending (expired or unknown). Call request-pane again with a reason to ask afresh.` }],
              isError: true,
            };
          }
          request = existing;
        } else {
          const requestKind = kind ?? 'pane';
          // Someone reading an id off their screen types the number; accept
          // that from an agent too rather than refusing a useful hint.
          const suggested = suggest
            ? (/^\d+$/.test(suggest) ? `${requestKind === 'window' ? '@' : '%'}${suggest}` : suggest)
            : undefined;
          // Asking for what is already ours must not bother a human again.
          if (suggested && await alreadyHeld(suggested, requestKind)) {
            const noun = requestKind === 'pane' ? 'Pane' : 'Window';
            const held: Answer = { status: 'granted', target: suggested, via: 'already held' };
            return {
              content: [{ type: "text", text: `Status: granted\n${noun}: ${suggested}\nAssigned via: already held\nYou already hold this ${requestKind}; no request was sent. Use it directly.\n${await grantedShellNote(held, requestKind)}` }],
            };
          }
          const candidates = await buildCandidates(requestKind);
          if (candidates.length === 0) {
            return {
              content: [{ type: "text", text: `Status: no_candidates\nThere is no ${requestKind} a human could assign right now.` }],
              isError: true,
            };
          }
          request = createRequest(reason, requestKind, candidates, suggested);
          await writeRequestFile(requestsDir, request);
          void notifyAttachedClients(request);
          logToClient('info', `pane request ${request.id}: ${reason}`);

          const created = request;
          const cleanups: Array<() => void> = [];
          if (agentSocket && !agentSocket.givenUp) {
            agentSocket.offer({
              id: created.id,
              reason: created.reason,
              kind: created.kind,
              createdAt: created.createdAt,
              expiresAt: created.createdAt + REQUEST_EXPIRY_MS,
              candidates: created.candidates.map(wireCandidate),
              suggested: created.suggested,
            });
            cleanups.push(() => agentSocket?.withdraw(created.id, 'answered_elsewhere'));
          }
          if (assignHookPath) {
            cleanups.push(spawnAssignHook(assignHookPath, created, requestsDir, answer => {
              void answerRequest(created.id, answer);
            }, logToClient));
          }
          requestCleanups.set(created.id, cleanups);
        }

        const answer = await waitForAnswer(request.id, waitSeconds * 1000);
        if (!answer) {
          return {
            content: [{ type: "text", text: `Status: pending\nRequest ID: ${request.id}\nNobody has answered yet. Call request-pane again with requestId="${request.id}" to keep waiting, or do something else in the meantime. The request stays open for 30 minutes.` }],
          };
        }
        if (answer.status === 'denied') {
          return {
            content: [{ type: "text", text: `Status: denied\nRequest ID: ${request.id}${answer.reason ? `\nReason: ${answer.reason}` : ''}\nThe human declined. Do not retry the same request without new information.` }],
            isError: true,
          };
        }
        const label = request.candidates.find(c => c.id === answer.target)?.label ?? answer.target;
        const noun = request.kind === 'pane' ? 'Pane' : 'Window';
        const sharedWarning = answer.sharedWith && answer.sharedWith.length > 0
          ? `\nWarning: double assignment — this ${request.kind} is also assigned to ${answer.sharedWith.join(', ')}. Commands will return a busy error while another agent is actively using it.`
          : '';
        return {
          content: [{ type: "text", text: `Status: granted\n${noun}: ${answer.target}\nAssigned via: ${answer.via}\nDetails: ${label}\n${await grantedShellNote(answer, request.kind)}${sharedWarning}\nYou may now use this ${request.kind}. Everything else remains off limits.` }],
        };
      } catch (error) {
        return { content: [{ type: "text", text: `Error requesting a pane: ${error}` }], isError: true };
      }
    }
  );
}

// Move window - Tool
const moveWindowTool = server.tool(
  "move-window",
  "Move a tmux window to a different index or session",
  {
    source: z.string().optional().describe("Source window specification (format: session:window or window ID)"),
    destination: z.string().optional().describe("Destination window specification (format: session:window, session name, or window index)"),
    after: z.boolean().optional().describe("Move window to the next index after destination"),
    before: z.boolean().optional().describe("Move window to the next index before destination"),
    renumber: z.boolean().optional().describe("Renumber all windows in the session in sequential order"),
    detached: z.boolean().optional().describe("Do not select the moved window"),
    kill: z.boolean().optional().describe("Kill destination window if it exists")
  },
  async (args) => {
    try {
      if (args.source) await assertInScope(args.source, 'window');
      if (args.destination) await assertInScope(args.destination, 'window');
      await tmux.moveWindow(args);
      return {
        content: [{
          type: "text",
          text: `Window moved successfully`
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error moving window: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Execute command in pane (fire-and-forget async) - Tool
server.tool(
  "execute-command-async",
  "Fire-and-forget: send a command to a tmux pane and return a commandId immediately. Use `get-command-result` to poll for completion and output. When waiting for output from a command you launch, use `execute-command-wait-for-content` instead. For interactive applications (REPLs, editors), use `rawMode=true`. IMPORTANT: When `rawMode=false` (default), avoid heredoc syntax (cat << EOF) and other multi-line constructs as they conflict with command wrapping. For file writing, prefer: printf 'content\\n' > file, echo statements, or write to temp files instead. If you want to block until the command finishes, use `execute-command-kill-after` or `execute-command-wait-for-exit` instead. To detect that this command finished or to read its output, poll `get-command-result` (or use the blocking tools above) — do NOT use `wait-for-pane-content` for that, since it can miss output that already printed for fast commands. SHELLS: the server works out per pane whether it runs a POSIX shell (macOS/Linux, wrapped in `sh -c`) or Windows (wrapped in `powershell -EncodedCommand`, so write the command in PowerShell, even when the pane shows cmd). `list-panes` shows each pane's `shell` (posix, windows, pwsh, or null while unknown) and every result starts with a `Shell:` line, so check it before writing the command. If it cannot tell, the call fails and asks you to pass `shell`; ask the user rather than guessing.",
  {
    paneId: z.string().describe("ID of the tmux pane"),
    command: z.string().describe("Command to execute"),
    rawMode: z.boolean().optional().describe("Execute command without wrapper markers for REPL/interactive compatibility. Disables get-command-result status tracking. Use capture-pane after execution to verify command outcome."),
    noEnter: z.boolean().optional().describe("Send keystrokes without pressing Enter. For TUI navigation in apps like btop, vim, less. Supports special keys (Up, Down, Escape, Tab, etc.), modifier key sequences (C-c, C-z, C-d, M-a, etc.), and strings (sent char-by-char for proper filtering). Automatically applies rawMode. Use capture-pane after to see results."),
    suppressHistory: z.boolean().optional().describe("Prepend a single space to the command line so shells with ignorespace/HIST_IGNORE_SPACE (bash/zsh) skip adding it to history. Default: true. Set to false to allow the command to appear in shell history. No effect when rawMode/noEnter are set."),
    shell: shellArg,
  },
  async ({ paneId, command, rawMode, noEnter, suppressHistory, shell }) => {
    try {
      if (isExcludedPane(paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const release = await acquirePaneAccess(paneId, 'execute-command-async');
      let handedOff = false;
      try {
        const effectiveRawMode = noEnter || rawMode;
        const sh = effectiveRawMode ? null : await shellOptions(paneId, shell);
        if (!effectiveRawMode) releaseTrackedCommandLeasesForPane(paneId);
        const commandId = await tmux.executeCommand(paneId, command, {
          rawMode: effectiveRawMode,
          noEnter,
          suppressHistory,
          ...(sh ?? {}),
        });
        if (!effectiveRawMode) {
          watchCommandLease(commandId, paneId, release);
          handedOff = true;
        }

        if (effectiveRawMode) {
          const modeText = noEnter ? "Keys sent without Enter" : "Interactive command started (rawMode)";
          return {
            content: [{
              type: "text",
              text: `${modeText}.\n\nStatus tracking is disabled.\nUse 'capture-pane' with paneId '${paneId}' to verify the command outcome.\n\nCommand ID: ${commandId}`
            }]
          };
        }

        const resourceUri = `tmux://command/${commandId}/result`;
        return {
          content: [{
            type: "text",
            text: `Command execution started.\n${noteFor(sh!)}\n\nCommand ID: ${commandId}\nPoll with 'get-command-result', or subscribe to resource: ${resourceUri}\n\nStatus will change from 'pending' to 'completed' or 'error' when finished.`
          }]
        };
      } finally {
        if (!handedOff) release();
      }
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: toolErrorText('Error executing command', error)
        }],
        isError: true
      };
    }
  }
);

function formatCommandContentWaitResult(res: tmux.CommandContentWaitResult, shell?: string): string {
  const lines = [
    `Status: ${res.status}`,
    ...(shell ? [shell] : []),
    `Command status: ${res.commandStatus}`,
    `Exit code: ${res.exitCode === null ? 'n/a' : res.exitCode}`,
    `Command ID: ${res.commandId}`,
  ];
  if (res.matchedLine !== undefined) lines.push(`Matched line: ${res.matchedLine}`);
  lines.push('', '--- Output ---', res.output);
  if (res.status === 'matched' && res.commandStatus === 'pending') {
    lines.push('', `NOTE: The match returned while Command status is pending. Poll Command ID ${res.commandId} with 'get-command-result' for completion and final output.`);
  } else if (res.status === 'timed_out') {
    const running = res.commandStatus === 'pending' ? ' The command is still running in the pane.' : '';
    lines.push('', `NOTE: Timed out; no interrupt occurred.${running}`);
  }
  return lines.join('\n');
}

// Execute command and wait for content from that tracked command - Tool
server.tool(
  "execute-command-wait-for-content",
  "Atomically starts a tracked command and observes only its own marker-delimited output. Plain-text substring and regex matching are both line-by-line; patterns cannot span lines. The deadline includes command submission, and after every capture the deadline is checked before accepting a newly observed match or exit. A match observed before the deadline takes precedence over an exit observed in the same capture. A successful match may return while `commandStatus` is `pending`; in that case, poll the returned command ID with `get-command-result` for completion and final output. Timeout never interrupts the command, which may already be terminal if that state was captured after the deadline; continue polling only when `commandStatus` is `pending`. `matched` is returned as MCP success; `exited_without_match` and `timed_out` set `isError: true`. Use this rather than `execute-command-async` followed by `wait-for-pane-content`, which has an ordering race and observes pane content outside the command. NOTE: " + clientTimeoutPhrase() + ". Without a progress token, the configured blocking limit applies (`timeoutSeconds`: " + maxSecondsPhrase() + "); requests above any active limit are rejected before the command starts. Does not support rawMode/noEnter.\n\n" + progressTokenNote(),
  {
    paneId: z.string().describe("ID of the tmux pane"),
    command: z.string().describe("Command to execute"),
    text: z.string().min(1).describe("Non-empty plain text or regex pattern to find in this command's output"),
    regex: z.boolean().optional().describe("Interpret 'text' as a regular expression. Default: false"),
    timeoutSeconds: z.number().positive().describe("Maximum seconds to wait for a match or command exit"),
    pollIntervalMs: z.number().positive().optional().describe("How often to check command output. Default: 500"),
    suppressHistory: z.boolean().optional().describe("Prepend space so shells with ignorespace/HIST_IGNORE_SPACE (bash/zsh) skip adding the line to history. Default: true."),
    shell: shellArg,
  },
  async (args, extra) => {
    try {
      if (isExcludedPane(args.paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${args.paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const progress = createProgressEmitter(extra, "execute-command-wait-for-content");
      if (!progress.hasToken()) {
        const cap = checkBlockingTimeout(args.timeoutSeconds);
        if (!cap.ok) {
          return { content: [{ type: "text", text: cap.message }], isError: true };
        }
      }
      const release = await acquirePaneAccess(args.paneId, 'execute-command-wait-for-content');
      let handedOff = false;
      try {
        const sh = await shellOptions(args.paneId, args.shell);
        releaseTrackedCommandLeasesForPane(args.paneId);
        const result = await tmux.executeCommandWaitForContent(args.paneId, args.command, args.text, {
          regex: args.regex,
          timeoutSeconds: args.timeoutSeconds,
          pollIntervalMs: args.pollIntervalMs,
          suppressHistory: args.suppressHistory,
          progress,
          ...sh,
        });
        if (result.commandStatus === 'pending') {
          watchCommandLease(result.commandId, args.paneId, release);
          handedOff = true;
        }
        return {
          content: [{ type: "text", text: formatCommandContentWaitResult(result, noteFor(sh)) }],
          isError: result.status !== 'matched',
        };
      } finally {
        if (!handedOff) release();
      }
    } catch (error) {
      return { content: [{ type: "text", text: toolErrorText('Error executing command', error) }], isError: true };
    }
  }
);

function formatBlockingResult(res: tmux.BlockingResult, shell?: string): string {
  const lines = [
    `Status: ${res.status}`,
    ...(shell ? [shell] : []),
    `Exit code: ${res.exitCode === null ? 'n/a' : res.exitCode}`,
    `Command ID: ${res.commandId}`,
    '',
    '--- Output ---',
    res.output,
  ];
  if (res.status === 'timed_out_still_running') {
    lines.push('', 'NOTE: Ctrl-C was sent but the foreground process did not exit. The command is still running in the pane. Consider escalating (e.g. C-\\ via execute-command-async with rawMode, or kill-pane).');
  } else if (res.status === 'timed_out') {
    lines.push('', 'NOTE: Timed out; interrupt was disabled. The command is still running in the pane.');
  }
  return lines.join('\n');
}

// Execute command, block with timeout, kill on timeout - Tool
server.tool(
  "execute-command-kill-after",
  `Execute a command and block until it completes OR the timeout elapses. NOTE: ${clientTimeoutPhrase()}. This server enforces a hard cap on \`timeoutSeconds\` (${maxSecondsPhrase()}); requests above the cap are rejected so the client cannot abort mid-flight. For long-running work, prefer \`execute-command-async\` + \`get-command-result\`. On macOS/Linux panes the command runs inside \`sh -c\` (POSIX, shell-agnostic) and inline-probes for GNU \`timeout\`/\`gtimeout\` on the target host; when present, the kernel handles the kill (exit code 124 or 137). When absent, and always on Windows panes (where the command is PowerShell, run via \`powershell -EncodedCommand\`), falls back to Ctrl-C sequences and verifies the kill via pane_current_command. Returns one of: 'completed', 'error', 'timed_out' (if interruptOnTimeout=false), 'timed_out_interrupted' (kill confirmed), or 'timed_out_still_running' (command resisted the interrupt). Does not support rawMode/noEnter.\n\n${progressTokenNote()}`,
  {
    paneId: z.string().describe("ID of the tmux pane"),
    command: z.string().describe("Command to execute"),
    timeoutSeconds: z.number().positive().describe("Maximum seconds to wait before timing out"),
    pollIntervalMs: z.number().positive().optional().describe("How often to check for completion. Default: 500"),
    interruptOnTimeout: z.boolean().optional().describe("Send Ctrl-C on timeout. Default: true"),
    interruptCount: z.number().int().positive().optional().describe("How many Ctrl-C's to send. Default: 3"),
    interruptIntervalMs: z.number().nonnegative().optional().describe("Delay between Ctrl-C's. Default: 200"),
    postInterruptWaitMs: z.number().nonnegative().optional().describe("Wait time after last Ctrl-C before capturing final output and checking kill. Default: 500"),
    suppressHistory: z.boolean().optional().describe("Prepend a single space so shells with ignorespace/HIST_IGNORE_SPACE (bash/zsh) skip adding the line to history. Default: true."),
    shell: shellArg,
  },
  async (args, extra) => {
    try {
      if (isExcludedPane(args.paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${args.paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const progress = createProgressEmitter(extra, "execute-command-kill-after");
      if (!progress.hasToken()) {
        const cap = checkBlockingTimeout(args.timeoutSeconds);
        if (!cap.ok) {
          return { content: [{ type: "text", text: cap.message }], isError: true };
        }
      }
      const release = await acquirePaneAccess(args.paneId, 'execute-command-kill-after');
      let handedOff = false;
      try {
        const sh = await shellOptions(args.paneId, args.shell);
        releaseTrackedCommandLeasesForPane(args.paneId);
        const result = await tmux.runBlocking(args.paneId, args.command, {
          timeoutSeconds: args.timeoutSeconds,
          pollIntervalMs: args.pollIntervalMs,
          interruptOnTimeout: args.interruptOnTimeout,
          interruptCount: args.interruptCount,
          interruptIntervalMs: args.interruptIntervalMs,
          postInterruptWaitMs: args.postInterruptWaitMs,
          suppressHistory: args.suppressHistory,
          progress,
          ...sh,
        });
        if (result.status === 'timed_out' || result.status === 'timed_out_still_running') {
          watchCommandLease(result.commandId, args.paneId, release);
          handedOff = true;
        }
        return { content: [{ type: "text", text: formatBlockingResult(result, noteFor(sh)) }] };
      } finally {
        if (!handedOff) release();
      }
    } catch (error) {
      return { content: [{ type: "text", text: toolErrorText('Error executing command', error) }], isError: true };
    }
  }
);

// Execute command, block until completion (no timeout) - Tool
server.tool(
  "execute-command-wait-for-exit",
  `Execute a command and block until it completes. The server itself imposes no timeout, BUT ${clientTimeoutPhrase()}. If the command runs longer than that the client will return a request-timeout error even though the command keeps running in the pane. For anything that may exceed that limit, do NOT use this tool — use \`execute-command-async\` and poll with \`get-command-result\` instead, or use \`execute-command-kill-after\` with a bounded \`timeoutSeconds\`. Returns 'completed' or 'error' with exit code and output. Does not support rawMode/noEnter.\n\nWhen the client sends a \`progressToken\` (per the MCP spec), this server emits \`notifications/progress\` every ~25s during the wait so the client's per-request timer keeps resetting; long-running commands will not be aborted by the client timeout.`,
  {
    paneId: z.string().describe("ID of the tmux pane"),
    command: z.string().describe("Command to execute"),
    pollIntervalMs: z.number().positive().optional().describe("How often to check for completion. Default: 500"),
    suppressHistory: z.boolean().optional().describe("Prepend a single space so shells with ignorespace/HIST_IGNORE_SPACE (bash/zsh) skip adding the line to history. Default: true."),
    shell: shellArg,
  },
  async ({ paneId, command, pollIntervalMs, suppressHistory, shell }, extra) => {
    try {
      if (isExcludedPane(paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const release = await acquirePaneAccess(paneId, 'execute-command-wait-for-exit');
      try {
        const progress = createProgressEmitter(extra, "execute-command-wait-for-exit");
        const sh = await shellOptions(paneId, shell);
        releaseTrackedCommandLeasesForPane(paneId);
        const result = await tmux.runBlocking(paneId, command, { pollIntervalMs, suppressHistory, progress, ...sh });
        return { content: [{ type: "text", text: formatBlockingResult(result, noteFor(sh)) }] };
      } finally {
        release();
      }
    } catch (error) {
      return { content: [{ type: "text", text: toolErrorText('Error executing command', error) }], isError: true };
    }
  }
);

// Get command result - Tool
server.tool(
  "get-command-result",
  "Get the result of an executed command",
  {
    commandId: z.string().describe("ID of the executed command")
  },
  async ({ commandId }) => {
    try {
      // Check and update command status
      const command = await tmux.checkCommandStatus(commandId);

      if (!command) {
        return {
          content: [{
            type: "text",
            text: `Command not found: ${commandId}`
          }],
          isError: true
        };
      }

      // Format the response based on command status
      const shellLine = commandShellLine(command);
      let resultText;
      if (command.status === 'pending') {
        if (command.result) {
          resultText = `Status: ${command.status}${shellLine}\nCommand: ${command.command}\n\n--- Message ---\n${command.result}`;
        } else {
          resultText = `Command still executing...${shellLine}\nStarted: ${command.startTime.toISOString()}\nCommand: ${command.command}`;
        }
      } else {
        resultText = `Status: ${command.status}${shellLine}\nExit code: ${command.exitCode}\nCommand: ${command.command}\n\n--- Output ---\n${command.result}`;
      }

      return {
        content: [{
          type: "text",
          text: resultText
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: `Error retrieving command result: ${error}`
        }],
        isError: true
      };
    }
  }
);

// Capture last command output (OSC 133) - Tool
server.tool(
  "capture-last-output",
  "Capture the output of the Nth-most-recent command in a pane using OSC 133 shell integration marks. Returns only stdout/stderr without the prompt or command line. Requires the shell to have OSC 133 integration enabled.",
  {
    paneId: z.string().describe("Target pane ID (e.g. %0)"),
    n: z.number().min(1).optional().describe("Which command's output to capture (1 = most recent, 2 = second most recent, etc.). Default: 1")
  },
  async ({ paneId, n }) => {
    try {
      if (isExcludedPane(paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const release = await acquirePaneAccess(paneId, 'capture-last-output');
      try {
        const output = await tmux.captureLastOutput(paneId, n ?? 1);
        return {
          content: [{
            type: "text",
            text: output || "No output captured"
          }]
        };
      } finally {
        release();
      }
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: toolErrorText('Error capturing last output', error)
        }],
        isError: true
      };
    }
  }
);

// Capture last command line (OSC 133) - Tool
server.tool(
  "capture-last-command",
  "Capture the command line (prompt + user input) of the Nth-most-recent command using OSC 133 marks. Includes the PS1 prompt prefix. Requires OSC 133 shell integration.",
  {
    paneId: z.string().describe("Target pane ID (e.g. %0)"),
    n: z.number().min(1).optional().describe("Which command to capture (1 = most recent, 2 = second most recent, etc.). Default: 1")
  },
  async ({ paneId, n }) => {
    try {
      if (isExcludedPane(paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const release = await acquirePaneAccess(paneId, 'capture-last-command');
      try {
        const command = await tmux.captureLastCommand(paneId, n ?? 1);
        return {
          content: [{
            type: "text",
            text: command || "No command captured"
          }]
        };
      } finally {
        release();
      }
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: toolErrorText('Error capturing last command', error)
        }],
        isError: true
      };
    }
  }
);


// Expose tmux session list as a resource
server.resource(
  "Tmux Sessions",
  "tmux://sessions",
  async () => {
    try {
      let sessions = await tmux.listSessions();
      if (isScopeActive()) {
        const filtered = [];
        for (const s of sessions) {
          if (await isInScope(s.id, 'session')) filtered.push(s);
        }
        sessions = filtered;
      }
      return {
        contents: [{
          uri: "tmux://sessions",
          text: JSON.stringify(sessions.map(session => ({
            id: session.id,
            name: session.name,
            attached: session.attached,
            windows: session.windows
          })), null, 2)
        }]
      };
    } catch (error) {
      return {
        contents: [{
          uri: "tmux://sessions",
          text: `Error listing tmux sessions: ${error}`
        }]
      };
    }
  }
);

// Expose pane content as a resource
server.resource(
  "Tmux Pane Content",
  new ResourceTemplate("tmux://pane/{paneId}", {
    list: async () => {
      try {
        // Get all sessions
        let sessions = await tmux.listSessions();
        if (isScopeActive()) {
          const filtered = [];
          for (const s of sessions) {
            if (await isInScope(s.id, 'session')) filtered.push(s);
          }
          sessions = filtered;
        }
        const paneResources = [];

        // For each session, get all windows
        for (const session of sessions) {
          let windows = await tmux.listWindows(session.id);
          if (isWindowScope() || isHumanAssigned()) {
            const filteredWindows = [];
            for (const w of windows) {
              if (await isVisibleInScope(w.id, 'window')) filteredWindows.push(w);
            }
            windows = filteredWindows;
          }

          // For each window, get all panes
          for (const window of windows) {
            const panes = await tmux.listPanes(window.id);

            // Include the agent's own pane in the listing so agents know it exists
            // (e.g. for splitting), even though its content is not readable.
            for (const pane of panes) {
              // In human-assigned mode only assigned panes are exposed.
              if (isHumanAssigned() && !(await isInScope(pane.id, 'pane'))) continue;
              const isSelf = isExcludedPane(pane.id);
              paneResources.push({
                name: `Pane: ${session.name} - ${pane.id} - ${pane.title} ${pane.active ? "(active)" : ""}${isSelf ? " (self)" : ""}`,
                uri: `tmux://pane/${pane.id}`,
                description: isSelf
                  ? `Agent's own pane ${pane.id} in session ${session.name} (content not readable, but can be split)`
                  : `Content from pane ${pane.id} - ${pane.title} in session ${session.name}`
              });
            }
          }
        }

        return {
          resources: paneResources
        };
      } catch (error) {
        server.server.sendLoggingMessage({
          level: 'error',
          data: `Error listing panes: ${error}`
        });

        return { resources: [] };
      }
    }
  }),
  async (uri, { paneId }) => {
    try {
      // Ensure paneId is a string
      const paneIdStr = Array.isArray(paneId) ? paneId[0] : paneId;
      if (isExcludedPane(paneIdStr)) {
        return { contents: [{ uri: uri.href, text: `Access denied: pane ${paneIdStr} is the agent's own pane and cannot be interacted with.` }] };
      }
      await assertInScope(paneIdStr, 'pane');
      // Default to no colors for resources to maintain clean programmatic access
      const content = await tmux.capturePaneContent(paneIdStr, 200, false);
      return {
        contents: [{
          uri: uri.href,
          text: content || "No content captured"
        }]
      };
    } catch (error) {
      return {
        contents: [{
          uri: uri.href,
          text: `Error capturing pane content: ${error}`
        }]
      };
    }
  }
);

// Create dynamic resource for command executions
server.resource(
  "Command Execution Result",
  new ResourceTemplate("tmux://command/{commandId}/result", {
    list: async () => {
      // Only list active commands that aren't too old
      tmux.cleanupOldCommands(10); // Clean commands older than 10 minutes

      const resources = [];
      for (const id of tmux.getActiveCommandIds()) {
        const command = tmux.getCommand(id);
        if (command) {
          resources.push({
            name: `Command: ${command.command.substring(0, 30)}${command.command.length > 30 ? '...' : ''}`,
            uri: `tmux://command/${id}/result`,
            description: `Execution status: ${command.status}`
          });
        }
      }

      return { resources };
    }
  }),
  async (uri, { commandId }) => {
    try {
      // Ensure commandId is a string
      const commandIdStr = Array.isArray(commandId) ? commandId[0] : commandId;

      // Check command status
      const command = await tmux.checkCommandStatus(commandIdStr);

      if (!command) {
        return {
          contents: [{
            uri: uri.href,
            text: `Command not found: ${commandIdStr}`
          }]
        };
      }

      // Format the response based on command status
      const shellLine = commandShellLine(command);
      let resultText;
      if (command.status === 'pending') {
        // For rawMode commands, we set a result message while status remains 'pending'
        // since we can't track their actual completion
        if (command.result) {
          resultText = `Status: ${command.status}${shellLine}\nCommand: ${command.command}\n\n--- Message ---\n${command.result}`;
        } else {
          resultText = `Command still executing...${shellLine}\nStarted: ${command.startTime.toISOString()}\nCommand: ${command.command}`;
        }
      } else {
        resultText = `Status: ${command.status}${shellLine}\nExit code: ${command.exitCode}\nCommand: ${command.command}\n\n--- Output ---\n${command.result}`;
      }

      return {
        contents: [{
          uri: uri.href,
          text: resultText
        }]
      };
    } catch (error) {
      return {
        contents: [{
          uri: uri.href,
          text: `Error retrieving command result: ${error}`
        }]
      };
    }
  }
);

// File upload - Host/inline -> Pane
server.tool(
  "file-upload",
  "Upload a file or inline content to a tmux pane. The content is gzip-compressed and base64-encoded on the host, sent as a single shell command, and decoded in the pane. Works over SSH/docker/any remote shell. Max ~128KB compressed payload (text files up to ~500KB thanks to gzip compression). Use scp/rsync for larger files.",
  {
    paneId: z.string().describe("ID of the tmux pane"),
    destinationPath: z.string().describe("Path where the file will be written in the pane"),
    sourcePath: z.string().optional().describe("Local file path on the MCP host. Either sourcePath or content must be provided."),
    content: z.string().optional().describe("Inline text content to upload. Either sourcePath or content must be provided."),
    permissions: z.string().optional().describe("chmod permissions to set, e.g. '755' for executable scripts. Not supported on Windows panes."),
    suppressHistory: z.boolean().optional().describe("Prepend space to avoid shell history. Default: true."),
    shell: shellArg,
  },
  async (args) => {
    try {
      if (isExcludedPane(args.paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${args.paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const release = await acquirePaneAccess(args.paneId, 'file-upload');
      try {
        releaseTrackedCommandLeasesForPane(args.paneId);
        const result = await tmux.uploadFile({
          paneId: args.paneId,
          destinationPath: args.destinationPath,
          sourcePath: args.sourcePath,
          content: args.content,
          permissions: args.permissions,
          suppressHistory: args.suppressHistory,
          ...await shellOptions(args.paneId, args.shell),
        });
        return {
          content: [{ type: "text", text: `Status: ${result.status}\n${result.message}\nBytes transferred: ${result.bytesTransferred}` }],
          isError: result.status === 'error',
        };
      } finally {
        release();
      }
    } catch (error) {
      return { content: [{ type: "text", text: toolErrorText('Error uploading file', error) }], isError: true };
    }
  }
);

// File download - Pane -> Host
server.tool(
  "file-download",
  "Download a file from a tmux pane to the local host or return its content. The file is gzip-compressed and base64-encoded in the pane, captured via command output, and decoded on the host. Works over SSH/docker/any remote shell. If destinationPath is omitted, the file content is returned as text. Max ~128KB compressed payload.",
  {
    paneId: z.string().describe("ID of the tmux pane"),
    sourcePath: z.string().describe("Path of the file in the pane"),
    destinationPath: z.string().optional().describe("Local path to write the file to. If omitted, content is returned as text."),
    suppressHistory: z.boolean().optional().describe("Prepend space to avoid shell history. Default: true."),
    shell: shellArg,
  },
  async (args) => {
    try {
      if (isExcludedPane(args.paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${args.paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const release = await acquirePaneAccess(args.paneId, 'file-download');
      try {
        releaseTrackedCommandLeasesForPane(args.paneId);
        const result = await tmux.downloadFile({
          paneId: args.paneId,
          sourcePath: args.sourcePath,
          destinationPath: args.destinationPath,
          suppressHistory: args.suppressHistory,
          ...await shellOptions(args.paneId, args.shell),
        });
        if (result.status === 'error') {
          return { content: [{ type: "text", text: `Status: error\n${result.message}` }], isError: true };
        }
        let text = `Status: completed\n${result.message}\nBytes transferred: ${result.bytesTransferred}`;
        if (result.content !== undefined) {
          text += `\n\n--- Content ---\n${result.content}`;
        }
        return { content: [{ type: "text", text }] };
      } finally {
        release();
      }
    } catch (error) {
      return { content: [{ type: "text", text: toolErrorText('Error downloading file', error) }], isError: true };
    }
  }
);

// ── wait-for-pane-content ──────────────────────────────────────────────
server.tool(
  "wait-for-pane-content",
  `Wait for text or regex pattern to appear in pane content. Polls the currently visible pane content at regular intervals. Use this for external or untracked pane activity, such as waiting until a server becomes ready or a prompt/REPL state returns. For execute-and-wait, use \`execute-command-wait-for-content\`, which atomically tracks only the launched command's output. ORDERING/RACE: the baseline is captured when THIS tool is called, not before your command ran, so a command that finishes before you call this tool already has its output on screen; with the default ignoreExisting=true that output counts as pre-existing and is NOT matched, causing a false timeout — set ignoreExisting=false in that case. NOTE: ${clientTimeoutPhrase()}. This server enforces a hard cap on \`timeoutSeconds\` (${maxSecondsPhrase()}); requests above the cap are rejected. For longer waits, use \`execute-command-async\` + \`get-command-result\`, or chunk the wait into smaller calls. By default (ignoreExisting=true), takes a baseline snapshot when called and only matches against NEW content that appears after the call, preventing false positives from pre-existing pane content. Set ignoreExisting=false to search all visible content including pre-existing text.\n\n${progressTokenNote()}`,
  {
    paneId: z.string().describe("ID of the tmux pane"),
    text: z.string().describe("Text or regex pattern to wait for"),
    regex: z.boolean().optional().describe("Interpret 'text' as a regular expression. Default: false"),
    ignoreExisting: z.boolean().optional().describe("When true (default), takes a baseline snapshot of the current pane content and only matches against NEW lines that appear after this tool is called. Prevents false positives from pre-existing content. IMPORTANT: set ignoreExisting=false when the text may ALREADY be on screen by the time this tool runs (e.g. fast/instant output from a command that already finished, or earlier content you still want to match) — otherwise it is treated as pre-existing and missed, causing a false timeout. Keep the default true only when you must distinguish NEW output from identical earlier output AND can guarantee this wait starts before that output appears. Default: true"),
    timeoutSeconds: z.number().positive().describe("Maximum seconds to wait before returning a timeout error"),
    pollIntervalMs: z.number().positive().optional().describe("How often to check pane content in milliseconds. Default: 500"),
    lines: z.string().optional().describe("Number of lines to capture from the pane. Default: visible pane content")
  },
  async ({ paneId, text, regex, ignoreExisting, timeoutSeconds, pollIntervalMs, lines }, extra) => {
    try {
      if (isExcludedPane(paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const progress = createProgressEmitter(extra, "wait-for-pane-content");
      if (!progress.hasToken()) {
        const cap = checkBlockingTimeout(timeoutSeconds);
        if (!cap.ok) {
          return { content: [{ type: "text", text: cap.message }], isError: true };
        }
      }
      await assertInScope(paneId, 'pane');

      if (regex) {
        try { new RegExp(text); } catch (e: any) {
          return { content: [{ type: "text", text: `Invalid regex pattern: ${e.message}` }], isError: true };
        }
      }

      const linesCount = lines ? parseInt(lines, 10) : undefined;
      const result = await tmux.waitForPaneContent(paneId, text, {
        regex,
        ignoreExisting,
        timeoutSeconds,
        pollIntervalMs,
        lines: linesCount,
        progress,
      });

      if (result.found) {
        return { content: [{ type: "text", text: `Found: ${result.matchedLine}` }] };
      } else {
        const hint = ignoreExisting === false
          ? ""
          : ` (searched only NEW content since this call; ignoreExisting=true). If the text may already have been on screen before this call (e.g. a fast command that already finished), retry with ignoreExisting=false, or use get-command-result / execute-command-wait-for-exit for commands you launched.`;
        return { content: [{ type: "text", text: `Timeout after ${timeoutSeconds}s: pattern not found in pane content${hint}` }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: "text", text: `Error waiting for pane content: ${error}` }], isError: true };
    }
  }
);

// ── wait-for-pane-content-gone ─────────────────────────────────────────
server.tool(
  "wait-for-pane-content-gone",
  `Wait for text or regex pattern to disappear from pane content. Polls the currently visible pane content at regular intervals. Checks only the visible content controlled by the 'lines' parameter, not full scrollback history. Text that has scrolled out of the capture window is considered 'gone'. IMPORTANT: for 'gone' you almost always want ignoreExisting=false, so an occurrence already on screen counts; with the default ignoreExisting=true a pattern present in the baseline is filtered out and this tool may report it 'gone' immediately. NOTE: ${clientTimeoutPhrase()}. This server enforces a hard cap on \`timeoutSeconds\` (${maxSecondsPhrase()}); requests above the cap are rejected. For longer waits, use \`execute-command-async\` + \`get-command-result\`, or chunk the wait into smaller calls. By default (ignoreExisting=true), takes a baseline snapshot when called and only checks NEW content that appears after the call. The pattern is considered 'gone' if it does not appear in any new lines. Set ignoreExisting=false to check all visible content including pre-existing text.\n\n${progressTokenNote()}`,
  {
    paneId: z.string().describe("ID of the tmux pane"),
    text: z.string().describe("Text or regex pattern to wait for to disappear"),
    regex: z.boolean().optional().describe("Interpret 'text' as a regular expression. Default: false"),
    ignoreExisting: z.boolean().optional().describe("When true (default), takes a baseline snapshot of the current pane content and only checks NEW lines that appear after this tool is called. IMPORTANT: for waiting until existing text disappears you almost always want ignoreExisting=false; with the default true an occurrence already in the baseline is ignored and the tool may report 'gone' immediately. Set to false to check all visible content. Default: true"),
    timeoutSeconds: z.number().positive().describe("Maximum seconds to wait before returning a timeout error"),
    pollIntervalMs: z.number().positive().optional().describe("How often to check pane content in milliseconds. Default: 500"),
    lines: z.string().optional().describe("Number of lines to capture from the pane. Default: visible pane content")
  },
  async ({ paneId, text, regex, ignoreExisting, timeoutSeconds, pollIntervalMs, lines }, extra) => {
    try {
      if (isExcludedPane(paneId)) {
        return { content: [{ type: "text", text: `Access denied: pane ${paneId} is the agent's own pane and cannot be interacted with.` }], isError: true };
      }
      const progress = createProgressEmitter(extra, "wait-for-pane-content-gone");
      if (!progress.hasToken()) {
        const cap = checkBlockingTimeout(timeoutSeconds);
        if (!cap.ok) {
          return { content: [{ type: "text", text: cap.message }], isError: true };
        }
      }
      await assertInScope(paneId, 'pane');

      if (regex) {
        try { new RegExp(text); } catch (e: any) {
          return { content: [{ type: "text", text: `Invalid regex pattern: ${e.message}` }], isError: true };
        }
      }

      const linesCount = lines ? parseInt(lines, 10) : undefined;
      const result = await tmux.waitForPaneContentGone(paneId, text, {
        regex,
        ignoreExisting,
        timeoutSeconds,
        pollIntervalMs,
        lines: linesCount,
        progress,
      });

      if (result.gone) {
        return { content: [{ type: "text", text: "Pattern no longer found in pane content" }] };
      } else {
        const hint = ignoreExisting === false
          ? ""
          : ` (checked only NEW content since this call; ignoreExisting=true). To wait for text that is already on screen to disappear, retry with ignoreExisting=false.`;
        return { content: [{ type: "text", text: `Timeout after ${timeoutSeconds}s: pattern still present in pane content${hint}` }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: "text", text: `Error waiting for pane content gone: ${error}` }], isError: true };
    }
  }
);

// ── sleep ──────────────────────────────────────────────────────────────
server.tool(
  "sleep",
  `Wait for a specified number of seconds. No pane interaction. Useful as a delay between operations. NOTE: ${clientTimeoutPhrase()}. This server enforces a hard cap on \`seconds\` (${maxSecondsPhrase()}); requests above the cap are rejected. For longer delays, use \`execute-command-async\` to fire a \`sleep N\` and poll with \`get-command-result\`.\n\n${progressTokenNote()}`,
  {
    seconds: z.number().describe("Number of seconds to wait. Must be greater than 0")
  },
  async ({ seconds }, extra) => {
    try {
      if (seconds <= 0) {
        return { content: [{ type: "text", text: "Error: seconds must be greater than 0" }], isError: true };
      }
      const progress = createProgressEmitter(extra, "sleep");
      if (!progress.hasToken()) {
        const cap = checkBlockingTimeout(seconds);
        if (!cap.ok) {
          return { content: [{ type: "text", text: cap.message }], isError: true };
        }
      }
      const deadline = Date.now() + seconds * 1000;
      while (Date.now() < deadline) {
        const remaining = deadline - Date.now();
        await new Promise(r => setTimeout(r, Math.min(1000, remaining)));
        // Successful event-loop tick — for sleep this is the unresponsiveness
        // signal we have. If the loop wedges, we never tick.
        await progress.tickIfDue();
      }
      return { content: [{ type: "text", text: `Slept for ${seconds}s` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error during sleep: ${error}` }], isError: true };
    }
  }
);

/**
 * Disable tools that are not applicable for the current scope mode.
 * Called once at startup after initScope().
 *
 * - session scope: disable create-session
 * - window scope: disable create-session, create-window, kill-window, move-window
 */
function disableToolsByScope(): void {
  if (humanAssigned) {
    // Nothing may be created or moved outside what a human assigned.
    createSessionTool.disable();
    createWindowTool.disable();
    moveWindowTool.disable();
  }

  const mode = getScopeMode();
  if (mode === 'none') return;

  // Both session and window scope: cannot create new sessions
  createSessionTool.disable();

  if (mode === 'window') {
    // Window scope: cannot create/kill/move windows
    createWindowTool.disable();
    killWindowTool.disable();
    moveWindowTool.disable();
  }
}

async function main() {
  try {
    // Subcommand dispatch: `tmux-mcp requests|grant|deny` is a CLI for humans,
    // not an MCP server run. It must not touch the stdio the transport uses.
    const subcommand = process.argv[2];
    if (isGrantCliCommand(subcommand)) {
      process.exit(await runGrantCli(process.argv.slice(2)));
    }
    if (isPairCliCommand(subcommand)) {
      process.exit(await runPairCli(process.argv.slice(2)));
    }

    const { values } = parseArgs({
      options: {
        'scope': { type: 'string' },
        'include-current-pane': { type: 'boolean', default: false },
        'default-split-direction': { type: 'string' },
        'client-timeout-seconds': { type: 'string' },
        'human-assigned': { type: 'boolean', default: false },
        'assign-hook': { type: 'string' },
        'requests-dir': { type: 'string' },
        'dispatch-url': { type: 'string' },
        'dispatch-token': { type: 'string' },
        'session-id': { type: 'string' },
        'session-id-env': { type: 'string' },
        'shell': { type: 'string' }
      }
    });

    try {
      initShellMode((values['shell'] as string | undefined) ?? process.env.TMUX_MCP_SHELL);
    } catch (error: any) {
      console.error(error.message);
      process.exit(1);
    }

    // Initialize scope mode (session/window resolved lazily on first tool use)
    const scopeValue = values['scope'] ?? process.env.TMUX_MCP_SCOPE ?? 'none';
    initScope(scopeValue);

    // Disable tools that don't apply to the active scope
    disableToolsByScope();

    // Initialize exclude-self (excludes the agent's own pane by default)
    initExcludeSelf(values['include-current-pane'] as boolean);

    // Human-assigned mode: start with no access, grow only through grants.
    initHumanAssigned(humanAssigned);
    requestsDir = resolveRequestsDir(values['requests-dir'] as string | undefined);
    assignHookPath = (values['assign-hook'] as string | undefined) ?? process.env.TMUX_MCP_ASSIGN_HOOK;

    // Who this server serves: shared by dispatch and by saving grants, so a
    // restarted server of the same agent session gets its panes back.
    sessionIdOf = sessionIdSource({
      value: values['session-id'] as string | undefined,
      envNames: values['session-id-env'] as string | undefined,
      env: process.env,
      log: logToClient,
    });

    const dispatchUrl = (values['dispatch-url'] as string | undefined) ?? process.env.TMUX_MCP_DISPATCH_URL;
    if (humanAssigned && dispatchUrl) {
      // An explicit token wins; otherwise use whatever `dispatch-login` stored for
      // this deployment, so a paired machine needs no flags at all.
      const dispatchToken = (values['dispatch-token'] as string | undefined)
        ?? process.env.TMUX_MCP_DISPATCH_TOKEN
        ?? await tokenFor(dispatchUrl);
      agentSocket = new AgentSocket({
        url: dispatchUrl,
        token: dispatchToken,
        scope: getScopeMode(),
        clientVersion: 'tmux-mcp/0.6.0',
        onValidate: tmux.validateTmuxTargets,
        // Known once the client has initialised, which is before any tool can
        // make this server dial dispatch.
        mcpClient: () => server.server.getClientVersion()?.name,
        sessionId: sessionIdOf,
        onAnswer: answerFromDispatch,
        onRefresh: async id => {
          const request = getRequest(id);
          if (!request) return [];
          const candidates = await buildCandidates(request.kind);
          return candidates.map(wireCandidate);
        },
        listGrants: () => listGrants().map(grant => ({
          target: grant.id,
          kind: grant.kind,
          label: grantContext.get(grant.id)?.label ?? grant.id,
          reason: grantContext.get(grant.id)?.reason,
          ...(grantContext.get(grant.id)?.tag ? { tag: grantContext.get(grant.id)!.tag } : {}),
          ...(grantContext.get(grant.id)?.shell ? { shell: grantContext.get(grant.id)!.shell } : {}),
          since: grant.since ?? 0,
        })),
        onRevoke: target => {
          const held = revokeGrant(target);
          if (held) {
            grantContext.delete(target);
            logToClient('info', `revoked ${target} from dispatch`);
            try { server.sendResourceListChanged(); } catch { /* ignore */ }
          }
          return held;
        },
        log: logToClient,
      });
      // Ask dispatch right before an action, so a revocation lands at once,
      // and acquire a busy lease before exclusive pane operations.
      setActionConfirmer(id => agentSocket!.confirm(id));
      setPaneLocker((paneId, opts) => agentSocket!.acquire(paneId, opts));
    }


    // Initialize default split direction
    const splitDir = values['default-split-direction'] ?? process.env.TMUX_MCP_DEFAULT_SPLIT_DIRECTION;
    if (splitDir) {
      if (splitDir !== 'horizontal' && splitDir !== 'vertical') {
        console.error(`Invalid --default-split-direction: '${splitDir}'. Must be 'horizontal' or 'vertical'.`);
        process.exit(1);
      }
      defaultSplitDirection = splitDir;
    }

    // Validate client-timeout strictly (the value itself was already resolved
    // at module load so tool descriptions could embed it).
    const ctRaw = (values['client-timeout-seconds'] as string | undefined) ?? process.env.TMUX_MCP_CLIENT_TIMEOUT_SECONDS;
    if (ctRaw !== undefined) {
      const n = Number(ctRaw);
      if (!Number.isFinite(n) || n < 0) {
        console.error(`Invalid --client-timeout-seconds: '${ctRaw}'. Must be a non-negative number (0 disables the cap).`);
        process.exit(1);
      }
    }

    if (humanAssigned) {
      // Restore before the first tool call is answered: scope checks wait for it.
      setGrantsReady(restoreGrants());
      onGrantsChanged(persistGrants);
    }

    // Start the MCP server
    const transport = new StdioServerTransport();
    await server.connect(transport);

    if (humanAssigned) {
      // A request dropped for age is gone here but still on screen elsewhere.
      onRequestExpired((id: string) => {
        agentSocket?.withdraw(id, 'expired');
        cleanupRequest(id);
      });

      // A granted request becomes a grant, and its channels are torn down.
      onRequestSettled((id: string, answer: Answer, request: PaneRequest) => {
        if (answer.status === 'granted' && answer.windowId && answer.sessionId && answer.tmuxServer) {
          addGrant({
            kind: request.kind,
            id: answer.target,
            windowId: answer.windowId,
            sessionId: answer.sessionId,
          }, answer.tmuxServer);
          const candidate = request.candidates.find(candidate => candidate.id === answer.target);
          const tag = candidate?.tag;
          // The human's word on the shell becomes the target's @mcp_shell, so
          // it holds for every later command; 'detect' clears an old one.
          if (answer.shell) {
            void tmux.setShellOption(answer.target, request.kind, answer.shell === 'detect' ? null : answer.shell)
              .catch(error => logToClient('warning', `could not record shell for ${answer.target}: ${error}`));
          }
          const shell = answer.shell && answer.shell !== 'detect' ? answer.shell : candidate?.shell;
          const context = { label: describeTarget(answer.target, request), reason: request.reason, ...(tag ? { tag } : {}), ...(shell ? { shell } : {}) };
          grantContext.set(answer.target, context);
          logToClient('info', `assigned ${answer.target} via ${answer.via}`);
          if (answer.sharedWith && answer.sharedWith.length > 0) {
            logToClient('warning', `double assignment on ${answer.target}: also held by ${answer.sharedWith.join(', ')}`);
          } else if (sessionIdOf) {
            const target = answer.target;
            void Promise.all([sessionIdOf().catch(() => undefined), listAllSessionGrants().catch(() => [])])
              .then(([mine, all]) => {
                const others = all
                  .filter(entry => entry.sessionId !== mine && entry.grants.some(g => g.id === target))
                  .map(entry => entry.sessionId);
                if (others.length > 0) {
                  logToClient('warning', `double assignment on ${target}: also assigned to session(s) ${others.join(', ')}`);
                }
              });
          }
          try { server.sendResourceListChanged(); } catch { /* ignore */ }
          agentSocket?.reportGrants();
          if (context.label === answer.target) {
            void describeGrantedTarget(answer.target, request.kind).then(label => {
              if (!label || grantContext.get(answer.target) !== context) return;
              context.label = label;
              agentSocket?.reportGrants();
              persistGrants();
            });
          }
        }
        cleanupRequest(id);
      });

      // The watcher retries rejected answers, so warn only once per request.
      const warnedAnswers = new Set<string>();
      const stopWatcher = startAnswerWatcher(requestsDir, async (id, answer) => {
        if (await answerRequest(id, answer)) return true;
        if (!warnedAnswers.has(id)) {
          warnedAnswers.add(id);
          const why = getLastRefusal();
          logToClient('warning', `ignored answer for ${id}${why ? `: ${why}` : ' (unknown or already answered request)'}`);
        }
        return false;
      });
      process.once('exit', stopWatcher);
    }

    // Wire resource-change notifications.
    // 1) Async command lifecycle: pending -> completed/error -> updated.
    tmux.onCommandStatusChange((commandId) => {
      const lease = commandLeases.get(commandId);
      if (lease) lease.stop();
      const uri = `tmux://command/${commandId}/result`;
      void server.server.sendResourceUpdated({ uri }).catch(() => { /* ignore */ });
    });

    // 2) Structural changes (sessions/windows/panes create/close/rename/layout)
    //    via tmux control mode, with polling fallback.
    //    Eagerly resolve scope so the watcher can pick the scoped session as
    //    its attach target. Failure is non-fatal (scope errors still surface
    //    on first tool use as before).
    try { await ensureScopeResolved(); } catch { /* keep lazy semantics on failure */ }

    const watcher = new ResourceChangeWatcher({
      onListChanged: () => {
        if (humanAssigned) {
          void forgetDeadTmuxServer()
            .then(() => pruneStaleGrants())
            .then(() => agentSocket?.reportInventoryChange());
        }
        try { server.sendResourceListChanged(); } catch { /* ignore */ }
      },
      log: (level, msg) => {
        // Best-effort; the transport may not yet be ready to send logs.
        const mcpLevel = level === 'warn' ? 'warning' : level;
        void server.server.sendLoggingMessage({ level: mcpLevel, data: `[resource-watcher] ${msg}` }).catch(() => { /* ignore */ });
      },
    });
    void watcher.start();

    // Also reconcile pins left behind by an exited agent, or changes missed
    // while dispatch was unreachable. The connection still closes when idle.
    agentSocket?.reportInventoryChange();
    if (humanAssigned) void forgetDeadTmuxServer();
    const inventoryTimer = humanAssigned
      ? setInterval(() => {
        void forgetDeadTmuxServer().finally(() => agentSocket?.reportInventoryChange());
      }, 30_000)
      : null;
    inventoryTimer?.unref();

    const shutdown = () => {
      if (inventoryTimer) clearInterval(inventoryTimer);
      for (const entry of [...commandLeases.values()]) entry.stop();
      commandLeases.clear();
      try { watcher.stop(); } catch { /* ignore */ }
      try { agentSocket?.stop(); } catch { /* ignore */ }
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.once('exit', shutdown);
  } catch (error) {
    console.error("Failed to start MCP server:", error);
    process.exit(1);
  }
}

main().catch(error => {
  console.error("Fatal error:", error);
  process.exit(1);
});
