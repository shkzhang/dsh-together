# Agent Note: Keep public model information separate from routing

Status: implemented

English | [中文](2026-11-29-model-insight-snapshot.zh.md)

Together joins the public snapshot to catalog rows by exact model or wire ID, not display name or Harness. It leaves ambiguous IDs and unmatched variants unresolved. A chart compares one benchmark, snapshot and reported effort at a time. Publisher API prices are separate from subscription quota and never decide model selection.

The Host reads the bundled database or a newer validated local cache before checking the fixed GitHub asset. It persists each attempted check so closing a picker or restarting the Host cannot trigger a new upstream scrape. The publishing workflow owns source collection; the preview is read-only and receives an already public snapshot from the same-origin Host route.
