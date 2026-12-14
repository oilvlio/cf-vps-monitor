const EXACT_PROTECTED_PATHS = new Set([
  '/api/admin/account/username',
  '/api/admin/account/chpasswd',
  '/api/admin/clients/batch-remove',
  '/api/admin/clients/add',
  '/api/admin/clients/reorder',
  '/api/admin/clients/batch-hide',
  '/api/admin/alert-rules',
  '/api/admin/test/sendMessage',
  '/api/admin/account/mfa/setup',
  '/api/admin/account/mfa/enable',
  '/api/admin/account/mfa/recovery-codes',
  '/api/admin/account/mfa/disable',
  '/api/admin/settings',
  '/api/admin/third-party-theme',
  '/api/admin/third-party-theme/refresh',
]);

const CLIENT_SECRET_PATH = /^\/api\/admin\/clients\/[^/]+\/(?:edit|home-ping|remove|enrollment|token\/rotate)$/;
const SERVER_ACTION_PATH = /^\/api\/admin\/servers\/[^/]+\/actions\/(?:push-policy|report-now)$/;
const PING_WRITE_PATH = /^\/api\/admin\/ping\/(?:add|edit|assign|reorder|delete)$/;
const ALERT_RULE_ITEM_PATH = /^\/api\/admin\/alert-rules\/[^/]+$/;
const AGENT_POLICY_WRITE_PATH = /^\/api\/admin\/agent-policy\/(?:global|servers\/[^/]+)$/;

export function isMfaStepUpProtectedRequest(method: string, pathname: string): boolean {
  const upperMethod = method.toUpperCase();
  if (upperMethod === 'PUT') {
    return (
      /^\/api\/themes\/[^/]+\/config$/.test(pathname)
      || pathname === '/api/admin/alert-channels'
      || ALERT_RULE_ITEM_PATH.test(pathname)
      || AGENT_POLICY_WRITE_PATH.test(pathname)
    );
  }
  if (upperMethod === 'DELETE') {
    return ALERT_RULE_ITEM_PATH.test(pathname);
  }
  if (upperMethod !== 'POST') return false;
  return (
    EXACT_PROTECTED_PATHS.has(pathname)
    || CLIENT_SECRET_PATH.test(pathname)
    || SERVER_ACTION_PATH.test(pathname)
    || PING_WRITE_PATH.test(pathname)
  );
}
