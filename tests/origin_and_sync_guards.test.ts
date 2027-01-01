import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateSameOriginRequest,
  evaluateTokenScopeRequirement,
  isTrustedProxyAddress,
  normalizeGitHubRemoteCoords,
  normalizeOriginHost,
} from '../server/originAndRepoGuards.ts';

describe('Origin Guard (evaluateSameOriginRequest & normalizeOriginHost)', () => {
  it('allows direct same-host requests and strips default ports', () => {
    const r1 = evaluateSameOriginRequest({
      origin: 'https://example.run.app:443',
      host: 'example.run.app',
      xForwardedProto: 'https',
    });
    assert.equal(r1.allowed, true);
    assert.equal(r1.matchedSource, 'host');

    const r2 = evaluateSameOriginRequest({
      origin: 'http://LOCALHOST:3000',
      host: 'localhost:3000',
    });
    assert.equal(r2.allowed, true);
    assert.equal(r2.matchedSource, 'host');
    assert.equal(normalizeOriginHost('http://localhost:80')?.host, 'localhost');
  });

  it('allows AI Studio reverse-proxy requests only when from a trusted proxy AND matching server allowlist', () => {
    const r = evaluateSameOriginRequest({
      origin: 'https://ais-dev-abc123.europe-west2.run.app',
      host: 'localhost:3000',
      xForwardedHost: 'ais-dev-abc123.europe-west2.run.app, proxy.internal',
      xForwardedProto: 'https',
      secFetchSite: 'same-origin',
      remoteAddress: '::ffff:127.0.0.1',
      allowedHostsEnv: 'ais-dev-abc123.europe-west2.run.app',
    });
    assert.equal(r.allowed, true);
    assert.equal(r.matchedSource, 'x-forwarded-host');
    assert.equal(r.forwardedHeaderTrusted, true);
  });

  it('rejects spoofed X-Forwarded-Host from untrusted public IP or non-allowlisted host', () => {
    assert.equal(isTrustedProxyAddress('203.0.113.10'), false);
    assert.equal(isTrustedProxyAddress('::ffff:127.0.0.1'), true);
    assert.equal(isTrustedProxyAddress('198.51.100.5', '198.51.100.5'), true);

    const forgedNoAllowlist = evaluateSameOriginRequest({
      origin: 'https://evil.example.com',
      host: 'localhost:3000',
      xForwardedHost: 'evil.example.com',
      remoteAddress: '203.0.113.10',
    });
    assert.equal(forgedNoAllowlist.allowed, false);
    assert.equal(forgedNoAllowlist.error, 'ORIGIN_MISMATCH');

    const forgedWithAllowlist = evaluateSameOriginRequest({
      origin: 'https://evil.example.com',
      host: 'localhost:3000',
      xForwardedHost: 'evil.example.com',
      remoteAddress: '127.0.0.1',
      appUrl: 'https://ais-dev-abc123.europe-west2.run.app',
      allowedHostsEnv: 'ais-dev-abc123.europe-west2.run.app',
    });
    assert.equal(forgedWithAllowlist.allowed, false);
    assert.equal(forgedWithAllowlist.error, 'ORIGIN_MISMATCH');

    const forgedHostAndOrigin = evaluateSameOriginRequest({
      origin: 'https://evil.example.com',
      host: 'evil.example.com',
      appUrl: 'https://ais-dev-abc123.europe-west2.run.app',
      allowedHostsEnv: 'ais-dev-abc123.europe-west2.run.app',
    });
    assert.equal(forgedHostAndOrigin.allowed, false);
    assert.equal(forgedHostAndOrigin.error, 'ORIGIN_MISMATCH');
  });

  it('allows requests matching APP_URL or NG_ALLOWED_HOSTS (exact and .suffix)', () => {
    const viaAppUrl = evaluateSameOriginRequest({
      origin: 'https://ais-pre-xyz.europe-west2.run.app',
      host: '127.0.0.1:3000',
      appUrl: 'https://ais-pre-xyz.europe-west2.run.app/',
    });
    assert.equal(viaAppUrl.allowed, true);
    assert.equal(viaAppUrl.matchedSource, 'app_url');

    const viaAllowedSuffix = evaluateSameOriginRequest({
      origin: 'https://preview.example.run.app',
      host: '127.0.0.1:3000',
      allowedHostsEnv: 'localhost,.example.run.app',
    });
    assert.equal(viaAllowedSuffix.allowed, true);
    assert.equal(viaAllowedSuffix.matchedSource, 'allowed_hosts');
  });

  it('allows CLI/no-origin requests when not cross-site', () => {
    const r = evaluateSameOriginRequest({
      origin: undefined,
      host: 'localhost:3000',
    });
    assert.equal(r.allowed, true);
    assert.equal(r.matchedSource, 'no_origin');
  });

  it('blocks Sec-Fetch-Site: cross-site even if Origin is absent or matches', () => {
    const r = evaluateSameOriginRequest({
      secFetchSite: 'cross-site',
      origin: 'https://ais-dev-abc123.europe-west2.run.app',
      host: 'ais-dev-abc123.europe-west2.run.app',
    });
    assert.equal(r.allowed, false);
    assert.equal(r.error, 'CROSS_SITE_BLOCKED');
  });

  it('blocks third-party Origin and malformed Origin with ORIGIN_MISMATCH / INVALID_ORIGIN', () => {
    const evil = evaluateSameOriginRequest({
      origin: 'https://evil.example.com',
      host: 'localhost:3000',
      xForwardedHost: 'ais-dev-abc123.europe-west2.run.app',
      allowedHostsEnv: '.run.app',
    });
    assert.equal(evil.allowed, false);
    assert.equal(evil.error, 'ORIGIN_MISMATCH');
    assert.equal(evil.originHost, 'evil.example.com');
    assert.ok(evil.expectedHosts.includes('.run.app'));
    assert.ok(evil.expectedHosts.includes('localhost:3000'));
    assert.equal(evil.expectedHosts.includes('ais-dev-abc123.europe-west2.run.app'), false);

    const suffixSpoof = evaluateSameOriginRequest({
      origin: 'https://not-example.run.app',
      host: 'localhost:3000',
      allowedHostsEnv: '.example.run.app',
    });
    assert.equal(suffixSpoof.allowed, false);
    assert.equal(suffixSpoof.error, 'ORIGIN_MISMATCH');

    const bad = evaluateSameOriginRequest({
      origin: 'not-a-url',
      host: 'localhost:3000',
    });
    assert.equal(bad.allowed, false);
    assert.equal(bad.error, 'INVALID_ORIGIN');

    const ftp = evaluateSameOriginRequest({
      origin: 'ftp://github.com',
      host: 'github.com',
    });
    assert.equal(ftp.allowed, false);
    assert.equal(ftp.error, 'INVALID_ORIGIN');
  });
});

