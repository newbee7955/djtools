import { Worker } from 'node:worker_threads'
import { spawn } from 'node:child_process'
import type { FullScanOptions, FullScanOutput, ScanProgressSample } from './scanner-core.ts'

export interface WorkerScanHandle {
  promise: Promise<FullScanOutput>
  cancel: () => Promise<void>
}

// 内联纯 CJS Worker 源码（兼容开发模式、node --test 与打包后的 app.asar）。
// 与 scanner-core.ts 的遍历逻辑为同源复制（eval worker 无法 import TS 源码），
// 两边常量（ARCHIVE_EXTS 等）与行为一致性由 disk-cleaner-scanner.test.mjs 的同步/等价测试守护，改一处必须同步另一处。
const WORKER_SCRIPT = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { lstat, opendir } = require('node:fs/promises');
const path = require('node:path');

const ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.xz', '.bz2']);

let cancelled = false;
parentPort.on('message', (msg) => {
  if (msg && msg.type === 'cancel') cancelled = true;
});

function normalizeSkipSet(skipRoots) {
  const out = new Set();
  for (const r of skipRoots || []) {
    if (!r) continue;
    const norm = path.win32.resolve(r).toLowerCase();
    out.add(norm.length > 3 && norm.endsWith('\\\\') ? norm.slice(0, -1) : norm);
  }
  return out;
}

function shouldSkipPath(fullPathLower, skipSet) {
  if (skipSet.has(fullPathLower)) return true;
  for (const skip of skipSet) {
    if (fullPathLower.startsWith(skip + '\\\\')) return true;
  }
  return false;
}

