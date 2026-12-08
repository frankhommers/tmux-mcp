/**
 * Which shell dialect a pane speaks, so commands can be wrapped for it.
 *
 * tmux runs locally, but the pane may be an SSH session into a Windows box
 * whose shell is cmd or PowerShell. The process tmux sees is then just `ssh`,
 * so the dialect has to come from a human, from passive hints (the title
 * ConPTY sets, the prompt on screen) or, last, from a one-line probe that
 * POSIX shells, cmd and PowerShell each answer differently.
 *
 * Only the wrapper differs per dialect: macOS and Linux both take the POSIX
 * `sh -c` wrapper, Windows takes `powershell -EncodedCommand`, which runs the
 * same from cmd, PowerShell and Git Bash.
 */

import { randomBytes } from 'node:crypto';
import { executeTmux, capturePaneContent } from './tmux.js';

export type ShellDialect = 'posix' | 'windows' | 'pwsh';

/** What a human configures: a fixed shell, or how to find out. */
export type ShellMode = 'ask' | 'detect' | 'windows' | 'macos' | 'linux' | 'pwsh';

export const SHELL_MODES: readonly ShellMode[] = ['ask', 'detect', 'windows', 'macos', 'linux', 'pwsh'];

/** The tmux user option a human sets on a pane or window: `tmux set -p @mcp_shell windows`. */
export const SHELL_OPTION = '@mcp_shell';

const ALIASES: Record<string, ShellMode> = {
  ask: 'ask',
  detect: 'detect',
  auto: 'detect',
  windows: 'windows',
  win: 'windows',
  cmd: 'windows',
  powershell: 'windows',
  macos: 'macos',
  mac: 'macos',
  darwin: 'macos',
  osx: 'macos',
  linux: 'linux',
  posix: 'linux',
  unix: 'linux',
  sh: 'linux',
  bash: 'linux',
  zsh: 'linux',
  fish: 'linux',
  pwsh: 'pwsh',
};

/** Parse a mode as a human would type it. null when unrecognised. */
export function parseShellMode(value: string | undefined | null): ShellMode | null {
  if (value === undefined || value === null) return null;
  return ALIASES[value.trim().toLowerCase()] ?? null;
}

/** The dialect a fixed mode stands for; null for ask/detect. */
export function dialectForMode(mode: ShellMode): ShellDialect | null {
  switch (mode) {
    case 'windows': return 'windows';
    case 'macos':
    case 'linux': return 'posix';
    case 'pwsh': return 'pwsh';
    default: return null;
  }
}

export function describeDialect(dialect: ShellDialect): string {
  switch (dialect) {
    case 'posix': return 'POSIX (`sh -c`, for macOS/Linux)';
    case 'windows': return 'Windows (`powershell -EncodedCommand`; the command itself is PowerShell)';
    case 'pwsh': return 'PowerShell 7 (`pwsh -EncodedCommand`; the command itself is PowerShell)';
  }
}

// ── Passive hints ─────────────────────────────────────────────────────

/**
 * ConPTY (behind Windows OpenSSH) sets the terminal title to the shell's
 * executable path, e.g. `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
 * and tmux keeps it as pane_title.
 */
export function classifyTitle(title: string): ShellDialect | null {
  if (/\b(powershell|pwsh|cmd)\.exe\b/i.test(title)) return 'windows';
  if (/^(administrator:\s*)?(windows powershell|command prompt)\b/i.test(title.trim())) return 'windows';
  return null;
}

/**
 * The default prompts: `PS C:\Users\x>` (PowerShell on Windows), `C:\Users\x>`
 * (cmd) and `PS /home/x>` (pwsh elsewhere). Custom prompts fall through.
 */
export function classifyPrompt(screen: string): ShellDialect | null {
  const lines = screen.split('\n').map(line => line.replace(/\r$/, '').trimEnd()).filter(line => line.length > 0);
  const last = lines[lines.length - 1];
  if (!last) return null;
  if (/^PS [A-Za-z]:\\.*>$/.test(last)) return 'windows';
  if (/^[A-Za-z]:\\[^<>|"]*>$/.test(last)) return 'windows';
  if (/^PS (\/|~).*>$/.test(last)) return 'pwsh';
  return null;
}

/** Local shells: when one of these is the pane's foreground process, the pane is POSIX. */
const LOCAL_POSIX_SHELLS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'tcsh', 'csh', 'yash', 'busybox',
]);

