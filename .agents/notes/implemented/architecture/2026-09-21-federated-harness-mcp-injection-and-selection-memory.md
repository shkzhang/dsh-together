# Federated remote MCP injection per provider, and remembered selection seeding

Date: 2026-09-21

Remote launch translation remains supported explicitly; automatic attachment is disabled by the [collaboration defaults decision](../feature/2026-11-17-harness-collaboration-defaults.md). The selection and sandbox decisions below remain active.

## Decision 1: remote MCP injection stays per-provider; there is no unified seam

The three supported products expose no common tool-injection interface, so the
`remoteMcp` turn field stays a contract each provider translates itself:

- **Codex**: `-c mcp_servers.dsh_remote_ssh.command/args` argv overrides. The
  recovery respawn must repeat them — the first implementation dropped the
  overrides on reconnect, silently removing the remote tools mid-conversation
  (`tests/codex-reconnect.spec.ts` pins both spawns).
- **Claude Code**: the Agent SDK `mcpServers` option, which the SDK turns into
  the process's `--mcp-config`; the SDK re-applies it to its own respawns.
- **ZCode**: no per-turn seam exists. Sessions read workspace-scope MCP config
  (`<cwd>/.zcode/config.json`, strict schema, auto-connected) at session start,
  so the provider merges the server entry into that file before
  `session/create` (`writeZcodeWorkspaceMcp`), carrying a same-scope
  `.agents/mcp.json` forward because creating the `.zcode` file shadows it.
  A session created before the merge picks the tools up on its next session
  in that workspace. When DSH Desktop hosts the plugin in Electron, the entry
  carries `ELECTRON_RUN_AS_NODE=1`; without it, an external stdio client would
  try to execute the Electron helper as a desktop process rather than as Node.

A "write every product's user-level config" alternative was rejected: it leaks
remote tools into conversations outside the mirror workspace and fights the
user's own configuration. Per-turn injection (Codex, Claude) and workspace
scope (ZCode) keep the tools attached to the mirror workspace only.

## Decision 2: remembered selection seeds fresh Session state

`RemoteBridgeSettings.lastSelection` records every selection that commits
through `FederatedHarnessRuntime.select()`; `seedSelectionFrom` folds it with
the per-harness panel defaults into the selection that three surfaces seed
from, in this priority:

1. `lastSelection` (when `rememberSelection !== false`), harness and mode
   included — the user's own recent choice wins;
2. the per-harness `defaults[harness]` panel entry fills a missing model or
   effort;
3. the Bundle's `newConversation` default is the fallback.

The same seed feeds `FederatedStateStore` fresh state (host truth for the next
turn) and the projection `init()` (client truth for the composer chip), so a
new conversation shows and runs the remembered selection without a turn first.
`disabled` panel toggles apply at host load like config enablement, and a
default pointing at a disabled adapter falls back to `dsh` instead of failing
every Session.

## Decision 3: the panel's sandbox default rides the auto-approve document

`AutoApproveSettings.defaultSandbox` (absent = deployment default) overrides
the permission snapshot's starting sandbox for external turns through a live
`defaultSandbox()` seam, mirroring how `network` already flows. `read-only`
makes every external write an approval ask the reviewer chain answers; the
Session's own logged knob still overrides both.
