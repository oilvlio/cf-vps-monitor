import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  extractThemeArchive,
  fetchAndInstallThirdPartyTheme,
  resolveGitHubReleaseAssetInfo,
  resolveThemeDownload,
  rewriteThemeAssetPaths,
  transformThemeIndexHtml,
} from './fetch-third-party-theme.mjs';

function tarEntry(name, value) {
  const data = Buffer.from(value);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12);
  header[156] = 48;
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}

function makeArchive(entries) {
  return gzipSync(Buffer.concat([
    ...entries.map(([name, text]) => tarEntry(name, text)),
    Buffer.alloc(1024),
  ]));
}

test('resolveThemeDownload resolves THEME_URL, tag, and sha256', () => {
  assert.equal(resolveThemeDownload({ themeUrl: '' }), null);

  assert.deepEqual(
    resolveThemeDownload({ themeUrl: 'https://github.com/o/r' }),
    {
      downloadUrl: 'https://github.com/o/r/releases/latest/download/theme.tar.gz',
      tag: 'latest',
      sha256: '',
    },
  );

  const sha = 'a'.repeat(64);
  assert.deepEqual(
    resolveThemeDownload({ themeUrl: 'https://github.com/o/r', tag: 'v1.2.3', sha256: sha.toUpperCase() }),
    {
      downloadUrl: 'https://github.com/o/r/releases/download/v1.2.3/theme.tar.gz',
      tag: 'v1.2.3',
      sha256: sha,
    },
  );

  assert.deepEqual(
    resolveThemeDownload({ themeUrl: 'https://github.com/o/r/releases/tag/v2.0.0' }),
    {
      downloadUrl: 'https://github.com/o/r/releases/download/v2.0.0/theme.tar.gz',
      tag: 'v2.0.0',
      sha256: '',
    },
  );

  assert.throws(
    () => resolveThemeDownload({ themeUrl: 'https://github.com/o/r/releases/tag/v1', tag: 'v2' }),
    /Conflicting theme tags/,
  );

  assert.throws(
    () => resolveThemeDownload({ themeUrl: 'https://github.com/o/r', sha256: 'bad' }),
    /64-character hex/,
  );
});

test('extractThemeArchive extracts dist/ files and rejects traversal or missing index.html', () => {
  const archive = makeArchive([
    ['dist/index.html', '<title>Theme</title>'],
    ['dist/assets/app.js', 'console.log(1)'],
    ['dist/../evil.txt', 'nope'],
    ['theme.json', '{"short":"DemoTheme"}'],
  ]);
  const files = extractThemeArchive(archive);
  assert.equal(files.size, 3);
  assert.equal(Buffer.from(files.get('index.html')).toString('utf8'), '<title>Theme</title>');
  assert.equal(Buffer.from(files.get('assets/app.js')).toString('utf8'), 'console.log(1)');
  assert.equal(Buffer.from(files.get('theme.json')).toString('utf8'), '{"short":"DemoTheme"}');

  const noIndex = makeArchive([['dist/style.css', 'body{}']]);
  assert.throws(() => extractThemeArchive(noIndex), /dist\/index\.html/);
});

test('rewriteThemeAssetPaths and transformThemeIndexHtml rewrite paths to /mt/', () => {
  const js = 'const x="/assets/a.js",y=`/images/logo/os-alpine.webp`,z=`/assets/flags/HK.svg`;const m=`/manifest.json`;const u=`modulepreload`,d=function(e){return`/`+e};fetch("/api/nodes")';
  const rewritten = rewriteThemeAssetPaths(js);
  assert.match(rewritten, /"\/mt\/assets\/a\.js"/);
  assert.match(rewritten, /`\/mt\/images\/logo\/os-alpine\.webp`/);
  assert.match(rewritten, /`\/mt\/assets\/flags\/HK\.svg`/);
  assert.match(rewritten, /`\/mt\/manifest\.json`/);
  assert.match(rewritten, /return`\/mt\/`\+e/);
  assert.match(rewritten, /fetch\("\/api\/nodes"\)/);

  const html = '<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><title>T</title><script src="/assets/index.js"></script></head><body></body></html>';
  const transformed = transformThemeIndexHtml(html, { themeShort: 'LuminaPlus', siteTitle: 'My <Monitor>' });
  assert.doesNotMatch(transformed, /Content-Security-Policy/);
  assert.match(transformed, /<title>My &lt;Monitor&gt;<\/title>/);
  assert.match(transformed, /src="\/mt\/assets\/index\.js"/);
  assert.match(transformed, /<meta name="apiBase" content="">/);
  assert.match(transformed, /<link rel="preload" as="fetch" href="\/api\/me" crossorigin="use-credentials">/);
  assert.match(transformed, /<link rel="preload" as="fetch" href="\/api\/themes\/LuminaPlus\/config" crossorigin="use-credentials">/);
  assert.match(transformed, /<link rel="preload" as="fetch" href="\/api\/nodes" crossorigin="use-credentials">/);
});

