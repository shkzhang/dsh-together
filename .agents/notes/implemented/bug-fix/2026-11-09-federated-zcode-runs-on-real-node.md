---
kind: bug-fix
date: 2026-11-09
status: implemented
---

# ZCode runs on a real Node interpreter, not the Electron host

## Problem

A ZCode turn put a row of identical application windows on screen, and killing
one ended the turn with `federated-harness: ZCode app server exited with code
143`. The windows appeared as soon as the message was sent, before any tool ran.
Code 143 is SIGTERM, so the window that was force-quit was a process of this
plugin's own ZCode chain — not a separate product instance.

## Cause

The provider started the agent core as `[process.execPath, zcode.cjs,
app-server, --stdio]`. Inside DSH Desktop that executable is the Electron app
binary, so the core ran in Electron's Node mode: `process.versions.electron` was
set and `process.execPath` was the app binary itself.

Every child the core starts is derived from its *own* `process.execPath`, and it
sets `ELECTRON_RUN_AS_NODE` on the children it knows about — its official-plugin
MCP servers, its workflow sandbox. The children it does not cover launch the app
instead of a script, which is a window per child. The core also believes it is
the desktop app because `process.versions.electron` answers so.

Verified: under the Electron host the core sees `versions.electron = 44.7.0` and
`execPath = …/MacOS/DeepSeek Harness`; under a real Node it sees no Electron at
all. A script handed to the Electron binary *without* the Node-mode marker does
not run at all — it becomes an application launch.

## Decision

`resolveZcodeInterpreter()` picks the interpreter once, and the app-server spawn
uses it instead of `process.execPath`:

- plain Node host: `process.execPath`, unchanged.
- Electron host: the desktop build's own bundled Node
  (`<resources>/runtime/primary-runtime/dependencies/node/bin/node`), then the
  host-published `DSH_DESKTOP_NODE_EXECUTABLE`, then the first real `node` on
  `PATH`, skipping the executable that is this process.

Nothing on the child chain then carries an Electron identity, so no descendant
can turn into a window and the core cannot mistake itself for the app it was
extracted from. This is deliberately stronger than spelling `ELECTRON_RUN_AS_NODE`
into every child: that marker has to be repeated at each spawn the core owns, and
a single missed one is a window.

## Consequence

The window row is gone at its source rather than suppressed. Killing a ZCode
process can no longer be confused with killing the host app, and the core's
notion of its own executable matches the product the user actually runs.

A host that publishes neither a bundled Node nor a `node` on `PATH` keeps the
previous behaviour rather than failing: the turn still runs, and the window row
returns. That fallback is intentional — a missing interpreter must not be
reported as a provider outage.
