# Agent Note: A Codex command card is titled by Codex's own parse

Status: implemented

English | [中文](2026-09-19-federated-harness-codex-command-title.zh.md)

## Problem

Every Codex terminal card read `Bash · Codex: /bin/zsh -lc "…"`. The projector built the title from `item.description`, a field the app-server never sends — 0.153.4's `commandExecution` item is `command`, `commandActions`, `cwd`, `status`, `exitCode`, `durationMs`, `aggregatedOutput`, and ids — so the fallback branch was the only one that could run: all 151 Codex shell calls across the 60 most recent local Sessions showed it. Claude Code and ZCode were unaffected; they pass the model's own `description` through and carried one in 9 of 12 and 10 of 10 calls. The information was therefore not missing on every route: Codex sends `commandActions`, its best-effort parse of what a command touches, and nothing read it.

## Decision

**The title comes from `commandActions`.** Each parsed action becomes one phrase — `Read <name>`, `List files in <path>`, `Search "<query>" in <path>` — joined with `; ` and bounded at 120 characters, which is what Codex's own client uses the actions for. An action Codex could not parse (`unknown`) contributes nothing.

**An unparsed command reads as itself.** When no action names a target, the title is the command with Codex's shell wrapper removed (`/bin/zsh -lc "python3 - <<'PY'"` becomes `python3 - <<'PY'`), so the card shows the work instead of the wrapper. `item.description` is deleted: it was unreachable code.

## Alternatives considered

**Keep the `Codex: <command>` placeholder** is precisely what made the cards unreadable. **Recover the model-authored description** is impossible on this route: the app-server item carries no such field, so no mapping can reach it — the parse is the only description Codex sends. **Title every command with its raw shell-joined text** hides the target behind the wrapper and, for a multi-command script, fills the row with quoting noise. **Summarize `unknown` actions by their first word** would invent a label Codex did not assert.

## Consequences

A Codex command row now names the file or query it touches, matching the product's own client, and falls back to the unwrapped command when the parse names nothing. Claude Code and ZCode keep the model's description unchanged. The mapping stays display-only and adds no protocol traffic. Tests cover the three named action summaries, the `unknown` fallback, an unwrapped plain command, the 120-character bound, and an item with no command at all; the real parse of a local Codex thread turns 36 read actions, 6 searches, and 2 listings into titles such as `Read AGENTS.md` and `List files in dsh-desktop-assist`.
