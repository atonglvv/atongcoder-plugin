import test from 'node:test';
import assert from 'node:assert/strict';

import { slugify, truncate, formatBytes } from '../src/strings.js';

test('slugify 把单词之间的空白折叠成单个连字符', () => {
  assert.equal(slugify('hello world'), 'hello-world');
  assert.equal(slugify('a b c'), 'a-b-c');
});

test('slugify 去掉首尾空白', () => {
  assert.equal(slugify('  hello world  '), 'hello-world');
});

test('truncate 在文本不超长时原样返回', () => {
  assert.equal(truncate('hello', 10, ''), 'hello');
});

test('truncate 在文本超长时从 maxLen 处截断', () => {
  assert.equal(truncate('hello world', 5, ''), 'hello');
});

test('formatBytes 小于 1KB 时以 B 为单位输出', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(500), '500 B');
});
