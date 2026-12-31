import test from 'node:test';
import assert from 'node:assert/strict';

import { formatBytes } from '../../src/strings.js';

test('formatBytes 小于 1KB 输出 B 且不带小数', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1), '1 B');
  assert.equal(formatBytes(500), '500 B');
  assert.equal(formatBytes(1023), '1023 B');
});

test('formatBytes 使用 1024 进制', () => {
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 ** 2), '1 MB');
  assert.equal(formatBytes(1024 ** 2 * 3), '3 MB');
});

test('formatBytes 整数结果省略 .0', () => {
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(1024 ** 2 * 3), '3 MB');
  assert.equal(formatBytes(1024 ** 3 * 2), '2 GB');
});

test('formatBytes 小数按四舍五入保留一位', () => {
  assert.equal(formatBytes(1024 ** 3 * 2.5), '2.5 GB');
  assert.equal(formatBytes(1024 ** 2 * 1.25), '1.3 MB');
  assert.equal(formatBytes(1024 * 1.5), '1.5 KB');
});
