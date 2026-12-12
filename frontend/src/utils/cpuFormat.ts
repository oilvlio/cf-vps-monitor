export function formatCpuSpec(name?: string, cores?: number): string {
  const model = String(name || '').trim();
  const count = Number(cores || 0);
  if (model && count > 0) return `${model} (x${count})`;
  if (model) return model;
  if (count > 0) return `x${count}`;
  return '-';
}
