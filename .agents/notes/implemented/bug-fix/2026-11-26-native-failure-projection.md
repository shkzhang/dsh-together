# Agent Note: Project native failures without changing permissions

Status: implemented

English | [中文](2026-11-26-native-failure-projection.zh.md)

Codex can record a nonzero `exec_command` result in its local rollout without publishing the command or its result through App Server. The managed stream and active-turn record recovery use matching native item IDs to place a missing card before the next unpublished item without rewriting the transcript. Existing cards receive only the missing result. The adapter holds the final answer until settlement so it can label and show failures whose original position is unavailable. Raw-only calls do not advance the App Server history cursor, and recovery neither changes permissions nor reruns a command.

Claude Code can yield a synthetic HTTP 400 notice separately from its terminal result. Preserve that notice as a turn failure, not as model prose or a generic terminal status. Preserve the native Bash sandbox flag in the tool record, separately from who decided approval. Neither change modifies the request sent to the endpoint or the permissions of a tool call.
