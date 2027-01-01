/**
 * Pure, unit-testable Origin Guard and GitHub remote coordinate normalizers.
 *
 * Security invariants:
 * - Never disables Origin Guard or allows cross-site requests.
 * - Never confuses a GitHub remote URL with window.location.origin / APP_URL.
 * - Never logs, returns, or stores any PAT / secret value.
 */

export interface OriginCheckInput {
  secFetchSite?: string | null;
  origin?: string | null;
  host?: string | null;
  xForwardedHost?: string | null;
  xForwardedProto?: string | null;
  appUrl?: string | null;
  allowedHostsEnv?: string | null;
  remoteAddress?: string | null;
  trustedProxyIpsEnv?: string | null;
  trustForwardedHeaders?: boolean;
}

export interface OriginCheckResult {
  allowed: boolean;
  error?: 'CROSS_SITE_BLOCKED' | 'INVALID_ORIGIN' | 'ORIGIN_MISMATCH';
  originHost?: string | null;
  matchedSource?: 'no_origin' | 'host' | 'x-forwarded-host' | 'app_url' | 'allowed_hosts';
  expectedHosts: string[];
  forwardedHeaderTrusted?: boolean;
}

export interface NormalizedRepoCoords {
  host: 'github.com';
  owner: string;
  repo: string;
  branch: string;
  remoteUrl: string;
  inputFormat: 'owner_repo' | 'shorthand' | 'https' | 'ssh' | 'ssh_url';
}

const OWNER_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

function stripDefaultPort(hostPort: string, proto?: string | null): string {
  const clean = String(hostPort || '').trim().toLowerCase();
  if (!clean) return '';
  const p = String(proto || '').trim().toLowerCase().replace(/:$/, '');
  if (p === 'https' && clean.endsWith(':443')) return clean.slice(0, -4);
  if (p === 'http' && clean.endsWith(':80')) return clean.slice(0, -3);
  return clean;
}

export function normalizeOriginHost(rawOriginOrUrl: string): { host: string; protocol: string } | null {
  const trimmed = String(rawOriginOrUrl || '').trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const proto = u.protocol.replace(/:$/, '').toLowerCase();
    const host = stripDefaultPort(u.host, proto);
    if (!host) return null;
    return { host, protocol: proto };
  } catch {
    return null;
  }
}

function firstHeaderToken(val?: string | null): string {
  return String(val || '')
    .split(',')[0]
    .trim();
}

function hostMatchesAllowedPattern(originHost: string, patternRaw: string): boolean {
  const pattern = patternRaw.trim().toLowerCase();
  if (!pattern) return false;
  if (pattern === originHost) return true;
  if (pattern.startsWith('.')) {
    const originHostname = originHost.split(':')[0];
    return originHostname.endsWith(pattern) && originHostname.length > pattern.length;
  }
  return false;
}

