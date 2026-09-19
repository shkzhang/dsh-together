# Agent Note: Codex 命令卡片的标题改由 Codex 自己的解析给出

Status: implemented

[English](2026-09-19-federated-harness-codex-command-title.md) | 中文

## 问题

每张 Codex 终端卡片都显示成 `Bash · Codex: /bin/zsh -lc "…"`。投影用的 `item.description` 是 app-server 从不下发的字段 —— 0.153.4 的 `commandExecution` 条目字段为 `command`、`commandActions`、`cwd`、`status`、`exitCode`、`durationMs`、`aggregatedOutput` 及若干 id —— 因此只有兜底分支可能执行：最近 60 个本地会话里全部 151 次 Codex shell 调用都显示成兜底串。Claude Code 与 ZCode 不受影响：它们透传模型自己写的 `description`，分别在 12 次中的 9 次、10 次中的 10 次携带了该字段。也就是说信息并非在所有路由上都缺失：Codex 会下发 `commandActions`（它对命令触及对象的尽力解析），而没有任何代码读它。

## 决定

**标题取自 `commandActions`。** 每个解析出的动作变成一句短语 —— `Read <name>`、`List files in <path>`、`Search "<query>" in <path>` —— 以 `; ` 连接并限制在 120 字符内，这也正是 Codex 自己客户端使用这些动作的方式。Codex 解析不出的动作（`unknown`）不贡献内容。

**解析不出的命令按它本身呈现。** 当没有任何动作指名目标时，标题取剥掉 Codex shell 外壳后的命令（`/bin/zsh -lc "python3 - <<'PY'"` 变为 `python3 - <<'PY'`），于是卡片展示的是实际工作而不是外壳。`item.description` 已删除：那是不可达代码。

## 备选方案

**保留 `Codex: <命令>` 占位**正是让卡片不可读的原因。**取回模型写的描述**在这条路由上不可能：app-server 条目根本没有该字段，任何映射都够不到它 —— 解析结果就是 Codex 唯一下发的描述。**所有命令都用原始 shell 拼接文本作标题**会把目标藏在外壳后面，遇到多命令脚本还会让整行充满引号噪声。**用首词概括 `unknown` 动作**等于编造一个 Codex 并未断言的标签。

## 后果

Codex 的命令行现在会指明它触及的文件或查询，与产品自家客户端一致；解析不出目标时退回剥壳后的命令本身。Claude Code 与 ZCode 保持模型描述不变。映射仍仅用于展示，不新增任何协议流量。测试覆盖三种具名动作摘要、`unknown` 兜底、剥壳后的普通命令、120 字符上限，以及没有 command 的条目；对一份本地 Codex 线程的真实解析把 36 个 read、6 个 search、2 个 list 动作转成了 `Read AGENTS.md`、`List files in dsh-desktop-assist` 这类标题。
