import { app, BrowserWindow, ipcMain, screen } from 'electron'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { KbCardDecision, KbCardPayload } from '../../shared/kb.ts'
import { computeBounds, resolveUnexpectedCloseAction, sanitizeDecision } from './card-logic.ts'

interface PendingCard {
  payload: KbCardPayload
  resolve: (decision: KbCardDecision) => void
}

const MAX_VISIBLE_CARDS = 3

/**
 * Manages the frameless always-on-top bottom-right light confirmation card window
 * with up to 3 stacked visible cards, queued-count badge, hover pause, and inline editing.
 */
export class CardWindowManager {
  private win: BrowserWindow | null = null
  private queue: PendingCard[] = []
  private ipcRegistered = false
  private windowReady = false

  private ensureIpc(): void {
    if (this.ipcRegistered) return
    this.ipcRegistered = true

    ipcMain.handle('kb:card:ready', (event) => {
      if (
        !this.win ||
        this.win.isDestroyed() ||
        event.sender !== this.win.webContents ||
        event.senderFrame !== this.win.webContents.mainFrame
      ) {
        return
      }
      this.windowReady = true
      this.pushState()
      if (this.queue.length > 0 && !this.win.isVisible()) {
        this.win.showInactive()
      }
    })

    ipcMain.handle('kb:card:decide', (event, rawDecision: unknown) => {
      if (
        !this.win ||
        this.win.isDestroyed() ||
        event.sender !== this.win.webContents ||
        event.senderFrame !== this.win.webContents.mainFrame
      ) {
        return
      }
      const decision = sanitizeDecision(rawDecision)
      if (!decision) return
      const idx = this.queue.findIndex((item) => item.payload.jobId === decision.jobId)
      if (idx === -1) return
      const matched = this.queue[idx]
      // While AI is still running only cancellation is allowed; ignore a
      // premature save/open/merge decision from a stale renderer.
      if (matched.payload.processing && decision.action !== 'cancel') return
      this.queue.splice(idx, 1)
      matched.resolve(decision)
      this.pushState()
      if (this.queue.length === 0) {
        this.closeWindow()
      }
    })
  }

  public enqueueCard(payload: KbCardPayload): Promise<KbCardDecision> {
    this.ensureIpc()
    return new Promise<KbCardDecision>((resolve) => {
      this.queue.push({ payload, resolve })
      this.ensureWindow()
      this.pushState()
    })
  }

  /**
   * Replace a queued card payload after AI classification completes.
   * Returns false when the card was already canceled/closed.
   */
  public updateCard(payload: KbCardPayload): boolean {
    const idx = this.queue.findIndex((item) => item.payload.jobId === payload.jobId)
    if (idx === -1) return false
    this.queue[idx] = { ...this.queue[idx], payload }
    this.pushState()
    return true
  }

  private resolvePreloadPath(): string {
    const candidates = [
      join(__dirname, '../preload/kbCard.cjs'),
      join(__dirname, '../../preload/kbCard.cjs'),
      join(app.getAppPath(), 'out/preload/kbCard.cjs'),
      join(app.getAppPath(), 'apps/host/out/preload/kbCard.cjs')
    ]
    return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
  }

  private computeBounds(
    visible: KbCardPayload[],
    queuedMore: number
  ): { x: number; y: number; width: number; height: number } {
    return computeBounds(screen.getPrimaryDisplay().workArea, visible, queuedMore)
  }

