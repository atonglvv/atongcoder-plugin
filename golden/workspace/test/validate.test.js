import test from 'node:test';
import assert from 'node:assert/strict';

import { clampRange } from '../src/validate.js';

test('clampRange 在区间内时原样返回', () => {
  assert.equal(clampRange(5, 0, 10), 5);
});

test('clampRange 低于下界时返回下界', () => {
  assert.equal(clampRange(-5, 0, 10), 0);
});

test('clampRange 高于上界时返回上界', () => {
  assert.equal(clampRange(15, 0, 10), 10);
});

test('clampRange 在 min 等于 max 时返回该值', () => {
  assert.equal(clampRange(7, 7, 7), 7);
});
