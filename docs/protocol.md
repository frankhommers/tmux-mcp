# Agent ↔ dispatch service protocol

The MCP server (on your machine, inside tmux's world) opens a WebSocket to the
dispatch service service and keeps it open while it has a pending pane request. The
service never dials the MCP server, so nothing on your machine listens.

This document is the contract. It is mirrored in the `tmux-dispatch`
repository; there is deliberately no shared package. Both sides declare their
own types and agree at runtime through `PROTOCOL_VERSION`.

## Version

`PROTOCOL_VERSION` is a string `"<major>.<minor>"`, currently **`1.11`**.

- Equal majors connect. A higher minor on either side is fine: unknown
  message types and unknown fields are ignored.
- Different majors refuse. The side that notices logs both versions and says
  which one is behind; the MCP server then falls back to its requests
  directory, so a version mismatch degrades rather than breaks.

Any change to the shape of an existing message is a major bump. Adding a new
message type, or an optional field, is a minor bump.

## Transport

- `wss://<host>/agent` (or `ws://` on loopback).
- The device token goes in the handshake as `Authorization: Bearer <token>`.
- One text frame per message, JSON, with a `type` field.
- The MCP server opens the socket when it has something to say — a request to
  offer, a grant to report, a target to check — and closes it again once that
  is settled and nothing is pending. Idle means no connection.
- On an unclean close while a request is open, the server reconnects with
  backoff (1s, 2s, 4s … capped at 30s) and re-sends its open requests.

## Messages: server → dispatch

### `hello`

First message on every connection. Dispatch answers `welcome` or `refuse`.

```json
{
  "type": "hello",
  "protocolVersion": "1.11",
  "agent": {
    "instanceId": "0f0d8f6c-6a1f-4a3e-9a02-2b0e2f9a1d77",
    "tmuxServer": "/private/tmp/tmux-501/default:16186:1788462695",
    "mcpClient": "opencode",
    "sessionId": "4a39f122-e5a7-427d-b110-17b28817a9f2",
    "pid": 4711,
    "host": "frank-mbp",
    "cwd": "/Users/frank/Repos/app",
    "tmuxSession": "app",
    "scope": "window",
    "client": "tmux-mcp/0.2.3"
  }
}
```

`instanceId` is stable for the lifetime of one MCP server process. It is how
dispatch tells a reconnect from a new machine. Grants live in that process's
memory, so a new id means the old grants died with the process that held them.

`tmuxServer` is `socket_path:pid:start_time` of the tmux server this agent is
talking to, read afresh on every connection. Pane ids are only unique within
one server instance — a restarted server hands the same numbers out again — so
anything that remembers an id across time has to remember which server it
meant.

`mcpClient` is the name the MCP client gave in its `initialize` handshake,
passed on verbatim. A pid tells a human nothing; the client that runs the
agent, and the pane it runs in (`tmuxSession`), do.

`sessionId` (1.7, optional) names the agent session this server serves, as the
user configured it with `--session-id` or `--session-id-env`. It is opaque to
both sides and tmux-mcp knows no harness: the user decides which value it is.
Several agents can run from one directory, and without it they look the same.
Unlike `instanceId` it may outlive the process, since an agent that restarts
its MCP servers keeps its session, so dispatch may bind rules to it. Absent
means the session is unknown: dispatch tells agents apart by `instanceId` and
binds rules to `cwd`, as before.

Whatever binds a rule, dispatch prefers a matching target nobody else holds
yet. When no unheld candidate matches, a reusable rule or `@dispatch` tag may
share a target already held by another live agent (1.11): dispatch attaches
`sharedWith` on `answer` to warn about the double assignment, and coordinates
exclusive command execution via `acquire`/`release` so concurrent agents see
`busy`. An idle agent hangs up but still holds its panes, so an agent counts
as live while connected or heard from in the last 90 seconds (a running MCP
server dials in at least every 30). Servers with the same `sessionId` are one
agent, restarted, and do not count as another holder.

### `request`

A pane request that needs a human.

```json
{
  "type": "request",
  "id": "r-8f3k2a1c",
  "reason": "run the test suite",
  "kind": "pane",
  "createdAt": 1788390336742,
  "expiresAt": 1788392136742,
  "candidates": [
    { "id": "%3", "label": "%3  app:code.1  zsh  \"~/Repos/app\"" },
    { "id": "%7", "label": "%7  app:ops.0  ssh  \"deploy\"", "tag": "app" }
  ],
  "suggested": "%56"
}
```

`candidates` is a snapshot. It is advisory: the human may answer with any
pane that exists when they answer, and the MCP server validates it then.

`tag` (1.9, optional) is the candidate's `@dispatch` tmux option; see
[Pane tags](#pane-tags-19). Absent when unset.

`shell` and `shellGuess` (1.10, optional) say which system a candidate runs;
see [Shells](#shells-110). `shell` is what a human set; `shellGuess` is what
passive hints suggest and is only fit for prefilling a choice. At most one is
present.

`suggested` is an optional target the agent already has in mind, for instance
because a human named it in the task. It is a hint shown next to the request:
it grants nothing by itself, and the human remains free to answer with
something else. A standing rule, however, may only answer such a request with
the suggested target: a rule matching some other candidate leaves the request
to the human, so an agent that asked for `%9` is never handed `%6` without
anyone looking (dispatch 1.8; older dispatch ignored the suggestion).

### `candidates`

The answer to `refresh`: the same list, recomputed now.

```json
{ "type": "candidates", "id": "r-8f3k2a1c", "candidates": [ … ] }
```

### `withdraw`

The request is no longer answerable.

```json
{ "type": "withdraw", "id": "r-8f3k2a1c", "why": "expired" }
```

`why` is `expired`, `answered_elsewhere` (the CLI got there first), or
`shutdown`.

### `result`

What became of an answer dispatch sent. Sent for every `answer`, so dispatch can
show that an assignment landed — or why it did not.

```json
{ "type": "result", "id": "r-8f3k2a1c", "ok": true, "target": "%3" }
{ "type": "result", "id": "r-8f3k2a1c", "ok": false, "error": "%99 does not exist" }
```

A rejected answer leaves the request open.

### `grants`

Everything this server currently holds, sent after every handshake and again
whenever a grant is added or taken away. It is a full list, not a delta: the
last one received is the truth, so a restarted dispatch relearns the state
from the next report. `reason` is why the pane was asked for; it outlives the
request, which is gone once answered. `tag` (1.9, optional) is the `@dispatch`
tag the target carried when it was handed over. `shell` (1.10, optional) is
the shell named for it when it was handed over, or the `@mcp_shell` it already
had.

```json
{
  "type": "grants",
  "grants": [
    {
      "target": "%3",
      "kind": "pane",
      "label": "%3  main:code.1  zsh",
      "since": 1737000000000,
      "reason": "run the test suite",
      "tag": "app"
    }
  ]
}
```

### `check`

Asked immediately before the server acts on a target it holds. Dispatch
answers `verdict`. If no answer arrives promptly the server proceeds on its
own grant, so a slow or absent dispatch cannot block work.

```json
{ "type": "check", "id": "c-2f1a", "target": "%3" }
```

### `acquire` (1.11)

Asked immediately before the server performs an exclusive/mutating action on a
pane (executing a command, uploading/downloading a file, renaming or killing a
pane, etc.). It combines the revocation check of `check` with an advisory busy
lock across agents sharing the same pane on the same tmux server.

```json
{
  "type": "acquire",
  "id": "a-7f2c",
  "target": "%3",
  "leaseId": "l-9a3b",
  "operation": "execute-command-wait-for-exit",
  "grantTarget": "@2"
}
```

`grantTarget` (optional) names the enclosing window grant when the pane was
authorized through a window grant rather than a direct pane grant, so dispatch
can check revocations on both.

While an agent holds an active lease, it keeps its WebSocket open. If the
socket closes (for example because the agent crashed or was stopped), dispatch
releases every lease held by that connection immediately. If the same agent (or
another server of the same `sessionId`) acquires a target it already holds,
dispatch allows it (e.g. so an agent can send `C-c` to interrupt its own
command).

### `release` (1.11)

Releases an earlier `acquire` lease once the operation finishes (or for async
tracked commands, once the command exits).

```json
{ "type": "release", "target": "%3", "leaseId": "l-9a3b" }
```

### `tmux-gone` (1.8)

The tmux server the agent's grants were made on is gone: its pid no longer
runs, or a new server answers on the same socket. Sent once, when the MCP
server notices.

```json
{ "type": "tmux-gone", "tmuxServer": "/private/tmp/tmux-501/default:6002:1793028578" }
```

A pane id only means something inside one server instance, so every
assignment on it is void. Dispatch drops every grant, revocation and pin rule
bound to that fingerprint on the reporter's machine — held by any agent,
connected or not — rather than waiting for a newer server to connect. Other
machines are untouched, even on the same socket path.

Machines are compared by the first label of the reported host name, because
macOS renames itself per network (`Franks-MBP16.local`,
`Franks-MBP16.lan`); the restart cleanup and inventory validation compare the
same way.

## Pane tags (1.9)

A human marks a pane for an agent in tmux itself, from inside that pane:

```sh
tmux set -p @dispatch infrastructure   # this pane goes to agents in infrastructure
tmux set -w @dispatch infrastructure   # every pane in this window
tmux set -pu @dispatch                 # take the tag off again
```

The MCP server reads the option when it builds candidates and reports it as
`tag`. A pane without its own tag inherits its window's; a window candidate
carries only the window's own tag. The MCP server attaches no meaning to the
value: dispatch decides.

Dispatch hands a tagged candidate to an agent without asking when one word of
the tag (words are separated by spaces or commas) names that agent:

- `*` names every agent;
- a word containing `/` is a glob over the agent's working directory;
- any other word names the agent's `sessionId`, or one folder of its working
  directory, so `infrastructure` covers `~/Repos/infrastructure` and any
  worktree below a folder of that name.

The tag lives exactly as long as the pane it is on, which is the lifetime of
the ids it would otherwise have to remember. Setting one needs access to the
tmux server, which already means being able to type into the pane, so a tag
grants nothing its author could not already do. Unheld matching candidates are
preferred first; when only a held candidate matches, dispatch shares it with a
`sharedWith` double-assignment warning (1.11). An agent that suggested a target
still only gets that one. Standing rules are tried first.

## Shells (1.10)

The MCP server wraps commands differently for POSIX shells and Windows, and
cannot always tell which a pane runs: over SSH tmux only sees `ssh`. The human
who hands a pane over usually knows, so an answer may say:

```json
{ "type": "answer", "id": "r-8f3k2a1c", "target": "%3", "shell": "windows" }
```

`shell` is one of `detect`, `windows`, `macos`, `linux`, `pwsh` (`ask` is
accepted but means nothing more than leaving it out). The server stores it as
the target's `@mcp_shell` tmux option, so it holds for every later command;
`detect` clears an earlier one. An unknown value rejects the answer with a
`result` error and leaves the request open. A 1.9 server ignores the field and
detects the shell itself.

Candidates carry `shell` when the option is already set, else `shellGuess`
when the server can tell without touching the pane: a Windows shell in the
title (ConPTY puts the executable path there), or a local shell, which runs
on the server's own machine (`macos` or `linux`). Building candidates never
types anything into a pane.

## Messages: dispatch → server

### `welcome`

```json
{ "type": "welcome", "protocolVersion": "1.11", "account": "frankhommers" }
```

### `refuse`

```json
{ "type": "refuse", "reason": "protocol_version", "protocolVersion": "2.0" }
```

`reason` is `protocol_version` or `unauthorized`. The server does not retry a
refused connection for the life of the request; it falls back to the file
path.

### `answer`

```json
{ "type": "answer", "id": "r-8f3k2a1c", "target": "%3" }
{ "type": "answer", "id": "r-8f3k2a1c", "target": "%3", "shell": "windows" }
{ "type": "answer", "id": "r-8f3k2a1c", "target": "%3", "sharedWith": ["/Users/frank/Repos/other"] }
{ "type": "answer", "id": "r-8f3k2a1c", "deny": true, "reason": "not now" }
```

`shell` (1.10, optional): see [Shells](#shells-110).

`sharedWith` (1.11, optional): other live agents on the same tmux server that
already hold this target, so the MCP server can warn the agent about the double
assignment.

### `refresh`

```json
{ "type": "refresh", "id": "r-8f3k2a1c" }
```

### `revoke`

Take a target back. The server drops the grant and reports what is left.

```json
{ "type": "revoke", "target": "%3" }
```

### `verdict`

The answer to a `check`. `allowed: false` makes the server refuse the action
and drop the grant.

```json
{ "type": "verdict", "id": "c-2f1a", "allowed": true }
```

Dispatch remembers a revocation until the server confirms it is gone, so a
revoke lands even when nothing was connected at the time.

### `acquired` (1.11)

The answer to an `acquire`.

```json
{ "type": "acquired", "id": "a-7f2c", "status": "granted" }
{ "type": "acquired", "id": "a-7f2c", "status": "revoked" }
{
  "type": "acquired",
  "id": "a-7f2c",
  "status": "busy",
  "busyBy": {
    "host": "frank-mbp",
    "cwd": "/Users/frank/Repos/app",
    "mcpClient": "opencode",
    "sessionId": "4a39f122-e5a7-427d-b110-17b28817a9f2",
    "operation": "execute-command-wait-for-exit",
    "since": 1737000000000
  }
}
```

- `granted`: not revoked and no other agent holds a lease on this target; the
  lease is now active.
- `revoked`: the human took this target back; the server drops the grant, just
  like `verdict` with `allowed: false`.
- `busy`: another live agent currently holds an active lease on this target.
  The server does **not** drop its grant; it fails the tool call with a busy
  error so the agent can wait and retry.

When talking to a dispatch peer speaking `< 1.11`, the MCP server falls back to
`check` / `verdict`.

## Inventory cleanup (1.6)

The MCP server sends `{ "type": "inventory-changed" }` after structural tmux
changes, on connection, and every 30 seconds as a retry for missed changes.
Dispatch responds only when it has concrete ids to check on that host and
exact tmux server instance:

```json
{ "type": "validate", "id": "v-123", "tmuxServer": "/tmp/tmux/default:100:200", "targets": ["%3", "@4"] }
```

The MCP server reads the complete live pane and window inventory, independently
of the agent's grants and static scope. It checks the tmux server fingerprint
both before and after the lookup. A failed lookup or a changed fingerprint is
unknown, not an empty inventory, and produces no validation result.

```json
{ "type": "validation", "id": "v-123", "tmuxServer": "/tmp/tmux/default:100:200", "missing": ["%3"] }
```

Dispatch accepts a reply only from the current connection that was asked,
within 10 seconds, for the same server fingerprint and only for requested ids.
Confirmed missing ids remove their pin rules, saved grants and revocations
within the same account, host and server. Pattern rules, unbound rules and
other machines are preserved. Silence, disconnects and old clients never
justify deletion. No active MCP server means cleanup waits for one to connect;
an unreachable tmux server is handled by the existing restart cleanup when a
new server instance is observed. Both sides must support 1.6 for inventory
validation; older 1.x peers continue working and ignore the new messages.

## What dispatch cannot do

Everything tmux-shaped stays on the MCP server. Dispatch can only name a target;
the server checks that it exists right now, sits inside `--scope`, and is not
the server's own pane. A compromised or buggy service can offer a bad answer
and get a `result` with `ok: false`; it cannot widen what an agent may touch.
The same holds in reverse for `revoke` and `verdict`: they can only take
access away, never grant it.