function isLoopbackHost(hostPort: string): boolean {
  const h = stripDefaultPort(hostPort, 'http').toLowerCase();
  const hostname = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

export function isTrustedProxyAddress(
  remoteAddress?: string | null,
  trustedProxyIpsEnv?: string | null,
): boolean {
  const raw = String(remoteAddress || '').trim().toLowerCase();
  if (!raw) return false;
  const ip = raw.startsWith('::ffff:') ? raw.slice(7) : raw;

  const explicit = String(trustedProxyIpsEnv || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (explicit.includes(ip) || explicit.includes(raw)) return true;

  // Standard loopback / RFC1918 / link-local reverse-proxy hops (Cloud Run / Nginx / local container)
  if (ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.')) return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  const m172 = ip.match(/^172\.(\d{1,3})\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
  return false;
}

function matchesConfiguredAllowlist(
  candidateHost: string,
  appUrlHost: string | null,
  allowedPatterns: string[],
): 'app_url' | 'allowed_hosts' | null {
  if (appUrlHost && candidateHost === appUrlHost) return 'app_url';
  for (const pat of allowedPatterns) {
    if (hostMatchesAllowedPattern(candidateHost, pat)) return 'allowed_hosts';
  }
  return null;
}

/**
 * Reverse-proxy-aware strict same-origin guard.
 * Security invariants:
 * - Strictly blocks `Sec-Fetch-Site: cross-site` and any malformed/unknown Origin.
 * - NEVER trusts client-forged `X-Forwarded-Host`: honors it ONLY when the request
 *   originates from a trusted proxy socket (or explicit test flag) AND the forwarded
 *   host itself matches the server-configured allowlist (`APP_URL` / `NG_ALLOWED_HOSTS`).
 * - When an allowlist is configured, direct `Host` matches are limited to loopback
 *   or allowlisted hosts so forged `Host` + `Origin` pairs cannot bypass the guard.
 */
export function evaluateSameOriginRequest(input: OriginCheckInput): OriginCheckResult {
  const secFetchSite = String(input.secFetchSite || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return { allowed: false, error: 'CROSS_SITE_BLOCKED', expectedHosts: [] };
  }

  const rawOrigin = String(input.origin || '').trim();
  if (!rawOrigin) {
    return { allowed: true, matchedSource: 'no_origin', expectedHosts: [] };
  }

  const parsedOrigin = normalizeOriginHost(rawOrigin);
  if (!parsedOrigin) {
    return { allowed: false, error: 'INVALID_ORIGIN', expectedHosts: [] };
  }

  const originHost = parsedOrigin.host;
  const protoHint = firstHeaderToken(input.xForwardedProto) || parsedOrigin.protocol;
  const expectedSet = new Set<string>();

  const rawAppUrl = String(input.appUrl || '').trim();
  const parsedApp = rawAppUrl && rawAppUrl !== 'MY_APP_URL' ? normalizeOriginHost(rawAppUrl) : null;
  const appUrlHost = parsedApp ? parsedApp.host : null;
  if (appUrlHost) expectedSet.add(appUrlHost);

  const allowedPatterns = String(input.allowedHostsEnv || '')
    .split(',')
    .map((s) => s.trim())
    .filter((pat) => pat.startsWith('.') || /^[a-z0-9.-]+(?::\d+)?$/i.test(pat));
  for (const pat of allowedPatterns) {
    expectedSet.add(pat.toLowerCase());
  }
  const hasServerAllowlist = Boolean(appUrlHost || allowedPatterns.length > 0);

  const directHost = stripDefaultPort(firstHeaderToken(input.host), protoHint);
  if (directHost) {
    const directAllowed =
      !hasServerAllowlist ||
      isLoopbackHost(directHost) ||
      matchesConfiguredAllowlist(directHost, appUrlHost, allowedPatterns) !== null;
    if (directAllowed) {
      expectedSet.add(directHost);
      if (originHost === directHost) {
        return {
          allowed: true,
          originHost,
          matchedSource: 'host',
          expectedHosts: Array.from(expectedSet),
          forwardedHeaderTrusted: false,
        };
      }
    }
  }

  const fromTrustedProxy =
    input.trustForwardedHeaders === true ||
    isTrustedProxyAddress(input.remoteAddress, input.trustedProxyIpsEnv);

  const fwdHost = stripDefaultPort(firstHeaderToken(input.xForwardedHost), protoHint);
  if (fromTrustedProxy && hasServerAllowlist && fwdHost) {
    const fwdAllowMatch = matchesConfiguredAllowlist(fwdHost, appUrlHost, allowedPatterns);
    if (fwdAllowMatch && originHost === fwdHost) {
      return {
        allowed: true,
        originHost,
        matchedSource: 'x-forwarded-host',
        expectedHosts: Array.from(expectedSet),
        forwardedHeaderTrusted: true,
      };
    }
  }

  const directAllowlistMatch = matchesConfiguredAllowlist(originHost, appUrlHost, allowedPatterns);
  if (directAllowlistMatch) {
    return {
      allowed: true,
      originHost,
      matchedSource: directAllowlistMatch,
      expectedHosts: Array.from(expectedSet),
      forwardedHeaderTrusted: false,
    };
  }

  return {
    allowed: false,
    error: 'ORIGIN_MISMATCH',
    originHost,
    expectedHosts: Array.from(expectedSet),
    forwardedHeaderTrusted: fromTrustedProxy,
  };
}

function stripGitSuffixAndSlashes(seg: string): string {
  return seg.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
}

/**
 * Normalizes GitHub repository coordinates from:
 * - owner + repo
 * - owner/repo shorthand
 * - https://github.com/owner/repo(.git)(/)
 * - git@github.com:owner/repo(.git)(/)
 * - ssh://git@github.com/owner/repo(.git)(/)
 * Strictly rejects non-github.com hosts (e.g., AI Studio *.run.app or other git hosts).
 */
export function normalizeGitHubRemoteCoords(
  ownerRaw: string,
  repoRaw: string,
  branchRaw = 'main',
): NormalizedRepoCoords {
  let owner = String(ownerRaw || '').trim();
  let repo = String(repoRaw || '').trim();
  const branch = String(branchRaw || '').trim() || 'main';
  let inputFormat: NormalizedRepoCoords['inputFormat'] = 'owner_repo';

  const remoteCandidate = repo.includes('://') || /^git@/i.test(repo)
    ? repo
    : owner.includes('://') || /^git@/i.test(owner)
      ? owner
      : '';

  if (remoteCandidate) {
    let host = '';
    let pathPart = '';
    if (/^git@/i.test(remoteCandidate) && !remoteCandidate.includes('://')) {
      const m = remoteCandidate.match(/^git@([^:]+):(.+)$/i);
      if (!m) {
        throw new Error('INVALID_REPO: صيغة رابط SSH غير صالحة.');
      }
      host = m[1].trim().toLowerCase();
      pathPart = m[2].trim();
      inputFormat = 'ssh';
    } else {
      let u: URL;
      try {
        u = new URL(remoteCandidate);
      } catch {
        throw new Error('INVALID_REPO: صيغة رابط المستودع غير صالحة.');
      }
      if (u.protocol === 'ssh:') {
        inputFormat = 'ssh_url';
      } else if (u.protocol === 'https:' || u.protocol === 'http:') {
        inputFormat = 'https';
      } else {
        throw new Error('INVALID_REPO: بروتوكول رابط المستودع غير مدعوم.');
      }
      host = u.hostname.trim().toLowerCase();
      pathPart = u.pathname.replace(/^\/+/, '');
    }

    if (host !== 'github.com') {
      throw new Error(`INVALID_REMOTE_HOST: المضيف يجب أن يكون github.com (المستلم: ${host}).`);
    }
    const cleanParts = stripGitSuffixAndSlashes(pathPart)
      .split('/')
      .filter(Boolean);
    if (cleanParts.length !== 2) {
      throw new Error('INVALID_REPO: يجب أن يحتوي رابط GitHub على owner/repo فقط.');
    }
    owner = cleanParts[0];
    repo = cleanParts[1];
  } else {
    const cleanOwner = stripGitSuffixAndSlashes(owner);
    const cleanRepo = stripGitSuffixAndSlashes(repo);
    if (cleanRepo.includes('/') && !cleanOwner) {
      const parts = cleanRepo.split('/').filter(Boolean);
      if (parts.length !== 2) {
        throw new Error('INVALID_REPO: الصيغة المختصرة يجب أن تكون owner/repo.');
      }
      owner = parts[0];
      repo = parts[1];
      inputFormat = 'shorthand';
    } else if (cleanOwner.includes('/') && !cleanRepo) {
      const parts = cleanOwner.split('/').filter(Boolean);
      if (parts.length !== 2) {
        throw new Error('INVALID_OWNER: الصيغة المختصرة يجب أن تكون owner/repo.');
      }
      owner = parts[0];
      repo = parts[1];
      inputFormat = 'shorthand';
    } else {
      owner = cleanOwner;
      repo = cleanRepo;
    }
  }

  if (!OWNER_REPO_RE.test(owner) || owner === '.' || owner === '..') {
    throw new Error('INVALID_OWNER: اسم المالك غير صالح.');
  }
  if (!OWNER_REPO_RE.test(repo) || repo === '.' || repo === '..') {
    throw new Error('INVALID_REPO: اسم المستودع غير صالح.');
  }
  if (
    branch.length > 200 ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.lock') ||
    branch.includes('..') ||
    branch.includes('\\') ||
    branch.includes(' ') ||
    /[\x00-\x1f\x7f~^:?*[]/.test(branch)
  ) {
    throw new Error('INVALID_BRANCH: اسم الفرع غير صالح.');
  }

  return {
    host: 'github.com',
    owner,
    repo,
    branch,
    remoteUrl: `https://github.com/${owner}/${repo}.git`,
    inputFormat,
  };
}

export function evaluateTokenScopeRequirement(params: {
  tokenKind: 'classic' | 'fine_grained' | 'unknown';
  scopes: string[];
  canPush: boolean;
  touchesWorkflows: boolean;
}): { ok: boolean; needsWorkflowPermission: boolean; warnings: string[] } {
  const warnings: string[] = [];
  if (params.tokenKind === 'fine_grained') {
    if (!params.canPush) {
      warnings.push('التوكن (Fine-grained PAT) لا يملك صلاحية Push / Contents: Read and write لهذا المستودع.');
    }
    if (params.touchesWorkflows) {
      warnings.push('الخطة تتضمن ملفات .github/workflows/* — تأكد أن Fine-grained PAT يمنح Workflows: Read and write (GitHub لا يعرض هذه الصلاحية في X-OAuth-Scopes).');
    }
    return {
      ok: params.canPush,
      needsWorkflowPermission: params.touchesWorkflows,
      warnings,
    };
  }
  const hasRepo = params.scopes.includes('repo') || params.scopes.includes('public_repo');
  const hasWorkflow = params.scopes.includes('workflow');
  if (!hasRepo && !params.canPush) {
    warnings.push('التوكن لا يملك صلاحية repo / push.');
  }
  if (params.touchesWorkflows && !hasWorkflow) {
    warnings.push('الخطة تتضمن ملفات .github/workflows/* والتوكن لا يحتوي صلاحية workflow.');
  }
  return {
    ok: (hasRepo || params.canPush) && (!params.touchesWorkflows || hasWorkflow),
    needsWorkflowPermission: params.touchesWorkflows && !hasWorkflow,
    warnings,
  };
}
