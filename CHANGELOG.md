# Changelog

## 0.2.24

- Compact M18 candidates, allow prompt and recall to complete in either order, and support titleless trivial daily diaries. Verify writes by reading them back and accept `review_token` during preflight (#24).
- Reconcile ambiguous writes by checking receipts against `operation_id`, retry pre-write health checks on transient HTTP 503 responses, and clear stale phase state (#25).

## 0.2.23

- Upgrade to M18 memory governance, Runtime `candidates`/`chain`/`query-log/mark`/`expected_revision` flow, and English SSOT (#20).

## 0.2.22

- Distinguish memory recall unmatched, unused, recall failure, and body read failure statuses (#16).

## 0.2.21

- Migrate the documented engine install entry from the deprecated `@rsrsai/cli` package to `rsrs-cli` in the Chinese README; the `rsrs` command name and this plugin package are unchanged.

## 0.2.20

- Correct installation and setup guidance to list all four hooks, including PreToolUse. Users MUST personally trust new or changed hooks; an untrusted PreToolUse does not execute. Agents MUST NOT change or bypass that trust.
- Distinguish the isolated CLI 0.166.0 guard checks from trust in a user's installation. Recall alone does not verify the write guard. Guard implementation and hook configuration remain unchanged.

## 0.2.19

- Background updates MUST preserve importance; reject both option forms even after a verified diary read. Ordinary update and trivial creation paths remain available.
- Reject background update parent clearing and require every explicit replacement parent to have been shown, including equals-form options. Ordinary updates and process diaries keep their existing paths.
- Add a deny-only PreToolUse guard for directly identified rsrs remember/update shell commands: block force, parent clearing, missing important parents, unverifiable parents, and compound or dynamic writes. Parent checks use the existing client-only read path; failed checks never start the runtime or authorize a write.
- Deny recognized actual MCP memory_remember / memory_update calls whose target cannot be verified. Other MCP protocols, scripts, aliases, and write_stdin are outside this guard; engine enforcement remains necessary.
- Inspect leading and middle redirections, including file descriptors, before identifying the actual subcommand. Block explicit promotion to important until target and current-parent reads succeed within one shared five-second budget; merging remains denied even for trivial inputs.
- Extend existing executor and real-shell hook checks without adding test files. Preserve the host's permissions; successful inspection returns no allow decision.

## 0.2.18

- Replace empty lock files with atomically installed owner-marked directories; recover confirmed dead owners without deleting a replacement owner's lock.
- Recover only confirmed dead owners on the same host. Preserve foreign, live and unverifiable owners; legacy lock files always require manual confirmation regardless of age.
- Persist explicit storage's pending intent with turn registration so concurrent duplicate events consistently receive the pending handoff.
- Run recall outside the session state lock, then merge only the current turn into freshly loaded state so concurrent Stop progress and results are preserved.
- Report state-busy explicitly without hiding it behind hook-failed; interrupted turns and running archives remain deduplicated and are never retried automatically.

## 0.2.17

- Preserve mandatory candidate, parent and read-back requirements with explicit MUST/ONLY AFTER language.
- Forbid automatic retries and success claims after unknown writes; read-only verification does not authorize a retry.

## 0.2.16

- Delegate explicit prefix storage to the main assistant without an unchecked write.
- Require policy, full candidate review and a justified parent before new important storage; keep pending distinct from unknown actual writes.

## 0.2.15 — 复审整改（第四轮）：宿主取消贯通回读＋严格 id 契约＋entry.id 三方核验（PR #7 review round 4）

### Fixed

- **宿主取消覆盖回读 show（复审 P2#1）**：回读信号原为纯 `AbortSignal.timeout(remaining)`，宿主 signal（SIGINT/SIGTERM→main 的 AbortController）没有参与——show 执行中宿主取消只能等预算耗尽才结束。现在 `show` 在 `AbortSignal.any([hostSignal, timeoutSignal])` 下运行：宿主取消在 show 执行中即时终止回读（rsrs 执行器照旧杀整棵子进程树后 reject `cancelled`，回执降级 `Read-back unavailable` 且 Saved 不被吞），宿主信号 already-aborted（show 启动前已取消）同样即时生效。单元测试：宿主取消后 <1s 内出回执；集成测试（POSIX 经 `/bin/sh -c` 真实 SIGTERM；Windows 以 `process.emit('SIGINT')`——同一 EventEmitter 事件——注入取消）断言 hook 及时退出且 show 子进程树已终止。
- **严格 id 契约（复审 P2#3，zcode/dimcode 终案同款）**：`validId` 从宽松的 `^[a-f\d-]{8,}$`（纯 `--------` 也过）收紧为 `/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i`（规范 UUID 或 16+ 位 hex），并保持原生字符串校验（数字 id 不强转）——`storeText` 的 ok/warn 分支对 `summary.id` 走同一校验，畸形 id 不再进 Saved 而落入 store unconfirmed（unknown、禁自动重发），回读 show 也不会为坏 id 发起。回读核验升级为三方一致：`summary.id` 与 `details.entry.id` 均须为原生字符串且都 `===` 目标 id（summary 正确但 entry.id 为 `DIFFERENT` 或缺失 → mismatch 而非 verified）；title/content 的严格字符串检查保留。
- **POSIX 集成 stub shebang＋断言收紧（复审 P2#2，远端 CI 41299193766 已红）**：0.2.14 的集成测试已在引擎 stub 第一行补 `#!/usr/bin/env node`（POSIX chmod 后直接 exec，无 shebang 即 ENOEXEC → remember 失败 → 回执落 unconfirmed，Saved 正则断言必红）；本轮把预算断言同步收紧为 <9s（预算 8s＋清理余量），不再靠 <10s 放宽取得绿勾。
- 双 manifest（package.json 与 .codex-plugin/plugin.json）同步 bump 0.2.15。

## 0.2.14 — 复审整改（第二轮）：回读 show 由真实可中断子信号约束（PR #7 review round 2）

### Fixed

- **race→abort signal（复审 P2）**：`Promise.race`+guard 定时器只限制 `handleHook` 的等待，不终止真实子进程——show 子进程＋执行器 20s 定时器＋pipe 会把 hook 进程拖到宿主 30s 之外（复审复现：慢 remember 18s＋挂起 show 时旧码 hook 进程存活 ~38.9s）。现在回读改为 `execute(['show', id], { signal: AbortSignal.timeout(remaining - 500) })`：信号触发时 rsrs 执行器终止整棵子进程树（Windows `taskkill /PID <pid> /T /F`，失败回退 `child.kill()`；POSIX `kill(-pid, SIGKILL)` 回退 `child.kill()`），close 处理清理 20s 定时器与 abort 监听器并 reject `cancelled`，hook 归为 `Read-back unavailable` 回执后在预算内自然退出（同场景新码 ~27.6s/预算 30s；测试场景 8s 预算 ~5.5s 退出），Saved 回执不被吞；宿主取消传播（SIGINT/SIGTERM→main 的 AbortController→remember 路径）保持不变；`AbortSignal.timeout` 的内部定时器不保持事件循环。
- **集成测试（真实子进程，经实际打包入口）**：临时 stub engine（Windows 经 `.ps1` wrapper 包 node 慢脚本、POSIX 直接 shebang 脚本：remember ~1s 成功、show ~15s 挂起），`RESPIRE_HOOK_BUDGET_MS=8000`，执行 `hooks/hooks.json` 里 UserPromptSubmit 的真实 command（含带空格的 PLUGIN_ROOT）：断言 hook 进程 <10s 退出、exit code 0、stdout 回执含 Saved 与 Read-back unavailable、show 子进程 PID 已终止（Windows `tasklist`／POSIX `kill(pid,0)` ESRCH）、同 turn 重放 remember 仅调用一次（duplicate event 回执）。
- 单元测试同步改用尊重 `options.signal` 的桩（abort 时 reject，模拟真实 runRsrs 子进程），不再注入永不 settle 的裸 Promise。

## 0.2.13 — 复审整改：回读共享宿主预算＋全文核验（PR #7 review）

### Fixed

- **回读共享宿主时间预算（复审#1）**：快存 `remember`→`show` 共用 UserPromptSubmit 的 30 秒宿主预算（环境变量 `RESPIRE_HOOK_BUDGET_MS` 可覆盖，默认 30000）——预留 2.5s 输出/清理余量后剩余 <1.5s 时直接 `unavailable`，不再发起 show；show 以 `Promise.race` 包裹剩余时间（再留 500ms），race 超时按 `unavailable` 立即回执，不等待子进程（由 rsrs 执行器自身 20s 超时/宿主清理兜底），不再出现 remember+show 顺序执行超掉宿主 30s 上限。
- **verified 升级为全文核验（复审#2）**：verified 必须同时满足 `summary.id === id`（完整 id 相等）、`entry.title === sentTitle`（标题相等）、`entry.content === content`（仅剥离首尾空白的规范化后全文相等）——不再只查标题＋前 40 字包含；畸形信封（summary/entry 非对象）降级 `unavailable` 并保留 Saved 回执；id 不匹配或正文不同走 DIFFERENT 分支，文案明示可能是错误 id。
- **测试**：契约测试补反例——show 返回错误 id、前 40 字相同尾部 `TAMPERED`、正文缺失（entry.content undefined）、慢 remember＋挂起 show＋紧预算（预算内回执 unavailable；另补 race 生效场景，均断言总耗时 <6s）。
- 复审#3（双 manifest 版本不一致）已由 0e5985f 先行修复（plugin.json bump 至 0.2.12，CI 已绿），本版本同步 bump 两处 manifest 至 0.2.13。

## 0.2.12 — 审计整改：warn 写入契约＋写后回读＋agent-config 硬前置（CX-01/CX-02）

### Fixed

- **warn=已写入（CX-01/§7.1）**：`rsrs.js` 不再把 remember 的 `warn`（rc=2，已提交带警告如 parent 未解析）当错误拒绝——warn 信封携带真实 id 上送回执层；`storeText` 新增 warn 分支（`stored:true`、附错误摘要、明示不得重发），快存与后台 worker（`memoryTools`）都按已写入处理。
- **写后回读（CX-01/R11）**：快存 ok/warn 后自动 `show <id>` 核验——verified / mismatch / unavailable 如实进回执，读回失败不阻塞回执。
- **pending 转达建议动作（§7.2）**：pending 回执保留引擎 `actions` 全量（merge > attach > new），不再缩成 parent/force 两项。
- **agent-config 硬前置（CX-02）**：后台 worker 的写路径在执行器层强制要求先成功读取 `agent-config`（`mode-unconfirmed` 拒绝）——不再是仅靠提示词的软要求；plan 只读与引擎拒绝保持兜底。

### Changed

- 测试：新增「warn 写入/pending 动作/回读三态」契约测试与「写前必须 agent-config」闸门测试；既有夹具按新契约补 `agent-config` 步骤（49 → 51 全绿）。

## 0.2.11
- Archive worker prompts translated to English.
