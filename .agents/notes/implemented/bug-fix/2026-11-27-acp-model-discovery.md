# Agent Note: Discover ACP models before the first turn

Status: implemented

English | [中文](2026-11-27-acp-model-discovery.zh.md)

ACP agents can return model choices only after creating a native session. Discover those choices on demand in an empty temporary directory without opening a DSH turn, sharing MCP tools, or sending a prompt. The probe denies host requests and cancels permission requests. Its timeout and the provider lifetime govern the child process; the temporary working directory is removed after exit. Do not warm up ACP catalogs on plugin load: it would create native sessions without a directory request.

Read both `models.availableModels` and model-category `configOptions`, including grouped options. The settings and picker share the same TTL cache; an explicit refresh starts a new probe unless one is already in flight. Display only advertised choices or the configured fallback; an automatic model selection option is not a catalog of concrete model IDs.
