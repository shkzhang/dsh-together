# Send only the user's own words to external Harnesses

Implemented · English | [中文](2027-01-02-user-message-only.zh.md)

DSH assembles every user-role message a model would see, including OpenViking memory blocks, the skill catalog, and runtime or time reminders. Together used to forward all of them as the external prompt. The opt-in `userMessageOnly` setting filters that input to messages whose `source.kind` is `user`; DSH-injected context stays in the DSH session log and is never forwarded. It is off by default, so the existing full-context behavior is unchanged.

When enabled, images are collected only from human messages, and nothing is appended to the user prompt: no turn-selection reminder, turn hook suffix, image path note, or plan-exit note. Turn hooks are not run for that turn. A switch to a target that has not seen the conversation skips handoff summary and envelope generation, so the target starts a fresh native thread with just this turn. Together's collaboration system prompt, shared tools, notes mechanism, and the target Harness's own native system prompt are unchanged. The setting is saved in `~/.dsh/federated-harness/settings.json` and toggled in Settings → Harness engines → Tools & prompts → Custom prompts.

`tests/runtime.spec.ts` covers default forwarding, the filtered turn, and a switch without a handoff envelope; `tests/harness-settings-routes.spec.ts` checks the boolean setting's default and persistence; `tests/tools-and-prompts-panel.spec.ts` checks the switch.
