# Agent Note：在创建广播结束之后再应用记住的权限预设

Status: implemented

[English](2026-11-09-federated-remembered-preset-announce.md) | 中文

## 原因

每个新会话都停在部署默认值（`workspace-write`，界面显示「工作区编辑」），而不是用户上次选择的预设。会话日志的形状很明确：创建时一条预设事件，几秒后一条手动的 `/permission auto-approve` 命令，从未出现过恢复写入。2026-11-05 与 11-06 上午的会话以 `auto-approve` 作为唯一一条预设事件，说明恢复曾经有效；从 2026-11-06 14:28 起它再没跑过。

插件在 `session/created` 监听器里应用预设，而 DSH 0.2 的会话存储在创建广播仍在派发时拒绝追加——这个窗口的存在是为了让抛错的监听器能回滚整次创建：

```js
if (entry !== void 0 && entry.announcement !== "complete")
  throw new Error(`session "${this.id}" cannot append before session/created completes`)
```

`permissionPresets.set()` 会写 `permission/preset`（外加沙箱与审批两条事件），于是这次写入在监听器里抛出。插件自己的 `try/catch` 把它吞下并按「remembered permission preset … no longer exists」记录，所以故障看起来像预设配置丢了，而不是追加请求被拒。

## 决定

监听器现在推迟一个微任务再应用。存储层同步派发 `session/created`，并在返回前把 `announcement` 置为 `"complete"`，因此延后的写入面对的是一个已完成广播的会话；选择器依然在首条消息之前显示记住的预设。catch 拆成两段：预设无法解析时保留「no longer exists」诊断，写入被拒时则报告无法应用。

`tests/runtime-fixes.spec.ts` 复刻了存储层的这道闸门：它的假 `permissionPresets.set()` 在创建派发返回之前一直抛错；去掉延后逻辑后，该测试以 `expected [] to deeply equal ['auto-approve']` 失败。

## 验证

- 回归测试在去掉延后时失败、加上后通过。
- 类型检查、完整 vitest 套件与 `node scripts/build.mjs` 在 HEAD 加本改动上通过；隔离 worktree 里唯一的失败是两个 `codex-reconnect` 用例，它们需要写 `~/.codex/config.toml`，该处 sandbox 拒绝写入。
- 已部署到 `~/.dsh/local-plugins/federated-harness`（`lib` 与 `src/runtime.ts`）；运行中的桌面应用仍持有启动时的 bundle，重启后生效。
