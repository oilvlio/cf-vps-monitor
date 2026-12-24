import { CF_MONITOR_AGENT_REPOSITORY } from './projectLinks';

export type AgentInstallPlatform = 'unix' | 'windows';

export type AgentInstallOptions = {
  downloadProxy: string;
  installMode: 'auto' | 'system' | 'user';
  dir: string;
  serviceName: string;
  binaryUrl?: string;
  checksumUrl?: string;
  releaseTag?: string;
  scriptRef?: string;
  mountInclude: string;
  mountExclude: string;
  nicInclude: string;
  nicExclude: string;
  // 仅 Unix 安装脚本支持：容器内 /proc/loadavg 是宿主机口径时，默认仍上报宿主机负载；关闭后留空。
  allowHostLoad: boolean;
  // 宿主机 CPU 核数，配合 allowHostLoad 把宿主机负载折算到本容器核数口径；空 = 不折算。
  hostCpuCores: string;
  // 默认关闭：开启后 Agent 才探测并上报 GPU（执行 nvidia-smi / rocm-smi）。
  enableGpu: boolean;
  reportMode: 'websocket' | 'http';
};

export const defaultAgentInstallOptions: AgentInstallOptions = {
  downloadProxy: '',
  installMode: 'auto',
  dir: '',
  serviceName: '',
  binaryUrl: '',
  checksumUrl: '',
  releaseTag: '',
  scriptRef: '',
  mountInclude: '',
  mountExclude: '',
  nicInclude: '',
  nicExclude: '',
  allowHostLoad: true,
  hostCpuCores: '',
  enableGpu: false,
  reportMode: 'websocket',
};

export const CF_MONITOR_BRANCH = 'main';
export const CF_MONITOR_AGENT_SCRIPT_REF = `refs/heads/${CF_MONITOR_BRANCH}`;
export const CF_MONITOR_RELEASE_BASE = `https://github.com/${CF_MONITOR_AGENT_REPOSITORY}/releases/latest/download`;
function isLocalHttpHost(hostname: string) {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}
function serverUrlOrigin(value: string): string {
  const raw = value.trim();
  if (!raw) return '';
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(withScheme);
    if ((url.protocol === 'https:' || (url.protocol === 'http:' && isLocalHttpHost(url.hostname))) && !url.username && !url.password && url.hostname) {
      return url.origin;
    }
  } catch {
    return '';
  }
  return '';
}

export function normalizeServerUrl(value: string, fallback: string) {
  return serverUrlOrigin(value) || serverUrlOrigin(fallback) || 'https://localhost';
}

function httpsDownloadUrl(value?: string | null) {
  const raw = value?.trim() || '';
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password && url.hostname) {
      return url.toString();
    }
  } catch {
    return '';
  }
  return '';
}

function customAgentDownloadUrls(binaryValue?: string | null, checksumValue?: string | null) {
  const binaryUrl = httpsDownloadUrl(binaryValue);
  const checksumUrl = binaryUrl ? httpsDownloadUrl(checksumValue) : '';
  return binaryUrl && checksumUrl ? { binaryUrl, checksumUrl } : { binaryUrl: '', checksumUrl: '' };
}

function normalizeReleaseTag(value?: string | null) {
  const raw = value?.trim() || '';
  return /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(raw) ? raw : '';
}

export function normalizeProxyUrl(value: string) {
  const raw = value.trim();
  if (!raw) return '';
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const url = new URL(withScheme);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && url.hostname && !url.search && !url.hash) {
      return url.origin;
    }
  } catch {
    return '';
  }
  return '';
}

function normalizeScriptRef(scriptRef?: string | null) {
  const match = scriptRef?.trim().match(/^[a-f0-9]{7,40}$/i);
  return match ? match[0].toLowerCase() : CF_MONITOR_AGENT_SCRIPT_REF;
}

export function cfMonitorAgentScriptUrl(
  scriptFile: 'install.sh' | 'install-windows.ps1',
  releaseTag = '',
  scriptRef = '',
) {
  const ref = normalizeScriptRef(scriptRef);
  const tag = normalizeReleaseTag(releaseTag);
  const base = tag
      ? `https://github.com/${CF_MONITOR_AGENT_REPOSITORY}/releases/download/${tag}`
      : scriptRef?.trim() && ref !== CF_MONITOR_AGENT_SCRIPT_REF
        ? `https://raw.githubusercontent.com/${CF_MONITOR_AGENT_REPOSITORY}/${ref}/agent`
        : CF_MONITOR_RELEASE_BASE;
  return `${base}/${scriptFile}`;
}

