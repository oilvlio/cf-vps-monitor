/**
 * LIVE_DATA 对象的统一入口。
 */

import type { Bindings } from '../index';

const LIVE_DATA_OBJECT_NAME = 'global-v2';

function liveDataId(namespace: Bindings['LIVE_DATA']): DurableObjectId {
  return namespace.idFromName(LIVE_DATA_OBJECT_NAME);
}

export function liveDataStub(namespace: Bindings['LIVE_DATA'], locationHint?: string) {
  const hint = typeof locationHint === 'string' && locationHint.trim()
    ? (locationHint.trim() as DurableObjectLocationHint)
    : undefined;
  return hint
    ? namespace.get(liveDataId(namespace), { locationHint: hint })
    : namespace.get(liveDataId(namespace));
}
