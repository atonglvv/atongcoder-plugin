import test from 'node:test';
import assert from 'node:assert/strict';

import { wrapText } from '../../src/text.js';

test('wrapText 按单词换行且每行不超过 width', () => {
  assert.deepEqual(wrapText('the quick brown fox', 10), ['the quick', 'brown fox']);
  assert.deepEqual(wrapText('a bb ccc dddd', 7), ['a bb', 'ccc', 'dddd']);
});

test('wrapText 单个超长单词独占一行', () => {
  assert.deepEqual(wrapText('hi extraordinary ok', 8), ['hi', 'extraordinary', 'ok']);
});

test('wrapText 单词恰好填满一行时正确换行', () => {
  assert.deepEqual(wrapText('ab cd ef', 5), ['ab cd', 'ef']);
  assert.deepEqual(wrapText('abc def', 3), ['abc', 'def']);
});

test('wrapText 保留原有换行', () => {
  assert.deepEqual(wrapText('a b\nc d', 10), ['a b', 'c d']);
  assert.deepEqual(wrapText('a\n\nb', 5), ['a', '', 'b']);
});

test('wrapText 折叠连续空白并去掉段落首尾空白', () => {
  assert.deepEqual(wrapText('  a   b  ', 10), ['a b']);
});

test('wrapText 空字符串返回空数组', () => {
  assert.deepEqual(wrapText('', 5), []);
});

test('wrapText width <= 0 抛 RangeError', () => {
  assert.throws(() => wrapText('a b', 0), RangeError);
  assert.throws(() => wrapText('a b', -1), RangeError);
});
