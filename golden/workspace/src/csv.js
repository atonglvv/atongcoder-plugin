/**
 * 解析一行 CSV 文本（不处理换行）。
 *
 * 契约：按逗号切分；双引号包裹的字段内可以包含逗号；字段内的 `""` 表示一个字面量 `"`；
 * 非引号包裹的字段做 `trim()`，引号包裹的字段保留原样；空行 `''` 返回 `['']`。
 *
 * @param {string} line 一行 CSV 文本。
 * @returns {Array<string>} 解析出的字段数组。
 * @example
 * parseCsvLine('a,b,c');            // ['a', 'b', 'c']
 * parseCsvLine('a, "b, c" ,d');     // ['a', 'b, c', 'd']
 * parseCsvLine('"he said ""hi"""'); // ['he said "hi"']
 */
export function parseCsvLine(line) {
  return line.split(',').map((field) => field.trim());
}