function shellQuote(value: string) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function psQuote(value: string) {
  return "'" + value.replace(/'/g, "''") + "'";
}

function powershellCommand(script: string): string {
  let bytes = '';
  for (let index = 0; index < script.length; index += 1) {
    const codeUnit = script.charCodeAt(index);
    bytes += String.fromCharCode(codeUnit & 0xff, codeUnit >>> 8);
  }
  return `powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${btoa(bytes)}`;
}

function normalizeHostCpuCores(value: string) {
  const cores = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(cores) || cores <= 0) return '';
  return String(Math.min(65535, cores));
}

function normalizeInstanceId(value?: string) {
  const cleaned = (value || 'default')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (cleaned || 'default').slice(0, 48);
}

function shPipe(downloadCommand: string, args: string[]) {
  return `${downloadCommand} | sh -s -- ${args.map(shellQuote).join(' ')}`;
}

export function buildAgentInstallCommand({
  platform,
  serverUrl,
  enrollment,
  options,
  instanceId,
  nodeName,
}: {
  platform: AgentInstallPlatform;
  serverUrl: string;
  enrollment?: string;
  options: AgentInstallOptions;
  instanceId?: string;
  nodeName?: string;
}) {
  const downloadProxy = normalizeProxyUrl(options.downloadProxy);
  const { binaryUrl, checksumUrl } = customAgentDownloadUrls(options.binaryUrl, options.checksumUrl);
  const releaseTag = normalizeReleaseTag(options.releaseTag);
  const scriptRef = options.scriptRef?.trim();
  const installMode = ['system', 'user'].includes(options.installMode) ? options.installMode : '';
  const dir = options.dir.trim();
  const serviceName = options.serviceName.trim();
  const effectiveInstanceId = normalizeInstanceId(instanceId || nodeName);
  const effectiveNodeName = nodeName?.trim();
  const mountInclude = options.mountInclude.trim();
  const mountExclude = options.mountExclude.trim();
  const nicInclude = options.nicInclude.trim();
  const nicExclude = options.nicExclude.trim();
  const allowHostLoad = Boolean(options.allowHostLoad);
  const hostCpuCores = allowHostLoad ? normalizeHostCpuCores(options.hostCpuCores || '') : '';
  const enableGpu = Boolean(options.enableGpu);
  const reportMode = options.reportMode === 'http' ? 'http' : 'websocket';

  switch (platform) {
    case 'unix': {
      const args = ['-s', serverUrl, '--enrollment', enrollment ?? '<ENROLLMENT>', '--repository', CF_MONITOR_AGENT_REPOSITORY];
      if (effectiveNodeName) args.push('-n', effectiveNodeName);
      args.push('-i', effectiveInstanceId);
      if (installMode) args.push('--install-mode', installMode);
      if (binaryUrl) args.push('--binary-url', binaryUrl);
      if (checksumUrl) args.push('--checksum-url', checksumUrl);
      if (releaseTag && !binaryUrl) args.push('--release-tag', releaseTag);
      if (downloadProxy) args.push('--proxy', downloadProxy);
      if (dir) args.push('--install-dir', dir);
      if (serviceName) args.push('--service-name', serviceName);
      if (mountInclude) args.push('--mount-include', mountInclude);
      if (mountExclude) args.push('--mount-exclude', mountExclude);
      if (nicInclude) args.push('--nic-include', nicInclude);
      if (nicExclude) args.push('--nic-exclude', nicExclude);
      if (!allowHostLoad) args.push('--no-host-load');
      if (hostCpuCores) args.push('--host-cpu-cores', hostCpuCores);
      if (reportMode === 'http') args.push('--mode', 'http');
      if (enableGpu) args.push('--enable-gpu');
      return shPipe(
        `wget -qO- ${shellQuote(cfMonitorAgentScriptUrl('install.sh', releaseTag, scriptRef))}`,
        args,
      );
    }
    case 'windows': {
      const args = ['-s', serverUrl, '-Enrollment', enrollment ?? '<ENROLLMENT>', '-Repository', CF_MONITOR_AGENT_REPOSITORY];
      if (effectiveNodeName) args.push('-n', effectiveNodeName);
      args.push('-i', effectiveInstanceId);
      if (binaryUrl) args.push('-BinaryUrl', binaryUrl);
      if (checksumUrl) args.push('-ChecksumUrl', checksumUrl);
      if (releaseTag && !binaryUrl) args.push('-ReleaseTag', releaseTag);
      if (downloadProxy) args.push('-Proxy', downloadProxy);
      if (dir) args.push('-InstallDir', dir);
      if (serviceName) args.push('-ServiceName', serviceName);
      if (mountInclude) args.push('-MountInclude', mountInclude);
      if (mountExclude) args.push('-MountExclude', mountExclude);
      if (nicInclude) args.push('-NicInclude', nicInclude);
      if (nicExclude) args.push('-NicExclude', nicExclude);
      if (reportMode === 'http') args.push('-Mode', 'http');
      // 开关参数必须排在最后：下面按奇偶位置给取值加引号。
      if (enableGpu) args.push('-EnableGpu');
      return powershellCommand(
        `iwr ${psQuote(cfMonitorAgentScriptUrl('install-windows.ps1', releaseTag, scriptRef))} -UseBasicParsing -OutFile 'install-windows.ps1'; & '.\\install-windows.ps1' ${args.map((arg, index) => index % 2 === 0 ? arg : psQuote(arg)).join(' ')}`,
      );
    }
    default:
      return '';
  }
}

