# Create an independent session in a chosen workspace

English | [中文](2026-12-29-create-session.zh.md)

`create_session` opens an ordinary top-level session through the host session controller and queues the first text task with `Agent.followup`. Use it for a separate conversation history. Team subtasks continue to use the team tools.

## Usage

Only the task is required. Omit the title to leave naming to the host.

```json
{"task":"Check test coverage in the current project."}
```

To target another project, use a registered workspace ID. The ID below is an example.

```json
{"task":"Review the API documentation.","workspaceId":"docs","title":"API documentation review"}
```

- The default target is the main directory of the calling workspace's default environment. A caller without an owning workspace falls back to its current directory.
- `workspaceId` and `cwd` are mutually exclusive. An explicit directory can be the caller's current directory or a uniquely matching registered workspace main directory. Use an ID to disambiguate shared paths.
- Optional `harness`, `model` and `reasoningEffort` selections apply before delivery. Omitting the selection preserves configured defaults. Use `provider` to disambiguate DSH models offered by multiple providers.
- When given a `title`, the tool requests it before delivery. If the title service is missing or rejects the title, delivery can proceed. The result includes the title only when applied.

## Approval and retries

By default only root sessions can call the tool and explicit user approval is required. The tool captures workspace ID, default environment and directory before approval and checks them again before creation. A changed target aborts creation. This check cannot guarantee atomicity inside the host controller. Full authority requires a delegable grant and an audit record.

Reusing a `requestId` for the same caller avoids duplicate creation within the tool instance. Failures before creation can be retried. Later failures are retained to avoid creating another session after a delivery failure. Success returns the session, message and request IDs and indicates acceptance only.

Registration requires the host services and preserves any existing owner of the tool name. Disable it with `sessionCreate.enabled`. Offline coverage in `tests/session-create.spec.ts` uses a mock host without creating live sessions.
