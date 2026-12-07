# AI Personal Knowledge Base — Plan 5 (M6: MCP Tools, Config Backup, Migration & Broken-Link Remap, Packaging Optimization)

> **For agentic workers:** Follow TDD (write failing tests first, verify RED, implement minimal clean code, verify GREEN, run typecheck). Pure-TS modules under `apps/host/src/main/kb/` and `apps/host/src/main/services/` (core helpers) MUST have zero `electron` imports and use explicit `.ts` relative extensions + `import type` so Node 24 native TS execution works in `node --test`.

**Goal:** Deliver Milestone M6 from `docs/superpowers/specs/2026-12-06-knowledge-base-design.md`:
1. **3 KB MCP Tools (`kb_search`, `kb_read`, `kb_ingest_text`)**: Owned by `pluginId: 'knowledge-base'`, wired into existing `ToolRegistry`, toggle UI, and per-call approval dialog. Strictly excludes `private` entries from `kb_search` & `kb_read`, blocks `.kb/` / `assets/` / traversal / symlink escapes in `kb_read`, and requires explicit user approval for external `kb_ingest_text`.
2. **Config Backup Modules (`knowledgeBase` & `aiProviders`)**: Extend encrypted AES-256-GCM Config Backup (`config-backup-crypto.ts`, `config-backup-service.ts`, renderer `App.tsx`) to back up and restore KB settings + AI provider profiles (decrypting keys into password-encrypted backup and re-encrypting via `safeStorage` on import in merge/overwrite modes).
3. **Open Existing KB Migration Flow, Cloud-Sync Folder Warning & Broken Source-Link Batch Remap**:
   - Detect cloud-sync root directories (`OneDrive`, `Dropbox`, `iCloudDrive`, `Google Drive`, `百度网盘`, `坚果云`, `Nutstore`, `Nextcloud`, `Syncthing`) and surface warning in `KbStatusResponse` + Settings UI.
   - Verify 0-recompute index reuse on KB copy migration + incremental re-embed on single-doc edit.
   - Implement `source-remap.ts` (`previewSourceRemap` matching by exact `size` + streaming `SHA-256`; `applySourceRemap` updating `source.path`/`mtime`/`updatedAt` atomically) + IPC/SDK + `RecordsTab` UI.
4. **Packaging Optimization, Checksum Pinning & Test Hardening**:
   - Trim unused non-win32-x64 `onnxruntime-node` platform binaries (`darwin`, `linux`, `win32/arm64`) and unused `onnxruntime-web` bundles in `apps/host/electron-builder.yml` (verified against actual `@huggingface/transformers` Node runtime usage).
   - Fix `apps/host/tests/ai-ocr-packaging.test.mjs` so scoped packages (`@huggingface/transformers`) and exclusion globs pass cleanly.
   - Verify/pin `DEFAULT_BGE_ASSETS` `sha256` & `expectedBytes` if official Xenova digests are verified from live HuggingFace metadata or local verified model.
5. **Full Verification & Whole-Branch Code Review**: Run full test suite (KB + AI + MCP + Backup + Packaging + Benchmark), typechecks, plugin build, and whole-branch review.

**Branch:** `feat/kb-m6-mcp-migration-hardening`

---

## Task 1: 3 KB MCP Tools (`kb_search`, `kb_read`, `kb_ingest_text`)

**Files:**
- Create: `apps/host/src/main/kb/mcp-tools.ts`
- Modify: `apps/host/src/main/mcp/host-tools.ts`
- Modify: `apps/host/src/main/mcp/approval-summary.ts`
- Modify: `apps/host/src/main/mcp/host-ipc.ts`
- Create: `apps/host/tests/kb-mcp-tools.test.mjs`

**Key Contracts (Spec Section 10):**
- `kb_search`: `pluginId: 'knowledge-base'`, `readOnly: true`, `requiresApproval: false`.
  - Input schema: `{ query (string 1..500, required), limit? (integer 1..20), space? (string 1..40), category? (string 1..160) }`, `additionalProperties: false`.
  - Forces `excludePrivate: true`, re-verifies disk front-matter `privacy !== 'private'` on returned hits, strips private `supersededBy`, returns `{ results: [{ path, title, space, category, type, status, snippets, score }] }`.
- `kb_read`: `pluginId: 'knowledge-base'`, `readOnly: true`, `requiresApproval: false`.
  - Input schema: `{ path (string 1..300, required) }`, `additionalProperties: false`.
  - Validates relative path via `workspaceChild`, rejects `.kb/`, `assets/`, dot-segments, absolute paths, traversal, symlinks (`lstat`), non-`.md` files, and rejects entries with `privacy === 'private'` (throwing safe error `'条目不存在或不可访问'` without leaking existence/content!).
  - Returns `{ path, frontMatter, content }`.
- `kb_ingest_text`: `pluginId: 'knowledge-base'`, `readOnly: false`, `requiresApproval: true`.
  - Input schema: `{ text (string 1..200000, required), title? (string 1..120), space? (string 1..40) }`, `additionalProperties: false`.
  - `approvalSummary('kb_ingest_text', args)` shows text byte length, optional title/space (never dumps full raw text), and clarifies confirmation card will open.
  - Calls `kb.ingestText({ text, sourceType: 'mcp', sourceName: title, preferredSpace: space })` (or passes title/space cleanly into pipeline) and returns `{ jobId }`.

---

## Task 2: Config Backup Modules (`knowledgeBase` + `aiProviders`) & Renderer UI

