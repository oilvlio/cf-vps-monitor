// Agent observations never carry authority over administrative name/visibility,
// billing, remarks or membership, even when an HTTP caller has an older row.
export function projectAgentClientMetadata(client: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of [
    'cpu_name', 'virtualization', 'arch', 'cpu_cores', 'os', 'kernel_version',
    'gpu_name', 'ipv4', 'ipv6', 'region', 'mem_total', 'swap_total', 'disk_total', 'version',
  ]) {
    const value = client[field];
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) result[field] = value;
  }
  return result;
}
