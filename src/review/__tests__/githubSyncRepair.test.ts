import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  computeGitBlobSha1Bytes,
  computeGitBlobSha1Text,
  discoverEligibleFiles,
  executeAtomicPush,
  executeSafePull,
  githubApiRequest,
  loadCanonicalManifest,
  planSync,
  resolveConfinedPath,
  rollbackToCheckpoint,
  saveSyncBaseline,
  scanContentForSecrets,
  validateRepoCoords,
  type CanonicalSyncManifest,
} from '../../../server/githubSyncEngine.ts';
import {
  computeLabGitBlobSha1,
  fetchWithRetry,
  isProtectedRuntimePath,
} from '../../components/lab/githubSyncService.ts';
import { LAB_BUNDLE_FILES } from '../../components/lab/labBundle.ts';

const REPO_ROOT = path.resolve(process.cwd());

const PHASE02_FILES = [
  'lab/core/watchdog.py',
  '.github/workflows/ai-watchdog.yml',
  'lab/scripts/patch_writer.py',
  'lab/scripts/state_guard.py',
  '.github/workflows/auto-tuner.yml',
  'lab/tuner/run_daily.py',
  'lab/tuner/build_corpus.py',
  'lab/tuner/metrics.py',
  'lab/tuner/v9_dataset.py',
  'lab/core/game_factory.py',
  'scripts/analyzer_core/reporting.py',
  'scripts/analyze_pgn.py',
  'lab/core/analyzer_runner.py',
  'lab/core/oracle_verifier.py',
  'lab/core/prompt_builder.py',
  '.github/workflows/golden-test.yml',
  '.github/workflows/analyze-chess.yml',
  '.github/workflows/benchmark-suite.yml',
  '.github/workflows/update-live-context.yml',
  'PROTECTED_PATHS.txt',
  'lab/config/PROTECTED_PATHS.txt',
  'scripts/pr_guard.py',
  'tests/regressions/reg_20261230_v9_foundation.py',
];

