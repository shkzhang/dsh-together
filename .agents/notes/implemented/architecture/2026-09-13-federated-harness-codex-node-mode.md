# Agent Note: Codex children start in Node mode on Electron hosts

Status: implemented

English | [中文](2026-09-13-federated-harness-codex-node-mode.zh.md)

## Problem

DSH Desktop hosts the harness inside Electron, so `process.execPath` there is the Electron helper binary and the environment the harness hands its children carries no `ELECTRON_RUN_AS_NODE`. The Codex provider spawned `[process.execPath, <plugin>/@openai/codex/bin/codex.js, 'app-server', '--stdio']`, which that binary does not execute as a script: the child wrote nothing to stdout and exited, and the JSON-RPC transport could only report that its input closed. Every Codex route therefore failed the same way — the model menu showed 未返回任何模型 and 读取模型列表失败：JSON-RPC input closed, and a turn could not start — while the probe discarded the child's stderr, so neither the client nor the host log named a cause. The same code works under a terminal `dsh`, where `process.execPath` is a Node binary.

## Decision

`spawnEnv()` adds `ELECTRON_RUN_AS_NODE: '1'` whenever `process.versions.electron` is defined, so the model probe and every managed turn start the same `@openai/codex/bin/codex.js` shim a terminal `codex` run would. Keeping that shim — rather than resolving the platform-native binary here — leaves upstream's platform resolution, package-manager stamps (`CODEX_MANAGED_PACKAGE_ROOT`, `CODEX_MANAGED_BY_PNPM`), signal forwarding, and exit-code mirroring untouched.

The probe now carries facts instead of only the transport error. It keeps a 4 KB stderr tail, the child's exit outcome, and whether its 30 s bound aborted; `listModels()` reports a catalog it could not read as `federated-harness: Codex model probe produced no catalog: <transport error>; app-server exited with code N; app-server stderr: …`, and names the bound when the timeout ended the probe. The load-time warm-up in `src/index.ts` logs a failed probe at warn level instead of swallowing it.

## Consequences

Nothing changes on hosts where `process.execPath` is a Node binary: the flag is added only under Electron. The plugin now depends on one host fact — a harness hosted in Electron must spell out Node mode for every child that has to run Node — which is invisible from the plugin's own code and is why it is recorded here.

Failures stay diagnosable. An app-server that refuses its Codex home (write permissions, a locked or unreadable state database, a missing platform package) now reaches the client and the host log with its own text rather than as a closed JSON-RPC input.

## Verification

`node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`, `node node_modules/vitest/vitest.mjs run` (19 files, 109 tests), and `node scripts/build.mjs` pass. `tests/codex-model-probe.spec.ts` covers the catalog read through the shim, the flag present under a stubbed Electron host and absent elsewhere, the failure text carrying the app-server's stderr and exit code, and the timeout text.

On the affected machine the handshake through the Electron helper (`[Helper, bin/codex.js, 'app-server', '--stdio']`) answered `initialize` and returned six models once the flag was set, and produced zero bytes of stdout without it. The settings used were `gpt-5.6-luna` for the Codex route.
