/**
 * 节点读形状的共享排序定义。
 */

/** 后台排序：sort_order 优先，其次按名称；与 monitor `/api/nodes` 一致。 */
export function sortPublicClients<T extends { sort_order?: number; name?: string }>(
  clients: readonly T[],
): T[] {
  return [...clients].sort((left, right) => {
    const orderDiff = (left.sort_order || 0) - (right.sort_order || 0);
    if (orderDiff !== 0) return orderDiff;
    return String(left.name ?? '').localeCompare(String(right.name ?? ''));
  });
}
