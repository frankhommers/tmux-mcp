# Changelog

## Unreleased

### Ctrl-C no longer leaves a pane busy

- A tracked command interrupted with Ctrl-C now still prints its end marker
  (exit code 130). Before, Ctrl-C took down the whole `sh -c` wrapper, so the
  command stayed `pending` forever and its busy lease kept the pane marked
  busy in dispatch until the MCP server exited.

### Shared panes with busy coordination and double-assignment warnings

- Multiple agents connected through `tmux-dispatch` can now share the same tmux
  pane safely. Before an exclusive/mutating pane operation (`execute-command-*`,
  `file-upload`, `file-download`, `capture-last-*`, `rename-pane`, `kill-pane`),
  the server acquires a busy lease via protocol 1.11 (`acquire` / `release`).
  While one agent is busy on the pane (including while an async tracked command
  is still running), other agents receive a `busy` error without losing their
  grant, while read-only inspection (`capture-pane`, `wait-for-pane-content*`)
  keeps working. Disconnecting or crashing releases the lease immediately.
- Double assignments now surface warnings in `request-pane` (via `answer.sharedWith`),
  in server warning logs, in `tmux-mcp requests` / `tmux-mcp grant`, and in the
  `tmux-dispatch` web UI (both when approving requests, in auto-assign warning
  toasts, and in the Agents overview). Reusable standing rules (such as "Keep
  after restart") and `@dispatch` tags prefer unheld matching panes first, and
  otherwise auto-assign a shared pane with a warning instead of blocking.

### No request for a pane you already hold

- `request-pane` whose `suggest` names a pane or window the agent already
  holds (still on this tmux server, not taken back in dispatch) answers
  `Status: granted` at once. No request reaches dispatch, the hook or the
  requests directory, so nobody has to assign it again.

### Assigned panes survive a server restart

- With a session id configured, a human-assigned server keeps what its
  session holds in a global tmux option (`@mcp_grants_<hash>`), and a new
  server for the same session takes it back at startup. Pressing stop in T3
  Code, which restarts the MCP server, no longer makes the agent ask for its
  pane again. Works without dispatch; only targets that still exist return;
  nothing is written to disk, and a new tmux server starts empty. Without a
  session id nothing changes.

### Windows panes

- Tracked commands, `file-upload` and `file-download` now work in panes that
  run cmd or PowerShell, typically an SSH session into Windows. There the
  command is PowerShell, run through `powershell -NoProfile -EncodedCommand`,
  which needs no quoting whether cmd, PowerShell or Git Bash reads the line.
- Which wrapper a pane gets comes from the tool's new `shell` argument, the
  pane's (or window's) `@mcp_shell` option, or the new
  `--shell=detect|ask|windows|macos|linux|pwsh` (`TMUX_MCP_SHELL`). Detection,
  the default, checks for a local shell, a Windows title, a Windows prompt and
  finally types a one-line probe that sh, cmd and PowerShell answer
  differently. When nothing settles it, the call fails and asks the agent to
  ask you.
- The agent learns the shell before its first command: `list-panes` has a
  `shell` per pane, and `request-pane` and every command result carry a
  `Shell:` line saying what to write. Found without typing into the pane.
- A command whose start marker does not appear within 10 seconds is reported
  as not started, with the pane's last lines, instead of hanging until its
  timeout.
- `tmux-mcp grant … --shell=windows`, and protocol 1.10's optional `shell` on
  `answer`, name the shell while handing a pane over. Candidates carry the
  `shell` already set, or a `shellGuess` from passive hints.
- The README listed a `--shell-type` flag that did not exist; it is gone.

## 0.6.0 — 2026-11-06

### Tag a pane for an agent

- A pane's `@dispatch` tmux option (`tmux set -p @dispatch <project>`) now goes
  to dispatch with each candidate, and with the grant it becomes. A pane
  inherits its window's tag; a window candidate carries only its own.
- Protocol 1.9 adds the optional `tag` to candidates and grants. Dispatch 1.9
  hands a tagged pane to a matching agent without asking; 1.8 peers ignore it.

## 0.5.0 — 2026-11-05

### A tmux server that is gone takes its assignments along

- The server now notices on its own, within 30 seconds or at the next tmux
  change, when the tmux server its grants were made on is gone: another server
  answers on the socket, or nothing answers and its pid no longer runs. Every
  grant made there is dropped at once rather than at the next action.
- Protocol 1.8 tells dispatch with `tmux-gone`, so it clears every assignment
  and pin rule on that server on this machine, also those of agents that are
  no longer running. 1.7 peers ignore it.
- A pane named with `suggest` is the only one a standing rule may hand over;
  a rule matching another candidate leaves the request to the human.

## 0.4.0 — 2026-11-03

### Several agents in one directory

- `--session-id=<value>` / `TMUX_MCP_SESSION_ID` and
  `--session-id-env=<VAR,...>` / `TMUX_MCP_SESSION_ID_ENV` name the agent
  session this server serves; you choose the value or the environment variable
  it comes from.
- Naming `T3CODE_THREAD_ID` in `--session-id-env` opts into a T3 Code
  fallback: an ACP agent lacks that variable until pingdotgg/t3code#30361
  ships, so when it is absent the server asks T3's own per-thread MCP endpoint
  which thread it serves. The token never leaves the machine, and nothing is
  resolved without this configuration.
- Protocol 1.7 sends it to dispatch as the optional `sessionId` in `hello`, so
  agents started from the same directory no longer look the same, and a kept
  pane can be bound to a session rather than a directory. 1.6 peers ignore it.

## 0.3.0 — 2026-09-26

This fork is published through GitHub. Install a fixed release with:

```sh
npx --prefer-online -y github:frankhommers/tmux-mcp#v0.3.0
```

### Optional human-assigned access

- Normal standalone use remains the default. No dispatcher, pairing, or human
  assignment is required unless you enable `--human-assigned` (or its environment
  variable).
- In human-assigned mode, agents request access and humans choose a live pane or
  window. Grants are checked against the configured scope.
- Assign panes through the local CLI, an assign hook, or the optional
  [tmux-dispatch web inbox](https://github.com/frankhommers/tmux-dispatch).
  The CLI and hooks work without a dispatcher.
- The web inbox supports device pairing, revocation, and saved assignment rules.
  tmux-mcp connects outbound; dispatch does not need access to the tmux socket.
- Protocol 1.6 validates saved pane and window IDs against live tmux inventory.
  Confirmed missing targets lose their grants and pin rules. An unavailable
  server is not treated as an empty inventory. Recreating a same-name session
  requires new assignments for its new panes.

See the [README](README.md#optional-human-assigned-access) for configuration and
the [protocol specification](docs/protocol.md) for interoperability details.

Based on [nickgnd/tmux-mcp](https://github.com/nickgnd/tmux-mcp) by Nicolò Gnudi,
with the upstream MIT license retained.
