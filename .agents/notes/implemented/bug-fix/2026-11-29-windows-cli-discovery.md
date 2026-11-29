---
description: "Discover native Windows CLI installations without a Host restart and launch Windows Cursor through its bundled runtime."
---

# Windows CLI discovery and diagnostics

A DSH Desktop process keeps its inherited PATH even after an installer updates the machine or user PATH. After a miss, Together reads the current Windows PATH without modifying the Host environment. Explicit paths and Profile PATH overrides keep their existing precedence.

Cursor's Windows installer provides `agent.cmd` and `cursor-agent.cmd`, not necessarily `agent.exe`. Together recognizes only those script entry names, locates the adjacent official runtime, and uses its absolute argv for the version probe, ACP and quota. It does not run shell scripts or use a global Node installation. Other CLI adapters continue to resolve native executables.

The runtime probe accepts the distinct OpenCode and Copilot version formats. Catalog authentication errors use ACP's numeric code and omit arbitrary remote text; a successful version probe is independent of session authentication. See the [runtime reference](../../../../docs/README.md#understand-the-implementation).