  private ensureWindow(): void {
    if (this.win && !this.win.isDestroyed()) return
    const cacheDir = join(app.getPath('userData'), 'cache')
    if (!existsSync(cacheDir)) mkdirSync(cacheDir, { recursive: true })
    const htmlPath = join(cacheDir, 'kb-confirm-card.html')
    writeFileSync(htmlPath, buildCardHtml(), { encoding: 'utf8', mode: 0o600 })

    const visible = this.queue.slice(0, MAX_VISIBLE_CARDS).map((item) => item.payload)
    const queuedMore = Math.max(0, this.queue.length - MAX_VISIBLE_CARDS)
    const bounds = this.computeBounds(visible, queuedMore)

    this.windowReady = false
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      focusable: true,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: this.resolvePreloadPath()
      }
    })
    this.win = win
    win.setAlwaysOnTop(true, 'floating')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const expectedUrl = pathToFileURL(htmlPath).href
    win.webContents.on('will-navigate', (event, url) => {
      if (url !== expectedUrl) event.preventDefault()
    })

    win.on('closed', () => {
      if (this.win !== win) return
      this.win = null
      this.windowReady = false
      this.resolveRemaining('unexpected')
    })
    win.webContents.on('render-process-gone', () => {
      if (this.win !== win) return
      this.resolveRemaining('cancel')
      this.closeWindow()
    })
    void win.loadFile(htmlPath).catch(() => {
      if (!win.isDestroyed()) {
        win.close()
      }
    })
  }

  private pushState(): void {
    if (!this.win || this.win.isDestroyed() || !this.windowReady) return
    const visible = this.queue.slice(0, MAX_VISIBLE_CARDS).map((item) => item.payload)
    const queuedMore = Math.max(0, this.queue.length - MAX_VISIBLE_CARDS)
    if (visible.length > 0) {
      this.win.setBounds(this.computeBounds(visible, queuedMore))
    }
    this.win.webContents.send('kb:card:state', { cards: visible, queuedMore })
  }

  private closeWindow(): void {
    const closing = this.win
    this.win = null
    this.windowReady = false
    if (closing && !closing.isDestroyed()) {
      closing.close()
    }
  }

  private resolveRemaining(mode: 'cancel' | 'unexpected'): void {
    const remaining = this.queue.splice(0)
    for (const item of remaining) {
      item.resolve({
        jobId: item.payload.jobId,
        action: mode === 'cancel' ? 'cancel' : resolveUnexpectedCloseAction(item.payload)
      })
    }
  }

  /** Cancel every pending confirmation, e.g. when the knowledge-base root changes. */
  public cancelAll(): void {
    this.resolveRemaining('cancel')
    this.closeWindow()
  }

  public dispose(): void {
    this.cancelAll()
    if (this.ipcRegistered) {
      ipcMain.removeHandler('kb:card:ready')
      ipcMain.removeHandler('kb:card:decide')
      this.ipcRegistered = false
    }
    this.closeWindow()
  }
}

function buildCardHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none';" />
<style>
  * { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei", sans-serif; }
  [hidden] { display: none !important; }
  html, body { margin: 0; padding: 0; background: transparent; color: #e2e8f0; }
  body { padding: 8px; display: flex; flex-direction: column; justify-content: flex-end; min-height: 100vh; overflow-y: auto; }
  #root { display: flex; flex-direction: column; gap: 8px; }
  #cards { display: flex; flex-direction: column; gap: 8px; }
  .card { background: rgba(15, 23, 42, 0.96); border: 1px solid rgba(148, 163, 184, 0.25); border-radius: 12px; padding: 11px 12px; box-shadow: 0 12px 28px rgba(0, 0, 0, 0.42); font-size: 12px; }
  .row { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; }
  .title { font-weight: 600; color: #f8fafc; width: 100%; background: rgba(30, 41, 59, 0.65); border: 1px solid rgba(148, 163, 184, 0.28); border-radius: 6px; padding: 4px 7px; font-size: 12px; }
  select, input.cat, input.tags { background: #1e293b; color: #f8fafc; border: 1px solid rgba(148, 163, 184, 0.28); border-radius: 6px; padding: 3px 6px; font-size: 11px; min-width: 0; }
  select:disabled { opacity: 0.55; cursor: not-allowed; }
  input.cat, input.tags { flex: 1; }
  input:focus, select:focus { outline: 1px solid #10b981; border-color: #10b981; }
  .warn { background: rgba(245, 158, 11, 0.16); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.28); border-radius: 6px; padding: 4px 7px; margin-bottom: 6px; font-size: 11px; line-height: 1.35; }
  .rel-box { background: rgba(56, 189, 248, 0.12); color: #bae6fd; border: 1px solid rgba(56, 189, 248, 0.26); border-radius: 6px; padding: 5px 7px; margin-bottom: 6px; font-size: 11px; line-height: 1.35; display: flex; flex-direction: column; gap: 3px; }
  .rel-item { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .suggest-type-box { background: rgba(168, 85, 247, 0.14); color: #e9d5ff; border: 1px solid rgba(168, 85, 247, 0.32); border-radius: 6px; padding: 5px 7px; margin-bottom: 6px; font-size: 11px; line-height: 1.35; display: flex; flex-direction: column; gap: 3px; }
  .suggest-type-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .adopt-type-label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; color: #f3e8ff; }
  .file-mode-row { display: flex; align-items: center; margin-bottom: 6px; font-size: 11px; color: #cbd5e1; }
  .file-mode-label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; }
  .summary { color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-bottom: 8px; font-size: 11px; }
  .summary-processing { color: #fbbf24; white-space: normal; }
  .actions { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .cd { color: #94a3b8; font-size: 11px; }
  .btn-group { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
  button { border: none; border-radius: 6px; padding: 5px 10px; font-size: 11px; cursor: pointer; font-weight: 500; }
  .save { background: #10b981; color: #fff; }
  .save:hover { background: #059669; }
  .merge-btn { background: rgba(56, 189, 248, 0.2); color: #e0f2fe; }
  .merge-btn:hover { background: rgba(56, 189, 248, 0.34); }
  .cancel { background: rgba(148, 163, 184, 0.2); color: #e2e8f0; }
  .cancel:hover { background: rgba(148, 163, 184, 0.32); }
  .more { text-align: center; font-size: 11px; color: #cbd5e1; background: rgba(15, 23, 42, 0.9); border: 1px solid rgba(148, 163, 184, 0.25); border-radius: 999px; padding: 3px 10px; align-self: flex-end; }
</style>
</head>
<body>
<div id="root">
  <div id="more-badge" class="more" hidden></div>
  <div id="cards"></div>
</div>
<script>
  const DEFAULT_ENTRY_TYPE_OPTIONS = [
    { id: 'problem', label: '问题解决' },
    { id: 'knowledge', label: '知识笔记' },
    { id: 'reference', label: '参考资料' },
    { id: 'journal', label: '日志总结' },
    { id: 'idea', label: '想法待办' }
  ];
  const ENTRY_TYPE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
  const RELATION_LABELS = {
    duplicate: '语义重复',
    supplement: '补充现有条目',
    update: '更新（保存后将旧条目标记为已过时）',
    conflict: '冲突（保存后将旧条目标记为已过时）'
  };

  function resolveCardEntryTypes(c) {
    const rawList = Array.isArray(c.entryTypes) && c.entryTypes.length > 0 ? c.entryTypes : DEFAULT_ENTRY_TYPE_OPTIONS;
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const label = typeof item.label === 'string' ? item.label.trim() : '';
      if (!id || !ENTRY_TYPE_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, label: label || id });
    }
    if (out.length === 0) {
      for (const fallback of DEFAULT_ENTRY_TYPE_OPTIONS) {
        seen.add(fallback.id);
        out.push({ id: fallback.id, label: fallback.label });
      }
    }
    const cardType = typeof c.type === 'string' ? c.type.trim() : '';
    if (cardType && ENTRY_TYPE_ID_RE.test(cardType) && !seen.has(cardType)) {
      seen.add(cardType);
      out.push({ id: cardType, label: cardType });
    }
    return out;
  }

  const cardNodes = new Map();
  const hovered = new Set();
  const focused = new Set();
  let domSeq = 0;

  function parseTagsInput(raw) {
    const seen = new Set();
    const out = [];
    for (const part of String(raw || '').split(/[,，]+/)) {
      const tag = part.trim().replace(/^#/, '').trim();
      if (tag && !seen.has(tag)) {
        seen.add(tag);
        out.push(tag);
      }
    }
    return out;
  }

  function uniqueStrings(list) {
    const seen = new Set();
    const out = [];
    for (const item of list) {
      if (typeof item === 'string' && item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  }

  function populateCategoryDatalist(datalistEl, categoryTree, space) {
    const cats = uniqueStrings((categoryTree && Array.isArray(categoryTree[space])) ? categoryTree[space] : []);
    const options = cats.map((catPath) => {
      const opt = document.createElement('option');
      opt.value = catPath;
      return opt;
    });
    datalistEl.replaceChildren(...options);
  }

  function createCardNode(c) {
    domSeq += 1;
    const listId = 'cat-list-' + domSeq;
    const entryTypeOptions = resolveCardEntryTypes(c);
    const validTypeSet = new Set(entryTypeOptions.map((t) => t.id));
    const initType = validTypeSet.has(c.type) ? c.type : (validTypeSet.has('knowledge') ? 'knowledge' : entryTypeOptions[0].id);
    const isFileSource = c.sourceType === 'file';
    const isProcessing = c.processing === true;
    const hasSuggestedType = Boolean(
      c.suggestedNewType &&
      typeof c.suggestedNewType.id === 'string' &&
      c.suggestedNewType.id.trim() &&
      typeof c.suggestedNewType.label === 'string' &&
      c.suggestedNewType.label.trim()
    );
    const meaningfulRelations = Array.isArray(c.relations)
      ? c.relations.filter((r) => r && r.relation !== 'unrelated' && typeof r.targetPath === 'string' && r.targetPath)
      : [];
    const hasDuplicateRelation = meaningfulRelations.some((r) => r.relation === 'duplicate');
    const mergeTargetPath = meaningfulRelations.length > 0 ? meaningfulRelations[0].targetPath : '';
    const state = {
      title: String(c.title || ''),
      space: String(c.space || ''),
      category: String(c.category || ''),
      type: initType,
      tags: Array.isArray(c.tags) ? c.tags.slice() : [],
      privacy: c.privacy === 'private' ? 'private' : 'normal',
      fileIngestMode: isFileSource ? (c.fileIngestMode === 'copy' ? 'copy' : 'link') : undefined,
      adoptSuggestedType: false
    };

    const el = document.createElement('div');
    el.className = 'card';

    if (c.duplicateOf) {
      const dupWarn = document.createElement('div');
      dupWarn.className = 'warn warn-dup';
      dupWarn.textContent = '已收录过：' + (c.duplicateOf.title || c.duplicateOf.path || '');
      el.appendChild(dupWarn);
    }

    if (Array.isArray(c.sensitiveWarning) && c.sensitiveWarning.length > 0) {
      const sensWarn = document.createElement('div');
      sensWarn.className = 'warn warn-sens';
      sensWarn.textContent = '敏感内容（' + c.sensitiveWarning.join('、') + '），已跳过云端 AI 放入收件箱';
      el.appendChild(sensWarn);
    }

    if (meaningfulRelations.length > 0) {
      const relBox = document.createElement('div');
      relBox.className = 'rel-box';
      for (const rel of meaningfulRelations) {
        const relItem = document.createElement('div');
        relItem.className = 'rel-item';
        const badge = RELATION_LABELS[rel.relation] || rel.relation;
        const targetLabel = rel.targetTitle || rel.targetPath;
        const reasonPart = rel.reason ? '：' + rel.reason : '';
        relItem.textContent = '[' + badge + '] 《' + targetLabel + '》' + reasonPart;
        relBox.appendChild(relItem);
      }
      el.appendChild(relBox);
    }

    const rowTitle = document.createElement('div');
    rowTitle.className = 'row';
    const titleIn = document.createElement('input');
    titleIn.className = 'title';
    titleIn.type = 'text';
    titleIn.placeholder = '条目标题';
    titleIn.value = state.title;
    titleIn.oninput = () => { state.title = titleIn.value; };
    rowTitle.appendChild(titleIn);
    el.appendChild(rowTitle);

    const rowLoc = document.createElement('div');
    rowLoc.className = 'row';

    const spaceSel = document.createElement('select');
    spaceSel.className = 'space';
    const spaceList = uniqueStrings([c.space, ...(Array.isArray(c.spaces) ? c.spaces : [])]);
    for (const sp of spaceList) {
      const opt = document.createElement('option');
      opt.value = sp;
      opt.textContent = sp;
      if (sp === state.space) opt.selected = true;
      spaceSel.appendChild(opt);
    }
    if (!state.space && spaceList.length > 0) {
      state.space = spaceList[0];
    }
    spaceSel.value = state.space;

    const catIn = document.createElement('input');
    catIn.className = 'cat';
    catIn.type = 'text';
    catIn.setAttribute('list', listId);
    catIn.placeholder = '分类（选择或新建，如 前端/React）';
    catIn.value = state.category;
    catIn.oninput = () => { state.category = catIn.value; };

    const datalistEl = document.createElement('datalist');
    datalistEl.id = listId;
    populateCategoryDatalist(datalistEl, c.categoryTree, state.space);

    spaceSel.onchange = () => {
      state.space = spaceSel.value;
      populateCategoryDatalist(datalistEl, c.categoryTree, state.space);
    };

    rowLoc.appendChild(spaceSel);
    rowLoc.appendChild(catIn);
    rowLoc.appendChild(datalistEl);
    el.appendChild(rowLoc);

    const rowMeta = document.createElement('div');
    rowMeta.className = 'row';

    const typeSel = document.createElement('select');
    typeSel.className = 'type';
    for (const t of entryTypeOptions) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.label;
      if (t.id === state.type) opt.selected = true;
      typeSel.appendChild(opt);
    }
    let adoptChk = null;
    typeSel.value = state.type;
    typeSel.onchange = () => {
      state.type = typeSel.value;
      if (adoptChk && adoptChk.checked) {
        adoptChk.checked = false;
        state.adoptSuggestedType = false;
        typeSel.disabled = false;
      }
    };

    const privSel = document.createElement('select');
    privSel.className = 'priv';
    for (const p of [{ value: 'normal', label: '普通' }, { value: 'private', label: '私密' }]) {
      const opt = document.createElement('option');
      opt.value = p.value;
      opt.textContent = p.label;
      if (p.value === state.privacy) opt.selected = true;
      privSel.appendChild(opt);
    }
    privSel.value = state.privacy;
    privSel.onchange = () => { state.privacy = privSel.value; };

    const tagsIn = document.createElement('input');
    tagsIn.className = 'tags';
    tagsIn.type = 'text';
    tagsIn.placeholder = '标签（逗号分隔）';
    tagsIn.value = state.tags.join(', ');
    tagsIn.oninput = () => { state.tags = parseTagsInput(tagsIn.value); };

    rowMeta.appendChild(typeSel);
    rowMeta.appendChild(privSel);
    rowMeta.appendChild(tagsIn);
    el.appendChild(rowMeta);

    if (hasSuggestedType) {
      const suggestBox = document.createElement('div');
      suggestBox.className = 'suggest-type-box';
      const suggestTitle = document.createElement('div');
      suggestTitle.className = 'suggest-type-title';
      suggestTitle.textContent = '✨ AI 建议新建类型：' + c.suggestedNewType.label + '（' + c.suggestedNewType.id + '）';
      const adoptLabel = document.createElement('label');
      adoptLabel.className = 'adopt-type-label';
      adoptChk = document.createElement('input');
      adoptChk.type = 'checkbox';
      adoptChk.className = 'adopt-type-chk';
      adoptChk.checked = false;
      adoptChk.onchange = () => {
        const checked = Boolean(adoptChk.checked);
        state.adoptSuggestedType = checked;
        typeSel.disabled = checked;
      };
      const adoptText = document.createElement('span');
      adoptText.textContent = '采纳并加入类型表';
      adoptLabel.appendChild(adoptChk);
      adoptLabel.appendChild(adoptText);
      suggestBox.appendChild(suggestTitle);
      suggestBox.appendChild(adoptLabel);
      el.appendChild(suggestBox);
    }

    const summaryText = isProcessing
      ? (c.aiReason || 'AI 正在整理条目…')
      : c.summaryFirstLine
        || (c.aiStatus === 'pending'
          ? '待补做 AI 归类（已暂存收件箱）'
          : (c.aiStatus === 'skipped' && c.aiReason ? '已跳过云端 AI：' + c.aiReason : ''));
    if (summaryText) {
      const summaryEl = document.createElement('div');
      summaryEl.className = isProcessing ? 'summary summary-processing' : 'summary';
      summaryEl.textContent = summaryText;
      el.appendChild(summaryEl);
    }

    if (isProcessing) {
      for (const input of [titleIn, spaceSel, catIn, typeSel, privSel, tagsIn]) {
        input.disabled = true;
      }
      if (adoptChk) adoptChk.disabled = true;
    }

    if (isFileSource) {
      const fileRow = document.createElement('div');
      fileRow.className = 'file-mode-row';
      const label = document.createElement('label');
      label.className = 'file-mode-label';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.className = 'file-copy-chk';
      chk.checked = state.fileIngestMode === 'copy';
      chk.disabled = isProcessing;
      chk.onchange = () => {
        state.fileIngestMode = chk.checked ? 'copy' : 'link';
      };
      const labelText = document.createElement('span');
      labelText.textContent = '同时归档副本到 assets/';
      label.appendChild(chk);
      label.appendChild(labelText);
      fileRow.appendChild(label);
      el.appendChild(fileRow);
    }

    const actionsEl = document.createElement('div');
    actionsEl.className = 'actions';
    const cdEl = document.createElement('span');
    cdEl.className = 'cd';

    const btnGroup = document.createElement('div');
    btnGroup.className = 'btn-group';

    let submitted = false;
    let timerId = null;
    let openBtn = null;
    let mergeBtn = null;

    const cleanup = () => {
      if (timerId !== null) {
        clearInterval(timerId);
        timerId = null;
      }
      hovered.delete(c.jobId);
      focused.delete(c.jobId);
    };

    const decide = (action) => {
      if (submitted) return;
      submitted = true;
      cleanup();
      cancelBtn.disabled = true;
      saveBtn.disabled = true;
      if (openBtn) openBtn.disabled = true;
      if (mergeBtn) mergeBtn.disabled = true;
      let payload;
      if (action === 'save') {
        const overrides = {
          title: state.title,
          space: state.space,
          category: state.category,
          type: state.type,
          tags: state.tags.slice(),
          privacy: state.privacy
        };
        if (isFileSource) {
          overrides.fileIngestMode = state.fileIngestMode === 'copy' ? 'copy' : 'link';
        }
        payload = {
          jobId: c.jobId,
          action,
          overrides
        };
        if (state.adoptSuggestedType) {
          payload.adoptSuggestedType = true;
        }
      } else if (action === 'merge-existing') {
        payload = {
          jobId: c.jobId,
          action,
          mergeTargetPath
        };
      } else {
        payload = { jobId: c.jobId, action };
      }
      window.kbCardAPI.decide(payload);
    };

    if (c.duplicateOf) {
      openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'cancel open-btn';
      openBtn.textContent = '打开已有';
      openBtn.onclick = () => decide('open-existing');
      btnGroup.appendChild(openBtn);
    }

    if (mergeTargetPath) {
      mergeBtn = document.createElement('button');
      mergeBtn.type = 'button';
      mergeBtn.className = 'merge-btn';
      mergeBtn.textContent = '合并到旧条目';
      mergeBtn.onclick = () => decide('merge-existing');
      btnGroup.appendChild(mergeBtn);
    }

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'cancel cancel-btn';
    cancelBtn.textContent = '撤销';
    cancelBtn.onclick = () => decide('cancel');

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'save save-btn';
    saveBtn.textContent = isProcessing ? 'AI 整理中' : '保存';
    saveBtn.disabled = isProcessing;
    saveBtn.onclick = () => decide('save');

    if (isProcessing) {
      if (openBtn) openBtn.disabled = true;
      if (mergeBtn) mergeBtn.disabled = true;
    }

    btnGroup.appendChild(cancelBtn);
    btnGroup.appendChild(saveBtn);
    actionsEl.appendChild(cdEl);
    actionsEl.appendChild(btnGroup);
    el.appendChild(actionsEl);

    let remaining = Math.ceil((c.autoSaveMs || 5000) / 1000);
    const hasConsequentialRelation = meaningfulRelations.some(
      (r) => r.relation === 'update' || r.relation === 'conflict'
    );
    const hasSensitiveWarning = Array.isArray(c.sensitiveWarning) && c.sensitiveWarning.length > 0;
    const isPrivateCard = c.privacy === 'private';
    const pauseAuto = Boolean(
      isProcessing || c.duplicateOf || hasDuplicateRelation || hasConsequentialRelation || hasSensitiveWarning || isPrivateCard
    );
    const isPaused = () => hovered.has(c.jobId) || focused.has(c.jobId);
    const updateCdLabel = () => {
      if (isProcessing) {
        cdEl.textContent = 'AI 整理中…';
      } else if (pauseAuto) {
        cdEl.textContent = '等待确认';
      } else if (isPaused()) {
        cdEl.textContent = '已暂停';
      } else {
        cdEl.textContent = remaining + '秒后自动保存';
      }
    };

    updateCdLabel();

    el.onmouseenter = () => {
      hovered.add(c.jobId);
      updateCdLabel();
    };
    el.onmouseleave = () => {
      hovered.delete(c.jobId);
      updateCdLabel();
    };
    el.onfocusin = () => {
      focused.add(c.jobId);
      updateCdLabel();
    };
    el.onfocusout = (e) => {
      const related = e && e.relatedTarget;
      if (!el.contains || !el.contains(related)) {
        focused.delete(c.jobId);
        updateCdLabel();
      }
    };

    if (!pauseAuto) {
      timerId = setInterval(() => {
        if (isPaused()) {
          updateCdLabel();
          return;
        }
        remaining -= 1;
        if (remaining <= 0) {
          decide('save');
        } else {
          updateCdLabel();
        }
      }, 1000);
    }

    return { el, cleanup };
  }

  function render(cards, queuedMore) {
    const badgeEl = document.getElementById('more-badge');
    const cardsEl = document.getElementById('cards');
    if (!badgeEl || !cardsEl) return;

    if (queuedMore > 0) {
      badgeEl.hidden = false;
      badgeEl.textContent = '还有 ' + queuedMore + ' 条待确认';
    } else {
      badgeEl.hidden = true;
      badgeEl.textContent = '';
    }

    const visibleIds = new Set(cards.map((c) => c.jobId));
    for (const [jobId, entry] of cardNodes.entries()) {
      if (!visibleIds.has(jobId)) {
        entry.cleanup();
        entry.el.remove();
        cardNodes.delete(jobId);
      }
    }

    cards.forEach((c, index) => {
      const signature = JSON.stringify(c);
      let entry = cardNodes.get(c.jobId);
      if (entry && entry.signature !== signature) {
        entry.cleanup();
        entry.el.remove();
        cardNodes.delete(c.jobId);
        entry = undefined;
      }
      if (!entry) {
        entry = createCardNode(c);
        entry.signature = signature;
        cardNodes.set(c.jobId, entry);
      }
      if (cardsEl.children[index] !== entry.el) {
        cardsEl.insertBefore(entry.el, cardsEl.children[index] || null);
      }
    });
  }

  window.kbCardAPI.onState(render);
  window.kbCardAPI.ready();
</script>
</body>
</html>`
}
