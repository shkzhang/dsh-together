# Agent Note：Codex 默认使用 Host 上的 CLI

状态：已实现

[English](2026-11-26-dsh-together-codex-host-cli.md) | 中文

## 决策

和 T3 Code 的 Existing 模式一样，使用 DSH Host 上已安装的 Codex。更新 Host CLI 不需要重新发布插件。显式指定的可执行文件绝对路径优先于 Host PATH 查找；忽略相对 PATH 条目，避免切换工作区时选中不同的可执行文件。Windows 原生启动接受 `codex.exe`；命令包装器需要单独设计启动方式。

模型发现和运行轮次共用启动解析。重连复用轮次开始时选定的可执行命令前缀、环境覆盖和 CLI 版本。固定版本的 npm 包装器只作为显式选择的兼容模式。仅该模式会添加 Electron 的 Node 模式标志。

app-server 握手沿用联邦插件的 `codex-tui` 客户端名称。客户端标识由 Codex 生成，插件不添加 originator 覆盖。系统模式的模型发现和轮次启动在握手前读取所选可执行文件的 `--version`；bundled 模式读取发行包版本。[Harness 设置页](2026-11-26-dsh-together-harness-settings.zh.md) 也可单独运行版本探测，不启动 app-server。

## 兼容性

如果 Host 的 PATH 中没有 Codex，则要配置可执行文件的绝对路径，或显式选择兼容分发。插件包 ID、DSH 会话路由键和原生线程绑定不变。
