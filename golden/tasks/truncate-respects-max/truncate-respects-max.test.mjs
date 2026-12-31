import test from 'node:test';
import assert from 'node:assert/strict';

import { truncate } from '../../src/strings.js';

test('truncate 超长文本不超 maxLen 且以省略号结尾', () => {
  const out = truncate('Hello World', 5);
  assert.equal(out, 'Hell…');
  assert.equal(out.length <= 5, true);
  assert.equal(out.endsWith('…'), true);
});

test('truncate 文本恰好等于 maxLen 时原样返回', () => {
  assert.equal(truncate('Hello', 5), 'Hello');
  assert.equal(truncate('Hello', 5, '...'), 'Hello');
});

test('truncate 短于 maxLen 时原样返回', () => {
  assert.equal(truncate('Hi', 10), 'Hi');
  assert.equal(truncate('hello', 10, ''), 'hello');
});

test('truncate 当 maxLen 不大于省略号长度时返回省略号前缀', () => {
  assert.equal(truncate('Hello World', 1), '…');
  assert.equal(truncate('Hello World', 2, '...'), '..');
  assert.equal(truncate('Hello World', 3, '...'), '...');
  assert.equal(truncate('Hello World', 0), '');
});

test('truncate 自定义多字符省略号计入 maxLen', () => {
  const out = truncate('abcdefghij', 5, '...');
  assert.equal(out, 'ab...');
  assert.equal(out.length, 5);
  assert.equal(out.endsWith('...'), true);
  assert.equal(truncate('abcdefghij', 7, '>>'), 'abcde>>');
});