async function run() {
  const t0 = Date.now();
  const rootDir = workerData.rootDir;
  const minFileBytes = workerData.minFileBytes;
  const maxLargeFiles = workerData.maxLargeFiles || 200;
  const maxTreeDepth = workerData.maxTreeDepth || 4;
  const maxChildrenPerNode = workerData.maxChildrenPerNode || 30;
  const progressIntervalMs = workerData.progressIntervalMs ?? 250;
  const skipSet = normalizeSkipSet(workerData.skipRoots);

  const largeFiles = [];
  let minTrackedSize = minFileBytes;
  let scannedFiles = 0;
  let scannedBytes = 0;
  let inaccessibleDirs = 0;
  let lastProgressAt = 0;

  function recordLargeFile(item) {
    if (item.sizeBytes < minTrackedSize) return;
    largeFiles.push(item);
    largeFiles.sort((a, b) => b.sizeBytes - a.sizeBytes);
    if (largeFiles.length > maxLargeFiles) {
      largeFiles.length = maxLargeFiles;
      minTrackedSize = Math.max(minFileBytes, largeFiles[largeFiles.length - 1].sizeBytes);
    }
  }

  function emitProgress(currentPath, force) {
    const now = Date.now();
    if (force || now - lastProgressAt >= progressIntervalMs) {
      lastProgressAt = now;
      parentPort.postMessage({
        type: 'progress',
        data: { currentPath, scannedFiles, scannedBytes, inaccessibleDirs },
      });
    }
  }

  async function walk(dirPath, depth) {
    if (cancelled) return null;
    const lower = dirPath.toLowerCase();
    if (depth > 0 && shouldSkipPath(lower, skipSet)) return null;

    emitProgress(dirPath, false);

    let handle;
    try {
      handle = await opendir(dirPath);
    } catch {
      inaccessibleDirs += 1;
      return null;
    }

    const dirNamesLower = new Set();
    const pendingArchives = [];
    const childDirs = [];
    let ownSize = 0;
    let ownFileCount = 0;

    try {
      for await (const entry of handle) {
        if (cancelled) break;
        const full = path.win32.join(dirPath, entry.name);
        const fullLower = full.toLowerCase();
        if (shouldSkipPath(fullLower, skipSet)) continue;

        let st;
        try {
          st = await lstat(full);
        } catch {
          inaccessibleDirs += 1;
          continue;
        }
        if (st.isSymbolicLink()) continue;

        if (st.isDirectory()) {
          dirNamesLower.add(entry.name.toLowerCase());
          childDirs.push(full);
        } else if (st.isFile()) {
          scannedFiles += 1;
          scannedBytes += st.size;
          ownSize += st.size;
          ownFileCount += 1;

          if (st.size >= minTrackedSize) {
            const ext = path.win32.extname(entry.name).toLowerCase();
            if (ARCHIVE_EXTS.has(ext)) {
              const stemLower = entry.name.slice(0, entry.name.length - ext.length).toLowerCase();
              pendingArchives.push({
                full,
                name: entry.name,
                stemLower,
                sizeBytes: st.size,
                mtimeMs: st.mtimeMs,
                ext,
              });
            } else {
              recordLargeFile({
                path: full,
                name: entry.name,
                sizeBytes: st.size,
                mtimeMs: st.mtimeMs,
                extension: ext,
                hasSiblingExtractedDir: false,
              });
            }
          }
        }
      }
    } catch {
      inaccessibleDirs += 1;
    }

    for (const arc of pendingArchives) {
      recordLargeFile({
        path: arc.full,
        name: arc.name,
        sizeBytes: arc.sizeBytes,
        mtimeMs: arc.mtimeMs,
        extension: arc.ext,
        hasSiblingExtractedDir: dirNamesLower.has(arc.stemLower),
      });
    }

    const childNodes = [];
    for (const sub of childDirs) {
      if (cancelled) break;
      const childNode = await walk(sub, depth + 1);
      if (!childNode) continue;
      ownSize += childNode.sizeBytes;
      ownFileCount += childNode.fileCount;
      if (depth < maxTreeDepth) childNodes.push(childNode);
    }

    childNodes.sort((a, b) => b.sizeBytes - a.sizeBytes);
    if (childNodes.length > maxChildrenPerNode) childNodes.length = maxChildrenPerNode;

    return {
      name: path.win32.basename(dirPath) || dirPath,
      displayPath: dirPath,
      sizeBytes: ownSize,
      fileCount: ownFileCount,
      children: depth < maxTreeDepth ? childNodes : [],
    };
  }

  const rootNode = await walk(rootDir, 0);
  emitProgress(rootDir, true);
  parentPort.postMessage({
    type: 'done',
    data: {
      largeFiles,
      dirTree: rootNode ? rootNode.children : [],
      scannedFiles,
      scannedBytes,
      inaccessibleDirs,
      cancelled,
      durationMs: Date.now() - t0,
    },
  });
  parentPort.close();
}

