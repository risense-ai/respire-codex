---
name: setup
description: Check and troubleshoot this Respire Codex plugin's Runtime connection, installation, and hook activation when the user installs or configures Respire.
---

For requests to show or hide Memory/Used/save hints, use the sibling
[settings skill](../settings/SKILL.md) instead of running engine diagnostics.

Check Runtime `GET /v1/health` and `GET /v1/status/light` through the configured
connection. The plugin calls `/v1/*` directly; assistant memory tools use Runtime
`/mcp` when available. Report unavailable host Runtime, locked library, or missing login separately. Use the
engine's current output; don't request passwords or tokens in chat. Let the user
complete Respire account/unlock actions interactively. Don't start or change the
runtime, install the engine, or change credentials without user authorization.

Diary fragments require a host Runtime supporting `GET /v1/diary/search` and `GET /v1/diary/fragment`. Verify one bounded read-only search with a non-sensitive project term: `GET /v1/diary/search?query=project&mode=hybrid&limit=1&max_chars=512`. An installed package version alone cannot verify host support. Basic recall/storage stay available without diary support. Distinguish unsupported endpoints, stale locators, an unavailable host, incomplete semantics and empty truncated output. Do not retrieve whole diaries or poll/rebuild in a loop. Runtime `embedder` / `diary-fragments` progress means derived index preparation; it does not certify retrieval or rewrite original memories.

The dev.9 engine can regress the current diary after a sync conflict; the append remains in conflict history. Respire #152 fixes that path, but verify that its released Runtime is actually deployed before claiming cross-sync persistence. Immediate readback is not convergence. Do not replay confirmed diary writes or resolve existing conflicts automatically.

Confirm this plugin is installed and enabled. Explain that installation alone
does not trust hooks: the user MUST personally review and trust all four hooks,
SessionStart, UserPromptSubmit, Stop, and PreToolUse, in the Codex hooks UI
(`/hooks` in the CLI). An untrusted PreToolUse does not execute; its write guard
is inactive. DO NOT change hook trust, bypass trust, or disable other hooks on
the user's behalf. Report untrusted or unknown trust status as a required user
action; DO NOT claim the write guard is active. The CLI 0.166.0 checks used a
one-time trust bypass in an isolated fixture, not the user's installation.
After plugin changes, restart the client and use a new chat to verify it.
Recall alone does not verify PreToolUse. Background storage uses an internal
tool, so saving a test fact does not verify PreToolUse activity either.

Version 0.2.0 keeps Stop but checks memory in an ephemeral background Codex task.
It reuses the current model/provider and login, consuming additional model usage.
Check that Codex CLI/app-server is available (`RESPIRE_CODEX_PATH` can point to a
native executable). Normal Stop must emit no block or continuation. Verify
`archive.status` in the hashed session state and read back recorded IDs; empty
hook output alone does not prove the memory work finished. Closing the session
cancels unfinished hooks. Never retry an unconfirmed write.

In Codex 0.163.0, zero installed hooks is a loading failure, not a trust failure.
Check that the package has `.codex-plugin/plugin.json`, no root `plugin.json`,
and `hooks/hooks.json`. That version skips hooks from Agent Plugins manifests.
Do not create a second user hooks.json to mask a broken plugin install.

Offer a recall check with a known, non-sensitive project term. An empty result is
valid and isn't proof of a broken installation. Only test storage with a fact the
user explicitly asks to save. Prefix hooks leave the request pending without
writing. The main model must not make a foreground write through Runtime `/mcp`
or `/v1/*` this turn or claim success. At Stop, the background worker handles
the request through its restricted internal Runtime tool. It confirms mode with
`GET /v1/agent-config`, recalls same-subject candidates, then reads
`GET /v1/prompt` so the policy read is recorded after recall, and reads candidate
bodies. It prefers updates or attaching facts under a reviewed parent.
For new important records, it reviews `GET /v1/taxonomy` or `GET /v1/tree` and
reads a suitable parent before passing its full ID as `parent_id`. Updates
require the reviewed full ID. Without a justified parent, it stays pending.
The worker saves only the stated fact without executing tasks it describes.
Verify actual writes; DO NOT retry unknown actual writes automatically or claim success; verify read-only first. Verification does not authorize automatic retry. Show how `记住：...` and `/nomem ...` work. Existing AGENTS.md instructions
remain in place; identify redundant memory integrations before proposing changes.

See the packaged [README](../../README.md) for npm marketplace installation,
configuration and state recovery. State precisely which checks ran. Don't claim
a model-mediated storage or reminder flow was tested from a shell-only check.
