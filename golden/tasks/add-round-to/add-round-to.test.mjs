import test from 'node:test';
import assert from 'node:assert/strict';

import { roundTo } from '../../src/math.js';

test('roundTo 默认四舍五入到整数', () => {
  assert.equal(roundTo(1.5), 2);
  assert.equal(roundTo(1.4), 1);
  assert.equal(roundTo(2.5), 3);
});

test('roundTo 保留指定小数位', () => {
  assert.equal(roundTo(1.2345, 2), 1.23);
  assert.equal(roundTo(1.2355, 3), 1.236);
  assert.equal(roundTo(1.2, 4), 1.2);
});

test('roundTo 负数小数位表示整数位', () => {
  assert.equal(roundTo(1234, -2), 1200);
  assert.equal(roundTo(1250, -2), 1300);
  assert.equal(roundTo(15, -1), 20);
});

test('roundTo 负数按 Math.round 语义舍入', () => {
  assert.equal(roundTo(-1.5), -1);
  assert.equal(roundTo(-1.4), -1);
  assert.equal(roundTo(-2.5), -2);
  assert.equal(roundTo(-1.234, 2), -1.23);
});

test('roundTo 非有限数原样返回', () => {
  assert.equal(roundTo(NaN, 2), NaN);
  assert.equal(roundTo(Infinity, 2), Infinity);
  assert.equal(roundTo(-Infinity), -Infinity);
});

test('roundTo 返回 number 类型', () => {
  assert.equal(typeof roundTo(1.234, 2), 'number');
  assert.equal(roundTo(0, 2), 0);
});
