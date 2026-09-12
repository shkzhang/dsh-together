# Agent Note: A model keeps its own brand, and the reviewer panel uses shipped controls

Status: implemented

English | [中文](2026-09-13-federated-harness-brand-and-settings.zh.md)

## Problem

Three client defects shared one cause: something that belongs to the model was taken from the Harness instead.

- GLM rendered the retired ChatGLM mark rather than Zhipu's own logo, because `icons.ts` mapped the `glm` fragment to a `chatglm-color.svg` icon no longer in use by the vendor.
- Every Claude Code answer showed the Claude mark. Two separate facts produced that: the badge stacked the Harness mark over the model's, so the route's brand dominated a DeepSeek or GLM answer; and the Claude CLI reports `model: "<synthetic>"` on the messages it writes itself — including the gateway error notice — which the mapper recorded verbatim, leaving the answer with no model of its own.
- The auto-approval panel used checkboxes for its switches and free-text fields for the provider and model, though the deployment already knows both.

A fourth report was a symptom rather than a defect: a Claude Code turn could sit for minutes with no output. Reproduced with `deepseek-v4.1-flash` on the Claude route — the inference gateway answers `503 Account selection failed: no available OpenAI accounts supporting model: deepseek-v4.1-flash (pool=0)`, the CLI retries that rejection for about three minutes, and only then does the turn fail. Nothing was hung; the retry window is the CLI's, and the plugin already surfaced the gateway's words when they arrived.

## Decision

**The mark is the model's; the route is written beside it.** `HarnessModelMark` draws one mark — the model's own family, falling back to the Harness only for a model no family claims — and `HarnessBadge` prints the routing product after the model name (`GPT-5.6 Luna Codex`), localized through the plugin dictionary.

**Zhipu's own asset.** `zhipu-color.svg` (lobe-icons' Zhipu mark, `#3859FF`) replaces `chatglm-color.svg`; `glm`, `zhipu`, `chatglm`, and `bigmodel` all resolve to it.

**A synthetic message keeps the turn's model.** `productModel()` drops an empty or `<synthetic>` id, and the projector's fallback is the model the turn was asked for rather than the `` `${harness}:native` `` placeholder.

**Shipped controls, discovered routes.** The panel's two switches use the shipped `Switch`; provider and model are selects whose options come from the settings route's new `providers` field, built by the host from `ctx.llm.listProviders()` and `listModels()`, cached for one minute. A stored value the catalog does not advertise is kept as its own option, so a hand-configured route is never dropped.

**A gateway rejection ends the turn on the gateway's words.** `claudeApiFailure` recognizes the CLI's error notice (`API Error: 5xx`, or `no available … accounts supporting model`) in an assistant message and the provider closes the turn there. It cannot shorten the CLI's own retry (the notice arrives after it), but it guarantees that a rejection never becomes a silent wait: the reply and the failure row carry the model id and the endpoint.

## Consequences

A reply now names the model that answered and the product that ran it, and a GLM row carries Zhipu's mark like every other vendor's. The reviewer panel matches the shipped settings look and offers the routes the deployment actually composes; its selects degrade to the stored value when discovery fails or the provider cannot be reached. A Claude turn that the gateway refuses still takes the CLI's retry window, but ends with the gateway's own explanation instead of an unexplained wait — the fix for that latency belongs to the model id or the gateway's account pool, not to the plugin.

## Verification

Plugin typecheck, build, and 102 cases pass, including the Zhipu asset and the synthetic-model mapping. Live on the web client: the permission menu lists `自动审批` with the injected shield; the settings panel renders two sliders and a provider select holding `sub2api` and `DeepSeek (deepseek-official)` with eight models discovered for the selected provider; an answer badge on the Codex route reads `OpenAI · GPT-5.6 Luna Codex`. The Claude route reproduced the gateway rejection: `API Error: 503 … supporting model: deepseek-v4.1-flash (pool=0)`, appearing in both the reply and the turn failure after roughly three minutes.
