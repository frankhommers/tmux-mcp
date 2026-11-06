# Changelog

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
