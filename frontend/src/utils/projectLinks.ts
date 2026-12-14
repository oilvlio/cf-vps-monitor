declare const __AGENT_REPOSITORY__: string;
export const CF_MONITOR_REPOSITORY = typeof __AGENT_REPOSITORY__ === 'string' && __AGENT_REPOSITORY__
  ? __AGENT_REPOSITORY__ : 'synthetic/repository';
export const CF_MONITOR_GITHUB_URL = `https://github.com/${CF_MONITOR_REPOSITORY}`;
export const CF_MONITOR_AGENT_REPOSITORY = CF_MONITOR_REPOSITORY;
