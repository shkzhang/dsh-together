# Agent Note：笔记读取按字节分页，交接携带工作区项目笔记

状态：已实施

[English](2026-11-03-federated-notes-paging-and-injection.md) | 中文

## 原因

笔记文件上限 64 KiB，而 `dsh_notes_read` 每次调用都返回整份文件：只想看一条决策的 Harness 也要为全部历史付费；同时模型必须先读工作区项目笔记才能用上它们，而这一步通常被跳过，于是同一工作区各会话共享的长期事实在交接时始终不可见。

## 决定

`dsh_notes_read` 增加 `query`、`offset`、`limit`，联邦 MCP 服务器与 DSH 原生工具实现完全一致：先按标题或正文的大小写不敏感子串过滤整个 `## ` 条目，再切一段字节窗口（`offset` 向后、`limit` clamp 到 256–16384 字节），两端都收缩到 UTF-8 码点边界，一页不会切开字符。元数据行报告 `bytes`、生效 `offset`、`returned`、`hasMore`、`cap`、`updatedAt`、`scope`，过滤时另带 `query` 与 `matched`；非末页给出下一页偏移，读过末尾给出提示，`query` 无命中也只是一条正常回答而非错误。

每份交接信封同时携带 `projectNotes`：工作区项目笔记裁到 4 KiB（UTF-8 安全），附 `bytes`、`truncated`、`updatedAt` 与绝对 `path`。运行时在准备信封前读取它，并把交接 memo 键建立在文件修改时间上，因此笔记一经编辑必然产出新信封；信封超限裁剪时摘录像其他载体一样减半。交接提示词点名摘录与路径；`notesMechanismPrompt` 告诉承接的 Harness：项目级已在交接中注入、完整文件只需一次 `dsh_notes_read({scope:"project"})`、会话笔记仍需持续追加。摘录从不替代整份读取，所以没有任何逻辑依赖 4 KiB 一定够用。

## 验证

MCP 服务器与原生工具的 spec 覆盖：query 命中与全不命中、逐页重组、超尾偏移、以及 256 字节窗口下的中文分页不出现替换字符；笔记路由 spec 覆盖面板的项目范围解析。`tests/handoff-v2.spec.ts` 覆盖项目笔记缺失、超过 4096 字节的多字节文件（truncated、字节封顶、无替换字符、`bytes` 为全文）、提示词点名路径，以及超限信封在摘录裁剪后仍可序列化。tsc、插件全套件与构建均通过。
