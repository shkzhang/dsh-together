# Agent Note：Codex 默认使用 Host 上的 CLI

状态：已实现

[English](2026-11-26-dsh-together-codex-host-cli.md) | 中文

## 决策

和 T3 Code 的 Existing 模式一样，使用 DSH Host 上已安装的 Codex。更新 Host CLI 不需要重新发布插件。显式指定的可执行文件绝对路径优先于 Host PATH 查找；忽略相对 PATH 条目，避免切换工作区时选中不同的可执行文件。Windows 原生启动接受 `codex.exe`；命令包装器需要单独设计启动方式。

模型发现和运行轮次共用启动解析。重连复用轮次开始时选定的可执行命令前缀和环境覆盖。固定版本的 npm 包装器只作为显式选择的兼容模式。仅该模式会添加 Electron 的 Node 模式标志。

App-server 握手报告 `dsh-together` 与集成版本。独立的 `--version` 探测报告所选 CLI 的版本，并等待受管进程范围退出，不初始化 app-server。[Harness 设置页](2026-11-26-dsh-together-harness-settings.zh.md) 提供该探测。

## 兼容性

如果 Host 的 PATH 中没有 Codex，则要配置可执行文件的绝对路径，或显式选择兼容分发。插件包 ID、DSH 会话路由键和原生线程绑定不变。
