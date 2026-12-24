# Agent Note: Codex 原生分叉用于带种子的 DSH 分支

Status: implemented

[English](2026-12-23-codex-fork-native-thread.md) | 中文

## 问题

DSH 分叉把父会话的事件前缀复制进一个新的 seeded Session，但 sidecar 里还没有 binding。Together 的继承 binding 路径只匹配 Claude 记录的 `lastUuid`/`promptUuid`。Codex 的 binding 两者都没有，所以每个 Codex 分叉都错过该检查，先跑完整的 `federated_handoff` 摘要/交付流程，再新建一个原生线程。分叉最终可用，但多花一次模型调用，摘要也可能丢细节。

直接复用父会话的 Codex 线程不是可行方案：父会话和分支会变成同一原生线程的两个写入方，并可能读到对方后续的回合。

## 决策

当 seeded Session 的第一个外部回合选择 Codex，且继承前缀恰好结束于一个 completed/blocked 回合、最后记录的 assistant 是 `federated/codex` 的 final 回答、其后没有原生工具调用时，Together 以该回答为端点分叉父 Codex 线程：

1. 用 DSH 可见的原生消息 id 在兄弟 Codex rollout 的 `event_msg/item_completed` 行中匹配父 binding（也就是 `thread/fork` 自己读取的日志）。一个 id 只对应一个 turn id；证据冲突或文件缺失即回退。
2. 调用 Codex app-server 的 `thread/fork`，传 `threadId`、包含式 `lastTurnId`、工作区和所选模型——不发任何提示词。返回线程必须是新 id，且不能声称来自其他源线程。
3. 把新 id 写进分叉自己的 sidecar（此时还没有 `turnId`），随后用它运行回合。父线程和父 binding 保持不变；两个会话可以独立继续。

其他情形都回退到既有路径：非 final/最后 assistant 的切点、rollout 缺失或歧义、fork RPC 失败（告警后吞掉，但信号中止时抛出）、不支持 `lastTurnId` 的旧版 Codex、或没有 `forkThread` 的 provider，都继续走 handoff。Claude 现有的同线程继承不变。

`HarnessProvider.forkThread` 是与 `compactThread` 并列的可选能力。Codex 实现使用现有的 utility transport 并有有界期限；helper 只返回身份事实。

## 考虑过的替代方案

- **复用父会话的原生线程**（Claude 当前行为）：两个会话都继续时会串线并产生写入冲突，否决。
- **在插件里重写 Codex rollout 复制**：重复 Codex 的存储逻辑且可能与线程状态不一致；官方 `thread/fork` 已能做，并支持 `lastTurnId`。
- **在线程最新回合处 fork**：父会话可能在 DSH 分叉之后继续推进，分支会继承它从未显示过的历史；这里改为从投影 item 推出 turn id。
- **fork 失败就 handoff**：仍然安全、仍然可用；只有精确的干净情形走原生路径。

## 影响

干净的 Codex 分叉不再摘要继承历史；分支首回合直接恢复一个已含复制回合的新 Codex 线程。额外的原生线程记录会留在 Codex 存储中，直到手动删除（DSH 删除分支时不会自动清理）。开放切点或失败的分叉仍需一次 handoff。

## 验证

`tests/codex-fork.spec.ts` 覆盖种子识别、rollout item→turn 映射、歧义候选和 app-server `thread/fork` 请求。`tests/codex-fork-runtime.spec.ts` 拼接真实 DSH rc.4 `SessionData` 分叉、Together pre-step 和假 Codex provider，证明在精确切点请求原生 fork、没有 handoff 工具调用，且 fork 被拒时仍会 handoff。还离线重放了真实故障会话的分叉日志和父 rollout：种子 item `msg_0d21df74…` 映射到父会话最后的 turn `01a2a335…`。
