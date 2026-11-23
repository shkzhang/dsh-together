# Agent Note: Lightweight session references

Status: implemented

English | [中文](2026-11-20-lightweight-session-references.zh.md)

Native reference preparation and federated routing both consume the accepted `agent/pre-step` decision after delegation. Install the lightweight rewrite as an inner listener so both consumers see the same direct input regardless of their relative registration order. Do not turn off the host reference plugin: disabling the rewrite in Cordis must leave native preparation and composer discovery intact.

For external turns the router records the original direct message, and reconstructs the provider's reference input from it. The resolver associates its rewritten message with the original by object identity; this avoids restoring earlier drafts over unrelated downstream message edits. Handoffs summarize the model projection, while inbox steering logs the original message after provider acceptance. The native loop has no documented hook between accepted user-message append and model request assembly; a session append observer cannot append reentrantly. Keep the native rewrite until the host exposes separate display and model projections at that point.

Session history is read by the owning DSH service instead of a provider transcript or path. Limit keyword search to the live caller's working directory. An exact ID can read sessions across working directories on the same instance; verify the returned header's ID before returning text. Publish a plain JSON Schema so the host registry can snapshot the entire tool catalog. Advertise the new query only in session-bound MCP launches; the static fallback follows a global active-session file and does not bind a caller when multiple turns overlap.