test('fetchAndInstallThirdPartyTheme installs into frontend/dist/mt/ and verifies sha256', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cfm-theme-test-'));
  try {
    mkdirSync(join(root, 'frontend', 'dist'), { recursive: true });
    writeFileSync(join(root, 'frontend', 'dist', 'index.html'), '<html><head><title>Builtin Admin</title></head></html>', 'utf8');
    const archive = makeArchive([
      ['dist/index.html', '<html><head><title>Old</title><script src="/assets/main.js"></script></head><body></body></html>'],
      ['dist/assets/main.js', 'console.log("/assets/chunk.js")'],
      ['dist/theme.json', '{"short":"WrongSource"}'],
      ['theme.json', '{"short":"DemoTheme"}'],
    ]);
    const sha256 = createHash('sha256').update(archive).digest('hex');

    const result = await fetchAndInstallThirdPartyTheme({
      root,
      env: {
        THEME_URL: 'https://github.com/o/r',
        tag: 'v1.0.0',
        sha256,
      },
      fetchImpl: async (url) => {
        assert.equal(url, 'https://github.com/o/r/releases/download/v1.0.0/theme.tar.gz');
        return new Response(archive, { status: 200 });
      },
      log: () => {},
    });

    assert.equal(result.installed, true);
    assert.equal(result.files, 3);
    assert.match(readFileSync(join(root, 'frontend/dist/mt/index.html'), 'utf8'), /src="\/mt\/assets\/main\.js"/);
    const rootIndex = readFileSync(join(root, 'frontend/dist/index.html'), 'utf8');
    assert.match(rootIndex, /<title>CF VPS Monitor<\/title>/);
    assert.match(rootIndex, /src="\/mt\/assets\/main\.js"/);
    assert.match(readFileSync(join(root, 'frontend/dist/admin/index.html'), 'utf8'), /<title>Builtin Admin<\/title>/);
    assert.match(readFileSync(join(root, 'frontend/dist/mt/assets/main.js'), 'utf8'), /"\/mt\/assets\/chunk\.js"/);
    assert.equal(readFileSync(join(root, 'frontend/dist/mt/theme.json'), 'utf8'), '{"short":"DemoTheme"}');

    await assert.rejects(
      () => fetchAndInstallThirdPartyTheme({
        root,
        env: { THEME_URL: 'https://github.com/o/r', sha256: '0'.repeat(64) },
        fetchImpl: async () => new Response(archive, { status: 200 }),
        log: () => {},
      }),
      /SHA-256 mismatch/,
    );

    const cleaned = await fetchAndInstallThirdPartyTheme({ root, env: {}, log: () => {} });
    assert.equal(cleaned.installed, false);
    assert.equal(existsSync(join(root, 'frontend/dist/mt')), false);
    assert.match(readFileSync(join(root, 'frontend/dist/index.html'), 'utf8'), /<title>Builtin Admin<\/title>/);
    assert.equal(existsSync(join(root, 'frontend/dist/admin/index.html')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveGitHubReleaseAssetInfo parses latest and tagged release URLs', () => {
  assert.deepEqual(
    resolveGitHubReleaseAssetInfo('https://github.com/o/r/releases/latest/download/theme.tar.gz'),
    {
      apiUrl: 'https://api.github.com/repos/o/r/releases/latest',
      assetName: 'theme.tar.gz',
    },
  );
  assert.deepEqual(
    resolveGitHubReleaseAssetInfo('https://github.com/o/r/releases/download/v1.2.3/theme.tar.gz'),
    {
      apiUrl: 'https://api.github.com/repos/o/r/releases/tags/v1.2.3',
      assetName: 'theme.tar.gz',
    },
  );
  assert.equal(resolveGitHubReleaseAssetInfo('https://example.com/theme.tar.gz'), null);
});

test('fetchAndInstallThirdPartyTheme auto-verifies sha256 from GitHub Release API digest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cfm-theme-digest-test-'));
  try {
    const archive = makeArchive([
      ['dist/index.html', '<html><head><title>Auto</title></head><body></body></html>'],
    ]);
    const sha256 = createHash('sha256').update(archive).digest('hex');

    const result = await fetchAndInstallThirdPartyTheme({
      root,
      env: { THEME_URL: 'https://github.com/o/r', tag: 'v2.0.0' },
      fetchImpl: async (url) => {
        if (url === 'https://api.github.com/repos/o/r/releases/tags/v2.0.0') {
          return new Response(JSON.stringify({
            assets: [{ name: 'theme.tar.gz', digest: `sha256:${sha256}` }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        assert.equal(url, 'https://github.com/o/r/releases/download/v2.0.0/theme.tar.gz');
        return new Response(archive, { status: 200 });
      },
      log: () => {},
    });
    assert.equal(result.installed, true);
    assert.equal(result.sha256, sha256);

    await assert.rejects(
      () => fetchAndInstallThirdPartyTheme({
        root,
        env: { THEME_URL: 'https://github.com/o/r' },
        fetchImpl: async (url) => {
          if (url === 'https://api.github.com/repos/o/r/releases/latest') {
            return new Response(JSON.stringify({
              assets: [{ name: 'theme.tar.gz', digest: `sha256:${'0'.repeat(64)}` }],
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(archive, { status: 200 });
        },
        log: () => {},
      }),
      /SHA-256 mismatch/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
