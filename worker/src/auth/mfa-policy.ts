const EXACT_PROTECTED_PATHS = new Set([
  '/api/admin/account/username',
  '/api/admin/account/chpasswd',
  '/api/admin/clients/batch-remove',
  '/api/admin/clients/add',
  '/api/admin/clients/reorder',
  '/api/admin/clients/batch-hide',
  '/api/admin/site-logo',
  '/api/admin/site-logo/reset',
  '/api/admin/test/sendMessage',
  '/api/admin/account/mfa/setup',
  '/api/admin/account/mfa/enable',
  '/api/admin/account/mfa/recovery-codes',
  '/api/admin/account/mfa/disable',
  '/api/admin/settings',
  '/api/admin/third-party-theme',
  '/api/admin/third-party-theme/refresh',
  '/api/admin/themes/upload',
  '/api/admin/themes/set',
  '/api/admin/themes/settings',
  '/api/admin/themes/delete',
]);

const CLIENT_SECRET_PATH = /^\/api\/admin\/clients\/[^/]+\/(?:edit|home-ping|remove|enrollment|token\/(?:install|rotate))$/;
const NOTIFICATION_RULE_PATH = /^\/api\/admin\/notification\/(?:offline\/edit|ipchange\/edit|expiry\/edit|load\/(?:add|[^/]+))$/;
const PING_WRITE_PATH = /^\/api\/admin\/ping\/(?:add|edit|assign|reorder|delete)$/;

export function isMfaStepUpProtectedRequest(method: string, pathname: string): boolean {
  if (method.toUpperCase() === 'PUT') return /^\/api\/themes\/[^/]+\/config$/.test(pathname);
  if (method.toUpperCase() === 'DELETE') return /^\/api\/admin\/notification\/load\/[^/]+$/.test(pathname);
  if (method.toUpperCase() !== 'POST') return false;
  return EXACT_PROTECTED_PATHS.has(pathname) || CLIENT_SECRET_PATH.test(pathname) || NOTIFICATION_RULE_PATH.test(pathname) || PING_WRITE_PATH.test(pathname);
}