describe('GitHub Remote Normalization (normalizeGitHubRemoteCoords)', () => {
  it('normalizes owner+repo, shorthand, HTTPS, SSH, and ssh:// URLs to canonical github.com coords', () => {
    const cases: Array<[string, string, string, string]> = [
      ['omarshomann-blip', 'anlayzer', 'main', 'owner_repo'],
      ['', 'omarshomann-blip/anlayzer', 'main', 'shorthand'],
      ['omarshomann-blip/anlayzer/', '', 'v9-backup', 'shorthand'],
      ['', 'https://github.com/omarshomann-blip/anlayzer', 'main', 'https'],
      ['', 'https://github.com/omarshomann-blip/anlayzer.git/', 'main', 'https'],
      ['', 'git@github.com:omarshomann-blip/anlayzer.git', 'main', 'ssh'],
      ['', 'ssh://git@github.com/omarshomann-blip/anlayzer.git/', 'main', 'ssh_url'],
    ];

    for (const [owner, repo, branch, expectedFormat] of cases) {
      const norm = normalizeGitHubRemoteCoords(owner, repo, branch);
      assert.equal(norm.host, 'github.com');
      assert.equal(norm.owner, 'omarshomann-blip');
      assert.equal(norm.repo, 'anlayzer');
      assert.equal(norm.branch, branch);
      assert.equal(norm.remoteUrl, 'https://github.com/omarshomann-blip/anlayzer.git');
      assert.equal(norm.inputFormat, expectedFormat);
    }
  });

  it('rejects non-GitHub hosts (e.g. gitlab.com, AI Studio *.run.app) and invalid branch names', () => {
    assert.throws(
      () => normalizeGitHubRemoteCoords('', 'https://gitlab.com/omarshomann-blip/anlayzer.git', 'main'),
      /INVALID_REMOTE_HOST/,
    );
    assert.throws(
      () =>
        normalizeGitHubRemoteCoords(
          '',
          'https://ais-dev-abc.europe-west2.run.app/omarshomann-blip/anlayzer',
          'main',
        ),
      /INVALID_REMOTE_HOST/,
    );
    assert.throws(
      () => normalizeGitHubRemoteCoords('omarshomann-blip', 'anlayzer', 'bad branch name'),
      /INVALID_BRANCH/,
    );
    assert.throws(
      () => normalizeGitHubRemoteCoords('omarshomann-blip', 'anlayzer', 'main..evil'),
      /INVALID_BRANCH/,
    );
    assert.throws(
      () => normalizeGitHubRemoteCoords('omarshomann-blip', 'anlayzer', 'heads/foo.lock'),
      /INVALID_BRANCH/,
    );
  });
});

