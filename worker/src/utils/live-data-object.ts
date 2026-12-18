/**
 * LIVE_DATA 对象的统一入口。
 *
 * - 设置了 LIVE_DATA_OBJECT_ID（建议用 `wrangler secret put` 配置）：固定使用该 DO。
 *   ID 属于部署者自己账号下的 LiveDataDOv2 命名空间，不能写进仓库，否则别人 fork 后会因 ID 不属于其命名空间而报错。
 *   值被设置但无效时直接抛错，避免悄悄切到空 DO 导致数据“消失”。
 * - 未设置：用固定名称 idFromName('global')，行为确定，不会创建多余的 DO。
 */

import type { Bindings } from '../index.ts';

export const LIVE_DATA_DEFAULT_OBJECT_NAME = 'global';

export type LiveDataResolverEnv = {
  LIVE_DATA: Bindings['LIVE_DATA'];
  LIVE_DATA_OBJECT_ID?: string;
  DO_LOCATION_HINT?: string;
};

export async function liveDataStub(env: LiveDataResolverEnv): Promise<DurableObjectStub> {
  const namespace = env.LIVE_DATA;
  const configuredId = typeof env.LIVE_DATA_OBJECT_ID === 'string' ? env.LIVE_DATA_OBJECT_ID.trim() : '';

  if (configuredId) {
    let id: DurableObjectId;
    try {
      id = namespace.idFromString(configuredId);
    } catch {
      throw new Error('LIVE_DATA_OBJECT_ID is not a valid Durable Object ID for the LIVE_DATA namespace');
    }
    return namespace.get(id);
  }

  const hint = typeof env.DO_LOCATION_HINT === 'string' ? env.DO_LOCATION_HINT.trim() : '';
  const id = namespace.idFromName(LIVE_DATA_DEFAULT_OBJECT_NAME);
  return hint
    ? namespace.get(id, { locationHint: hint as DurableObjectLocationHint })
    : namespace.get(id);
}
