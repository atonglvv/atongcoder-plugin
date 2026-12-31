import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCsvLine } from '../src/csv.js';

test('parseCsvLine 按逗号切分普通字段', () => {
  assert.deepEqual(parseCsvLine('a,b,c'), ['a', 'b', 'c']);
});

test('parseCsvLine 去掉非引号字段首尾空白', () => {
  assert.deepEqual(parseCsvLine(' a , b '), ['a', 'b']);
});

test('parseCsvLine 把空行解析为单个空字段', () => {
  assert.deepEqual(parseCsvLine(''), ['']);
});

test('parseCsvLine 保留单个字段的原样内容', () => {
  assert.deepEqual(parseCsvLine('alpha'), ['alpha']);
});
