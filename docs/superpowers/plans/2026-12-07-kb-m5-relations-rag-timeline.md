# AI Personal Knowledge Base — Plan 4 (M5: Relations, RAG Q&A, Search AI Summary, Timeline & Source-File Sync)

> **For agentic workers:** Follow TDD (write failing tests first, verify RED, implement minimal clean code, verify GREEN, run typecheck). Every pure-TS module under `apps/host/src/main/kb/` and `apps/host/src/shared/` MUST have zero `electron` imports and use explicit `.ts` relative extensions + `import type` so Node 24 native TS execution works in `node --test`.

**Goal:** Deliver Milestone M5 from `docs/superpowers/specs/2026-12-06-knowledge-base-design.md`:
1. **Source-File Link Mode & Manual Sync**: Files default to `mode: 'link'` (pointing to original file path with `mtime`/`size`/`sha256`, optional archive copy to `assets/` in settings & confirmation card; screenshots/clipboard images stay copied to `assets/`). Detect modified/missing source files and support single & batch manual sync + open/reveal source file.
2. **New/Old Knowledge Relations**: Same-space candidate retrieval (`> 0.8` similarity, max 3, excluding `private`) → LLM classification (`duplicate | supplement | update | conflict | unrelated`) → card confirmation (pause on duplicate, optional manual「合并到旧条目」) → atomic front-matter updates (`related`, `status: superseded`, `supersededBy`, `supersedes`) with full 24h undo restoration + standalone `markSuperseded`.
3. **Multi-Turn RAG Q&A & Search Result AI Summary**: Turn-2+ query rewrite (last 6 turns), hybrid retrieval (`excludePrivate: true`, top 8 chunks, max 3 per doc, adjacent chunk expansion, `<= ~6000` token budget), `< 0.45` no-FTS relevance gate, streaming answer with grounded `[n]` citation validation, image citation thumbnail, conflict hints + one-click「把旧条目标记为已过时」, persistent `.kb/chats/<id>.json` sessions, plus Search tab「AI 总结当前结果」with promote-to-chat.
4. **Global Timeline & Topic Evolution**: Derived from indexed front-matter (`capturedAt`, `updatedAt`, `supersedes`, `supersededBy`, `related`), grouped by day with space/type filters, plus BFS topic evolution graph from any entry.
5. **Host Wiring & Official `knowledge-base` Plugin 5-Tab UI**: Worker RPCs, `KbService`, `plugin-policy`, `bridge`, `preload/plugin`, `@doujiao/plugin-sdk`, and `plugins/knowledge-base` (搜索 / AI 问答 / 时间线 / 收录记录 / 设置).

**Branch:** `feat/kb-m5-relations-rag-timeline`

---

## Task 1: Shared M5 Types + Source-File Link Mode, Change Detection & Sync Core

**Files:**
- Modify: `apps/host/src/shared/kb.ts`
- Modify: `apps/host/src/main/kb/kb-config.ts`
- Modify: `apps/host/src/main/kb/entry-writer.ts`
- Modify: `apps/host/src/main/kb/kb-ingest-pipeline.ts`
- Create: `apps/host/src/main/kb/source-sync.ts`
- Create: `apps/host/tests/kb-source-sync.test.mjs`
- Update if needed: `apps/host/tests/kb-ingest-pipeline.test.mjs`, `apps/host/tests/kb-config-entry.test.mjs`

**Key Contracts:**
- `KbFileIngestMode = 'link' | 'copy'`
- `KbSourceMeta`: add optional `mtime?: number`, `mode?: KbFileIngestMode`
- `KbConfig` & `KbConfigPatch`: add `fileIngestMode: KbFileIngestMode` (default `'link'`)
- `KbSourceSyncState = 'synced' | 'modified' | 'missing'`
- `KbSourceEntryStatus`: `{ relativePath, title, space, category, sourcePath, sourceName, sourceMode, state, recordedMtime?, currentMtime?, recordedSize?, currentSize?, privacy, updatedAt }`
- `KbSourceSyncResult`: `{ relativePath, updated, state, aiReprocessed?, error? }`
- In `entry-writer.ts` & `kb-ingest-pipeline.ts`:
  - Record `source.mtime` (file mtime ms from `lstat`) and `source.mode` (`'link'` or `'copy'`) for `sourceType === 'file'`.
  - When `sourceType === 'file'` and effective `fileIngestMode === 'link'` (and `!isImage`, or even image files? Note: screenshots & clipboard images have `sourceType: 'screenshot' | 'clipboard'` so they ALWAYS copy to `assets/`; image files from Explorer with `link` mode still need preview — keep `isImage` copied to `assets/` OR allow `copy` for images so Markdown `![title](assets/...)` always renders reliably, while non-image documents default to `link`! Wait: check spec: "截图 / 剪贴板图片（无持久化源路径）默认归档原图到 `assets/`；本地文件默认采用引用源文件模式". For image files from Explorer in `link` mode, they still extract vision description into `## 原始内容`; if user chooses `copy` it copies to `assets/`). Actually let's respect `fileIngestMode` uniformly for `sourceType === 'file'` (when `'link'`, omit `attachmentBytes` so no `assets/` copy is written; when `'copy'`, pass `attachmentBytes` subject to `maxAttachmentBytes`), while `sourceType === 'screenshot' | 'clipboard'` ALWAYS copy image attachments to `assets/`.
  - `replaceRawContentSection(markdown, nextRawContent)` helper in `entry-writer.ts` so source sync cleanly updates `## 原始内容` while preserving user edits to summary/fields/extra sections!
