# Agent Note: Isolate native rules by ACP launch

Status: implemented

English | [中文](2026-11-28-acp-process-rules.zh.md)

[Copilot extra directories](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions), [OpenCode instruction paths](https://opencode.ai/docs/instructions), and [Cursor local plugins and rules](https://cursor.com/docs/reference/plugins) accept additive sources without editing existing rules. A private launch directory holds the current turn's instructions before spawn and is removed after process exit. Independent turns never edit or reuse another turn's directory. Probes do not create instruction files. The ACP payload does not repeat instructions supplied by the launch overlay.

If both OpenCode config overrides are present, keep them unchanged. Antigravity registers an additional instruction directory with `agy acp --add-dir`; putting its `AGENTS.md` there avoids editing project rules. Grok documents `--rules` for the regular CLI, but support in an ACP turn is unverified. ZCode's session RPCs have no append field and its native instruction files have project or user scope. Preserve negotiated ACP append or the turn-context fallback when there is no verified launch option.
