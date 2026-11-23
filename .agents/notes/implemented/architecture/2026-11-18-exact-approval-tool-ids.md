# Agent Note: allow-list tool identity

Status: implemented

English | [中文](2026-11-18-exact-approval-tool-ids.zh.md)

Handwritten rules search the tool name, action, and reason. Storing picked ids alongside these rules would authorize unrelated requests that merely mention an id. Keep selected DSH ids separate and preserve the MCP server namespace. External product asks can enter the same waterfall without a projected call id, so the product adapter marks the borrowed request object instead of guessing the source from the current Session route.

The notes, handoff context and skill readers share revocable rules with their verified bridge equivalents. Missing fields inherit the initial rules, whereas empty arrays record an explicit revocation. Tool arguments and the latest in-flight MCP item are not evidence of the tool’s identity.
