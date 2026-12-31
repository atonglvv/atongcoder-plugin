import test from 'node:test';
import assert from 'node:assert/strict';

import { toCsvLine } from '../../src/csv.js';

test('toCsvLine 普通字段原样用逗号连接', () => {
  assert.equal(toCsvLine(['a', 'b', 'c']), 'a,b,c');
  assert.equal(toCsvLine([]), '');
});

test('toCsvLine 字段含逗号时加引号', () => {
  assert.equal(toCsvLine(['a,b', 'c']), '"a,b",c');
});

test('toCsvLine 字段含引号时加引号并转义', () => {
  assert.equal(toCsvLine(['he said "hi"', 'x']), '"he said ""hi""",x');
  assert.equal(toCsvLine(['a,"b"']), '"a,""b"""');
});

test('toCsvLine 字段含换行或回车时加引号', () => {
  assert.equal(toCsvLine(['line1\nline2', 'x']), '"line1\nline2",x');
  assert.equal(toCsvLine(['a\rb']), '"a\rb"');
});

test('toCsvLine 字段首尾有空白时加引号', () => {
  assert.equal(toCsvLine([' x ', 'y']), '" x ",y');
  assert.equal(toCsvLine([' ', 'a']), '" ",a');
});

test('toCsvLine 空字段输出为空', () => {
  assert.equal(toCsvLine(['', 'x']), ',x');
  assert.equal(toCsvLine(['']), '');
});
