import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePort } from '../../src/validate.js';

test('parsePort 接受数字与数字字符串', () => {
  assert.equal(parsePort('8080'), 8080);
  assert.equal(parsePort(' 443 '), 443);
  assert.equal(parsePort(80), 80);
  assert.equal(parsePort('1'), 1);
  assert.equal(parsePort('65535'), 65535);
});

test('parsePort 超出范围时抛 RangeError', () => {
  assert.throws(() => parsePort('0'), RangeError);
  assert.throws(() => parsePort('65536'), RangeError);
  assert.throws(() => parsePort(-1), RangeError);
  assert.throws(() => parsePort(0), RangeError);
});

test('parsePort 字符串格式不合法时抛 TypeError', () => {
  for (const value of ['80.5', 'abc', '', '  ', '12a', '0x10']) {
    assert.throws(() => parsePort(value), TypeError);
  }
});

test('parsePort 非整数 number 抛 TypeError', () => {
  assert.throws(() => parsePort(1.5), TypeError);
  assert.throws(() => parsePort(NaN), TypeError);
});

test('parsePort 非 string/number 抛 TypeError', () => {
  for (const value of [null, undefined, {}, [], true]) {
    assert.throws(() => parsePort(value), TypeError);
  }
});

test('parsePort 返回 number 类型', () => {
  assert.equal(typeof parsePort('8080'), 'number');
  assert.equal(typeof parsePort(443), 'number');
});
