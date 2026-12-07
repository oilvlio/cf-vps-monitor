import assert from 'node:assert/strict';
import test from 'node:test';
import { maskSecretPreview, isMaskedSecretPreview } from '../../src/utils/secret-preview.ts';

test('configured credentials of every length expose no original characters', () => {
  for (const secret of ['abc', 'abcdefghijk', 'abcdefghijkl', '-1001234567890', 'a'.repeat(200)]) {
    assert.equal(maskSecretPreview(secret), '********');
    assert.equal(isMaskedSecretPreview(maskSecretPreview(secret)), true);
  }
  for (const empty of ['', '   ', null, undefined, 123]) assert.equal(maskSecretPreview(empty), '');
});

test('only the complete fixed preview is reserved, not real values containing asterisks', () => {
  assert.equal(isMaskedSecretPreview('********'), true);
  for (const real of ['prefix********suffix', 'abcd********wxyz', '********suffix', 'prefix********',
    '*********', '*******', 'a*b', '', null, undefined, 123]) {
    assert.equal(isMaskedSecretPreview(real), false, String(real));
  }
});
