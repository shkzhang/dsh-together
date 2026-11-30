# Agent Note: Managed CLI installation

Status: implemented

English | [中文](2026-11-30-managed-cli-install.zh.md)

Together's runtime settings can stage an official CLI on the same Host. A plan uses the current official release metadata, shows its exact version and source, and needs a short-lived, single-use confirmation before downloading. An authenticated local browser or the official Desktop proxy may request installation. The client sends only a known Harness ID and the confirmation ticket; it cannot send commands, paths, or URLs.

System Codex, Copilot, OpenCode, and Grok use the official native npm artifacts with publisher-provided SHA-512. Antigravity uses Google's platform manifest and SHA-512. Cursor uses the immutable build path published by the platform installer; the installer text is read as data, not executed. Cursor does not publish a separate digest in these installers. Neither npm nor an installer shell is required. The extractor rejects absolute paths, traversal, links, and special entries before unpacking into private staging.

A staged candidate must report the pinned version and complete ACP or app-server initialization without a prompt. Account sign-in and model listing are separate. Activation atomically selects the new path for future launches; already running turns continue using their original executable. A failed verification leaves the previous runtime selected. An existing explicit Profile or user path has priority. On an unsupported platform, use the vendor installer and refresh runtime status.