- `source-sync.ts`:
  - `scanSourceSyncStatuses(rootDir)`: walks KB markdown files (skipping `.kb/`, `assets/`, hidden dirs), reads front-matter, checks `source.type === 'file'` & `source.path`. Uses `lstat` (rejects symlinks/non-regular files as `'missing'`). Compares `mtime` & `size`; if changed, hashes file with streaming SHA-256 to confirm real content change (avoids false positives on touched mtime with identical bytes; if bytes unchanged, state is `'synced'`).
  - `syncSourceEntry(rootDir, relativePath, deps, opts)`: re-parses source file (using `parseFile` for documents or `prepareImageForVision` for images), updates front-matter `source.mtime`/`size`/`sha256`, `contentHash`, `updatedAt`, replaces `## 原始内容` atomically, optionally re-runs AI classification/summary if `opts.reprocessAi && privacy !== 'private'`.
  - `syncSourceEntriesBatch(rootDir, relativePaths, deps, opts)`: runs sequentially, collecting per-file results without aborting remaining items.

**Verification:** `node --test apps/host/tests/kb-source-sync.test.mjs apps/host/tests/kb-ingest-pipeline.test.mjs apps/host/tests/kb-config-entry.test.mjs` + `npm run typecheck -w apps/host`

---

## Task 2: Knowledge Relations Engine + Pipeline/Card Integration & Undo

**Files:**
- Create: `apps/host/src/main/kb/relations.ts`
- Modify: `apps/host/src/main/kb/jobs.ts` (persist `relationSnapshots` for 24h undo)
- Modify: `apps/host/src/main/kb/kb-ingest-pipeline.ts` (run relation check when not `private` & AI enabled, pass `relations` to card, execute `supplement`/`update`/`conflict`/`merge-existing`, restore on 24h undo)
- Modify: `apps/host/src/main/kb/card-logic.ts` (support `merge-existing`, `mergeTargetPath`, `overrides.fileIngestMode`, duplicate pause when relation is `duplicate`)
- Modify: `apps/host/src/main/kb/card-window.ts` (render relation badges/reasons,「合并到旧条目」button,「归档副本到 assets/」toggle for file entries)
- Create: `apps/host/tests/kb-relations.test.mjs`
- Update: `apps/host/tests/kb-card-window.test.mjs`

**Key Contracts:**
- `KbRelationKind = 'duplicate' | 'supplement' | 'update' | 'conflict' | 'unrelated'`
- `KbRelationAssessment = { targetPath: string; targetTitle: string; relation: KbRelationKind; reason: string; similarity?: number }`
- `findRelationCandidates`: searches same `space` with `excludePrivate: true`, filters hits with `maxVectorScore > 0.8` (up to 3, excluding `superseded`? No, check active entries first or all non-private entries in same space, prefer `active` entries, max 3).
- `assessKnowledgeRelations`: wraps new entry + candidate excerpts in untrusted-data delimiters, asks LLM for strict JSON array `[{ targetPath, relation, reason }]`, validates `targetPath` is in candidate set, retries once on invalid JSON, falls back gracefully to `[]` on error (never blocks ingestion!).
- `applyRelationActions`:
  - `duplicate`: card pauses countdown (user can choose open-existing / save anyway / cancel).
  - `supplement`: adds targetPath to new entry's `related`, adds newEntryPath to target entry's `related` (front-matter only, atomic).
  - `update` / `conflict`: marks target entry `status: 'superseded'`, `supersededBy: newEntryPath`, updates `updatedAt` (body untouched); adds targetPath to new entry's `supersedes`.
  - Manual `merge-existing`: appends `\n\n## 更新（YYYY-MM-DD）\n\n...` to `mergeTargetPath`, updates `updatedAt` and `contentHash`, does NOT create a new file.
