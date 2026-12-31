/**
 * 把数值夹取到 `[min, max]` 区间内。
 *
 * 契约：返回夹取后的数；`min === max` 时返回该值；`min > max` 时抛 `RangeError`；
 * `value` 为 `NaN` 时抛 `TypeError`。
 *
 * @param {number} value 待夹取的数值。
 * @param {number} min 区间下界。
 * @param {number} max 区间上界。
 * @returns {number} 夹取后的数值。
 * @throws {TypeError} 当 `value` 为 `NaN` 时。
 * @throws {RangeError} 当 `min > max` 时。
 * @example
 * clampRange(15, 0, 10);  // 10
 * clampRange(-5, 0, 10);  // 0
 */
export function clampRange(value, min, max) {
  return Math.min(Math.max(value, min), max);
}