export function isLocalPosixShell(currentCommand: string): boolean {
  return LOCAL_POSIX_SHELLS.has(currentCommand.trim().replace(/^-/, ''));
}

// ── Active probe ──────────────────────────────────────────────────────

/**
 * One line each shell reads differently. `%OS%` only expands in cmd,
 * `$PSVersionTable` only in PowerShell (in sh it is an unset variable):
 *
 *   sh/bash/zsh/fish  TMUXMCP<n>_%OS%_
 *   cmd               TMUXMCP<n>_Windows_NT_$PSVersionTable
 *   PowerShell        TMUXMCP<n>_%OS%_System.Collections.Hashtable  (5.1)
 *
 * Harmless when misread, and the echoed command line never matches an
 * answer: there the nonce is preceded by the prompt and `echo `.
 */
export function probeLine(nonce: string): string {
  return ` echo TMUXMCP${nonce}_%OS%_$PSVersionTable`;
}

export function parseProbe(content: string, nonce: string): ShellDialect | null {
  const prefix = `TMUXMCP${nonce}_`;
  for (const raw of content.split('\n')) {
    const line = raw.replace(/\r$/, '').trimEnd();
    if (!line.startsWith(prefix)) continue;
    const rest = line.slice(prefix.length);
    if (rest === '%OS%_') return 'posix';
    if (rest.startsWith('Windows_NT_')) return 'windows';
    // PowerShell. On Windows by far most often; pwsh elsewhere shows a
    // `PS /…>` prompt, which classifyPrompt already caught.
    if (rest.startsWith('%OS%_') && rest.length > '%OS%_'.length) return 'windows';
  }
  return null;
}

// ── Resolution ────────────────────────────────────────────────────────

export type ShellSource =
  | 'tool argument'
  | `pane option ${typeof SHELL_OPTION}`
  | 'server --shell'
  | 'pane title'
  | 'prompt'
  | 'local shell'
  | 'probe';

export interface ResolvedShell {
  dialect: ShellDialect;
  source: ShellSource;
}

export class ShellUnknownError extends Error {
  constructor(public readonly paneId: string, detail: string) {
    super(
      `The shell in pane ${paneId} is unknown (${detail}). ` +
      `Ask the user which system the pane runs, then call again with shell set to ` +
      `windows, macos, linux or pwsh. The user can also fix it for this pane with: ` +
      `tmux set -p -t ${paneId} ${SHELL_OPTION} windows`
    );
    this.name = 'ShellUnknownError';
  }
}

let serverMode: ShellMode = 'detect';

export function initShellMode(value: string | undefined): void {
  if (value === undefined || value === '') { serverMode = 'detect'; return; }
  const mode = parseShellMode(value);
  if (!mode) {
    throw new Error(`Invalid --shell: '${value}'. Must be one of: ${SHELL_MODES.join(', ')}.`);
  }
  serverMode = mode;
}

export function getShellMode(): ShellMode {
  return serverMode;
}

interface CachedDetection {
  fingerprint: string;
  resolved: ResolvedShell;
}

/** Detections, valid while the pane's process stays the same. */
const detected = new Map<string, CachedDetection>();

export function forgetDetectedShell(paneId?: string): void {
  if (paneId === undefined) detected.clear();
  else detected.delete(paneId);
}

interface PaneFacts {
  option: string;
  currentCommand: string;
  pid: string;
  title: string;
}

const FACTS_SEP = '|~|';

async function paneFacts(paneId: string): Promise<PaneFacts> {
  // `#{@mcp_shell}` resolves pane, then window, session and global options.
  const format = [`#{${SHELL_OPTION}}`, '#{pane_current_command}', '#{pane_pid}', '#{pane_title}'].join(FACTS_SEP);
  const out = await executeTmux(['display-message', '-p', '-t', paneId, format]);
  const fields = out.split(FACTS_SEP);
  return {
    option: (fields[0] ?? '').trim(),
    currentCommand: (fields[1] ?? '').trim(),
    pid: (fields[2] ?? '').trim(),
    title: fields.slice(3).join(FACTS_SEP),
  };
}

export interface ResolveOptions {
  /** Set by the probe step; tests replace it to avoid typing into panes. */
  probe?: (paneId: string) => Promise<ShellDialect | null>;
}

/**
 * Work out which wrapper a pane needs. Order, most specific first:
 * the tool argument, the pane/window option, a fixed server --shell, and
 * then (in detect mode) title, prompt, local shell and the probe.
 * Throws ShellUnknownError when nothing settles it.
 */