- `markEntrySuperseded(rootDir, oldPath, newPath)`: atomic front-matter update on both old and new entries (used by RAG conflict button).
- `restoreRelationSnapshots(rootDir, snapshots)`: restores old entries' `status`, `supersededBy`, `related`, `updatedAt` on 24h undo.

**Verification:** `node --test apps/host/tests/kb-relations.test.mjs apps/host/tests/kb-card-window.test.mjs apps/host/tests/kb-ingest-pipeline.test.mjs` + `npm run typecheck -w apps/host`

---

## Task 3: Multi-Turn RAG Q&A Engine + Search Result AI Summary + Chat Store

**Files:**
- Create: `apps/host/src/main/kb/chat-store.ts`
- Create: `apps/host/src/main/kb/rag.ts`
- Modify: `apps/host/src/main/kb/worker/store.ts` (add `getAdjacentChunks(docId, ord)` / `listAllDocuments()` if missing)
- Modify: `apps/host/src/main/kb/worker/watcher.ts` (expose `getChunksByDocOrds` / `listDocuments`)
- Create: `apps/host/tests/kb-rag.test.mjs`

**Key Contracts:**
- `KbChatStore` (`.kb/chats/<id>.json`): strict UUID regex for `chatId`, atomic temp+rename writes, `listSessions()` sorted by `updatedAt DESC`, `getSession(id)`, `saveSession(session)`, `renameSession(id, title)`, `deleteSession(id)`.
- `rag.ts`:
  - `rewriteFollowUpQuery(ai, question, recentMessages)` (turn 2+, last 6 messages / 3 pairs, falls back to original question on failure).
  - `assembleRagContext(hits, getAdjacentChunk, tokenBudget = 6000)`: excludes `private` hits, takes up to 8 chunks (max 3 per doc), expands adjacent chunks within token budget, attaches `[n]` numbering, date, status (`active` vs `superseded`), image thumbnail metadata (reads small preview/rel path if attachment is an image).
  - Relevance gate: if `!anyFtsHit && topVectorScore < 0.45`, returns grounded no-match message + top 3 closest entries WITHOUT calling LLM.
  - `askKnowledgeBaseStream(deps, req, onEvent, signal)`: streams `delta` events via `ai.chatStream('kb_rag', ...)`, validates/sanitizes `[n]` citations on completion, detects unlinked conflict hints (when answer cites multiple `active` docs or when LLM emits conflict signal/pairs with differing dates), persists turn to `KbChatStore`, returns final `KbChatMessage` with `usage` & `citations` & `conflictHints`.
  - `summarizeSearchResultsStream(deps, req, onEvent, signal)`: takes `query` + non-private `hits` (top 8), streams grounded `[n]` summary via `ai.chatStream('kb_rag', ...)`, returns validated citations & usage; supports `promoteSummaryToChat` so user can seamlessly continue multi-turn Q&A.

**Verification:** `node --test apps/host/tests/kb-rag.test.mjs` + `npm run typecheck -w apps/host`

---

## Task 4: Global Timeline & Topic Evolution Engine

**Files:**
- Create: `apps/host/src/main/kb/timeline.ts`
- Create: `apps/host/tests/kb-timeline.test.mjs`

**Key Contracts:**
- `buildGlobalTimeline(docs, filters)`:
  - Filters by optional `space`, `type`, `dateFrom`, `dateTo`, `excludePrivate`.
  - Produces events: `captured` (at `capturedAt`), `updated` (when `updatedAt` differs meaningfully from `capturedAt`, > 60s), and `superseded` (when `status === 'superseded'`, showing `supersededBy` target title/path).
  - Sorts newest-first, groups by local/ISO date `YYYY-MM-DD`, supports `limit` & `offset`.
- `buildTopicEvolution(docs, anchorPath)`:
  - Builds undirected adjacency over `supersedes`, `supersededBy`, and `related` across all docs.
  - BFS from `anchorPath` (max 50 nodes, cycle-safe), sorts connected nodes chronologically by `capturedAt`, returns `{ anchorPath, nodes, edges }` with clear role/status labels.

**Verification:** `node --test apps/host/tests/kb-timeline.test.mjs` + `npm run typecheck -w apps/host`

---

## Task 5: Host Worker RPC, `KbService`, IPC Policy, Bridge, Preload & Plugin SDK Wiring

