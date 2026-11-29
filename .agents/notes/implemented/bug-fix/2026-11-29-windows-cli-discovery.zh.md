---
description: "无需重启宿主即可发现 Windows CLI，通过 Cursor 自带运行时启动，并区分版本和目录诊断。"
---

# Windows CLI 发现与诊断

安装器更新系统或用户 PATH 后，已经启动的 DSH Desktop 仍保留旧环境。Together 在继承的 PATH 未找到组件时，读取 Windows 当前 PATH，不修改宿主环境。显式路径和 Profile 的 PATH 覆盖继续优先。

Cursor 的 Windows 安装包提供 `agent.cmd` 和 `cursor-agent.cmd`，但不一定提供 `agent.exe`。Together 只识别这两个脚本入口名，定位同一安装下的官方运行时，把绝对参数用于版本探测、ACP 和额度查询，不执行脚本，也不依赖全局 Node。其他 CLI 适配器仍查找原生可执行文件。

运行状态检测兼容 OpenCode 和 Copilot 不同的版本格式。目录用 ACP 数字错误码识别认证需求，不显示远端任意文本；版本检测通过不代表会话已完成认证。详见[运行参考](../../../../docs/README.zh.md#understand-the-implementation)。
