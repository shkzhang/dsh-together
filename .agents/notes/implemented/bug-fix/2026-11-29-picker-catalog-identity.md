# Agent Note: Preserve provider identity and native picker order

Status: implemented

English | [中文](2026-11-29-picker-catalog-identity.zh.md)

The DSH directory identifies a selection by provider and model, not model ID alone. The picker keeps that identity on each row so equal IDs do not share a highlight or route to whichever provider appears first. With several providers, the provider label takes priority over the duplicate-name disambiguation used by external Harnesses.

When ACP exposes both catalogs, the modern model options define row order and names. The legacy list supplies additional rows and reasoning aliases, not the order of the modern picker. Antigravity CLI 1.5.20 lists Orchestrator (Neon, Carbon, Argon) independently and does not advertise a thought-level option after selecting any of those three in a temporary ACP session. The picker does not reuse another model's levels.
