# Agent Note：笔记面板的项目范围按运行中会话解析工作区

状态：已实施

[English](2026-11-03-federated-notes-project-scope-resolution.md) | 中文

## 原因

侧边栏笔记面板的会话笔记正常显示，项目页签却是空的。会话笔记只按 Session id 定位，所以那个范围一直可用；项目范围需要会话所属的工作区，而路由只知道两条文件线索：交接信封与共享的 `active-session.json`。两者都由外部 Harness 回合写出，由 DSH 自身作答的对话从不产生它们——出问题的机器上 `active-session.json` 记的是另一个会话的 `{ sessionId, handoffDir }`，根本没有 `cwd`。最后一条兜底是按修改时间扫描最新的项目笔记文件，但运行中的 host 进程早于这段代码的构建（应用 19:05 启动，兜底代码 19:29 落地、最后一次构建 19:43），已部署却未加载的修复自然答不出来。未重启的 DSH host 会一直服务它启动时加载的 bundle 与路由处理器，只有重启才重新组合。

## 决定

运行中的会话存储是权威：`ctx.get('sessions')` 取到的 Session header 带有绝对工作区 `cwd`，原生会话与外部交接会话都一样。路由先读它，并把结果写成 `sessions/<会话 id>/workspace.json`，这样同一个会话下次打开时即使不在运行也能解析；之后才依次回落到交接信封、共享的 `active-session.json`（仅当它写的就是本会话时才采信），最后才是扫描 `projects/` 目录并把目录名解码回工作区路径。返回里带解析出的 `cwd` 与来源 `source`；解析不到工作区时项目范围的写入以 409 拒绝，而不是落到 `projects//notes.md`；面板切换页签即重新加载，范围为空时显示服务端给的提示。新增的 `notes-paths.ts` 成为联邦根目录与两个笔记文件的唯一定义，插件把配置的根目录同时传给原生工具、路由与交接注入，所有通道读写同一份文件。

## 验证

`tests/notes-routes.spec.ts` 覆盖：运行中会话解析并落盘 workspace 记录、记录回落、指向另一个会话的 `active-session.json` 不被跟随、未解析工作区的项目写入返回 409、显式 `cwd`、会话笔记仍按 id 定位、缺 sessionId 的请求被拒。插件全套件除两处既有的沙箱失败外通过（两个 spec 写真实 `~/.codex` 与 `~/.dsh`，被本会话的文件沙箱拒绝；在干净基线上表现完全相同）。
