# Agent Note: Negotiate ACP instructions and client interactions

Status: implemented

English | [中文](2026-11-28-acp-instructions-and-interaction.zh.md)

Use [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup#system-prompt) `systemPrompt` in append mode when the agent advertises the capability. Send instructions at creation, load, and resume, never a second copy in the user prompt. Leave the handoff brief and the current input in the prompt turn. When the ACP capability is absent, preserve the turn-prefix path. ZCode v4.0.0 has no append parameter in session create, resume, or send; its internal runtime override replaces native instructions and does not serve this use.

Advertise session form [elicitation](https://agentclientprotocol.com/protocol/v1/elicitation) for OpenCode turns, not discovery probes. It uses the same form channel for the question tool and first-time web search provider selection. Render only supported non-credential fields in the active DSH turn and return the original choice values. Do not enable URL mode or convert forms into permission approvals.

Copilot accepts HTTP MCP servers supplied by an ACP client. Bind each DSH stdio bridge to a turn-local authenticated loopback endpoint; forward the existing stdio tool list, calls, and results, and close both listeners and subprocesses with the turn. Enforce the published tool list on execution for both transports. Do not change the native Harness sandbox or bypass DSH host approval.
