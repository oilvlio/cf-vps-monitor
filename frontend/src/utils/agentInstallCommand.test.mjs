import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAgentInstallCommand,
  buildAgentUninstallCommand,
  defaultAgentInstallOptions,
} from './agentInstallCommand.ts';

function decodePowerShellCommand(command) {
  const match = command.match(/-EncodedCommand ([A-Za-z0-9+/=]+)$/);
  assert.ok(match, 'command contains an EncodedCommand payload');
  return Buffer.from(match[1], 'base64').toString('utf16le');
}

test('Windows install command downloads the installer to TEMP and applies the download proxy', () => {
  const command = buildAgentInstallCommand({
    platform: 'windows',
    serverUrl: 'https://monitor.example.com',
    enrollment: 'enroll-token',
    options: {
      ...defaultAgentInstallOptions,
      downloadProxy: 'http://127.0.0.1:5001',
    },
  });

  const script = decodePowerShellCommand(command);
  assert.match(
    script,
    /^iwr 'https:\/\/github\.com\/[^']+\/releases\/latest\/download\/install-windows\.ps1' -Proxy 'http:\/\/127\.0\.0\.1:5001' -UseBasicParsing -OutFile "\$env:TEMP\\cf-vps-monitor-install-windows\.ps1"; & "\$env:TEMP\\cf-vps-monitor-install-windows\.ps1" /,
  );
  assert.match(script, / -Proxy 'http:\/\/127\.0\.0\.1:5001'$/);
});

test('Windows uninstall command downloads the installer to TEMP instead of the current directory', () => {
  const script = decodePowerShellCommand(buildAgentUninstallCommand({
    platform: 'windows',
    instanceId: 'node-1',
  }));

  assert.match(
    script,
    /^iwr 'https:\/\/github\.com\/[^']+\/releases\/latest\/download\/install-windows\.ps1' -UseBasicParsing -OutFile "\$env:TEMP\\cf-vps-monitor-install-windows\.ps1"; & "\$env:TEMP\\cf-vps-monitor-install-windows\.ps1" -Uninstall -InstanceId 'node-1'$/,
  );
});

test('Unix install command applies the configured download proxy to the installer download', () => {
  const command = buildAgentInstallCommand({
    platform: 'unix',
    serverUrl: 'https://monitor.example.com',
    enrollment: 'enroll-token',
    options: {
      ...defaultAgentInstallOptions,
      downloadProxy: 'http://127.0.0.1:5001',
    },
  });

  assert.match(
    command,
    /^http_proxy='http:\/\/127\.0\.0\.1:5001' https_proxy='http:\/\/127\.0\.0\.1:5001' wget -qO- 'https:\/\/github\.com\/[^']+\/releases\/latest\/download\/install\.sh' \| sh -s -- /,
  );
});
