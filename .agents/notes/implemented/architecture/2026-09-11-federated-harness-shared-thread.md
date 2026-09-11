# Agent Note: Writing to a Codex thread another client owns

Status: implemented

English | [中文](2026-09-11-federated-harness-shared-thread.zh.md)

## Problem

Codex serializes one thread's writer: the app-server refuses `thread/resume` with "already has an active writer" whenever another Codex process — in practice the desktop app with that conversation open — has the thread loaded. The managed provider could therefore not continue a conversation the user was also viewing, and its only remedies were closing that client or moving DSH to an isolated `CODEX_HOME`, which splits the user's threads in two.

## Decision

The Codex provider falls back to the client that owns the thread. Codex clients on one machine share a local IPC router at `$CODEX_HOME/ipc/ipc.sock`, and the router forwards a follower's control request to whoever owns the thread, so exactly one client ever executes a turn. On an active-writer refusal the provider connects that router, handshakes as `dsh-federated-harness`, and sends `thread-follower-start-turn` with method version 2, carrying both the legacy `turnStartParams` envelope and the newer `turnStart` request/context envelope that the two owner implementations read. Steering goes to `thread-follower-steer-turn`; an interrupt goes to `thread-follower-interrupt-turn`, so a stop reaches the owner rather than only DSH.

Content comes back through the app-server's read-only history. `thread/turns/list` with `itemsView: "full"` keeps answering while another client owns the writer, so the provider polls it, walks each turn's items in order, and projects every item it has not emitted yet through the same item mappers the managed path uses: a running tool reports its start, the settled item reports its result, and `userMessage` items are skipped because the DSH loop already owns the user's input. The turn is over when its status leaves `inProgress`.

## Consequences

One writer still owns the thread, so the two clients never run it concurrently; DSH follows instead of contending. Three properties differ from the managed path and are documented as limits: content arrives at item granularity rather than as token deltas, approvals and native dialogs for those turns stay in the owning client because the desktop build exposes no follower approval bridge, and a thread whose owner refuses the request falls back to the actionable conflict message. `codex.attachedOwner: false` disables the fallback entirely, and an isolated `codex.home` never reaches this path because that home has no desktop router.

## Verification

The plugin typecheck and 65-case Vitest suite pass, including the router's framing, handshake, request envelopes, `no-client-found` retry, refusal surfacing, and the follower's projection, de-duplication, abort, and failure handling. A read-only probe against the running Codex desktop router confirmed the handshake returns a real client id, and that owner discovery for a thread no client holds answers nothing instead of failing the connection. The full follower turn is not exercised against a live desktop-owned thread: that requires the user's Codex app to hold a conversation DSH is asked to continue, so the write path is covered by the router double and the read-only history tests.
