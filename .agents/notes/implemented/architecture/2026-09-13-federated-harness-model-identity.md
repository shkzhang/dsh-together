# Agent Note: A reply is branded by its model, and the reviewer panel is a settings page

Status: implemented

English | [中文](2026-09-13-federated-harness-model-identity.zh.md)

## Problem

Three things read wrong in the client. GLM carried the retired ChatGLM avatar rather than Zhipu's own mark. Every answer on the Claude Code route showed the Claude mark even when the route ran DeepSeek, GLM, or an Anthropic model, while the model selector showed the right brand — the badge stacked the Harness mark over the model's, and a reply whose CLI message carried the SDK's `<synthetic>` marker recorded no usable model at all. The reviewer panel also ignored the shipped settings language: checkboxes for its two switches, and free-text fields for the provider and model the host already knows.

## Decision

**The model is the subject; the route is named in words.** The answer badge draws the model's own brand (falling back to the Harness only when the model names no family the plugin knows) and prints the routing product beside the model name — `GPT-5.6 Luna Codex`, `Claude Opus 4.6 Claude Code` — instead of stacking a second logo. `HarnessModelMark` is now one mark, and the badge reads the route label from the plugin dictionary.

**A synthetic message keeps the turn's model.** The CLI marks the notices it writes itself with `model: "<synthetic>"`; the mapper now ignores that value and the projector falls back to the model the turn was asked for, so an error notice still shows the model that produced it rather than a blank.

**Zhipu's own mark.** `chatglm-color.svg` is replaced by `zhipu-color.svg` (lobe-icons' Zhipu asset, brand `#3859FF`), and `glm`, `zhipu`, `chatglm`, and `bigmodel` all resolve to it; a test pins the asset so the retired avatar cannot come back.

**The reviewer panel uses the shipped controls.** Both switches are the shipped `Switch` (a slider, not a checkbox), and the provider and model are selects fed by the host: `GET /api/federated-harness/auto-approve` now answers with `providers`, discovered from `ctx.llm.listProviders()` and `listModels(provider)` and cached for a minute so opening the panel does not repeat discovery. A stored value the catalog does not carry stays as its own row, so a hand-configured provider or model is never dropped.

**A gateway rejection ends the turn on the CLI's own words.** `claudeApiFailure` reads the CLI's error notice out of the assistant text (`API Error: 5xx`, or the gateway's "no available … accounts supporting model") and the provider ends the turn there instead of waiting for the process to exit. The same text already reaches the failure row, so a Claude-route turn that the gateway refuses now names the model and the endpoint instead of looking silent.

## Consequences

A reply says which model answered and which product ran it, without a Harness logo standing in for a model it never served. The reviewer panel matches the shipped settings look and offers the routes the deployment actually composes; its selects degrade to the stored value when discovery fails, and the periodic GitHub-shaped `unrecognized_model` warning the Claude CLI prints for non-Anthropic ids stays a log line rather than a failure — the gateway, not the CLI's catalogue, decides whether a model can run.

## Verification

Plugin typecheck, build, and 102 cases pass (new: the Zhipu asset, the synthetic-model mapping, the gateway-failure reader). Live on the web client: the settings panel shows two sliders and a provider select holding `sub2api` plus `DeepSeek (deepseek-official)`, with eight models discovered for the selected provider; the permission menu keeps its shield on `自动审批`; an answer badge on the Codex route reads `OpenAI · GPT-5.6 Luna Codex`; and a Claude-route turn that the inference gateway refuses reports `API Error: 503 Account selection failed: no available OpenAI accounts supporting model: deepseek-v4.1-flash` in both the reply and the turn failure, after the CLI's own retry window.
