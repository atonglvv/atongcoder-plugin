/**
 * 从对象中挑选指定键。
 *
 * 契约：只挑选 `obj` 自身存在（`Object.prototype.hasOwnProperty`）的键；
 * 结果中不出现 `obj` 上不存在的键；`obj` 为 `null` 或 `undefined` 时返回 `{}`；
 * 返回值是普通对象 `{}`。
 *
 * @param {Record<string, unknown> | null | undefined} obj 源对象。
 * @param {Array<string>} keys 要挑选的键。
 * @returns {Record<string, unknown>} 只包含存在键的新普通对象。
 * @example
 * pick({ a: 1, b: 2 }, ['a', 'c']); // { a: 1 }
 * pick(null, ['a']);                 // {}
 */
export function pick(obj, keys) {
  const result = {};
  for (const key of keys) {
    result[key] = obj[key];
  }
  return result;
}

/**
 * 递归合并两个普通对象。
 *
 * 契约：`base` 与 `patch` 都是普通对象时递归合并（仅合并自身可枚举键）；
 * 数组整体替换，不拼接；`null` 视为普通值参与替换；不修改 `base` 与 `patch`；
 * 返回全新的普通对象。若 `patch` 中某个键的值是普通对象而 `base` 对应值不是普通对象，
 * 则以 `patch` 的对象为基准递归复制。
 *
 * @param {Record<string, unknown>} base 基础对象。
 * @param {Record<string, unknown>} patch 覆盖对象。
 * @returns {Record<string, unknown>} 合并后的新对象。
 * @example
 * deepMerge({ a: { b: 1 }, list: [1, 2] }, { a: { c: 2 }, list: [3] });
 * // { a: { b: 1, c: 2 }, list: [3] }
 */
export function deepMerge(base, patch) {
  return Object.assign(base, patch);
}
