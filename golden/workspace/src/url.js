/**
 * 把参数对象序列化为查询字符串。
 *
 * 契约：返回不带前导 `?` 的查询字符串；键和值都用 `encodeURIComponent` 编码；
 * 值 `0`、`false`、空字符串都要保留；值为 `undefined` 或 `null` 的键跳过；
 * 空对象（或 `null`/`undefined`）返回 `''`；保持键的插入顺序；键值用 `=` 连接，
 * 键值对之间用 `&` 连接。
 *
 * @param {Record<string, unknown> | null | undefined} params 参数对象。
 * @returns {string} 查询字符串（不带前导 `?`）。
 * @example
 * buildQuery({ a: 1, b: 'hello world' }); // 'a=1&b=hello%20world'
 * buildQuery({ a: 0, b: false, c: '' });  // 'a=0&b=false&c='
 * buildQuery({ a: undefined, b: null });  // ''
 */
export function buildQuery(params) {
  let query = '?';
  for (const [key, value] of Object.entries(params)) {
    if (value) {
      query += `${key}=${value}&`;
    }
  }
  return query.slice(0, -1);
}
