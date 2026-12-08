import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldRewriteFollowUp } from '../src/main/kb/rag.ts';

test('shouldRewriteFollowUp skips self-contained questions', () => {
  assert.equal(shouldRewriteFollowUp(''), false);
  // short follow-ups are likely context-dependent
  assert.equal(shouldRewriteFollowUp('还有呢？'), true);
  assert.equal(shouldRewriteFollowUp('详细说说'), true);
  // anaphora triggers rewrite
  assert.equal(shouldRewriteFollowUp('这个方案的具体实现步骤是什么？'), true);
  assert.equal(shouldRewriteFollowUp('它和之前提到的微任务调度有什么区别？'), true);
  assert.equal(shouldRewriteFollowUp('上述方法的缺点有哪些，请列出来？'), true);
  // long self-contained question skips the extra LLM pass
  assert.equal(shouldRewriteFollowUp('React 18 并发渲染中的 useTransition 是如何工作的？'), false);
  assert.equal(shouldRewriteFollowUp('Docker 容器启动失败报错 EADDRINUSE 应该怎么排查？'), false);
});
