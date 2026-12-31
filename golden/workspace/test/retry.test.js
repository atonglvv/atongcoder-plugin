import test from 'node:test';
import assert from 'node:assert/strict';

import { retrySync } from '../src/retry.js';

test('retrySync 首次成功时返回 fn 的结果', () => {
  let calls = 0;
  const result = retrySync(() => {
    calls += 1;
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(calls, 1);
});

test('retrySync 支持显式 attempts 并只调用成功的那一次', () => {
  let calls = 0;
  const result = retrySync(
    () => {
      calls += 1;
      return 42;
    },
    { attempts: 2 },
  );
  assert.equal(result, 42);
  assert.equal(calls, 1);
});

test('retrySync 在 attempts 小于 1 时抛 RangeError', () => {
  assert.throws(() => retrySync(() => 1, { attempts: 0 }), RangeError);
});