**Files:**
- Modify: `apps/host/src/main/kb/worker/kb-worker.ts`
- Modify: `apps/host/src/main/kb/worker-client-core.ts`
- Modify: `apps/host/src/main/kb/worker-client.ts`
- Modify: `apps/host/src/main/kb/kb-service.ts`
- Modify: `apps/host/src/main/ipc/plugin-policy.ts`
- Modify: `apps/host/src/main/ipc/bridge.ts`
- Modify: `apps/host/src/preload/plugin.ts`
- Modify: `packages/plugin-sdk/src/types.ts`
- Modify: `packages/plugin-sdk/src/index.ts`
- Modify: `apps/host/tests/kb-ipc-policy.test.mjs`
- Modify: `apps/host/tests/kb-worker-client.test.mjs`

**New `plugin:kb:*` Channels (all `knowledge.base` + official `knowledge-base` plugin ONLY):**
- `plugin:kb:ask` — start streaming RAG Q&A (returns `{ requestId, sessionId, message }` or streams via `plugin:kb:progress` with `type: 'rag'` and resolves with final result)
- `plugin:kb:cancel-ask` — cancel an active RAG / search-summary stream by `requestId`
- `plugin:kb:summarize-search` — stream AI summary for search query/hits (same `type: 'rag'` progress events)
- `plugin:kb:list-chats`
- `plugin:kb:get-chat`
- `plugin:kb:rename-chat`
- `plugin:kb:delete-chat`
- `plugin:kb:promote-summary-chat`
- `plugin:kb:mark-superseded`
- `plugin:kb:timeline`
- `plugin:kb:topic-evolution`
- `plugin:kb:list-source-statuses`
- `plugin:kb:sync-source`
- `plugin:kb:sync-sources-batch`
- `plugin:kb:open-source-file` (takes `relativePath` of KB entry — NEVER arbitrary host path; host reads entry front-matter `source.path`, verifies regular file exists, calls `shell.openPath`)
- `plugin:kb:reveal-source-file` (takes `relativePath` of KB entry; host reads `source.path`, calls `shell.showItemInFolder`)

**Security Notes:**
- Every new channel MUST be registered in `plugin-policy.ts` with `OFFICIAL_KB_ONLY` (`knowledge-base`) and strict argument validation.
- `open-source-file` / `reveal-source-file` MUST resolve `source.path` strictly from the KB entry's own front-matter after `workspaceChild` validation (never trusting a raw file path from plugin renderer).
- Cloud consent (`ensureCloudConsent`) MUST be enforced before RAG Q&A / Search AI summary / `reprocessAi` when using a non-localhost LLM.

**Verification:** `node --test apps/host/tests/kb-ipc-policy.test.mjs apps/host/tests/kb-worker-client.test.mjs` + `npm run typecheck -w apps/host` + `npm run build -w packages/plugin-sdk`

---

## Task 6: Official `knowledge-base` Plugin M5 UI (5 Tabs + Search AI Summary + Source Sync)

**Files:**
- Modify: `plugins/knowledge-base/src/App.tsx` (5 tabs: 搜索 / AI 问答 / 时间线 / 收录记录 / 设置)
- Modify: `plugins/knowledge-base/src/components/SearchTab.tsx` (AI summary panel with streaming + `[n]` citations + promote to chat; superseded link; topic evolution link; source-file open/reveal/sync badges)
- Create: `plugins/knowledge-base/src/components/ChatTab.tsx` (multi-turn RAG Q&A, session sidebar, scope filters, safe Markdown rendering without raw HTML + external link confirm, `[n]` citation pills + image thumbnail, token usage, conflict「把旧条目标记为已过时」button)
- Create: `plugins/knowledge-base/src/components/TimelineTab.tsx` (day-grouped global timeline with space/type filters + topic evolution chain view)
- Modify: `plugins/knowledge-base/src/components/RecordsTab.tsx` (Source-file change detection & single/batch sync section alongside pending inbox & 24h undo)
- Modify: `plugins/knowledge-base/src/components/SettingsTab.tsx` (File default ingest mode: link vs copy)
- Create: `plugins/knowledge-base/src/utils/safe-markdown.tsx` (safe Markdown renderer with `[n]` citation pills, zero `dangerouslySetInnerHTML`, external URL confirmation)
- Modify: `plugins/knowledge-base/src/styles.css`

**Verification:** `npm run build -w packages/plugin-sdk` + `npm run build -w plugins/knowledge-base` + full host test suite + whole-branch code review.
