import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  computeGitBlobSha1Text,
  planSync,
  saveSyncBaseline,
  scanContentForSecrets,
} from '../server/githubSyncEngine.ts';

function makeTempRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chesslab-snapshot-test-'));
  const manifest = {
    version: 'test',
    includeRoots: ['src', 'results', 'lab/state'],
    includeRootFiles: ['README.md'],
    excludeDirs: ['node_modules', '.git'],
    excludeExtensions: [],
    excludeExact: [],
    excludePrefix: [],
    protectedExact: ['lab/state/CURRENT_RELEASE_BRIEF.md'],
    protectedPrefixes: ['lab/protected/'],
    createIfMissingPrefixes: [],
    createIfMissingExact: [],
    generatedBundles: [],
    maxFileBytes: 1_000_000,
    maxFilesPerBatch: 100,
  };
  fs.mkdirSync(path.join(root, 'sync'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sync', 'manifest.json'), JSON.stringify(manifest, null, 2));

  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return root;
}

function makeMockFetch(params: {
  branchExists: boolean;
  baseBranchSha: string;
  baseTreeSha: string;
  remoteFiles: Record<string, string>;
}): typeof fetch {
  const tree = Object.entries(params.remoteFiles).map(([p, content]) => ({
    path: p,
    type: 'blob',
    sha: computeGitBlobSha1Text(content),
  }));

  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/git/ref/heads/v9-preservation-20270101')) {
      if (!params.branchExists) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      return new Response(JSON.stringify({ object: { sha: params.baseBranchSha } }), { status: 200 });
    }
    if (url.includes('/git/ref/heads/main')) {
      return new Response(JSON.stringify({ object: { sha: params.baseBranchSha } }), { status: 200 });
    }
    if (url.includes(`/git/commits/${params.baseBranchSha}`)) {
      return new Response(JSON.stringify({ tree: { sha: params.baseTreeSha } }), { status: 200 });
    }
    if (url.includes(`/git/trees/${params.baseTreeSha}`)) {
      return new Response(JSON.stringify({ truncated: false, tree }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'Unexpected URL: ' + url }), { status: 404 });
  }) as typeof fetch;
}

