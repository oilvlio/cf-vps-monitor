import assert from 'node:assert/strict';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

const {
  THIRD_PARTY_THEME_PREFIX,
  escapeHtml,
  injectTitle,
  readThemeVersion,
} = createWorkerLoader().load('worker/src/utils/third-party-theme.ts');

assert.equal(THIRD_PARTY_THEME_PREFIX, '/mt/');
assert.equal(escapeHtml('<script>"a"&\'b\''), '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;');

{
  const html = '<!doctype html><html><head><title>旧标题</title></head><body></body></html>';
  const injected = injectTitle(html, '站点名 <Test>');
  assert.match(injected, /<title>站点名 &lt;Test&gt;<\/title>/);
  assert.doesNotMatch(injected, /旧标题/);
}

{
  const noTitle = '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>';
  assert.match(injectTitle(noTitle, '新标题'), /<title>新标题<\/title>\n<\/head>/);
}

{
  const withVersion = '<head><meta name="theme-version" content="1.4.3"></head>';
  assert.equal(readThemeVersion(withVersion), '1.4.3');
  assert.equal(readThemeVersion('<head></head>'), '');
}

console.log('third-party-theme utils tests passed');
