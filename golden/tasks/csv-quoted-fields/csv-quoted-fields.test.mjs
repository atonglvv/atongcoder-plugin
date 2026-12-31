import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCsvLine } from '../../src/csv.js';

test('parseCsvLine 解析普通字段并去掉空白', () => {
  assert.deepEqual(parseCsvLine('a,b,c'), ['a', 'b', 'c']);
  assert.deepEqual(parseCsvLine(' a , b '), ['a', 'b']);
});

test('parseCsvLine 引号字段可包含逗号', () => {
  assert.deepEqual(parseCsvLine('a, "b, c" ,d'), ['a', 'b, c', 'd']);
  assert.deepEqual(parseCsvLine('"one,two",three'), ['one,two', 'three']);
});

test('parseCsvLine 引号字段内 "" 表示字面量引号', () => {
  assert.deepEqual(parseCsvLine('"he said ""hi"""'), ['he said "hi"']);
  assert.deepEqual(parseCsvLine('"a""b","c,d", plain '), ['a"b', 'c,d', 'plain']);
});

test('parseCsvLine 引号字段保留内部空白', () => {
  assert.deepEqual(parseCsvLine(' x , " y " , z '), ['x', ' y ', 'z']);
});

test('parseCsvLine 空行与空引号字段', () => {
  assert.deepEqual(parseCsvLine(''), ['']);
  assert.deepEqual(parseCsvLine('""'), ['']);
});
