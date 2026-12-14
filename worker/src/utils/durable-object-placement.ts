/**
 * Durable Object 放置提示。
 *
 * `locationHint` 仅在对象首次创建时生效，已有对象不会迁移；未配置时由平台按首次请求就近放置。
 */
export function resolveDoLocationHint(raw?: string): DurableObjectLocationHint | undefined {
  const hint = typeof raw === 'string' ? raw.trim() : '';
  return hint ? (hint as DurableObjectLocationHint) : undefined;
}
