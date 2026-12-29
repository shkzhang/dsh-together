# Identify pnpm blockers without guessing the update target

Implemented · English | [中文](2026-12-30-self-update-policy-diagnosis.zh.md)

## Problem

DSH can disable Together before `pnpm remove` resolves other dependencies in the profile. `ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED` can give a count without a single package name. Neither the selected target nor the version to restore identifies the dependency that failed.

## Behavior

The update window reports the failing step. A policy refusal stops file-lock retries. On removal failure Together checks whether the previous version is intact and re-enables it when possible. A failed check leaves manual recovery available. Self-update, individual extension operations and batch sync never substitute a target for missing package names.

For unnamed removal conflicts with a count, the authenticated diagnostic takes no paths or package arguments. It uses the active `profileContext` launcher, exact non-Together pins missing from the lockfile and cached npm metadata. A temporary workspace runs strict offline resolution without installing packages or running lifecycle scripts. The check depends on the bundled pnpm invocation and the v12 cache layout. Missing evidence, partial lists and mismatched counts leave only the original diagnostic and normal recovery controls.

Only a user action can add exclusions. The host reruns the offline check and requires the same exact set before admitting versions outside the old lockfile. It rejects a concurrent change to the profile manifest, lockfile or workspace during the check.

## Verification

Tests cover log ownership, rollback, incomplete diagnostics, same-origin access and stale findings. With a profile copy and Desktop pnpm 11.28.5, offline lockfile-only removal reported four unnamed conflicts. The probe identified CC Switch and its three platform packages at 0.4.4. Excluding just those versions in the copy let the same removal check finish. This does not test a live Desktop update.
