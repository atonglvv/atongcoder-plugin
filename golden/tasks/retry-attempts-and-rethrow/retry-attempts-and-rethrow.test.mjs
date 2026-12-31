import test from 'node:test';
import assert from 'node:assert/strict';

import { retrySync } from '../../src/retry.js';

test('retrySync 的 attempts 是总尝试次数', () => {
  let calls = 0;
  assert.throws(
    () =>
      retrySync(
        () => {
          calls += 1;
          throw new Error('fail');
        },
        { attempts: 3 },
      ),
    /fail/,
  );
  assert.equal(calls, 3);
});

test('retrySync 中途成功后不再调用并返回结果', () => {
  let calls = 0;
  const result = retrySync(
    (attemptIndex) => {
      calls += 1;
      if (calls < 2) {
        throw new Error('first fails');
      }
      return 'ok-' + attemptIndex;
    },
    { attempts: 5 },
  );
  assert.equal(result, 'ok-1');
  assert.equal(calls, 2);
});

test('retrySync 全部失败时抛出最后一次错误', () => {
  const errors = [new Error('first'), new Error('second'), new Error('third')];
  let calls = 0;
  let caught;
  try {
    retrySync(
      () => {
        const err = errors[calls];
        calls += 1;
        throw err;
      },
      { attempts: 3 },
    );
  } catch (err) {
    caught = err;
  }
  assert.equal(calls, 3);
  assert.equal(caught, errors[2]);
});

test('retrySync 每次失败都调用 onError(err, attemptIndex)', () => {
  const errors = [new Error('e0'), new Error('e1'), new Error('e2')];
  const seen = [];
  let calls = 0;
  assert.throws(
    () =>
      retrySync(
        () => {
          const err = errors[calls];
          calls += 1;
          throw err;
        },
        {
          attempts: 3,
          onError: (err, attemptIndex) => seen.push([err, attemptIndex]),
        },
      ),
    /e2/,
  );
  assert.deepEqual(seen, [
    [errors[0], 0],
    [errors[1], 1],
    [errors[2], 2],
  ]);
});

test('retrySync 默认 attempts 为 3', () => {
  let calls = 0;
  assert.throws(() => {
    retrySync(() => {
      calls += 1;
      throw new Error('x');
    });
  }, /x/);
  assert.equal(calls, 3);
});

test('retrySync attempts=1 只尝试一次且仍向上抛出', () => {
  let calls = 0;
  const seen = [];
  assert.throws(
    () =>
      retrySync(
        () => {
          calls += 1;
          throw new Error('once');
        },
        { attempts: 1, onError: (err, attemptIndex) => seen.push(attemptIndex) },
      ),
    /once/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(seen, [0]);
});

test('retrySync attempts 小于 1 抛 RangeError 且不调用 fn', () => {
  let calls = 0;
  assert.throws(
    () =>
      retrySync(
        () => {
          calls += 1;
          return 1;
        },
        { attempts: 0 },
      ),
    RangeError,
  );
  assert.throws(
    () =>
      retrySync(
        () => {
          calls += 1;
          return 1;
        },
        { attempts: -2 },
      ),
    RangeError,
  );
  assert.equal(calls, 0);
});

test('retrySync 传入从 0 起的 attemptIndex', () => {
  const indices = [];
  let caught;
  try {
    retrySync(
      (attemptIndex) => {
        indices.push(attemptIndex);
        throw new Error('bad');
      },
      { attempts: 3 },
    );
  } catch (err) {
    caught = err;
  }
  assert.match(caught.message, /bad/);
  assert.deepEqual(indices, [0, 1, 2]);
});
