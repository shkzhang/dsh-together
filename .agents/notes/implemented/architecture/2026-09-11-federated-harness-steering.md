# Agent Note: Federated Harness mid-turn steering

Status: implemented

English | [中文](2026-09-11-federated-harness-steering.zh.md)

## Problem

One federated turn is one DSH step, so the agent loop's own steering boundary — the next `agent/pre-step` — arrives only after the product has already finished its native turn. A message the user sent while Codex or Claude Code was still working therefore waited for a whole new turn, and the running turn looked as if it had ignored the user.

## Decision

`HarnessTurnRequest` carries a steering registrar. A provider that can take input inside its active turn calls it with a sink once that native turn exists: Codex sends `turn/steer` with the active turn id as its precondition, and Claude Code pushes an SDK user message into a streaming prompt that stays open for the turn. While an external turn runs, the runtime watches `agent/inbox/inserted` for this Session's next-step input; a message a registered sink accepts leaves the inbox and the projector appends it as an ordinary user message, so the transcript shows it where it was sent and one turn stays one turn. A sink that refuses — the native turn settled first, or the turn kind takes no same-turn input — puts the message back at the head of the same inbox, so the next step runs it and nothing is lost.

The steering sink expires with its turn. Both products refuse input once the native turn is over, and the runtime restores that message instead of reporting a failure, so a steer that races the end of a turn costs one extra step rather than the input.

## Consequences

Steering adds no core event and no Session format change: the inbox and its splices remain the only authority for pending input, and DSH still owns turn boundaries. Steered text is model-visible through the product's own native session and is appended to the DSH transcript as a normal `user/message`, so both histories describe the same conversation. A product that never registers a sink keeps the earlier behavior, where mid-turn input is simply the next turn.

## Verification

The plugin typecheck and 126-case Vitest suite pass, including a runtime test where a live sink takes the message out of the inbox and a refused sink returns it, a Codex protocol test that asserts the `turn/steer` request and its post-turn refusal, and a streaming-input test for the Claude queue. Live acceptance against the managed Codex harness sent a second message during `sleep 20`: the session log holds one `turn/end` with three steps, the steered `user/message` sits between two native tool calls, and the final answer carries the `pwd` output the steer asked for. Stopping that same harness from the composer settled the turn in about nine seconds. The managed Claude Code harness accepted a steer inside its running query and answered both requests in one turn.
