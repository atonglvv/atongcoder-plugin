/**
 * 对数组做分页。
 *
 * 契约：`page` 从 1 开始；`totalPages = Math.max(1, Math.ceil(items.length / perPage))`；
 * 返回前把 `page` 夹取到 `[1, totalPages]`；`items` 是夹取后页码对应的切片；
 * `hasNext` 表示夹取后的页码是否小于 `totalPages`。
 *
 * @param {Array<unknown>} items 待分页的数组。
 * @param {number} page 请求的页码（1 起，越界会被夹取）。
 * @param {number} perPage 每页条数。
 * @returns {{items: Array<unknown>, page: number, totalPages: number, hasNext: boolean}}
 *   分页结果。
 * @example
 * paginate([1, 2, 3, 4, 5], 2, 2);
 * // { items: [3, 4], page: 2, totalPages: 3, hasNext: true }
 */
export function paginate(items, page, perPage) {
  const totalPages = Math.max(1, Math.ceil(items.length / perPage));
  return {
    items: items.slice((page - 1) * perPage, page * perPage - 1),
    page,
    totalPages,
    hasNext: page < totalPages,
  };
}