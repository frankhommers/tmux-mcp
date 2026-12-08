/**
 * What an agent session was handed, kept in tmux so it outlives the process.
 *
 * Harnesses restart their MCP servers mid-conversation: T3 Code, for one,
 * kills the agent's process group when the human presses stop and starts a
 * fresh one. The conversation still says "pane %16 is mine", but grants lived
 * in the old process's memory, so the agent would have to ask again.
 *
 * Only when the user configured a session id (--session-id / --session-id-env):
 * that names the conversation rather than the process. Without one nothing is
 * kept and nothing changes.
 *
 * Kept as a global user option on the tmux server the grants were made on, so
 * it lives exactly as long as that server: a reboot or a new tmux server
 * starts empty, and a pane id can never come to mean another pane. Writing it
 * needs access to the tmux server, which already allows typing into any pane,
 * so it grants nothing its author could not already do.
 *
 *   tmux show-options -g | grep mcp_grants
 */

import { createHash } from 'node:crypto';
import type { GrantRecord } from './grants.js';
import { executeTmux } from './tmux.js';

export interface StoredGrant extends GrantRecord {
  label?: string;
  reason?: string;
  tag?: string;
  shell?: string;
}

interface StoredValue {
  version: 1;
  sessionId: string;
  grants: StoredGrant[];
}

const OPTION_PREFIX = '@mcp_grants_';

/** Hashed: a session id is opaque and may hold anything, an option name may not. */
export function grantOptionName(sessionId: string): string {
  return OPTION_PREFIX + createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
}

/** The value written for a session: what it holds now. */
export function encodeGrants(sessionId: string, grants: StoredGrant[]): string {
  const value: StoredValue = { version: 1, sessionId, grants };
  return JSON.stringify(value);
}

function isStoredGrant(value: unknown): value is StoredGrant {
  if (typeof value !== 'object' || value === null) return false;
  const g = value as Record<string, unknown>;
  if (g.kind !== 'pane' && g.kind !== 'window') return false;
  if (typeof g.id !== 'string' || !/^[%@]\d+$/.test(g.id)) return false;
  if (typeof g.windowId !== 'string' || !/^@\d+$/.test(g.windowId)) return false;
  if (typeof g.sessionId !== 'string' || !/^\$\d+$/.test(g.sessionId)) return false;
  if (g.kind === 'pane' ? !g.id.startsWith('%') : g.id !== g.windowId) return false;
  for (const key of ['label', 'reason', 'tag', 'shell'] as const) {
    if (g[key] !== undefined && typeof g[key] !== 'string') return false;
  }
  return g.since === undefined || typeof g.since === 'number';
}

/** The grants in a stored value; empty when it is missing, damaged or another session's. */
export function decodeGrants(sessionId: string, raw: string): StoredGrant[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null) return [];
  const value = parsed as Partial<StoredValue>;
  if (value.version !== 1 || value.sessionId !== sessionId || !Array.isArray(value.grants)) return [];
  return value.grants.filter(isStoredGrant);
}

/** Write what the session holds now; holding nothing removes the option. */
export async function saveSessionGrants(sessionId: string, grants: StoredGrant[]): Promise<void> {
  const name = grantOptionName(sessionId);
  await executeTmux(grants.length === 0
    ? ['set-option', '-gu', name]
    : ['set-option', '-g', name, encodeGrants(sessionId, grants)]);
}

/** What an earlier server of this session left on the current tmux server. */
export async function loadSessionGrants(sessionId: string): Promise<StoredGrant[]> {
  let raw: string;
  try {
    raw = await executeTmux(['show-options', '-gqv', grantOptionName(sessionId)]);
  } catch {
    return [];
  }
  return raw ? decodeGrants(sessionId, raw) : [];
}

/**
 * Every session's stored grants on the current tmux server. Used to warn on
 * double assignments when a pane is already handed to another agent session.
 */
export async function listAllSessionGrants(): Promise<Array<{ sessionId: string; grants: StoredGrant[] }>> {
  let rawOptions: string;
  try {
    rawOptions = await executeTmux(['show-options', '-g']);
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const line of rawOptions.split('\n')) {
    const space = line.indexOf(' ');
    const name = space === -1 ? line.trim() : line.slice(0, space);
    if (/^@mcp_grants_[0-9a-f]{32}$/.test(name)) names.push(name);
  }
  const results: Array<{ sessionId: string; grants: StoredGrant[] }> = [];
  for (const name of names) {
    let raw: string;
    try {
      raw = await executeTmux(['show-options', '-gqv', name]);
    } catch {
      continue;
    }
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const value = parsed as Partial<StoredValue>;
    if (value.version !== 1 || typeof value.sessionId !== 'string' || !Array.isArray(value.grants)) continue;
    const grants = value.grants.filter(isStoredGrant);
    if (grants.length > 0) results.push({ sessionId: value.sessionId, grants });
  }
  return results;
}

/** The stored grants whose target still exists. */
export function restorableGrants(
  grants: StoredGrant[],
  livePaneIds: ReadonlySet<string>,
  liveWindowIds: ReadonlySet<string>,
): StoredGrant[] {
  return grants.filter(grant => grant.kind === 'pane'
    ? livePaneIds.has(grant.id) && liveWindowIds.has(grant.windowId)
    : liveWindowIds.has(grant.id));
}