export async function resolvePaneShell(
  paneId: string,
  requested?: string,
  options: ResolveOptions = {},
): Promise<ResolvedShell> {
  if (requested !== undefined && requested !== '') {
    const mode = parseShellMode(requested);
    if (!mode) throw new Error(`Invalid shell '${requested}'. Use one of: ${SHELL_MODES.join(', ')}.`);
    const dialect = dialectForMode(mode);
    if (dialect) return { dialect, source: 'tool argument' };
    // 'detect' or 'ask' as an argument: fall through to the configured order.
  }

  const facts = await paneFacts(paneId);

  if (facts.option) {
    const mode = parseShellMode(facts.option);
    const dialect = mode ? dialectForMode(mode) : null;
    if (dialect) return { dialect, source: `pane option ${SHELL_OPTION}` };
    if (mode === 'ask') throw new ShellUnknownError(paneId, `${SHELL_OPTION} is 'ask'`);
    if (!mode) throw new Error(`Pane ${paneId} has ${SHELL_OPTION}='${facts.option}', which is not one of: ${SHELL_MODES.join(', ')}.`);
  }

  const fixed = dialectForMode(serverMode);
  if (fixed) return { dialect: fixed, source: 'server --shell' };
  if (serverMode === 'ask') throw new ShellUnknownError(paneId, 'the server runs with --shell=ask and nobody named it');

  const fingerprint = `${facts.currentCommand}${FACTS_SEP}${facts.pid}`;
  const cached = detected.get(paneId);
  if (cached && cached.fingerprint === fingerprint) return cached.resolved;

  const resolved = await detect(paneId, facts, options);
  if (!resolved) {
    throw new ShellUnknownError(paneId, 'detection found no answer: not a local shell, no Windows title or prompt, and the probe got no reply');
  }
  detected.set(paneId, { fingerprint, resolved });
  return resolved;
}

async function detect(paneId: string, facts: PaneFacts, options: ResolveOptions): Promise<ResolvedShell | null> {
  if (isLocalPosixShell(facts.currentCommand)) return { dialect: 'posix', source: 'local shell' };

  const byTitle = classifyTitle(facts.title);
  if (byTitle) return { dialect: byTitle, source: 'pane title' };

  try {
    const byPrompt = classifyPrompt(await capturePaneContent(paneId, 50));
    if (byPrompt) return { dialect: byPrompt, source: 'prompt' };
  } catch { /* fall through to the probe */ }

  const byProbe = await (options.probe ?? probePane)(paneId);
  if (byProbe) return { dialect: byProbe, source: 'probe' };
  return null;
}

/**
 * The shell a pane runs, as far as is known without touching it: the same
 * order as resolvePaneShell, minus the probe. null when only the probe (or a
 * human) could tell. For telling the agent up front what to write.
 */
export async function peekPaneShell(paneId: string): Promise<ResolvedShell | null> {
  try {
    return await resolvePaneShell(paneId, undefined, { probe: async () => null });
  } catch {
    return null;
  }
}

/** The short name an agent sees for a dialect. */
export function shellName(dialect: ShellDialect): string {
  switch (dialect) {
    case 'posix': return 'posix';
    case 'windows': return 'windows';
    case 'pwsh': return 'pwsh';
  }
}

/**
 * One line telling the agent which shell its commands land in, and what
 * language to write them in.
 */
export function shellNote(resolved: ResolvedShell | null): string {
  if (!resolved) {
    return 'Shell: unknown until the first command (it may then type a one-line probe). Pass shell=windows|macos|linux|pwsh if you know it.';
  }
  const what = resolved.dialect === 'posix'
    ? 'POSIX (macOS/Linux): write sh commands'
    : resolved.dialect === 'windows'
      ? 'Windows: write commands in PowerShell, even if the pane shows cmd'
      : 'PowerShell 7 (pwsh): write commands in PowerShell';
  return `Shell: ${what} (from ${resolved.source}).`;
}

/** Type the probe line and wait briefly for one of its answers. */
export async function probePane(paneId: string, waitMs: number = 4000): Promise<ShellDialect | null> {
  const nonce = randomBytes(3).toString('hex');
  await executeTmux(['send-keys', '-t', paneId, '-l', probeLine(nonce)]);
  await executeTmux(['send-keys', '-t', paneId, 'Enter']);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200));
    const answer = parseProbe(await capturePaneContent(paneId, 200), nonce);
    if (answer) return answer;
  }
  return null;
}
