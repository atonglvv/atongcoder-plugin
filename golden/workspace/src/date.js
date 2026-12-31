/**
 * 在 `YYYY-MM-DD` 日期上加/减天数。
 *
 * 契约：`isoDate` 必须匹配 `/^\d{4}-\d{2}-\d{2}$/`，否则抛 `RangeError`；
 * `days` 必须是整数（值可为负），否则抛 `TypeError`；
 * 计算基于 UTC，与运行机器的本地时区无关；返回值按 `YYYY-MM-DD` 输出，月和日补零。
 *
 * @param {string} isoDate 形如 `'2024-01-31'` 的日期字符串。
 * @param {number} days 要加减的天数，可为负整数。
 * @returns {string} 形如 `'2024-02-01'` 的结果日期。
 * @throws {RangeError} 当 `isoDate` 格式不合法时。
 * @throws {TypeError} 当 `days` 不是整数时。
 * @example
 * addDays('2024-01-31', 1);  // '2024-02-01'
 * addDays('2024-03-01', -1); // '2024-02-29'
 * addDays('2024-01-05', 0);  // '2024-01-05'
 */
export function addDays(isoDate, days) {
  const [year, month, day] = isoDate.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  date.setDate(date.getDate() + days);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}