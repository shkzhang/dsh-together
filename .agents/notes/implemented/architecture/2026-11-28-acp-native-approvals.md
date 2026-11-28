# Agent Note: Keep ACP native permissions separate from DSH approval

Status: implemented

English | [中文](2026-11-28-acp-native-approvals.zh.md)

ACP clients receive permission requests but do not establish a filesystem or network sandbox for native tool execution. Follow the split described in [T3 Code’s ACP guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md#permissions-and-terminals): use the native policy for execution and keep DSH as the answerer. Do not require a full-access preset to recover ordinary workspace chat. Do not accept strict read-only or presets that cannot answer unless the adapter can enforce their requirements.

Antigravity’s default mode keeps its normal native permission requests visible to DSH. Select it when advertised, after applying model options and before sending the prompt, including on resume. Do not enable product Auto to implement DSH automatic approval: actions approved by the product do not reach DSH. Other products retain their native settings until a product-specific mapping is known. Shared tools still run through the DSH registry policy.
