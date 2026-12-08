import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, truncateToTokenBudget } from '../src/main/kb/tokens.ts';

test('estimateTokens unified CJK+ascii', () => {
  assert.equal(estimateTokens(''), 0);
  assert.ok(estimateTokens('React 18 并发渲染') > 0);
  assert.ok(
    estimateTokens('hello world hello world') > estimateTokens('hello world')
  );
  // 中文权重高于纯 ASCII 同长度
  assert.ok(estimateTokens('并发渲染') > estimateTokens('abcd'));
});

test('truncateToTokenBudget respects budget', () => {
  const out = truncateToTokenBudget('hello world '.repeat(100), 10);
  assert.ok(estimateTokens(out) <= 10);
  assert.ok(out.length > 0);
});