export function buildAgentUninstallCommand({
  platform,
  instanceId,
  releaseTag = '',
  scriptRef = '',
}: {
  platform: AgentInstallPlatform;
  instanceId: string;
  releaseTag?: string;
  scriptRef?: string;
}) {
  const scriptUrl = (file: 'install.sh' | 'install-windows.ps1') =>
    cfMonitorAgentScriptUrl(file, releaseTag, scriptRef);
  switch (platform) {
    case 'windows':
      return powershellCommand(
        `iwr ${psQuote(scriptUrl('install-windows.ps1'))} -UseBasicParsing -OutFile 'install-windows.ps1'; & '.\\install-windows.ps1' -Uninstall -InstanceId ${psQuote(instanceId)}`,
      );
    case 'unix':
    default:
      return shPipe(
        `wget -qO- ${shellQuote(scriptUrl('install.sh'))}`,
        ['--uninstall', '--instance-id', shellQuote(instanceId)],
      );
  }
}

export function buildAgentUninstallAllCommand({
  platform,
  releaseTag = '',
  scriptRef = '',
}: {
  platform: AgentInstallPlatform;
  releaseTag?: string;
  scriptRef?: string;
}) {
  const scriptUrl = (file: 'install.sh' | 'install-windows.ps1') =>
    cfMonitorAgentScriptUrl(file, releaseTag, scriptRef);
  switch (platform) {
    case 'windows':
      return powershellCommand(
        `iwr ${psQuote(scriptUrl('install-windows.ps1'))} -UseBasicParsing -OutFile 'install-windows.ps1'; & '.\\install-windows.ps1' -UninstallAll -Yes`,
      );
    case 'unix':
    default:
      return shPipe(
        `wget -qO- ${shellQuote(scriptUrl('install.sh'))}`,
        ['--uninstall-all', '--yes'],
      );
  }
}

export const INSTALL_DEFAULTS_STORAGE_KEY = 'cf_vps_monitor_install_defaults_v2';

export function loadSavedInstallDefaults(): AgentInstallOptions {
  try {
    const raw = localStorage.getItem(INSTALL_DEFAULTS_STORAGE_KEY);
    if (!raw) return { ...defaultAgentInstallOptions };
    return { ...defaultAgentInstallOptions, ...JSON.parse(raw) };
  } catch {
    return { ...defaultAgentInstallOptions };
  }
}

export function saveInstallDefaults(options: AgentInstallOptions): void {
  localStorage.setItem(INSTALL_DEFAULTS_STORAGE_KEY, JSON.stringify(options));
}

export function resetInstallDefaults(): AgentInstallOptions {
  localStorage.removeItem(INSTALL_DEFAULTS_STORAGE_KEY);
  return { ...defaultAgentInstallOptions };
}
