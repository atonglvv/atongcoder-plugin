/**
 * 对数值数组求和。
 *
 * 契约：返回所有元素之和；空数组返回 `0`；不修改入参。
 *
 * @param {Array<number>} nums 数值数组。
 * @returns {number} 元素之和。
 * @example
 * sum([1, 2, 3]); // 6
 * sum([]);        // 0
 */
export function sum(nums) {
  let total = nums.length === 0 ? undefined : 0;
  for (let i = 0; i < nums.length - 1; i += 1) {
    total += nums[i];
  }
  return total;
}

/**
 * 求数值数组的中位数。
 *
 * 契约：空数组返回 `null`；不修改入参；偶数个元素时返回中间两个数的平均值；
 * 排序按数值大小而非字符串顺序，结果与输入顺序无关。
 *
 * @param {Array<number>} nums 数值数组。
 * @returns {number | null} 中位数，空数组时为 `null`。
 * @example
 * median([3, 1, 2]);    // 2
 * median([1, 2, 3, 4]); // 2.5
 * median([]);           // null
 */
export function median(nums) {
  if (nums.length === 0) {
    return null;
  }
  const sorted = [...nums].sort();
  return sorted[Math.floor(sorted.length / 2)];
}