function makeTempRepo(files: Record<string, string>, manifestOverrides: Partial<CanonicalSyncManifest> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chesslab-sync-test-'));
  const manifest: CanonicalSyncManifest = {
    version: '9.0',
    includeRoots: ['src', 'lab', 'scripts', '.github/workflows'],
    includeRootFiles: ['README.md', 'tuned_params.json', '.env.example'],
    excludeDirs: ['.git', 'node_modules', '.chesslab-sync'],
    excludeExtensions: ['.pyc', '.tmp'],
    excludeExact: ['src/generated.ts'],
    excludePrefix: ['lab/archive/'],
    protectedExact: ['tuned_params.json', 'lab/data/anchor83.sha256'],
    protectedPrefixes: ['lab/state/', 'lab/data/holdout/', 'holdout/'],
    createIfMissingPrefixes: ['lab/state/'],
    createIfMissingExact: ['tuned_params.json'],
    generatedBundles: ['src/generated.ts'],
    maxFileBytes: 5 * 1024 * 1024,
    maxFilesPerBatch: 500,
    ...manifestOverrides,
  };
  fs.mkdirSync(path.join(dir, 'sync'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sync/manifest.json'), JSON.stringify(manifest, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

class MockGitHubRepo {
  headCommitSha = 'c000000000000000000000000000000000000001';
  treeSha = 't000000000000000000000000000000000000001';
  blobs = new Map<string, { content: Buffer; sha: string }>();
  files = new Map<string, string>(); // path -> sha
  commits = new Map<string, { tree: string; parents: string[]; message: string }>();
  trees = new Map<string, Array<{ path: string; type: 'blob'; mode: '100644'; sha: string }>>();
  contentsPutCalls = 0;
  blobPostCalls = 0;
  treePostCalls = 0;
  commitPostCalls = 0;
  refPatchCalls = 0;
  lastRefPatchBody: { sha?: string; force?: boolean } | null = null;
  failBlobOnceOnIndex: number | null = null;
  failBlobStatus = 500;
  rateLimitBlobCount = 0;
  secondaryRateLimitOnce = false;
  corruptVerifyPath: string | null = null;
  refPatchStatusOverride: number | null = null;
  commitCounter = 1;
  treeCounter = 1;
  onBlobPost?: () => Promise<void>;

  constructor(initialFiles: Record<string, string> = {}) {
    for (const [p, text] of Object.entries(initialFiles)) {
      const buf = Buffer.from(text, 'utf8');
      const sha = computeGitBlobSha1Bytes(buf);
      this.blobs.set(sha, { content: buf, sha });
      this.files.set(p, sha);
    }
    this.snapshotTree();
  }

  private snapshotTree() {
    const entries = Array.from(this.files.entries()).map(([p, sha]) => ({
      path: p,
      type: 'blob' as const,
      mode: '100644' as const,
      sha,
    }));
    this.trees.set(this.treeSha, entries);
    this.commits.set(this.headCommitSha, { tree: this.treeSha, parents: [], message: 'initial' });
  }

  fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method || 'GET').toUpperCase();
    const p = url.pathname;

    // Contents API PUT guard (must never be used by atomic push!)
    if (p.includes('/contents/') && method === 'PUT') {
      this.contentsPutCalls += 1;
      return new Response(JSON.stringify({ message: 'Contents API PUT forbidden' }), { status: 500 });
    }

    // GET ref
    if (/\/git\/ref\/heads\//.test(p) && method === 'GET') {
      return new Response(
        JSON.stringify({ ref: 'refs/heads/feat/sync-test', object: { sha: this.headCommitSha } }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'x-ratelimit-remaining': '4990' } },
      );
    }

    // GET commit
    const commitGet = p.match(/\/git\/commits\/([a-f0-9]+)$/);
    if (commitGet && method === 'GET') {
      const c = this.commits.get(commitGet[1]);
      if (!c) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ sha: commitGet[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // GET tree
    const treeGet = p.match(/\/git\/trees\/([a-z0-9]+)$/);
    if (treeGet && method === 'GET') {
      const entries = (this.trees.get(treeGet[1]) || []).map((e) => {
        if (this.corruptVerifyPath && e.path === this.corruptVerifyPath) {
          return { ...e, sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' };
        }
        return e;
      });
      return new Response(JSON.stringify({ sha: treeGet[1], truncated: false, tree: entries }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'x-ratelimit-remaining': '4980' },
      });
    }

    // POST blob
    if (p.endsWith('/git/blobs') && method === 'POST') {
      this.blobPostCalls += 1;
      const callIdx = this.blobPostCalls;
      if (this.onBlobPost) await this.onBlobPost();

      if (this.rateLimitBlobCount > 0) {
        this.rateLimitBlobCount -= 1;
        return new Response('rate limit', { status: 429, headers: { 'Retry-After': '0' } });
      }
      if (this.secondaryRateLimitOnce) {
        this.secondaryRateLimitOnce = false;
        return new Response('You have exceeded a secondary rate limit', { status: 403 });
      }
      if (this.failBlobOnceOnIndex !== null && callIdx === this.failBlobOnceOnIndex) {
        return new Response('Injected blob upload failure', { status: this.failBlobStatus });
      }

      const body = JSON.parse(String(init?.body || '{}')) as { content: string; encoding: string };
      const buf = Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8');
      const sha = computeGitBlobSha1Bytes(buf);
      this.blobs.set(sha, { content: buf, sha });
      return new Response(JSON.stringify({ sha }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }

    // GET blob
    const blobGet = p.match(/\/git\/blobs\/([a-f0-9]+)$/);
    if (blobGet && method === 'GET') {
      const b = this.blobs.get(blobGet[1]);
      if (!b) return new Response('{}', { status: 404 });
      return new Response(
        JSON.stringify({ sha: b.sha, encoding: 'base64', content: b.content.toString('base64') }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // POST tree
    if (p.endsWith('/git/trees') && method === 'POST') {
      this.treePostCalls += 1;
      const body = JSON.parse(String(init?.body || '{}')) as {
        base_tree: string;
        tree: Array<{ path: string; mode: '100644'; type: 'blob'; sha: string | null }>;
      };
      const baseEntries = this.trees.get(body.base_tree) || [];
      const nextMap = new Map(baseEntries.map((e) => [e.path, e.sha]));
      for (const item of body.tree) {
        if (item.sha === null) nextMap.delete(item.path);
        else nextMap.set(item.path, item.sha);
      }
      this.treeCounter += 1;
      const newTreeSha = `t${String(this.treeCounter).padStart(39, '0')}`;
      this.trees.set(
        newTreeSha,
        Array.from(nextMap.entries()).map(([fp, sha]) => ({ path: fp, type: 'blob', mode: '100644', sha })),
      );
      return new Response(JSON.stringify({ sha: newTreeSha }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }

    // POST commit
    if (p.endsWith('/git/commits') && method === 'POST') {
      this.commitPostCalls += 1;
      const body = JSON.parse(String(init?.body || '{}')) as { message: string; tree: string; parents: string[] };
      this.commitCounter += 1;
      const newSha = `c${String(this.commitCounter).padStart(39, '0')}`;
      this.commits.set(newSha, { tree: body.tree, parents: body.parents, message: body.message });
      return new Response(JSON.stringify({ sha: newSha }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }

    // PATCH ref
    if (/\/git\/refs\/heads\//.test(p) && method === 'PATCH') {
      this.refPatchCalls += 1;
      const body = JSON.parse(String(init?.body || '{}')) as { sha: string; force: boolean };
      this.lastRefPatchBody = body;
      if (this.refPatchStatusOverride !== null) {
        return new Response(JSON.stringify({ message: 'Update is not a fast forward' }), { status: this.refPatchStatusOverride });
      }
      const c = this.commits.get(body.sha);
      if (!c) return new Response('{}', { status: 422 });
      this.headCommitSha = body.sha;
      this.treeSha = c.tree;
      this.files = new Map((this.trees.get(c.tree) || []).map((e) => [e.path, e.sha]));
      return new Response(JSON.stringify({ object: { sha: this.headCommitSha } }), { status: 200 });
    }

    return new Response(JSON.stringify({ message: `Unhandled ${method} ${p}` }), { status: 404 });
  };
}

describe('ChessLab V9 GitHub Synchronization Repair Suite', () => {
  it('1. discovers ALL Phase 02 files from live disk and matches regenerated labBundle.ts', () => {
    const manifest = loadCanonicalManifest(REPO_ROOT);
    const discovered = discoverEligibleFiles(REPO_ROOT, manifest);
    const discoveredPaths = new Set(discovered.map((f) => f.path));
    const bundlePaths = new Set(LAB_BUNDLE_FILES.map((f) => f.path));

    for (const rel of PHASE02_FILES) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), true, `Missing on disk: ${rel}`);
      assert.equal(discoveredPaths.has(rel), true, `Missing from live discovery: ${rel}`);
      assert.equal(bundlePaths.has(rel), true, `Missing from regenerated labBundle.ts: ${rel}`);

      const diskSha = computeGitBlobSha1Bytes(fs.readFileSync(path.join(REPO_ROOT, rel)));
      const entry = LAB_BUNDLE_FILES.find((f) => f.path === rel)!;
      const bundleSha = computeGitBlobSha1Text(entry.content);
      assert.equal(bundleSha, diskSha, `Stale content in labBundle.ts for ${rel}`);
    }
  });

  it('2. detects missing, modified, remote-ahead, and unchanged files accurately', async () => {
    const tmp = makeTempRepo({
      'src/same.ts': 'export const same = 1;\n',
      'src/added.ts': 'export const added = 2;\n',
      'src/mod_local.ts': 'export const v = "local_v2";\n',
      'src/mod_remote.ts': 'export const r = "base";\n',
    });
    try {
      const repo = new MockGitHubRepo({
        'src/same.ts': 'export const same = 1;\n',
        'src/mod_local.ts': 'export const v = "base";\n',
        'src/mod_remote.ts': 'export const r = "remote_v2";\n',
        'src/remote_new.ts': 'export const rn = 9;\n',
      });
      saveSyncBaseline(tmp, {
        repoKey: 'owner/repo@feat/sync-test',
        branch: 'feat/sync-test',
        lastCommitSha: repo.headCommitSha,
        updatedAtUtc: '2026-12-30T00:00:00Z',
        files: {
          'src/mod_local.ts': { sha: computeGitBlobSha1Text('export const v = "base";\n'), syncedAtUtc: '2026-12-30T00:00:00Z' },
          'src/mod_remote.ts': { sha: computeGitBlobSha1Text('export const r = "base";\n'), syncedAtUtc: '2026-12-30T00:00:00Z' },
        },
      });
      const plan = await planSync({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/sync-test',
        token: 'tok_test',
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(plan.ok, true);
      const byPath = new Map(plan.entries.map((e) => [e.path, e.kind]));
      assert.equal(byPath.get('src/same.ts'), 'unchanged');
      assert.equal(byPath.get('src/added.ts'), 'local_added');
      assert.equal(byPath.get('src/mod_local.ts'), 'local_modified');
      assert.equal(byPath.get('src/mod_remote.ts'), 'remote_modified');
      assert.equal(byPath.get('src/remote_new.ts'), 'remote_added');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3. pushes large batches (125 files) atomically in ONE commit with zero Contents API PUTs', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 125; i++) {
      files[`src/batch/file_${String(i).padStart(3, '0')}.ts`] = `export const idx = ${i};\n`;
    }
    const tmp = makeTempRepo(files);
    try {
      const repo = new MockGitHubRepo({});
      const res = await executeAtomicPush({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/batch-125',
        token: 'tok_test',
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(res.ok, true);
      assert.equal(res.status, 'synced_verified');
      assert.equal(res.commitsCreated, 1);
      assert.equal(res.blobsUploaded, 125);
      assert.equal(res.filesVerified, 125);
      assert.equal(repo.contentsPutCalls, 0);
      assert.equal(repo.commitPostCalls, 1);
      assert.equal(repo.refPatchCalls, 1);
      assert.equal(repo.lastRefPatchBody?.force, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. aborts atomically before tree/commit/ref update when ANY blob fails', async () => {
    const tmp = makeTempRepo({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
    });
    try {
      const repo = new MockGitHubRepo({});
      repo.failBlobOnceOnIndex = 2;
      repo.failBlobStatus = 500;
      const initialHead = repo.headCommitSha;

      const res = await executeAtomicPush({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/partial-fail',
        token: 'tok_test',
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'failed');
      assert.equal(res.commitsCreated, 0);
      assert.equal(repo.treePostCalls, 0);
      assert.equal(repo.commitPostCalls, 0);
      assert.equal(repo.refPatchCalls, 0);
      assert.equal(repo.headCommitSha, initialHead);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('5. detects 3-way conflict and handles HTTP 409 non-fast-forward without force push', async () => {
    const tmp = makeTempRepo({ 'src/shared.ts': 'local edit\n' });
    try {
      const repo = new MockGitHubRepo({ 'src/shared.ts': 'remote edit\n' });
      saveSyncBaseline(tmp, {
        repoKey: 'owner/repo@feat/conflict',
        branch: 'feat/conflict',
        lastCommitSha: repo.headCommitSha,
        updatedAtUtc: '2026-12-30T00:00:00Z',
        files: {
          'src/shared.ts': { sha: computeGitBlobSha1Text('base\n'), syncedAtUtc: '2026-12-30T00:00:00Z' },
        },
      });

      const blocked = await executeAtomicPush({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/conflict',
        token: 'tok_test',
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.status, 'conflict');
      assert.deepEqual(blocked.conflictedFiles, ['src/shared.ts']);

      // Simulate explicit resolution + remote non-fast-forward 409 on ref PATCH
      repo.refPatchStatusOverride = 409;
      const race = await executeAtomicPush({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/conflict',
        token: 'tok_test',
        confirmConflicts: true,
        conflictResolutions: { 'src/shared.ts': 'use_local' },
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(race.ok, false);
      assert.equal(race.status, 'conflict');
      assert.equal(repo.lastRefPatchBody?.force, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('6. retries HTTP 429 Retry-After and HTTP 403 secondary rate limits cleanly', async () => {
    const tmp = makeTempRepo({ 'src/retry.ts': 'export const ok = true;\n' });
    try {
      const repo = new MockGitHubRepo({});
      repo.rateLimitBlobCount = 1;
      repo.secondaryRateLimitOnce = true;

      const res = await executeAtomicPush({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/retry',
        token: 'tok_test',
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(res.ok, true);
      assert.equal(res.status, 'synced_verified');
      assert.ok(repo.blobPostCalls >= 3);

      let clientHits = 0;
      const clientRes = await fetchWithRetry(
        async () => {
          clientHits += 1;
          if (clientHits === 1) return new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } });
          return new Response('{"ok":true}', { status: 200 });
        },
        'https://api.github.com/user',
        { method: 'GET' },
        3,
        50,
      );
      assert.equal(clientRes.ok, true);
      assert.equal(clientHits, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('7. enforces in-process mutex preventing concurrent sync corruption', async () => {
    const tmp = makeTempRepo({ 'src/mutex.ts': 'export const m = 1;\n' });
    try {
      const repo = new MockGitHubRepo({});
      let releaseFirst!: () => void;
      const gate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      let entered = false;
      repo.onBlobPost = async () => {
        if (!entered) {
          entered = true;
          await gate;
        }
      };

      const firstPromise = executeAtomicPush({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/mutex',
        token: 'tok_test',
        fetchImpl: repo.fetchImpl,
      });

      // Wait until first job is definitely inside blob upload
      await new Promise((r) => setTimeout(r, 40));

      await assert.rejects(
        () =>
          executeAtomicPush({
            repoRoot: tmp,
            owner: 'owner',
            repo: 'repo',
            branch: 'feat/mutex',
            token: 'tok_test',
            fetchImpl: repo.fetchImpl,
          }),
        /SYNC_ALREADY_RUNNING/,
      );

      releaseFirst();
      const firstRes = await firstPromise;
      assert.equal(firstRes.ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('8. eliminates false success on protected drift and post-push SHA mismatch', async () => {
    const tmp = makeTempRepo({
      'src/app.ts': 'export const app = 2;\n',
      'lab/state/state.json': '{"epoch": 2}\n',
    });
    try {
      const repo = new MockGitHubRepo({
        'lab/state/state.json': '{"epoch": 1}\n',
      });
      const res = await executeAtomicPush({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/no-false-ok',
        token: 'tok_test',
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(res.status, 'partial');
      assert.equal(res.ok, false);
      assert.deepEqual(res.protectedDriftFiles, ['lab/state/state.json']);
      assert.equal(repo.files.get('lab/state/state.json'), computeGitBlobSha1Text('{"epoch": 1}\n'));

      // Now test post-push SHA mismatch detection
      const tmp2 = makeTempRepo({ 'src/check.ts': 'export const c = 1;\n' });
      try {
        const repo2 = new MockGitHubRepo({});
        repo2.corruptVerifyPath = 'src/check.ts';
        const res2 = await executeAtomicPush({
          repoRoot: tmp2,
          owner: 'owner',
          repo: 'repo',
          branch: 'feat/verify-fail',
          token: 'tok_test',
          fetchImpl: repo2.fetchImpl,
        });
        assert.equal(res2.ok, false);
        assert.equal(res2.status, 'partial');
        assert.deepEqual(res2.unverifiedFiles, ['src/check.ts']);
      } finally {
        fs.rmSync(tmp2, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('9. performs safe Pull via git/blobs, creates checkpoint, blocks silent overwrite, and supports rollback', async () => {
    const tmp = makeTempRepo({
      'src/keep.ts': 'old local\n',
      'src/local_dirty.ts': 'my local edit\n',
    });
    try {
      const repo = new MockGitHubRepo({
        'src/keep.ts': 'new remote\n',
        'src/local_dirty.ts': 'remote edit\n',
        'src/new_from_remote.ts': 'brand new remote\n',
      });
      saveSyncBaseline(tmp, {
        repoKey: 'owner/repo@feat/pull',
        branch: 'feat/pull',
        lastCommitSha: repo.headCommitSha,
        updatedAtUtc: '2026-12-30T00:00:00Z',
        files: {
          'src/keep.ts': { sha: computeGitBlobSha1Text('old local\n'), syncedAtUtc: '2026-12-30T00:00:00Z' },
          'src/local_dirty.ts': { sha: computeGitBlobSha1Text('common base\n'), syncedAtUtc: '2026-12-30T00:00:00Z' },
        },
      });

      // Must block pull on conflict without overwriting local_dirty.ts
      const blocked = await executeSafePull({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/pull',
        token: 'tok_test',
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.status, 'conflict');
      assert.equal(fs.readFileSync(path.join(tmp, 'src/local_dirty.ts'), 'utf8'), 'my local edit\n');

      // Explicit skip of conflicted file allows safe pull of non-conflicting files
      const pulled = await executeSafePull({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/pull',
        token: 'tok_test',
        conflictResolutions: { 'src/local_dirty.ts': 'skip' },
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(pulled.status, 'partial');
      assert.equal(fs.readFileSync(path.join(tmp, 'src/keep.ts'), 'utf8'), 'new remote\n');
      assert.equal(fs.readFileSync(path.join(tmp, 'src/new_from_remote.ts'), 'utf8'), 'brand new remote\n');
      assert.equal(fs.readFileSync(path.join(tmp, 'src/local_dirty.ts'), 'utf8'), 'my local edit\n');
      assert.ok(pulled.checkpointId);

      // Rollback restores exact pre-pull state
      const rb = rollbackToCheckpoint(tmp, pulled.checkpointId!);
      assert.equal(rb.ok, true);
      assert.equal(fs.readFileSync(path.join(tmp, 'src/keep.ts'), 'utf8'), 'old local\n');
      assert.equal(fs.existsSync(path.join(tmp, 'src/new_from_remote.ts')), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('10. blocks secrets, .env, main direct push, path traversal, and protects critical paths', async () => {
    const fakePat = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    assert.equal(scanContentForSecrets('.env', Buffer.from('FOO=bar')), 'secret_filename');
    assert.equal(scanContentForSecrets('.env.local', Buffer.from('FOO=bar')), 'secret_filename');
    assert.equal(scanContentForSecrets('.env.example', Buffer.from('FOO=')), null);
    assert.equal(scanContentForSecrets('src/leak.ts', Buffer.from(`const t = "${fakePat}";`)), 'github_classic_pat');
    assert.equal(isProtectedRuntimePath('lab/state/state.json'), true);
    assert.equal(isProtectedRuntimePath('tuned_params.json'), true);
    assert.equal(isProtectedRuntimePath('lab/data/anchor83.sha256'), true);
    assert.equal(isProtectedRuntimePath('lab/data/holdout/x.json'), true);

    assert.throws(() => resolveConfinedPath(REPO_ROOT, '../outside.txt'), /INVALID_PATH_TRAVERSAL/);
    assert.throws(() => validateRepoCoords('bad owner', 'repo', 'main'), /INVALID_OWNER/);

    const tmp = makeTempRepo({ 'src/leak.ts': `export const token = "${fakePat}";\n` });
    try {
      const repo = new MockGitHubRepo({});
      const blockedMain = await executeAtomicPush({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'main',
        token: 'tok_test',
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(blockedMain.ok, false);
      assert.equal(blockedMain.error, 'MAIN_DIRECT_PUSH_BLOCKED');

      const blockedSecret = await executeAtomicPush({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: 'feat/secret',
        token: 'tok_test',
        fetchImpl: repo.fetchImpl,
      });
      assert.equal(blockedSecret.ok, false);
      assert.equal(blockedSecret.status, 'blocked_secret');
      assert.equal(repo.blobPostCalls, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('11. maintains exact Git Blob SHA-1 parity across Node, Web Crypto, and HTTP origin guard', async () => {
    const sample = 'ChessLab V9 — شطرنج — ♔♕♖♗♘♙\n';
    const nodeSha = computeGitBlobSha1Text(sample);
    const webSha = await computeLabGitBlobSha1(sample);
    assert.equal(webSha, nodeSha);
    assert.match(nodeSha, /^[a-f0-9]{40}$/);

    await assert.rejects(
      () => githubApiRequest('tok', 'https://evil.example.com/repos/a/b'),
      /DISALLOWED_GITHUB_ORIGIN/,
    );
  });

  it('12. covers every live v9/ file in sync/manifest.json so no V9 file can silently drop out', () => {
    const manifest = loadCanonicalManifest(REPO_ROOT);
    assert.ok(manifest.includeRoots.includes('v9'), 'sync/manifest.json includeRoots must include v9');
    const discovered = discoverEligibleFiles(REPO_ROOT, manifest);
    const discoveredSet = new Set(discovered.map((f) => f.path));

    const v9Root = path.join(REPO_ROOT, 'v9');
    const liveV9Files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          liveV9Files.push(path.relative(REPO_ROOT, full).replace(/\\/g, '/'));
        }
      }
    };
    walk(v9Root);
    liveV9Files.sort();

    assert.ok(liveV9Files.length >= 7, `Expected >= 7 v9/ files, found ${liveV9Files.length}`);
    for (const rel of liveV9Files) {
      assert.ok(discoveredSet.has(rel), `Missing V9 file from live sync discovery: ${rel}`);
    }
  });

  it('13. supports scoped onlyPaths atomic push to a new feature branch without touching main or leaking unrelated files', async () => {
    const tmp = makeTempRepo({
      'v9/VERSION.json': fs.readFileSync(path.join(REPO_ROOT, 'v9/VERSION.json'), 'utf8'),
      'v9/README.md': fs.readFileSync(path.join(REPO_ROOT, 'v9/README.md'), 'utf8'),
      'src/unrelated.ts': 'export const unrelated = true;\n',
    }, { includeRoots: ['src', 'sync', 'v9'] });
    const repo = new MockGitHubRepo({
      'src/unrelated.ts': 'export const unrelated = false;\n',
    });
    const branches = new Map<string, string>([['main', repo.headCommitSha]]);
    const unrelatedShaBefore = repo.files.get('src/unrelated.ts');
    const targetBranch = 'feature/chesslab-v9-phase-1-contracts';
    const onlyPaths = ['v9/VERSION.json', 'v9/README.md', 'sync/manifest.json'];
    let refPostCalls = 0;

    const branchAwareFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(urlStr);
      const method = (init?.method || 'GET').toUpperCase();
      const p = u.pathname;

      const refGet = p.match(/\/git\/ref\/heads\/(.+)$/);
      if (refGet && method === 'GET') {
        const b = decodeURIComponent(refGet[1]);
        const sha = branches.get(b);
        if (!sha) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
        return new Response(JSON.stringify({ ref: `refs/heads/${b}`, object: { sha } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (p.endsWith('/git/refs') && method === 'POST') {
        refPostCalls += 1;
        const body = JSON.parse(String(init?.body || '{}')) as { ref: string; sha: string };
        const b = body.ref.replace(/^refs\/heads\//, '');
        if (branches.has(b)) return new Response(JSON.stringify({ message: 'Reference already exists' }), { status: 422 });
        branches.set(b, body.sha);
        return new Response(JSON.stringify({ ref: body.ref, object: { sha: body.sha } }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return repo.fetchImpl(input, init);
    };

    try {
      const plan = await planSync({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: targetBranch,
        baseBranchForNew: 'main',
        onlyPaths,
        token: 'tok_test',
        fetchImpl: branchAwareFetch,
      });
      assert.equal(plan.ok, true);
      assert.equal(plan.branchExists, false);
      assert.deepEqual(plan.entries.map((e) => e.path).sort(), [...onlyPaths].sort());

      await assert.rejects(
        () => planSync({
          repoRoot: tmp,
          owner: 'owner',
          repo: 'repo',
          branch: targetBranch,
          baseBranchForNew: 'main',
          onlyPaths: ['../secret.env'],
          token: 'tok_test',
          fetchImpl: branchAwareFetch,
        }),
        /INVALID_PATH_TRAVERSAL/,
      );

      const res = await executeAtomicPush({
        repoRoot: tmp,
        owner: 'owner',
        repo: 'repo',
        branch: targetBranch,
        createBranchFrom: 'main',
        onlyPaths,
        commitMessage: 'feat(v9): phase 1 foundation contracts',
        token: 'tok_test',
        fetchImpl: branchAwareFetch,
      });
      assert.equal(res.ok, true);
      assert.equal(res.status, 'synced_verified');
      assert.equal(res.commitsCreated, 1);
      assert.equal(res.blobsUploaded, 3);
      assert.equal(res.filesVerified, 3);
      assert.equal(repo.contentsPutCalls, 0);
      assert.equal(refPostCalls, 1);
      assert.equal(repo.refPatchCalls, 0);
      assert.equal(branches.get('main'), repo.headCommitSha);
      assert.ok(branches.has(targetBranch));
      assert.notEqual(branches.get(targetBranch), branches.get('main'));
      assert.equal(repo.files.get('src/unrelated.ts'), unrelatedShaBefore);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
