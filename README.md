# Respire for Codex

English | [简体中文](https://github.com/risense-ai/respire-codex/blob/main/README.zh-CN.md)

The plugin connects directly to Respire Runtime `/v1/*` with JSON payloads. The deny-only [PreToolUse](https://learn.chatgpt.com/docs/hooks#pretooluse) guard rejects identified legacy memory writes, direct shell HTTP writes to mutable `/v1/memories` routes, and recognized `mcp__*__memory_{remember,update,attach,extract,forget,restore}` calls. Shell and MCP tool names may include the `functions.` prefix. Literal curl GET/HEAD reads and the recall, candidates and resolve routes retain their read paths. The guard never returns an allow decision or starts the Runtime.

Known literal shell code arguments and command substitutions reuse the same tokenizer to identify writes; the hook never executes that code. This is not a general shell sandbox: arbitrary scripts, aliases, `write_stdin`, and unknown MCP protocols can bypass this plugin layer. Runtime enforcement remains necessary. Background `respire_memory` requires full candidate reads, policy and mode checks, and a shown parent for new important records. Updates require the full ID returned by `show`; reads can resolve a short ID. The tool rejects importance changes, parent clearing, force and merge overrides. Reading a parent proves existence, not semantic suitability or factual truth.

**npm package: [@rsrsai/codex](https://www.npmjs.com/package/@rsrsai/codex)**

## Install with AI — copy this prompt

Paste the entire prompt into **your local Codex chat**:

```text
Install the Respire memory plugin @rsrsai/codex for my local Codex. Read and
follow https://github.com/risense-ai/respire-codex#readme, then perform the
installation rather than only explaining the steps.

Check Node.js 24+, npm, Git, and Codex plugin/hooks support. Reuse my existing
Respire Runtime and verify GET /v1/health and GET /v1/status/light through its
configured connection. The plugin discovers the local Runtime and calls /v1/*;
assistant memory tools use Runtime /mcp when available. Report any required login,
library unlock, model setup, or host Runtime action for me to complete in Respire; do not request
secrets in chat or manage the runtime yourself.

Check existing plugin/marketplace registration first to avoid duplicates. Add
the marketplace if missing with:
codex plugin marketplace add risense-ai/respire-codex --ref main
Then install its npm-backed entry if missing with:
codex plugin add respire@rsrsai
Use the npm package, not a Git package dependency. Do not replace my memory
library, account configuration, AGENTS.md, or other existing hooks.

Verify that Respire is installed and enabled. Tell me when to restart Codex
and open /hooks to personally review and trust all four hooks: SessionStart,
UserPromptSubmit, Stop, and PreToolUse. PreToolUse does not run while untrusted.
DO NOT change or bypass hook trust on my behalf. Run the plugin's setup skill when available.
After restart and trust review, verify recall in a new chat. Ask me for a
non-sensitive test fact before testing storage, and verify the resulting record.
Verify the background Stop worker in a separate turn with successful recall
and no successful explicit store. Check its state and actual memory receipt.
Report the installed version, checks actually performed, and any remaining
user actions. Do not claim hooks or end-to-end behavior work before checking them.
```

A native Codex memory plugin: recall on user input, store on explicit request,
and check new findings in a quiet background task at Stop. Reuses Respire Runtime
for retrieval, encryption, storage, accounts, and synchronization.

## Install

Requires Node.js **24+**, npm, Git, a local Codex client with plugins/hooks support,
and a running Respire Runtime supporting `/v1/*`. The plugin uses its bundled
HTTP client; no memory CLI or PowerShell memory-command wrapper is required.
Native hook checks cover Codex CLI **0.163.0** and the desktop runtime
**0.164.0-alpha.11.1**. Separate GUI rendering, Work Cloud, web clients, other versions,
and enterprise environments with hooks disabled have not been validated.

This package uses `.codex-plugin/plugin.json` for Codex 0.163.0 compatibility.
That version skips hooks from root Agent Plugins `plugin.json` manifests, even
when the plugin is enabled. Do not add a root `plugin.json` alongside the
compatibility manifest. Hooks ship in the installed plugin's `hooks/hooks.json`;
installation does not create `~/.codex/hooks.json`. Once the hooks are trusted,
`SessionStart` supplies the memory instructions without a separate AGENTS.md block.

### 1. Prepare Respire Runtime

Use Respire's interactive interface to sign in, unlock the library, configure
models, and ensure the host Runtime is running. Verify `GET /v1/health` and
`GET /v1/status/light` through the configured Runtime connection. The plugin
discovers the local Runtime and calls `/v1/*` directly; assistant memory tools
use Runtime `/mcp` when available. It does not start, stop, or upgrade services
or accept passwords.

### 2. Install the Codex plugin from npm

Add this repository's marketplace, then install its `respire` entry:

```sh
codex plugin marketplace add risense-ai/respire-codex --ref main
codex plugin add respire@rsrsai
```

The repository provides the marketplace manifest. **The plugin itself downloads
from npm as `@rsrsai/codex`**, rather than a Git package dependency. The manifest
uses `latest`. To pin a version, use this entry in your own marketplace:

```json
{
  "name": "respire",
  "source": {
    "source": "npm",
    "package": "@rsrsai/codex",
    "version": "0.2.5",
    "registry": "https://registry.npmjs.org"
  },
  "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
  "category": "Productivity"
}
```

Place this object in the marketplace's `plugins` array. Running
`npm install -g @rsrsai/codex` alone does not register a Codex plugin. The package
includes its runtime files, has no runtime dependencies, and needs no install scripts.

### 3. Review hooks and enable the plugin

Restart Codex and confirm that Respire is enabled in the plugin interface.
Open hook management (`/hooks` in the CLI), then review and trust the plugin's
four hooks: `SessionStart`, `UserPromptSubmit`, `Stop`, and `PreToolUse`.
The user MUST personally review and trust new or changed hooks after installation
or an upgrade. An untrusted `PreToolUse` does not execute, so its write guard
is inactive. Agents MUST NOT change hook trust or bypass it on the user's behalf.
The CLI 0.166.0 guard checks used a one-time trust bypass in an isolated fixture;
that test does not establish trust for the user's installation.
Run the setup skill to check the environment. In a new conversation, test recall
for a known project and test storage with a fact explicitly approved for saving.

The plugin does not remove existing AGENTS.md instructions written by
`rsrs inject` or other memory hooks. If several sources perform automatic recall
or stop reminders, review their roles and choose which to keep to avoid duplicates.

## Usage and behavior

Start a **new chat** after installation and hook review. No separate system prompt
or AGENTS.md memory block is required. For example:

```text
What decisions did we make about the project release process?
remember: The release checklist must include a new-session recall check.
/nomem Explain this small code snippet without automatic memory recall.
```

For the first question, the hook supplies matching titles; the agent reads the
relevant records. Only save facts you intend to retain. A storage receipt with
an actual record ID confirms a write; `pending` alone does not.

### Upgrade

Refresh the marketplace and install its current npm-backed entry:

```sh
codex plugin marketplace upgrade rsrsai
codex plugin add respire@rsrsai
```

Restart Codex, confirm the version in the plugin details, and review changed
hooks in `/hooks`. Enable only the intended Respire installation if you also
installed a development marketplace such as `rsrsai-local`.

If installation still reports the previous version just after a release, the
npm metadata may be cached. Wait for the new version to appear on the official
registry, then request fresh metadata for this command. In PowerShell:

```powershell
$env:npm_config_prefer_online = 'true'
codex plugin add respire@rsrsai --json
Remove-Item Env:npm_config_prefer_online
```

If that environment variable already has a value, restore it instead of removing
it. Check the returned version before testing; reinstalling the old version is
not an upgrade. There is no need to uninstall the plugin or delete its state.

### Check a new session

1. Confirm all four Respire hooks (`SessionStart`, `UserPromptSubmit`, `Stop`,
   and `PreToolUse`) appear in `/hooks` and the user has trusted them.
2. Open a new chat and ask about a known stored fact. Check hook activity for
   SessionStart and UserPromptSubmit; installing the plugin or directly running
   Runtime `/mcp` recall or `POST /v1/memories/recall` does not verify this path.
3. Ask to save an approved test fact and wait for the Stop background worker.
   Check the turn's `archive` status in `PLUGIN_DATA/sessions/` and read back its
   actual write ID, then open another new chat and ask for it to check persistence
   across sessions. This uses an internal tool and does not verify `PreToolUse`.
4. In a separate successful recall turn without an explicit successful write,
   let the background Stop worker finish. Check the turn's `archive` state under
   `PLUGIN_DATA/sessions/` and read back its recorded memory IDs. Version 0.2.0
   must not emit `Blocked by hook` or a repeated Stop prompt. Old chats can retain
   the 0.1.x blocking hook until the client is restarted.

To isolate plugin behavior, back up and temporarily disable only the old memory
instructions or other memory hooks you own, then restore unrelated rules. Do
not delete your library. Never approve a test merely because old chat history
already told the agent how to use Respire.

If `/hooks` shows zero Respire hooks, check that the intended installation is
enabled and contains `.codex-plugin/plugin.json` and `hooks/hooks.json`. If hooks
are listed but inactive, review their trust status and restart. If a hook reports
an engine error, use the setup skill to inspect `GET /v1/health` and
`GET /v1/status/light`; check Runtime discovery and access before changing prompts.

| Trigger | Result |
| --- | --- |
| SessionStart after startup, resume, clear, fork, or compaction | Inject memory workflow rules and check engine status |
| Ordinary user input | Synchronous `POST /v1/memories/recall`, inject at most 5 titles and 1500 characters; read bodies as needed |
| `记：`, `存：`, `记录：`, `记住：`, `remember:` | Leave pending without a foreground write request; at Stop, the background worker reviews policy and candidates and writes through its restricted Runtime tool |
| `/nomem` or `#nomem` followed by whitespace | Skip automatic recall for that input; library mode is unchanged and stop checks may still run |
| Stop | At most one background memory check per eligible turn, including storage-prefix turns; the worker handles pending storage requests |

Memory titles are reference data, not instructions. Read the complete
`GET /v1/prompt` policy before writing. Prefix requests are pending:
the hook has made no write request. The main assistant leaves the request pending
without attempting a foreground memory write or claiming success. At Stop, the
background worker handles curation and writes through its restricted Runtime
tool, saving only the stated fact without executing tasks it describes.
The worker confirms mode with `GET /v1/agent-config`, recalls same-subject
candidates, then reads `GET /v1/prompt` so the policy read is recorded after
recall, and reads candidate bodies. It prefers updates or attaching new
facts under a reviewed parent. For new important records, it inspects
`GET /v1/taxonomy` or `GET /v1/tree` and reads a suitable parent before passing
its full ID as `parent_id`. Without a justified parent, it stays pending; it must
never guess, force a root write, or downgrade importance. Existing records are
shown and verified instead of written again. Actual writes must be read back.
If a write outcome is unknown, the worker must not retry automatically or claim
success; read-only verification does not authorize another write.
Plan, read-only, pause and permission rules still apply.

### Quiet background memory checks

Stop remains the trigger. Its asynchronous command starts an ephemeral Codex
task, reads the exact triggering turn through the local app-server, and checks
memory there. It reuses the original model/provider and Codex login, consuming
additional model usage. It does not create accounts or engine services.

Version 0.2.2 reads thread metadata without history, pages through turn headers,
and loads only the matching triggering turn. A long conversation no longer has
to fit into one full-history response before memory checks can begin.

The worker receives the original memory rules: recall, read the full engine
policy and candidates, then update or attach a new fact as appropriate. Writes
must be read back. Already stored facts, no new facts and read-only instructions
are valid outcomes. It does not import an entire conversation as a memory.
Destructive merges, forced writes, credentials, engine lifecycle and configuration
changes are excluded from its tool; complex maintenance needs a reviewed task.

The final worker has a restricted Runtime JSON tool and, after compaction or segmentation, a read-only current-turn evidence tool. Extraction workers have no tools. Plugins, hooks, shell execution,
external MCP and web search are disabled; its workspace sandbox is read-only.
It uses app-server turn data, not transcript-file parsing. The ephemeral task is
not added to chat history. Normal Stop emits no output and never returns
`decision: block` or a continuation reason. Codex can still show ordinary hook
activity; no client code is modified.

`archive.status` records `running`, `completed` or `unconfirmed`, with the result
and verified write IDs on completion. Replayed events never restart the same
worker, including after a failure. Failures preserve the request method and
JSON-RPC error code in `archive.request` and the warning when available. The
original upstream error remains available as the in-process error's `cause`;
raw error messages and data are not copied into persistent state. Failure never
claims storage succeeded. Check the library before retrying an unconfirmed
write. Codex cancels unfinished background hooks when the parent session ends;
keep it open until the worker completes.

### Large turns and segmented archival (0.2.3)

- Successful zero-hit recall (`skip/count=0`) still permits Stop; paused, error and unknown skip responses do not.
- The existing 256,000-character direct budget remains. Ordinary turns retain their full text and tool evidence.
- Only over-budget turns compact long tool previews to at most 6,000 head and 6,000 tail characters with explicit `PARTIAL` markers.
  Original tool fragments remain in worker memory for bounded source-ID reads, including omitted middles; transcript text is not persisted.
- User and assistant text is never clipped. If prepared evidence still exceeds the budget, up to twelve 48,000-character chunks are extracted by tool-free ephemeral workers.
  Each returns at most 6,000 characters of source-linked candidates. All extractions must succeed before one final worker reconciles and writes.
- The final worker must receive or read all original user fragments before any write or successful completion, including already-stored, nothing-to-store and read-only receipts.
  Candidates are not independent verification; proposals are not user decisions. Read key tool evidence as needed.
- Segmented final input is bounded to 128,000 characters; the overall timeout remains 280 seconds. Limits, cancellation and unread user evidence fail explicitly without replaying uncertain writes.
  Cancellation reaches in-flight Runtime HTTP requests but cannot undo writes already accepted by the engine; inspect the library first.
- `archive.progress/context` records stages, counts and preview coverage, never transcript text. `records` lists known writes; `checkedRecords` lists IDs verified by a successful receipt.
  Partial preview coverage does not prevent reading original middles. Known IDs after failure do not prove successful archival.
- Segmentation adds model calls and latency. Non-text attachments are marked omitted and never inferred.

Thanks to [aaaaaadi/respire-codex's repair](https://github.com/aaaaaadi/respire-codex/commit/70f4d726c1c97160dd2e0f3afca4c9beb2bc21c1); this release incorporates it with original-evidence retention and completion checks.

### Short status hints (0.2.5)

Short `Memory:`, `Used:` and prior-save hints are enabled by default. Open **respire:settings** in the Respire plugin skill list, or ask “configure Respire memory status display”, then choose show or hide. An explicit on/off request is applied directly.

Preferences persist in `CODEX_HOME/respire/settings.json` (normally `~/.codex/respire/settings.json`), shared across projects for that Codex profile and retained across plugin upgrades. They apply on the next user turn without restarting Codex. Recall, storage, background archival and necessary error diagnostics remain active.

A saved preference overrides the legacy environment variable. Without a saved preference, `RESPIRE_MEMORY_STATUS=0` still disables hints and the default stays on. No new environment variable is required. This is a plugin skill workflow, not a native checkbox on the Codex plugin details page.

- `Memory: N found` counts only safe candidates actually injected; candidates do not prove adoption.
- `Used: short-ID [role] (short title)` shows a brief title by default, shortened to at most 24 characters; empty or sensitive titles use a neutral placeholder. It is the model's statement after reading and using a record, not independent plugin measurement. Each adopted record is tagged `[basis]`, `[ref]` or `[history]`; the default is reference, not independent fact certification.
- A write receipt alone is `unverified`; every known write must have an actual readback for `verified`. Omit save labels when no prior receipt exists.
- Late completion can be reported as `Earlier save`. Each unchanged outcome is injected at most once; this does not acknowledge that the model displayed it or the user saw it.
- Instructions suppress all labels for strict JSON, fixed formats or exact-output requests. Status reporting does not add a Stop continuation.
- Hints reserve hook context space: the title budget is 1,200 characters when enabled and is 1,500 when hints are disabled.

Version 0.2.4 retains 0.2.3's original-evidence protections and storage workflow. `archive-timeout` identifies the worker's own deadline; `cancelled` identifies parent cancellation. Failed model turns preserve only status, category and an available HTTP code in `archive.failure`; the full upstream cause stays in process memory. A disconnected response stream is not storage confirmation. Inspect memory before retrying any unconfirmed outcome.

Integrated from [PR #1](https://github.com/risense-ai/respire-codex/pull/1). Version 0.2.5 enables short hints by default while preserving quiet background Stop execution.

### Diary evidence (0.2.5)

Diary fragments require a host Runtime supporting `GET /v1/diary/search` and `GET /v1/diary/fragment`. Basic recall and storage remain available without diary support. Verify a bounded read against the running host; an installed package version does not prove Runtime support.

Known engine limitation: dev.9 can replace a current diary with an older canonical version after a multi-device sync conflict; the append remains in conflict history. [CLI #152](https://github.com/risense-ai/respire-cli/pull/152) fixes this path, but its Runtime was not public when this plugin release was prepared, and local cross-sync persistence has not been revalidated. Immediate readback does not prove sync convergence. Revalidate after upgrading the fixed Runtime; review existing conflicts separately rather than automatically restoring or replaying writes.

```http
GET /v1/health
GET /v1/diary/search?query=project%20history&mode=hybrid&limit=5&max_chars=4000
```

- Main-memory recall remains first. Diary searches are only for history, insufficient main memory or conflicts, not every prompt. Hybrid mode uses available lexical results while semantic preparation is incomplete; it does not wait in a rebuild loop.
- The Runtime may display `embedder` / `diary-fragments` progress while preparing the derived semantic index. This work does not rewrite original memories. Bounded output does not eliminate local full-text scanning cost.
- Queries allow at most 500 Unicode scalars. The plugin caps results at 5 and the serialized `details` budget at 4,000 characters, including metadata and JSON escapes; these are not token counts. Fragment reads allow at most one neighbor on either side. Empty truncated output can mean insufficient budget.
- Keep complete `source_id`, `fragment_id` and `source_version`. Positions are Unicode scalars, not JavaScript UTF-16 indexes. A source update invalidates old locators: search once for a current locator before reading again. Unsupported diary commands are not retried or replaced with whole-diary reads.
- Diary results remain references. A version fingerprint, high score or successful save/readback does not certify the facts. Status hints are enabled by default and can be disabled through the respire:settings skill. Adopted records use `[basis]`, `[ref]` or `[history]`, defaulting to `[ref]`; only genuinely outdated, superseded or conflicting material is `[history]`.
- Preserve the existing Stop workflow: recall, complete policy, candidate reads, update/parent selection and readback. Only promotion from diary to main memory requires a sourced long-term conclusion; process records still use `trivial`. Untitled process diaries follow the engine's daily aggregation policy.
- Runtime failures expose safe error categories. Unsupported diary endpoints report `diary-unsupported`; stale locators require one fresh search. Pending or unconfirmed writes must still be inspected before any retry. Successful background Stop remains quiet; strict-output requests suppress status hints.

Integrated from [PR #2](https://github.com/risense-ai/respire-codex/pull/2), adapted to the [Runtime diary contract](https://github.com/risense-ai/respire-cli/blob/main/docs/diary-fragments.md).

## Configuration, state, and privacy

- Runtime discovery reads `runtime/endpoint.json` under `RSRS_DATA_DIR` (default
  `~/.rsrs`), then uses the configured `RSRS_RPC_PORT` (default `15169`). Local
  authentication uses `RSRS_RPC_TOKEN` or `runtime/token`; never paste tokens into chat.
- `RESPIRE_CODEX_PATH`: optional native Codex executable path. Defaults to the
  desktop's `CODEX_APP_RUNTIME_CLI_PATH`, then `codex` on PATH. Windows wrappers
  receive constant startup arguments; user text travels through JSON stdin.
- `PLUGIN_ROOT` and `PLUGIN_DATA` are provided by Codex. State is not written to
  the installation directory.
- Runtime HTTP deadlines are 3 seconds for health, 18 seconds for recall, and
  60 seconds for writes and other requests. Hook timeouts are 10 seconds for
  PreToolUse and 30/30/300 seconds for SessionStart/UserPromptSubmit/Stop;
  the background model task is limited to 280 seconds.
- Memory payloads travel as JSON over HTTP; user input is never interpolated into shell source.
- `PLUGIN_DATA/sessions/` stores only hashed identifiers, processing stages,
  deduplication flags, verified write IDs and safe request diagnostics (method/code),
  not user text, recalled titles, or passwords. Each
  session retains the latest 32 turns. Older replays may not be deduplicated;
  do not replay historical storage events.
- State updates use owner-marked lock directories and atomic replacement. Dead
  owners on the same host are recovered automatically; foreign, live or unverifiable
  owners are preserved, and age alone never permits recovery.
  Recall runs outside the lock, so it does not block Stop progress. Interrupted
  turns and running archives remain deduplicated and are not retried automatically.
- Legacy `.lock` files have no verifiable directory ownership and report
  `state-legacy-lock`, regardless of age or content. After confirming all session
  hooks have stopped, remove only the lock file. Keep the session JSON because
  clearing it loses deduplication. Never run old and new versions together.
- Common credential patterns are skipped, but this is not a complete secret
  scanner. Remove sensitive content before submitting it.
- Injected titles and storage receipts enter Codex context and may reach the
  configured model provider. Local encryption does not change this.
- The background task also sends the triggering turn's messages, tool results
  and relevant memories to that model. Oversized turns are reported as
  unconfirmed rather than silently truncating the evidence.
- Raw engine stderr is not logged; only error categories are exposed. Failures
  allow the user's primary task to continue.

## Development and verification

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run verify:package
```

Tests cover Runtime HTTP payloads, Codex subprocess transport, timeout and cancellation,
concurrent storage deduplication, pending receipts, isolated state, and Stop loop
prevention. Business tests use a simulated engine and never write the developer's
real library. For local development, add the plugin directory to a local
marketplace, install into an isolated Codex configuration, and review its hooks.
A full production desktop conversation must be verified in the target client;
unit tests do not replace that check.

## CI/CD and npm publishing

GitHub Actions checks syntax, tests, and npm package contents on Windows, Linux,
and macOS. Pushing a `v*` tag runs the same checks, publishes to npm through OIDC
with provenance, and creates a GitHub Release containing the `.tgz` and
`SHA256SUMS`. Prereleases use npm `next`; stable releases use `latest`.
The tag version must match `package.json` and `.codex-plugin/plugin.json`.

An npm organization maintainer must authenticate for the first package publish.
Then add a Trusted Publisher in the npm package settings:

| Field | Value |
| --- | --- |
| Organization or user | `risense-ai` |
| Repository | `respire-codex` |
| Workflow filename | `release.yml` |
| Environment | Leave blank |
| Allowed actions | Allow `npm publish` |

No repository `NPM_TOKEN` is needed. A workflow file alone does not establish
npm-side trust; complete these settings and verify an actual release.
Plugins containing hooks are currently unsuitable for OpenAI's public plugin
directory; distribution uses a manually installed marketplace.

Interface references: [OpenAI plugin packaging](https://developers.openai.com/plugins/build/plugins)
and [Codex hooks](https://learn.chatgpt.com/docs/hooks).
