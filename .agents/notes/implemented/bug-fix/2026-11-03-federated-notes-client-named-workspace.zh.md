# Agent Note：项目笔记由面板指明工作区，host 不再猜

状态：已实施

[English](2026-11-03-federated-notes-client-named-workspace.md) | 中文

## 原因

上一个修复（`2026-11-03-federated-notes-project-scope-resolution`）把工作区解析交给 host 的会话存储，但仍留了两处猜测，用户依然看到「任何项目都是同一份项目笔记」：

1. **解析失败时的目录扫描会跨项目取数。** `ctx.get('sessions')` 只对 host 存储里已进入的 Session 有答案；面板请求的会话不在其中时，路由依次回落到交接信封、共享的 `active-session.json`，最后扫描 `projects/` 取「最近修改」的那份 `notes.md`。这个兜底永远返回同一个工作区（当时是 `deepseek-harness`），于是每个项目都显示它的笔记。
2. **客户端明知工作区却没告诉 host。** 面板的 keyed tab 拿到 `sessionId`，客户端的 `sessions.list.getSnapshot().byId[sessionId].cwd` 就是该会话的绝对工作区；面板此前没有把它随请求发出，host 只能靠猜。

另外，用户复现时运行的 host 仍是修复前的构建：`curl '/api/federated-harness/notes?sessionId=probe&scope=project'` 返回 harness 笔记且响应里没有 `cwd`/`source`，说明未重启的 host 仍在服务旧 bundle。

## 决定

工作区由知道它的那一侧指明：

- 新增 `src/client/sessionCwd.ts`：`apply()` 里绑定客户端 `sessions` 服务，`sessionCwdOf(sessionId)` 每次读数取当前快照；面板的 GET 与 PUT 都带 `cwd`。
- 路由优先采用客户端的 `cwd`（必须是绝对路径），把它写成 `sessions/<会话 id>/workspace.json` 后再作答，响应 `source` 为 `client-cwd`；这条记录让后续读取与 `dsh_notes_*` 工具在没有运行中会话时也落到同一工作区。
- **删除** `projects/` 目录扫描兜底：解析不到工作区时项目范围返回空内容加提示，写入返回 409，而不是借用别的项目笔记。运行中会话解析保留，作为未带 `cwd` 调用方的回落。
- 面板轮询在会话列表后补上 `cwd` 时自动重载项目范围，避免首帧快照未就绪时停在空内容。

## 验证

`tests/notes-routes.spec.ts`：客户端 `cwd` 生效并落盘 workspace 记录、目录扫描不再跨项目取数（未知工作区返回空与提示）、显式 `cwd`、记录与运行中会话回落、409 拒绝、会话笔记按 id 定位，共 9 项通过。`tsc --noEmit` 通过，`scripts/build.mjs` 产出 `lib/index.js`（含 `client-cwd`）与 `lib/client.js`（含 `bindSessionCwd`），均不含 `notes-scan`。插件全套件除 `tests/zcode.spec.ts` 的既有沙箱 EPERM（写真实 `~/.dsh`）外通过。
