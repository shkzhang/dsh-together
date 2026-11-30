# Agent Note: External team member activity

Status: implemented

English | [中文](2026-11-30-member-activity.zh.md)

Together keeps configured external members in the official child lifecycle. The native Harness owns tool execution. The adapter submits only the closing answer as ordinary assistant output; it does not emit executable tool blocks. The client shows the preceding narration and tool cards through a separate conversation node, using the active session step for live progress and the assistant replay response for completed turns. This preserves the normal completion notification and avoids inventing tool results.

Claude's SDK can settle multiple content blocks of one API message as separate assistant records. The mapper correlates each settled block with the streamed API message ID and block index, while keeping the SDK record UUID as the history identity. Multiple native sources may announce one tool; its first position stays fixed and its result updates that card. Older replay responses can show recorded tools without rewriting their already saved assistant text.
