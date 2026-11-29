# Agent Note: 在首次 DSH 请求前初始化思考强度

Status: implemented

[English](2026-11-29-native-reasoning-initialization.md) | 中文

## Problem

Windows 预览版中，新建 DSH 对话和从 Claude Code 切回 DSH 后的对话均出现与 `thinking` 有关的 `INVALID_REQUEST`。手动选择思考强度后可正常发送。截图没有显示被拒绝的请求参数值。DSH 模型选择器通过宿主保存模型选择，但新建对话和执行 `/harness dsh` 不会调用选择器。

## Decision

在 DSH 会话等待完成的 `agent/created` 事件中，以及切换到 DSH 生效前，读取当前原生模型的思考强度元数据。保留有效的显式选择。档位缺失或不受支持时，使用模型公布的默认档位；没有默认值时不指定档位。通过 `Agent.model.select` 更新会话并记录选择。查询失败时保留已有选择；查询期间发生的新选择优先。

## Alternatives considered

**改写请求。** 官方 Desktop 在 `agent/pre-step` 前已固定模型和档位，并拒绝在 `agent/request` 中改动这两者。在此之前设置会话选择，既避免冲突，也不依赖选择器先加载。

## Consequences

不写入 Profile 默认设置，也不把外部 Harness 的档位传给 DSH。无密钥回归测试覆盖会话档位及初始化时机；Windows 原始报错仍需在实际环境重验。