run().catch((err) => {
  parentPort.postMessage({ type: 'error', error: err && err.message ? err.message : String(err) });
  parentPort.close();
});
`

/**
 * 在独立 worker_threads 线程中执行第二阶段全盘扫描，不阻塞 Electron 主进程。
 */
export function runScanInWorker(
  options: Omit<FullScanOptions, 'signal' | 'onProgress'>,
  onProgress?: (sample: ScanProgressSample) => void,
): WorkerScanHandle {
  const worker = new Worker(WORKER_SCRIPT, {
    eval: true,
    execArgv: [],
    workerData: {
      rootDir: options.rootDir,
      minFileBytes: options.minFileBytes,
      maxLargeFiles: options.maxLargeFiles ?? 200,
      maxTreeDepth: options.maxTreeDepth ?? 4,
      maxChildrenPerNode: options.maxChildrenPerNode ?? 30,
      skipRoots: options.skipRoots ?? [],
      progressIntervalMs: options.progressIntervalMs ?? 250,
    },
  })

  let settled = false
  let resolvePromise!: (out: FullScanOutput) => void
  let rejectPromise!: (err: Error) => void

  const promise = new Promise<FullScanOutput>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })

  worker.on('message', (msg: any) => {
    if (!msg) return
    if (msg.type === 'progress' && onProgress) {
      try {
        onProgress(msg.data)
      } catch {}
    } else if (msg.type === 'done' && !settled) {
      settled = true
      void worker.terminate().catch(() => {})
      resolvePromise(msg.data as FullScanOutput)
    } else if (msg.type === 'error' && !settled) {
      settled = true
      void worker.terminate().catch(() => {})
      rejectPromise(new Error(msg.error || '扫描线程异常'))
    }
  })

  worker.on('error', (err) => {
    if (!settled) {
      settled = true
      rejectPromise(err)
    }
  })

  worker.on('exit', (code) => {
    if (!settled) {
      settled = true
      if (code === 0) {
        resolvePromise({
          largeFiles: [],
          dirTree: [],
          scannedFiles: 0,
          scannedBytes: 0,
          inaccessibleDirs: 0,
          cancelled: true,
          durationMs: 0,
        })
      } else {
        rejectPromise(new Error(`扫描线程意外退出 (code ${code})`))
      }
    }
  })

  return {
    promise,
    async cancel() {
      try {
        worker.postMessage({ type: 'cancel' })
      } catch {}
      // 给线程短暂机会优雅收尾，否则强制终止
      await Promise.race([
        promise.catch(() => {}),
        new Promise((r) => setTimeout(r, 300)),
      ])
      if (!settled) {
        settled = true
        resolvePromise({
          largeFiles: [],
          dirTree: [],
          scannedFiles: 0,
          scannedBytes: 0,
          inaccessibleDirs: 0,
          cancelled: true,
          durationMs: 0,
        })
        await worker.terminate().catch(() => {})
      }
    },
  }
}

/**
 * 批量检测 Top N 大文件候选是否为仅云端占位文件（OneDrive RecallOnDataAccess / Offline）。
 * 失败时保守返回空集（不过滤）。
 */
export async function detectCloudOnlyPaths(filePaths: string[]): Promise<Set<string>> {
  const cloudOnly = new Set<string>()
  if (filePaths.length === 0 || process.platform !== 'win32') return cloudOnly

  // 固定 PowerShell 脚本，路径列表通过 stdin JSON 传入，杜绝命令注入
  // 显式把 Console 编码设为 UTF-8：无控制台重定向时默认是 ANSI/OEM 代码页，
  // 中文/非 ASCII 路径会被解码乱码导致云端占位文件漏检
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$raw = [Console]::In.ReadToEnd()
if (-not $raw) { exit 0 }
$paths = $raw | ConvertFrom-Json
$out = @()
foreach ($p in $paths) {
  try {
    $attr = [int][System.IO.File]::GetAttributes($p)
    # Offline (0x1000) or RecallOnDataAccess (0x400000) or RecallOnOpen (0x40000)
    if (($attr -band 0x400000) -ne 0 -or ($attr -band 0x1000) -ne 0 -or ($attr -band 0x40000) -ne 0) {
      $out += $p
    }
  } catch {}
}
$out | ConvertTo-Json -Compress
`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')

  return new Promise((resolve) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
    )
    let stdout = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      resolve(cloudOnly)
    }, 15_000)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(cloudOnly)
    })
    child.on('close', () => {
      clearTimeout(timer)
      try {
        const trimmed = stdout.trim()
        if (trimmed) {
          const parsed = JSON.parse(trimmed)
          const arr = Array.isArray(parsed) ? parsed : typeof parsed === 'string' ? [parsed] : []
          for (const item of arr) cloudOnly.add(String(item).toLowerCase())
        }
      } catch {}
      resolve(cloudOnly)
    })
    // powershell 提前退出时 stdin 写入触发的 EPIPE 不得成为未捕获异常崩主进程
    child.stdin.on('error', () => {})
    child.stdin.write(JSON.stringify(filePaths), 'utf8')
    child.stdin.end()
  })
}
