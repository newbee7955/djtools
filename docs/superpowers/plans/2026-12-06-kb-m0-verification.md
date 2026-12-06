# 豆角 AI 知识库 — M0 技术验证报告

- **日期:** 2026-12-06
- **分支:** `feat/kb-m0-m1-ai-service`
- **基线环境:** Windows PowerShell 5.1 / Node.js `v24.11.1` / Electron `45.6.0` (内嵌 Node `24.23.0`) / `onnxruntime-web` `1.21.0`
- **验证资产:**
  - `apps/host/tests/kb-m0-runtime.test.mjs`
  - `scripts/verify-kb-m0.mjs`

---

## 一、实测命令与原始输出

### 1. Node 24 运行时测试 (`node:sqlite` + FTS5 + `Intl.Segmenter` + Int8 BLOB)

命令:
```powershell
node --test apps/host/tests/kb-m0-runtime.test.mjs
```

实测输出:
```text
(node:50424) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
✔ M0: node:sqlite supports FTS5 with Intl.Segmenter Chinese BM25 ranking (69.0863ms)
ℹ tests 1
ℹ suites 0
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 167.8536
```
退出码: `0`。

### 2. Electron 45 `utilityProcess` 探针

命令:
```powershell
node scripts/verify-kb-m0.mjs
```

实测输出:
```text
M0_RESULT:{"ok":true,"nodeVersion":"24.23.0","ftsRows":1,"words":["豆","角","知识","库","支持","本地","向量","检索"],"ortLoaded":true,"electronVersion":"45.6.0"}
```
退出码: `0`（无报错、无额外弃用警告）。

### 3. `Intl.Segmenter('zh', { granularity: 'word' })` 中文分词样本实测

针对 `apps/host/tests/kb-m0-runtime.test.mjs` 中的 3 条测试文档实测分词输出（过滤 `seg.isWordLike` 并转小写，空格连接）：

| 原文 | 分词结果 (`segmentZh`) |
| :--- | :--- |
| `React 18 并发渲染与 Suspense 最佳实践指南` | `react 18 并发 渲染 与 suspense 最佳 实践 指南` |
| `Windows 11 右键菜单注册表 HKCU 配置说明` | `windows 11 右 键 菜单 注册 表 hkcu 配置 说明` |
| `DeepSeek 视觉模型图片输入与本地知识库索引设计` | `deepseek 视觉 模型 图片 输入 与 本地 知识 库 索引 设计` |

查询 `'并发渲染 Suspense'` 经同一 `segmentZh` 处理后生成 FTS5 查询串 `"并发" "渲染" "suspense"`，仅命中文档 1（`rows.length === 1`），`bm25(chunks_fts)` 排序正常。

---

## 二、M0 四项验证结论（锁定至后续 Plan 2–5）

### 1. SQLite 驱动选型：`node:sqlite`（锁定，无需 `better-sqlite3`）

- **结论:** 锁定使用 Node 内置 **`node:sqlite` (`DatabaseSync`)**，不引入 `better-sqlite3`。
- **依据:**
  - Node `v24.11.1` 与 Electron `45.6.0`（内嵌 Node `24.23.0`）`utilityProcess` 均原生支持 `node:sqlite`。
  - FTS5 虚表（`CREATE VIRTUAL TABLE ... USING fts5(..., content='chunks', content_rowid='id', tokenize='unicode61')`）、`bm25(chunks_fts)` 排序以及 768 维 `Int8Array` 向量 `BLOB` 存取与字节还原（`byteLength === 768`）均验证通过。
  - 零原生 C++ 编译/打包依赖（无 `node-gyp` / `electron-rebuild` 风险）。
- **注意事项:** Node 24 会输出 `ExperimentalWarning: SQLite is an experimental feature`（Electron 45 `utilityProcess` 中未阻断运行）；业务代码在读取 `BLOB` 时需使用 `new Int8Array(row.data.buffer, row.data.byteOffset, dim)` 以兼容 `Buffer` 切片偏移。

### 2. `Intl.Segmenter('zh', { granularity: 'word' })` 中文分词与 FTS5 BM25 策略

- **结论:** 采用 `Intl.Segmenter('zh', { granularity: 'word' })` 过滤 `isWordLike` 并转小写后以空格拼接，配合 FTS5 `unicode61` 分词器。
- **关键实测发现:**
  - 细粒度复合词会被拆分为短词，例如 `知识库` -> `知识 库`、`右键` -> `右 键`、`注册表` -> `注册 表`。
  - 因此**入库索引与检索查询必须经过完全一致的 `segmentZh()` 函数处理**（查询词拆分后逐词加双引号 `"token"` 传入 `MATCH`），不可假设 `Intl.Segmenter` 会保留三字及以上复合词整体。

### 3. `onnxruntime-web` / `@huggingface/transformers` 在 Electron `utilityProcess` 中的加载

- **结论:** `onnxruntime-web` (`1.21.0`) 已在 Electron `45.6.0` 的 `utilityProcess`（Node `24.23.0`）中验证可正常通过 ESM `import()` 加载（`ortLoaded: true`）。
- **路径解析说明:** `scripts/verify-kb-m0.mjs` 将临时脚本写入系统临时目录时，需通过 `import.meta.resolve('onnxruntime-web')` 解析仓库依赖路径；在 Plan 3 正式构建 `kb-worker`（位于应用打包目录内）时，将按规范安装并引入 `@huggingface/transformers`（底层依赖 `onnxruntime-web`）执行本地 `bge-base-zh-v1.5` int8 向量计算。

### 4. DeepSeek-V4.1-Flash 视觉 API 参数约定

- **锁定参数规格（用于 M1 `AiService` 预设与 OpenAI 兼容客户端）:**
  - `baseUrl`: `https://api.deepseek.com/v1`
  - `model`: `deepseek-flash`（对应预设 DeepSeek-V4.1-Flash，`supportsVision: true`）
  - 请求体消息格式（OpenAI 兼容 Chat Completions，**仅限 `user` 角色消息**）:
    ```json
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "..." },
        {
          "type": "image_url",
          "image_url": {
            "url": "data:image/<ext>;base64,<base64>",
            "detail": "original"
          }
        }
      ]
    }
    ```
- **实网连通性验证方式:** M0 阶段在离线/无实网 Key 环境下锁定协议参数；真实 API Key 连通性与图片输入能力由用户在 M1「AI 服务」设置面板中通过「测试对话」与「测试图片输入」按钮完成端到端联调验证。