**Files:**
- Create: `apps/host/src/main/services/config-backup-kb-core.ts` (pure TS helper for KB + AI backup payload export/import & merge/overwrite logic, zero `electron` imports)
- Modify: `apps/host/src/main/services/config-backup-crypto.ts` (extend `summary` with `hasKnowledgeBase?: boolean`, `aiProviderCount?: number`)
- Modify: `apps/host/src/main/services/config-backup-service.ts` (wire `knowledgeBase` and `aiProviders` into `generateExportData` & `importFromFile`)
- Modify: `apps/host/src/main/kb/kb-config.ts` & `apps/host/src/main/kb/kb-service.ts` (add `exportForBackup()` & `importFromBackup(data, mode)`)
- Modify: `apps/host/src/renderer/src/App.tsx` (add checkboxes & preview counts for `knowledgeBase` and `aiProviders` in Export and Import modals)
- Create: `apps/host/tests/kb-config-backup.test.mjs`

**Key Contracts (Spec Section 11):**
- `knowledgeBase` backup payload includes: `rootDir`, `spaces`, `clipboardShortcut`, `screenshotShortcut`, `maxAttachmentBytes`, `fileIngestMode`, `aiEnabled`, `contextMenuEnabled`, `consentedCloudModels`.
- `aiProviders` backup payload uses `AiServiceCore.exportForBackup()` (`providers` with plaintext `apiKey` inside the AES-256-GCM password-encrypted backup, plus `roles`) and restores via `AiServiceCore.importFromBackup(payload, mode)` (re-encrypting every API key with the new machine's `safeStorage`).
- Backward compatible: old backup files lacking `knowledgeBase` / `aiProviders` still inspect and import cleanly.

---

## Task 3: Cloud-Sync Warning, Migration Reuse Verification & Broken Source-Link Batch Remap

**Files:**
- Create: `apps/host/src/main/kb/source-remap.ts` (pure TS: `detectCloudSyncWarning`, `previewSourceRemap`, `applySourceRemap`)
- Modify: `apps/host/src/shared/kb.ts` (add `cloudSyncWarning?: string` to `KbStatusResponse`, `brokenSourceCount?: number` & `cloudSyncWarning?: string` to `KbDirectorySelectionResult`, plus `KbSourceRemapMatch`, `KbSourceRemapUnmatched`, `KbSourceRemapPreview`, `KbSourceRemapApplyResult`)
- Modify: `apps/host/src/main/kb/kb-service.ts` (populate `cloudSyncWarning`, expose `selectRemapRootDirectory`, `previewSourceRemap`, `applySourceRemap`)
- Modify: `apps/host/src/main/ipc/plugin-policy.ts`, `bridge.ts`, `preload/plugin.ts`, `packages/plugin-sdk/src/types.ts`
- Modify: `plugins/knowledge-base/src/App.tsx`, `RecordsTab.tsx`, `SettingsTab.tsx`, `index.css`
- Create: `apps/host/tests/kb-migration-remap.test.mjs`
- Update: `apps/host/tests/kb-ipc-policy.test.mjs`

**Key Contracts (Spec Section 11 & 14):**
- `detectCloudSyncWarning(rootDir)`: checks path segments against known sync folders (`OneDrive`, `Dropbox`, `iCloudDrive`, `Google Drive`, `百度网盘`, `BaiduNetdisk`, `坚果云`, `Nutstore`, `Nextcloud`, `Syncthing`).
- `previewSourceRemap(rootDir, searchRoot)`: scans missing source entries, walks `searchRoot` (non-symlink files, bounded <= 50,000 files, skips `.git`/`node_modules`/`.kb`), matches strictly by `size` first then streaming `SHA-256` (never guesses by filename!).
- `applySourceRemap(rootDir, mappings)`: re-verifies each `newSourcePath` is a local absolute non-UNC regular non-symlink file matching the entry's recorded `source.size` + `source.sha256`, atomically updates `source.path`, `source.mtime`, `updatedAt`, and enqueues re-index.
- Migration test: create KB -> index -> copy whole KB dir to new path + fresh userData -> open existing KB -> assert `embedDocuments` call count === 0 -> edit 1 doc -> re-scan -> assert `embedDocuments` called only for that 1 doc!

---

## Task 4: Packaging Size Optimization, `ai-ocr-packaging.test.mjs` Fix & `bge-base-zh-v1.5` Checksums

**Files:**
- Modify: `apps/host/electron-builder.yml`
- Modify: `apps/host/tests/ai-ocr-packaging.test.mjs`
- Optionally modify: `apps/host/src/main/kb/embedding-models.ts` (if exact official Xenova SHA-256 digests are verified)
- Create/update test verifying `@huggingface/transformers` works with trimmed win32-x64 packaging layout.

**Key Contracts:**
- Verify in Node / Electron which backend `@huggingface/transformers` uses on Windows x64 (`onnxruntime-node/bin/napi-v6/win32/x64`).
- Exclude unused cross-platform `onnxruntime-node` binaries (`darwin/**`, `linux/**`, `win32/arm64/**`) and unused `onnxruntime-web` bundles (if not required at runtime) from `electron-builder.yml` `files`, verifying `node --test apps/host/tests/ai-ocr-packaging.test.mjs` passes and `@huggingface/transformers` loads cleanly.

---

## Task 5: Full Verification, Whole-Branch Review & Final Packaging Readiness

- Bump `plugins/knowledge-base` to `1.2.0`, rebuild bundled archive, pass `bundled-plugin-policy.test.mjs`.
- Run all KB + AI + MCP + Backup + Packaging tests + benchmark + typechecks.
- Run whole-branch code review (`research` subagent) across `main..HEAD`, fix any findings.
