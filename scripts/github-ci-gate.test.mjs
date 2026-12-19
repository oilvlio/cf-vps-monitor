import assert from 'node:assert/strict';
import test from 'node:test';
import { runGithubCiGate } from './github-ci-gate.mjs';

const sha = 'de950c16321bd5441e7c4ea7546671af6bd30778';

function makeGit() {
  return (_command, args) => {
    if (args[0] === 'rev-parse') return { status: 0, stdout: `${sha}\n` };
    if (args[0] === 'remote') return { status: 0, stdout: 'git@github.com:oilvlio/cf-vps-monitor.git\n' };
    if (args[0] === 'diff') return { status: 0, stdout: '' };
    throw new Error(`unexpected git command: ${args.join(' ')}`);
  };
}

function makeFetch() {
  return async () => new Response(JSON.stringify({
    total_count: 1,
    workflow_runs: [{
      id: 49380410894,
      run_attempt: 1,
      head_sha: sha,
      head_repository: { full_name: 'oilvlio/cf-vps-monitor' },
      event: 'push',
      path: '.github/workflows/ci.yml',
      status: 'completed',
      conclusion: 'success',
    }],
  }), { status: 200 });
}

test('empty Workers build commit falls back to checkout HEAD and accepts green push CI', async () => {
  const result = await runGithubCiGate({
    root: '/repo',
    env: { WORKERS_CI_COMMIT_SHA: '' },
    run: makeGit(),
    fetchImpl: makeFetch(),
    now: () => 1,
    sleep: async () => {},
    log: () => {},
  });

  assert.equal(result.sha, sha);
  assert.equal(result.repository, 'oilvlio/cf-vps-monitor');
});

test('a mismatched Workers build commit (e.g. Deploy Hook) is ignored and HEAD is verified instead', async () => {
  const logs = [];
  const result = await runGithubCiGate({
    root: '/repo',
    env: { WORKERS_CI_COMMIT_SHA: '0'.repeat(40) },
    run: makeGit(),
    fetchImpl: makeFetch(),
    now: () => 1,
    sleep: async () => {},
    log: message => logs.push(message),
  });

  assert.equal(result.sha, sha);
  assert.ok(logs.some(message => /verifying the checked-out commit/.test(message)));
});

test('a mismatched Workers build commit does not bypass a failed CI run for HEAD', async () => {
  const failedFetch = async () => new Response(JSON.stringify({
    total_count: 1,
    workflow_runs: [{
      id: 49380410895, run_attempt: 1, head_sha: sha,
      head_repository: { full_name: 'oilvlio/cf-vps-monitor' },
      event: 'push', path: '.github/workflows/ci.yml',
      status: 'completed', conclusion: 'failure',
    }],
  }), { status: 200 });
  await assert.rejects(
    () => runGithubCiGate({
      root: '/repo',
      env: { WORKERS_CI_COMMIT_SHA: '0'.repeat(40) },
      run: makeGit(),
      fetchImpl: failedFetch,
      now: () => 1,
      sleep: async () => {},
      log: () => {},
    }),
    /completed with failure/,
  );
});
