# Agent Note：ZCode 子代理中继只报告一次调用，线上丢掉的结果由持久化时间线补结算

状态：已实施

[English](2026-10-09-federated-zcode-relay-dedupe-and-timeline-settlement.md) | 中文

## 原因

app server 把子代理的内部工具调用中继进父会话事件流两次：一次以 `tool_subagent_agent_<agent>_call_<hex>` 命名空间 id 携带完整生命周期，一次以裸 `call_<hex>` 只带 start 且永无 result（已对照产品自身 `db.sqlite` 验证——裸 id 只存在于线上流，父会话持久化的 part 里没有）。live turn 按精确 id 字符串去重，裸重报因此打开了第二个调用。投影器为保持调用与结果相邻，会把开放调用之后的所有事实扣留，且只在 120 秒后的下一个事件到达时释放，于是一个无解调用就让转录以两分钟一批的方式冻结；一次 43 分钟、四个并行子代理的调研轮积压了 146 个这样的调用，`finish()` 以 `provider completed with unfinished native tools` 拒绝整轮。中继还会对超出其事件流寿命的调用彻底丢失 result——四个父会话 Agent 调用在产品数据库里早已 `completed` 且携带完整报告，线上却从未送达其结果，于是被停滞释放为错误行，报告内容从未进入转录。

## 决定

适配器按调用的原生 id 尾缀（`zcodeNativeCallKey`）匹配，而不是按线上字符串：一个调用先发布的 id 生效，同一调用的后续上报被丢弃，以任一形态到达的 result 都结算本轮真正打开的那个调用。live turn 结算时，`project()` 用持久化时间线记录的状态（`zcodeTimelineToolStates`）对账仍然开放的调用：时间线证明已终态的调用以产品自己的输出落一条 `tool-completed`；仍在进行中的调用留给轮次自身的结算语义；时间线没有行的调用交给投影器的停滞释放与失败路径。投影器本身未改动——对已结算调用的重复结算在那里本就是无操作，这正是对账可以与停滞释放安全并存的原因。

## 验证

单元测试覆盖 id 尾缀映射与时间线状态索引；脚本化 app-server 轮次覆盖两种中继顺序（无论先后都只有一对 started/completed，重报消失），以及真实的 SQLite fixture 下丢失 result 的 Agent 式调用在轮末按时间线补结算、进行中的调用保持开放。typecheck、插件全套件与构建通过。
