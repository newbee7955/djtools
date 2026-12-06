# 豆角 C 盘清理插件 (disk-cleaner) Implementation Plan

> **For agentic workers:** Follow TDD task-by-task. Each task ends with passing tests and clean typecheck.

**Goal:** Implement the `disk-cleaner` official plugin for 豆角工具箱 (DJTools) — including host-side path guard, offline rule library, heuristic large-file advisor, two-phase Worker Thread scanner, whitelist UAC elevated executor, transactional Junction migrator with rollback/startup recovery, policy-gated IPC/SDK bridge, and a 5-tab React sandbox UI.

**Architecture:** Plugin UI (`plugins/disk-cleaner`) runs inside a sandboxed `WebContentsView` with zero Node access, calling `window.doujiaoSDK.diskCleaner.*`. All filesystem inspection, cleanup, UAC elevation, and migration run in the Electron main process under `apps/host/src/main/services/disk-cleaner/`, gated by `disk.clean` capability restricted strictly to `id === 'disk-cleaner'` and `publisher === 'doujiao-official'`. Pure-TS modules (`path-guard.ts`, `rules.ts`, `advisor.ts`, `scanner-core.ts`, `migrator.ts`, `elevated.ts`) are tested directly via `node --test apps/host/tests/*.test.mjs`.

**Tech Stack:** Electron 45, Node 24 LTS (native TS test runner), TypeScript 5.7, React 18, Vite 7, Tailwind CSS 3, `electron-vite` 5.

## Global Constraints

- Plugin ID: `disk-cleaner`, publisher: `doujiao-official`, display name: `C 盘清理`, capability: `disk.clean`.
- `plugin:disk-cleaner:*` IPC never accepts raw path strings from renderer; only `ruleId`, `actionId`, `candidateId`, `migrationId`, or `{ scanId, indices }`.
- Scan snapshots expire after 10 minutes (`600_000 ms`).
- Default clean behavior: rule-matched caches delete permanently; user large files go to Recycle Bin by default with a notice that emptying Recycle Bin frees C: space.
- Never follow symlinks or directory junctions during traversal or recursive deletion; never use `fs.rm({ recursive: true })` for user/cache cleanup.
- Elevated PowerShell script is hardcoded inside host and passed via `-EncodedCommand`; never written to `%TEMP%`.
- Only one write task (clean / elevated / migrate / rollback / cleanup-backup) runs at a time; scans can run concurrently while locking active paths.
- Destructive actions (permanent delete, elevated clean, migration, backup cleanup) trigger host native `dialog.showMessageBox` confirmation.
- All relative imports between pure-TS host modules use explicit `.ts` extensions and `import type` for types so Node 24 native TS stripping works cleanly under `node --test`.

---

## File Map

| Path | Responsibility |
| :--- | :--- |
| `packages/plugin-sdk/src/types.ts` | Add `'disk.clean'` capability & `DiskCleaner*` types + `DoujiaoSDK['diskCleaner']` |
| `apps/host/src/main/ipc/plugin-policy.ts` | Register `disk-cleaner` capability, argument shapes, and `disk-cleaner` + `doujiao-official` restriction |
| `apps/host/src/main/ipc/plugin-sender.ts` | Enforce `disk-cleaner` channel restriction alongside `remote-assist` |
| `apps/host/src/main/services/disk-cleaner/types.ts` | Internal host types re-exported/aligned with SDK |
| `apps/host/src/main/services/disk-cleaner/path-guard.ts` | Path normalization, protected blacklist, symlink/junction checks, pre-delete re-verification, safe no-follow recursive delete |
| `apps/host/src/main/services/disk-cleaner/rules.ts` | Offline rule library (system, elevated, browser, IM, dev tools), env/wildcard expansion, rule validator |
| `apps/host/src/main/services/disk-cleaner/advisor.ts` | Heuristic large-file & unknown-dir advisor (`safe`/`caution`/`migrate`/`protected`) |
| `apps/host/src/main/services/disk-cleaner/scanner-core.ts` | Two-phase scan core (rule scan + full drive scan), symlink/OneDrive skipping, Top-N & dir tree, cancellation, progress callbacks |
| `apps/host/src/main/services/disk-cleaner/scanner-worker.ts` | Inline `worker_threads` runner for non-blocking full scan + cloud-only attribute filter |
| `apps/host/src/main/services/disk-cleaner/migrator.ts` | Preflight checks, 6-step Junction state machine (`robocopy` + verify + rename + `fs.symlink('junction')`), rollback, atomic ledger, startup recovery |
| `apps/host/src/main/services/disk-cleaner/elevated.ts` | Whitelist UAC action registry + hardcoded PowerShell script builder (`-EncodedCommand`) + result parser |
| `apps/host/src/main/services/disk-cleaner/service.ts` | Singleton `DiskCleanerService`: scan cache (10m TTL), write lock, native confirmation dialog, statfs actual-freed calculation, history.jsonl, event pushing |
| `apps/host/src/main/services/disk-cleaner/ipc.ts` | Register all `plugin:disk-cleaner:*` IPC handlers |
| `apps/host/src/main/ipc/bridge.ts` | Invoke `registerDiskCleanerIpc()` |
| `apps/host/src/main/index.ts` | Run `DiskCleanerService.getInstance().recoverOnStartup()` on ready and cancel active scan on quit |
| `apps/host/src/preload/plugin.ts` | Expose `sdk.diskCleaner` methods and event listeners |
| `plugins/disk-cleaner/*` | Official plugin manifest, Vite/Tailwind setup, 5-tab UI (概览 / 垃圾清理 / 大文件 / 迁移建议 / 历史与回滚) |

