# Agent Note: Persistent model catalogs

Status: implemented

English | [中文](2026-11-28-model-catalog-cache.zh.md)

An external model probe can start a native CLI and wait for its account-specific catalog. Persist only successful native rows. Profile fallbacks still let a cold selector open, but must not replace a previously successful snapshot. The cache is disposable and not part of Session data.

The read response marks a restored snapshot that can be refreshed in this Host. The selector renders it before requesting `if-stale`; the Host shares the probe across clients and consumes that opportunity even on failure. Explicit refresh still reports probe failures and can retry without restarting DSH.
