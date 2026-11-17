# Agent Note：把 Claude Code 的 AskUserQuestion 接到 DSH 提问面板

Status: implemented

[English](2026-11-09-federated-claude-askquestion-bridge.md) | 中文

## 原因

一次被路由到 Claude Code 的轮次用 `AskUserQuestion` 向用户提问，界面里什么问题都没出现。会话日志留下了实际发生的形状：CLI 把这次工具调用送进权限回调，在那里它看起来和别的工具没有区别：

```
approval/asked   toolName: "AskUserQuestion"  callId: "claude:call_00_uco9…"
approval/decided allowed-once                 （1318 毫秒后，审阅模型 auto-review）
tool/result      {"questions": […], "answers": {}}
```

审阅模型批准的是「允许执行这个工具」，它从未选择任何选项。`answers: {}` 是插件自己造成的：`canUseTool` 对所有工具都回 `{ behavior: 'allow', updatedInput: input }`，而 `input` 里没有 `answers`。Claude Code 这个内置工具从 `updatedInput.answers` 读取答案，空表就意味着「用户没有作答」，模型随后按自己的判断继续：

> The user didn't answer. Hmm. AskUserQuestion returned no answer — maybe they dismissed it.

`auto-approve` 只是把这条路径压缩到 1.3 秒内。人工审批下同样只会弹出「是否允许调用 AskUserQuestion」，问题本身依旧不会出现。

Codex（`item/tool/requestUserInput`）与 ZCode（`answerUserInput`）早已把各自的提问桥接到 `interaction.ask`；Claude 只接了 MCP elicitation，内置提问工具因此落进了审批分支。

## 决定

`canUseTool` 把 `AskUserQuestion` 当作提问而不是授权。这个分支放在 `src/providers/claude-ask.ts`，与 provider 分离，使编码规则不依赖 CLI 也能测试：

- `claudeAskQuestions` 读产品payload。选项的 `description` 保留——DSH 提问面板会在标签下方渲染它。没有标签的选项、没有正文的问题一律丢弃，不猜。声明为无选项的问题（产品的自由文本类型）变成无选项的提问，面板据此渲染自己的输入框。
- `claudeAskDecision` 按产品自己的顺序逐题提问，并组装 allow 决定。用户未作答的问题不写进 `answers`，产品因此报告为未回答，而不是登记一个没人做过的选择。读不出问题内容的 payload 直接 deny：放行它等于让工具在没有任何决策的情况下执行。
- `claudeAskUpdatedInput` 写产品自己的编码：`answers[问题正文] = 标签`，多选用逗号连接，没有选中项时自由文本作为值。选中项旁另输入的文本走 `annotations[问题正文].notes`，产品把它渲染成答案的备注，而不会污染所选标签。

runtime 桥把 `options` 放宽为 `readonly (string | HarnessAskOption)[]`，让带选项说明的产品保留它们；现有调用方使用的纯字符串形式仍然表示「只有标签」。provider 补上另外两条腿已声明的 `user-input` 能力。

## 第二个缺口：全权限模式下回调根本不存在

上面修好之后还有一条同样不弹的路径。`danger-full-access`（预设 `auto-approve` 与「完全访问」都落到它）把 Claude 的 `permissionMode` 映射成 `bypassPermissions`，而原来那段用三元表达式在旁路模式下**不安装** `canUseTool`。实测（SDK 0.3.319）表明：旁路模式仍会为该工具咨询回调——`AskUserQuestion` 声明了 `requiresUserInteraction`，是唯一例外（日志明确写 `canUseTool will not be invoked` 的是别的工具）——所以缺回调时提问照样没有承接。

现在回调无条件安装，旁路模式只在内部短路：`AskUserQuestion` 先走提问桥，其余工具直接 allow（不再请求审批，保持该模式「不打扰」的语义）。这条也有独立测试：断言 `allowDangerouslySkipPermissions` 仍为 true、`canUseTool` 存在、提问进入桥、而 `Write` 不产生任何审批请求。

## 验证

- `tests/claude-ask.spec.ts` 覆盖 payload 读取、答案编码（单选、多选、自由文本、备注、未作答）与 deny 路径。
- `tests/claude-ask-wiring.spec.ts` mock SDK 并直接调用捕获到的 `canUseTool`，断言问题进入 `interaction.ask`（而非 `interaction.approve`）且带着产品自己的选项文案，同时 `Write` 仍走审批链。
- 真实 CLI 冒烟（SDK 0.3.319，`deepseek-v4.1-flash`）：工具调用产生了问题，答案回写成 `"Which axis range should the figure use?"="Zoom to 0-80%"`，工具结果读到 `Your questions have been answered: …`，最终回复为 `You picked **"Zoom to 0-80%"**`。
- 类型检查与全量 vitest 通过（396 项），基线为 HEAD 加 API key、续跑、记住预设三处改动；隔离 worktree 中唯一失败是两例 `codex-reconnect`，它们需要写 `~/.codex/config.toml`，沙箱在那里拒绝。
- 已部署到 `~/.dsh/local-plugins/federated-harness`。桌面版使用启动时加载的 bundle，因此重启后生效。
