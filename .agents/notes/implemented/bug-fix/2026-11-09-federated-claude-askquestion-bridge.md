# Agent Note: bridge Claude Code's AskUserQuestion to the DSH question surface

Status: implemented

English | [中文](2026-11-09-federated-claude-askquestion-bridge.zh.md)

## Cause

A routed Claude Code turn asked the user a question with `AskUserQuestion` and no question appeared in the DSH UI. The transcript shows what happened instead. The CLI sends the tool call through the permission callback, where it looks like any other tool:

```
approval/asked   toolName: "AskUserQuestion"  callId: "claude:call_00_uco9…"
approval/decided allowed-once                 (1318 ms later, reviewer: auto-review)
tool/result      {"questions": […], "answers": {}}
```

The review model approved running the tool — it never chose an option. The `answers: {}` is the plugin's own doing: `canUseTool` answered everything with `{ behavior: 'allow', updatedInput: input }`, and `input` carries no `answers`. Claude Code's built-in tool reads its answer out of `updatedInput.answers`, so an empty map meant "the user did not answer", and the model went on with its own best guess:

> The user didn't answer. Hmm. AskUserQuestion returned no answer — maybe they dismissed it.

`auto-approve` only made this reachable in 1.3 seconds. Under manual approval the same path shows an allow/deny prompt for "may I call AskUserQuestion" and still never shows the question.

Codex (`item/tool/requestUserInput`) and ZCode (`answerUserInput`) already bridge their asks to `interaction.ask`; Claude had only MCP elicitation wired, so its built-in question tool fell through to the approval branch.

## Decision

`canUseTool` treats `AskUserQuestion` as a question, not an authorization. The branch lives in `src/providers/claude-ask.ts`, kept separate from the provider so the encoding rules are testable without a CLI:

- `claudeAskQuestions` reads the product's payload. A question's option `description` is kept — the DSH question surface renders it under the label. Options without a label and questions without text are dropped rather than guessed at. A question declared without options (the product's free-text kind) becomes an ask with no options, which the surface renders as its free-text field.
- `claudeAskDecision` asks the human once per question, in the product's order, and builds the allow decision. A question left unanswered is omitted from `answers`, so the product reports it as unanswered instead of registering a choice nobody made. A payload with no readable question is denied with a message, because approving it would run the tool with no decision behind it.
- `claudeAskUpdatedInput` writes the product's own encoding: `answers[questionText] = label`, several labels comma-joined for a multi-select, free text as the value when nothing was selected. Text typed alongside a selection travels in `annotations[questionText].notes`, which the product renders as the answer's note instead of corrupting the chosen label.

The runtime bridge widens its `options` to `readonly (string | HarnessAskOption)[]` so a product that carries per-choice explanations keeps them; the flat string form every existing caller uses still means "label only". The provider advertises the `user-input` capability the other two legs already declared.

## Second gap: the callback did not exist at all under full access

The fix above left one more silent path. `danger-full-access` (where both the `auto-approve` preset and the full-access preset land) maps Claude's `permissionMode` to `bypassPermissions`, and the provider used a ternary that installed **no** `canUseTool` in that mode. Measured against SDK 0.3.319, bypass mode still consults the callback for this one tool — `AskUserQuestion` declares `requiresUserInteraction`, and only other tools log `canUseTool will not be invoked` — so without the callback the question had no answerer either.

The callback is now installed unconditionally and bypass mode short-circuits inside it: `AskUserQuestion` goes to the question bridge first, every other tool is allowed without an approval request, which keeps the mode's no-prompt semantics. A separate test asserts `allowDangerouslySkipPermissions` stays true, the callback exists, the question reaches the bridge, and `Write` produces no approval request.

## Verification

- `tests/claude-ask.spec.ts` covers the payload reading, the answer encoding (single, multi-select, free text, notes, unanswered) and the deny path.
- `tests/claude-ask-wiring.spec.ts` mocks the SDK, invokes the captured `canUseTool`, and asserts the question reaches `interaction.ask` (never `interaction.approve`) with the product's own option text, while `Write` still goes to the approval chain.
- Live smoke against the real CLI with SDK 0.3.319 and `deepseek-v4.1-flash`: the tool call produced the question, the answer came back as `"Which axis range should the figure use?"="Zoom to 0-80%"`, the tool result read `Your questions have been answered: …`, and the final assistant text was `You picked **"Zoom to 0-80%"**`.
- Typecheck and the full vitest suite pass (396 tests) at HEAD plus the API-key, continuation-run and remembered-preset changes; the only failures in an isolated worktree are the two `codex-reconnect` cases that write `~/.codex/config.toml`, which the sandbox denies there.
- Deployed to `~/.dsh/local-plugins/federated-harness`. The desktop app keeps the bundle it booted with, so the bridge takes effect after a restart.