describe('PAT Scope Requirement (evaluateTokenScopeRequirement)', () => {
  it('accepts Fine-grained PAT without X-OAuth-Scopes when canPush is true and no workflow touched', () => {
    const r = evaluateTokenScopeRequirement({
      tokenKind: 'fine_grained',
      scopes: [],
      canPush: true,
      touchesWorkflows: false,
    });
    assert.equal(r.ok, true);
    assert.equal(r.needsWorkflowPermission, false);
    assert.equal(r.warnings.length, 0);
  });

  it('allows Fine-grained PAT with warning when plan touches workflows', () => {
    const r = evaluateTokenScopeRequirement({
      tokenKind: 'fine_grained',
      scopes: [],
      canPush: true,
      touchesWorkflows: true,
    });
    assert.equal(r.ok, true);
    assert.equal(r.needsWorkflowPermission, true);
    assert.equal(r.warnings.length, 1);
  });

  it('rejects Fine-grained PAT when canPush is false', () => {
    const r = evaluateTokenScopeRequirement({
      tokenKind: 'fine_grained',
      scopes: [],
      canPush: false,
      touchesWorkflows: false,
    });
    assert.equal(r.ok, false);
    assert.ok(r.warnings.length >= 1);
  });

  it('enforces workflow scope on Classic PAT only when plan touches workflows', () => {
    const noWfPlan = evaluateTokenScopeRequirement({
      tokenKind: 'classic',
      scopes: ['repo'],
      canPush: true,
      touchesWorkflows: false,
    });
    assert.equal(noWfPlan.ok, true);
    assert.equal(noWfPlan.needsWorkflowPermission, false);

    const wfPlanMissing = evaluateTokenScopeRequirement({
      tokenKind: 'classic',
      scopes: ['repo'],
      canPush: true,
      touchesWorkflows: true,
    });
    assert.equal(wfPlanMissing.ok, false);
    assert.equal(wfPlanMissing.needsWorkflowPermission, true);

    const wfPlanOk = evaluateTokenScopeRequirement({
      tokenKind: 'classic',
      scopes: ['repo', 'workflow'],
      canPush: true,
      touchesWorkflows: true,
    });
    assert.equal(wfPlanOk.ok, true);
    assert.equal(wfPlanOk.needsWorkflowPermission, false);
  });
});
