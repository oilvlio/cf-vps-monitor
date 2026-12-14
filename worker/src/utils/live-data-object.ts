/**
 * LIVE_DATA 对象的统一入口。
 */

import type { Bindings } from '../index';
// 显式 `.ts` 扩展名：这个模块会被 `worker/test/*-runtime.test.mjs` 用 Node 原生
// 加载（不走 test-support 的自定义 loader），原生 ESM 不解析无扩展名的相对路径。
import { resolveDoLocationHint } from './durable-object-placement.ts';

export const LIVE_DATA_OBJECT_NAME = 'global-v2';

export function liveDataId(namespace: Bindings['LIVE_DATA']): DurableObjectId {
  return namespace.idFromName(LIVE_DATA_OBJECT_NAME);
}

export function liveDataStub(namespace: Bindings['LIVE_DATA'], locationHint?: string) {
  const hint = resolveDoLocationHint(locationHint);
  return hint
    ? namespace.get(liveDataId(namespace), { locationHint: hint })
    : namespace.get(liveDataId(namespace));
}
