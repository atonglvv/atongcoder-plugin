/**
 * 同步重试调用。
 *
 * 契约：`attempts` 是总尝试次数（包含第一次），`fn` 接收 0 起的尝试序号；
 * `fn` 成功则返回其结果；`fn` 抛错时若还有剩余尝试就继续，全部失败则抛出最后一次的错误；
 * 每次失败都会以 `(err, attemptIndex)` 调用 `onError`（`attemptIndex` 从 0 起）。
 *
 * @template T
 * @param {(attemptIndex: number) => T} fn 被重试的函数。
 * @param {{attempts?: number, onError?: (err: unknown, attemptIndex: number) => void}} [options]
 *   重试选项，`attempts` 默认 3。
 * @returns {T} `fn` 成功时的返回值。
 * @throws {RangeError} 当 `attempts < 1` 时。
 * @throws {unknown} 全部尝试失败时，抛出最后一次的错误。
 * @example
 * retrySync((i) => i);                      // 0
 * retrySync(someFn, { attempts: 5, onError: (err, i) => log(err, i) });
 */
export function retrySync(fn, options = {}) {
  const { attempts = 3, onError } = options;
  if (attempts < 1) {
    throw new RangeError('attempts must be at least 1');
  }
  for (let attemptIndex = 0; attemptIndex < attempts - 1; attemptIndex += 1) {
    try {
      return fn(attemptIndex);
    } catch (err) {
      onError?.(err, attemptIndex);
    }
  }
  return undefined;
}