---

## Tasks

### Task 1: SDK Types & Plugin Policy Enforcement
- Add `'disk.clean'` to `CapabilityType`, `DiskCleanCapability`, and complete `DiskCleanerApi` + data types in `packages/plugin-sdk/src/types.ts`.
- Update `apps/host/src/main/ipc/plugin-policy.ts`:
  - Allow optional `publisher?: string` on `Plugin['manifest']`.
  - Register all `plugin:disk-cleaner:*` channels with `'disk.clean'`.
  - Add argument shapes for every `plugin:disk-cleaner:*` channel.
  - Restrict `plugin:disk-cleaner:*` in `permitsPluginFrame` to `plugin.id === 'disk-cleaner' && plugin.manifest.publisher === 'doujiao-official'`.
- Update `apps/host/src/main/ipc/plugin-sender.ts` to reject `plugin:disk-cleaner:*` from non-`disk-cleaner` IDs.
- Test: `apps/host/tests/disk-cleaner-policy.test.mjs`.

### Task 2: Path Guard (`path-guard.ts`)
- Pure TS module providing:
  - `normalizeWinPath(input: string): string` (strip `\\?\`, normalize separators, reject UNC/invalid segments/trailing dot-space on check, handle drive case)
  - `isProtectedPath(targetPath: string, options?: { userDataDir?: string; systemDrive?: string }): boolean` (blocks Windows, Program Files, Program Files (x86), ProgramData\Microsoft, System Volume Information, $Recycle.Bin, pagefile/swapfile/hiberfil, C:\Users root & user profile root dirs, Doujiao userData, drive roots, UNC paths, 8.3 short paths when resolved)
  - `isReparseOrLink(targetPath: string): Promise<boolean>`
  - `verifyFileUnchanged(targetPath: string, snapshot: { size: number; mtimeMs: number }): Promise<{ ok: boolean; reason?: string }>`
  - `safeDeletePath(targetPath: string, options: SafeDeleteOptions): Promise<DeletePathResult>` (custom recursive walk calling `lstat` on every entry, unlinks symlinks/junctions without descending, skips locked files with reason, optional `olderThanDays` filter, optional `keepRootDir`)
- Test: `apps/host/tests/disk-cleaner-path-guard.test.mjs`.

### Task 3: Offline Rule Library (`rules.ts`) & Heuristic Advisor (`advisor.ts`)
- Implement `apps/host/src/main/services/disk-cleaner/rules.ts`:
  - All Section 3.2 rules (system normal, system elevated, browser, IM, dev tools, protected/guide items, migration templates).
  - `expandRulePaths(patterns, env, fsOps)` expanding `%VAR%` and `*` wildcards safely without following symlinks.
  - `validateRuleCatalog(rules)` verifying every rule has unique ID, non-empty Chinese reason, valid risk, and valid clean definition.
  - `executeCommandClean(...)` checking executable via `where.exe`, spawning with args array (no shell) + timeout, falling back to `contents` when configured.
- Implement `apps/host/src/main/services/disk-cleaner/advisor.ts`:
  - `adviseLargeFile(entry, context)` implementing exact Section 4 priority rules:
    1. Protected path (`Program Files` hints `ms-settings:appsfeatures`)
    2. Matched rule
    3. Heuristics (installers in Downloads > 30d, archive with extracted sibling dir, logs/dumps/tmp/bak/old, personal media/docs -> `migrate` never delete, virtual disks -> `migrate`, unknown AppData -> `caution` with vendor name, fallback -> `caution` open-in-explorer only).
  - Hard invariant: heuristic output never returns `'safe'` and personal media/docs never includes delete actions.
- Tests: `apps/host/tests/disk-cleaner-rules.test.mjs`, `apps/host/tests/disk-cleaner-advisor.test.mjs`.

### Task 4: Two-Phase Scanner Core & Worker (`scanner-core.ts`, `scanner-worker.ts`)
- Implement `scanner-core.ts`:
  - Phase 1: Rule path scan (measures matched rule paths, counts files, detects running `lockedBy` processes).
  - Phase 2: Full drive traversal with concurrency limit, skipping symlinks/junctions, skipping OneDrive roots (`%OneDrive%`, `%OneDriveCommercial%`, `%OneDriveConsumer%`), recording inaccessible dirs count, building Top 200 large files (>= minBytes) and aggregated directory size tree, supporting `AbortSignal` cancellation and throttled progress callbacks.
- Implement `scanner-worker.ts`:
  - Spawns inline `worker_threads` worker for Phase 2 so Electron main stays responsive, plus batch PowerShell cloud-only attribute filter (`RecallOnDataAccess` / `Offline`) on Top N candidates.
- Test: `apps/host/tests/disk-cleaner-scanner.test.mjs`.

### Task 5: Transactional Junction Migrator (`migrator.ts`)
- Implement `migrator.ts`:
  - Preflight validation (whitelist candidate, source exists & not symlink, target is fixed local NTFS/ReFS non-C drive, free space >= size * 1.2 + 2 GiB, target non-existent or empty, `lockedBy` processes not running).
  - Atomic JSON ledger writer (`migrations.json.tmp` -> rename).
  - 6-step state machine (`planned` -> `copying` -> `copied` -> `renamed` -> `linked` -> `pending-cleanup` -> `done`):
    - Injectable `copyDir` (default `robocopy` via `spawn` args array, exit code < 8 success) for deterministic unit testing and real execution.
    - Verification: file count + total bytes + up to 20 sampled SHA-256 hashes.
    - Rename source to `<source>.djbak-<timestamp>` (fails fast if locked).
    - `fs.symlink(target, source, 'junction')` + write/read/delete probe file through junction.
    - Rollback (backup exists: unlink junction via `rmdir`/`unlink` without recursion + rename backup back; backup deleted: copy target to `<source>.djrestore` -> verify -> remove junction -> rename).
    - `cleanupBackup(migrationId)` deletes `.djbak-*` safely.
    - `recoverIncompleteMigrations()` handles startup recovery for `planned`/`copying`/`copied`/`renamed`/`linked`.
- Test: `apps/host/tests/disk-cleaner-migrator.test.mjs`.

### Task 6: Elevated Executor, Host Service, IPC, Preload & Startup Hook
- Implement `elevated.ts`:
  - Whitelisted `ElevatedActionId` union (`windows-temp`, `memory-dumps`, `windows-update-download`, `delivery-optimization`, `component-cleanup`, `hibernate-off`).
  - Hardcoded PowerShell script generator encoded as UTF-16LE base64 (`-EncodedCommand`), writing JSON report to `userData/plugin-data/disk-cleaner/elevated-result-<id>.json`, handling UAC cancel cleanly.
- Implement `service.ts`:
  - Singleton `DiskCleanerService` managing drive overview (PowerShell/CIM + `statfs`), 10-minute TTL scan registry, single write lock + active path locks, native `dialog.showMessageBox` confirmation for destructive actions, Recycle Bin per-drive sizing/clearing, actual freed space via before/after `fs.statfs`, `history.jsonl` logging, and startup recovery notice.
- Implement `ipc.ts`, register from `bridge.ts`, wire preload `sdk.diskCleaner`, and hook `recoverOnStartup()` + `shutdown()` in `apps/host/src/main/index.ts`.
- Extend `apps/host/tests/disk-cleaner-policy.test.mjs` to test scan TTL expiry, path injection rejection, and unknown elevated action rejection.

### Task 7: Official Plugin UI (`plugins/disk-cleaner`)
- Create `plugins/disk-cleaner/` with `manifest.json`, `package.json`, `vite.config.ts`, `tsconfig.json`, `tailwind.config.cjs`, `postcss.config.cjs`, `index.html`, and React components:
  - 5 tabs: **概览**, **垃圾清理**, **大文件** (Top 200 + 目录占用树), **迁移建议** (with migration drawer), **历史与回滚**.
  - First-run safety banner, actual freed bytes banner with discrepancy explanation, progress bars with cancel button, dark/light theme compatibility with host `LIGHT_THEME_CSS`.
- Build plugin (`npm run build -w plugins/disk-cleaner`).

### Task 8: Full Verification
- Run all new disk-cleaner tests + existing host tests (`node --test apps/host/tests/*.test.mjs`).
- Run `npm run typecheck -w apps/host` and `npm run typecheck -w plugins/disk-cleaner`.
- Run `npm run build -w plugins/disk-cleaner` and `npm run build:host`.
- Report exact test/build results and real-machine checklist from spec Section 8.2.
