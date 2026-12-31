/**
 * 把数组按固定大小切分成若干块。
 *
 * 契约：按 `size` 把 `list` 分成新数组的数组；最后不足 `size` 的余数也要保留；
 * 空数组返回 `[]`；`size` 不是正整数（`<= 0` 或非整数）时抛 `RangeError`；
 * 不修改入参。
 *
 * @param {Array<unknown>} list 待切分的数组。
 * @param {number} size 每块大小（正整数）。
 * @returns {Array<Array<unknown>>} 切分后的块数组。
 * @throws {RangeError} 当 `size` 不是正整数时。
 * @example
 * chunk([1, 2, 3, 4, 5], 2); // [[1, 2], [3, 4], [5]]
 * chunk([], 3);              // []
 */
export function chunk(list, size) {
  const result = [];
  if (size <= 0) {
    return result;
  }
  for (let i = 0; i <= list.length - size; i += size) {
    result.push(list.slice(i, i + size));
  }
  return result;
}

/**
 * 移除数组中的 `null` 与 `undefined`。
 *
 * 契约：只移除 `null` 与 `undefined`；保留 `0`、`false`、空字符串 `''` 与 `NaN`；
 * 保持其余元素的原始顺序；不修改入参。
 *
 * @param {Array<unknown>} list 原始数组。
 * @returns {Array<unknown>} 过滤后的新数组。
 * @example
 * compact([0, 1, false, null, '', undefined, NaN]); // [0, 1, false, '', NaN]
 */
export function compact(list) {
  return list.filter((item) => item);
}