describe('INITIAL_BRANCH_SNAPSHOT first-sync bootstrap & safety guards', () => {
  const LIVE_SHA = '61debb95833b36dae8609e2728c4e50dc21c678';
  const TREE_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  it('uses explicit INITIAL_BRANCH_SNAPSHOT on isolated branch when baseline is missing', async () => {
    const fakeSecretToken = ['ghp', 'REALSHAPEDSECRETTOKEN1234567890'].join('_');
    const root = makeTempRepo({
      'README.md': 'same content\n',
      'src/shared.ts': 'export const v = 9;\n',
      'src/workspace_only.ts': 'export const only = true;\n',
      'src/leaked.ts': `const k = "${fakeSecretToken}";\n`,
      'lab/state/CURRENT_RELEASE_BRIEF.md': 'local brief\n',
    });

    try {
      const mockFetch = makeMockFetch({
        branchExists: false,
        baseBranchSha: LIVE_SHA,
        baseTreeSha: TREE_SHA,
        remoteFiles: {
          'README.md': 'same content\n',
          'src/shared.ts': 'export const v = 8;\n',
          'results/historical_01.json': '{"game":1}\n',
          'lab/state/CURRENT_RELEASE_BRIEF.md': 'remote brief\n',
        },
      });

      const plan = await planSync({
        repoRoot: root,
        owner: 'omarshomann-blip',
        repo: 'anlayzer',
        branch: 'v9-preservation-20270101',
        baseBranchForNew: 'main',
        syncMode: 'INITIAL_BRANCH_SNAPSHOT',
        token: 'dummy_test_only',
        fetchImpl: mockFetch,
      });

      assert.equal(plan.ok, true);
      assert.equal(plan.branchExists, false);
      assert.equal(plan.comparisonMode, 'INITIAL_BRANCH_SNAPSHOT');
      assert.equal(plan.baselinePresent, false);
      assert.equal(plan.baseRef, `main@${LIVE_SHA}`);
      assert.equal(plan.baseCommitSha, LIVE_SHA);
      assert.equal(plan.overlayCount, 1);

      const byPath = new Map(plan.entries.map((e) => [e.path, e]));
      assert.equal(byPath.get('README.md')?.classification, 'IDENTICAL');
      assert.equal(byPath.get('src/workspace_only.ts')?.classification, 'WORKSPACE_ONLY');
      assert.equal(byPath.get('results/historical_01.json')?.classification, 'REMOTE_ONLY');
      assert.equal(byPath.get('src/shared.ts')?.classification, 'WORKSPACE_OVERLAY');
      assert.equal(byPath.get('src/shared.ts')?.overlay, true);
      assert.equal(byPath.get('src/shared.ts')?.baselineSha, null);
      assert.equal(byPath.get('lab/state/CURRENT_RELEASE_BRIEF.md')?.classification, 'PROTECTED_DRIFT');
      assert.equal(byPath.get('src/leaked.ts')?.classification, 'SECRET_BLOCKED');

      assert.equal(plan.semanticSummary?.TRUE_CONFLICT, 0);
      assert.equal(plan.semanticSummary?.WORKSPACE_OVERLAY, 1);
      assert.equal(plan.semanticSummary?.REMOTE_ONLY, 1);
      assert.equal(plan.semanticSummary?.PROTECTED_DRIFT, 1);
      assert.equal(plan.semanticSummary?.SECRET_BLOCKED, 1);
      assert.equal(plan.semanticSummary?.IDENTICAL, 1);
      assert.equal(plan.semanticSummary?.WORKSPACE_ONLY, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('strictly refuses INITIAL_BRANCH_SNAPSHOT on main and master branches', async () => {
    const root = makeTempRepo({ 'README.md': 'hello\n' });
    try {
      await assert.rejects(
        () =>
          planSync({
            repoRoot: root,
            owner: 'omarshomann-blip',
            repo: 'anlayzer',
            branch: 'main',
            syncMode: 'INITIAL_BRANCH_SNAPSHOT',
            token: 'dummy_test_only',
          }),
        /INVALID_SNAPSHOT_TARGET/,
      );
      await assert.rejects(
        () =>
          planSync({
            repoRoot: root,
            owner: 'omarshomann-blip',
            repo: 'anlayzer',
            branch: 'master',
            syncMode: 'INITIAL_BRANCH_SNAPSHOT',
            token: 'dummy_test_only',
          }),
        /INVALID_SNAPSHOT_TARGET/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves strict TRUE_CONFLICT reporting in default three_way mode without baseline', async () => {
    const root = makeTempRepo({ 'src/shared.ts': 'export const v = 9;\n' });
    try {
      const mockFetch = makeMockFetch({
        branchExists: false,
        baseBranchSha: LIVE_SHA,
        baseTreeSha: TREE_SHA,
        remoteFiles: { 'src/shared.ts': 'export const v = 8;\n' },
      });

      const plan = await planSync({
        repoRoot: root,
        owner: 'omarshomann-blip',
        repo: 'anlayzer',
        branch: 'v9-preservation-20270101',
        baseBranchForNew: 'main',
        token: 'dummy_test_only',
        fetchImpl: mockFetch,
      });

      assert.equal(plan.ok, true);
      assert.equal(plan.comparisonMode, 'three_way');
      assert.equal(plan.baselinePresent, false);
      assert.equal(plan.semanticSummary?.TRUE_CONFLICT, 1);
      assert.equal(plan.semanticSummary?.WORKSPACE_OVERLAY, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('falls back to three_way comparison when a baseline already exists', async () => {
    const root = makeTempRepo({ 'src/shared.ts': 'export const v = 9;\n' });
    try {
      saveSyncBaseline(root, {
        repoKey: 'omarshomann-blip/anlayzer@v9-preservation-20270101',
        branch: 'v9-preservation-20270101',
        lastCommitSha: LIVE_SHA,
        updatedAtUtc: '2027-01-01T00:00:00Z',
        files: {
          'src/shared.ts': { sha: computeGitBlobSha1Text('export const v = 7;\n'), syncedAtUtc: '2027-01-01T00:00:00Z' },
        },
      });
      const mockFetch = makeMockFetch({
        branchExists: true,
        baseBranchSha: LIVE_SHA,
        baseTreeSha: TREE_SHA,
        remoteFiles: { 'src/shared.ts': 'export const v = 8;\n' },
      });

      const plan = await planSync({
        repoRoot: root,
        owner: 'omarshomann-blip',
        repo: 'anlayzer',
        branch: 'v9-preservation-20270101',
        syncMode: 'INITIAL_BRANCH_SNAPSHOT',
        token: 'dummy_test_only',
        fetchImpl: mockFetch,
      });

      assert.equal(plan.ok, true);
      assert.equal(plan.comparisonMode, 'three_way');
      assert.equal(plan.baselinePresent, true);
      assert.equal(plan.semanticSummary?.TRUE_CONFLICT, 1);
      assert.equal(plan.semanticSummary?.WORKSPACE_OVERLAY, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes secret scan on refactored test fixtures while still blocking real-shaped tokens', () => {
    const testFile = path.resolve(process.cwd(), 'src/review/__tests__/reviewSystem.test.ts');
    const selfTestFile = path.resolve(process.cwd(), 'src/review/selfTest.ts');
    assert.equal(scanContentForSecrets('src/review/__tests__/reviewSystem.test.ts', fs.readFileSync(testFile)), null);
    assert.equal(scanContentForSecrets('src/review/selfTest.ts', fs.readFileSync(selfTestFile)), null);

    const syntheticLeak = Buffer.from(`const t = "${['ghp', '1234567890ABCDEFGHIJKLMN'].join('_')}";`);
    assert.equal(scanContentForSecrets('src/example.ts', syntheticLeak), 'github_classic_pat');
  });

  it('does not falsely report bun.lock or remote paths present on disk outside manifest as local_deleted/remote_added', async () => {
    const root = makeTempRepo({
      'README.md': 'same\n',
      'bun.lock': 'lock-v9\n',
      'public/stockfish/sf.js': 'sf-code\n',
    });
    try {
      const lockSha = computeGitBlobSha1Text('lock-v9\n');
      saveSyncBaseline(root, {
        repoKey: 'omarshomann-blip/anlayzer@v9-preservation-20270101',
        branch: 'v9-preservation-20270101',
        lastCommitSha: LIVE_SHA,
        updatedAtUtc: '2027-01-01T12:00:00Z',
        files: {
          'README.md': { sha: computeGitBlobSha1Text('same\n'), syncedAtUtc: '2027-01-01T12:00:00Z' },
          'bun.lock': { sha: lockSha, syncedAtUtc: '2027-01-01T12:00:00Z' },
        },
      });
      const mockFetch = makeMockFetch({
        branchExists: true,
        baseBranchSha: LIVE_SHA,
        baseTreeSha: TREE_SHA,
        remoteFiles: {
          'README.md': 'same\n',
          'bun.lock': 'lock-v9\n',
          'public/stockfish/sf.js': 'sf-code\n',
          '.gitignore': 'node_modules/\n',
        },
      });
      const plan = await planSync({
        repoRoot: root,
        owner: 'omarshomann-blip',
        repo: 'anlayzer',
        branch: 'v9-preservation-20270101',
        token: 'dummy_test_only',
        fetchImpl: mockFetch,
      });
      assert.equal(plan.ok, true);
      const byPath = new Map(plan.entries.map((e) => [e.path, e]));
      assert.equal(byPath.get('bun.lock')?.kind, 'unchanged');
      assert.equal(byPath.get('public/stockfish/sf.js')?.kind, 'unchanged');
      assert.equal(byPath.get('.gitignore')?.kind, 'remote_added');
      assert.equal(plan.summary.localDeleted, 0);
      assert.equal(plan.summary.remoteAdded, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
