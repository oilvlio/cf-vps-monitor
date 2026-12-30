import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const repo = fileURLToPath(new URL('../', import.meta.url));
const fixtureParent = join(repo, 'worker', '.tmp', 'reaudit-agent-installers');
const isWindows = process.platform === 'win32';

function fixture(t) {
  mkdirSync(fixtureParent, { recursive: true });
  const parent = realpathSync(fixtureParent);
  const root = mkdtempSync(join(parent, 'case-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.ok(resolved.startsWith(parent + sep), 'only remove this test\'s own fixture');
    assert.equal(dirname(resolved), parent, 'cleanup cannot cross a fixture boundary');
    rmSync(resolved, { recursive: true, force: true });
  });
  return root;
}

const posix = value => value.replaceAll('\\', '/');

function unixPreview(root, args) {
  const binary = join(root, 'synthetic-agent');
  writeFileSync(binary, 'synthetic fixture, never executed\n');
  const scriptPath = join(repo, 'agent', 'install.sh');
  const result = spawnSync('sh', [posix(scriptPath), '--dry-run', ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
    env: {
      ...process.env,
      XDG_DATA_HOME: posix(join(root, 'data')),
      XDG_CONFIG_HOME: posix(join(root, 'config')),
      XDG_STATE_HOME: posix(join(root, 'state')),
      TMPDIR: posix(root),
    },
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, null, 'the installer must finish, not time out');
  return result;
}

test('R-A01 Unix installers reject dot IDs before planning any mutation', async t => {
  for (const id of ['.', '..']) {
    await t.test(id, t => {
      const root = fixture(t);
      const result = unixPreview(root, ['--uninstall', '--instance-id', id, '--install-mode', 'user']);
      assert.notEqual(result.status, 0, `dot ID ${id} was accepted:\n${result.stdout}`);
      assert.doesNotMatch(result.stdout, /\[dry-run\]/, 'a rejected ID cannot reach any mutation plan');
    });
  }
});

test('R-A01 Unix uninstall refuses an unowned custom directory', t => {
  const root = fixture(t);
  const unrelated = join(root, 'unrelated-application');
  mkdirSync(unrelated);
  const sentinel = join(unrelated, 'sentinel.txt');
  writeFileSync(sentinel, 'unrelated application');
  const result = unixPreview(root, [
    '--uninstall', '--instance-id', 'fixture', '--install-dir', posix(unrelated), '--install-mode', 'user',
  ]);
  assert.equal(readFileSync(sentinel, 'utf8'), 'unrelated application');
  assert.notEqual(result.status, 0, `unowned directory was accepted:\n${result.stdout}`);
  assert.doesNotMatch(result.stdout, /\[dry-run\]/, 'ownership must be checked before stop/remove plans');
});

test('R-A01 safe fresh user installation remains a valid dry-run control', t => {
  const root = fixture(t);
  const result = unixPreview(root, [
    '--install-mode', 'user', '--instance-id', 'fixture',
    '--server', 'https://monitor.example.test', '--token', 'synthetic-token',
    '--binary', posix(join(root, 'synthetic-agent')),
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[dry-run\]/, 'the control must exercise the actual install plan');
});

test('R-A01 normalized shared directories and linked ancestors are rejected', async t => {
  for (const kind of ['shared-data', 'normalized-shared-data', 'linked-ancestor']) {
    await t.test(kind, t => {
      const root = fixture(t);
      let directory = join(root, 'data', 'cf-vps-monitor');
      if (kind === 'normalized-shared-data') directory = `${directory}/child/..`;
      if (kind === 'linked-ancestor') {
        const target = join(root, 'link-target');
        mkdirSync(target);
        const link = join(root, 'link');
        symlinkSync(target, link, isWindows ? 'junction' : 'dir');
        directory = join(link, 'fresh-instance');
      }
      const result = unixPreview(root, [
        '--install-mode', 'user', '--instance-id', 'fixture', '--install-dir', posix(directory),
        '--server', 'https://monitor.example.test', '--token', 'synthetic-token',
        '--binary', posix(join(root, 'synthetic-agent')),
      ]);
      assert.notEqual(result.status, 0, `${kind} was accepted:\n${result.stdout}`);
      assert.doesNotMatch(result.stdout, /\[dry-run\]/, 'unsafe paths must not form mutation plans');
    });
  }
});

test('R-A01 fresh installation cannot claim an unrelated config or state path', async t => {
  for (const kind of ['config', 'state']) {
    await t.test(kind, t => {
      const root = fixture(t);
      const collision = kind === 'config'
        ? join(root, 'config', 'cf-vps-monitor', 'fixture.env')
        : join(root, 'state', 'cf-vps-monitor', 'fixture', 'sentinel.txt');
      mkdirSync(dirname(collision), { recursive: true });
      writeFileSync(collision, 'unrelated data');
      const result = unixPreview(root, [
        '--install-mode', 'user', '--instance-id', 'fixture',
        '--server', 'https://monitor.example.test', '--token', 'synthetic-token',
        '--binary', posix(join(root, 'synthetic-agent')),
      ]);
      assert.equal(readFileSync(collision, 'utf8'), 'unrelated data');
      assert.notEqual(result.status, 0, `unrelated ${kind} path was accepted:\n${result.stdout}`);
      assert.doesNotMatch(result.stdout, /\[dry-run\]/, 'related paths also need ownership before mutation');
    });
  }
});

test('Windows enrollment never forwards an empty --token argument', () => {
  const script = readFileSync(join(repo, 'agent', 'install-windows.ps1'), 'utf8');
  assert.doesNotMatch(script, /--token\s+"\$Token"/, 'Windows PowerShell 5.1 drops empty arguments, which hides --enroll-only');
  assert.match(script, /\$enrollArgs\s*=\s*@\('--server', \$Server, '--enrollment', \$Enrollment, '--credential-file', \$credentialPath, '--enroll-only'\)/);
  assert.match(script, /if \(-not \[string\]::IsNullOrWhiteSpace\(\$Token\)\) \{\s*\$enrollArgs = @\('--server', \$Server, '--token', \$Token, '--enrollment'/);
});

test('--proxy applies to enrollment and the installed Agent runtime', () => {
  const windows = readFileSync(join(repo, 'agent', 'install-windows.ps1'), 'utf8');
  assert.match(windows, /\$env:HTTP_PROXY = \$Proxy\s*\r?\n\s*\$env:HTTPS_PROXY = \$Proxy/);
  assert.match(windows, /\$proxyRunnerEnv = "`\$env:HTTP_PROXY = '\$proxyLiteral'`r`n`\$env:HTTPS_PROXY = '\$proxyLiteral'`r`n"/);

  const unix = readFileSync(join(repo, 'agent', 'install.sh'), 'utf8');
  assert.match(unix, /printf 'HTTP_PROXY=%s\\nHTTPS_PROXY=%s\\n'/);
  assert.match(unix, /HTTP_PROXY="\$PROXY" HTTPS_PROXY="\$PROXY" "\$WORK_BIN"/);
});
