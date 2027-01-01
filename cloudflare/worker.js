/**
 * ChessLab — Pure Telegram Proxy Cloudflare Worker (zero AI secrets).
 *
 * Production secrets required in Cloudflare Worker ONLY:
 * - GITHUB_PAT (fallback: GH_PAT, then GITHUB_TOKEN)
 * - GITHUB_REPO (fallback: GH_REPO; supports both "owner/repo" and "repo")
 * - GITHUB_OWNER (optional when GITHUB_REPO is "owner/repo")
 * - GITHUB_BRANCH (default: "main")
 * - TELEGRAM_BOT_TOKEN
 * - TELEGRAM_CHAT_ID
 * - WEBHOOK_SECRET (fallback: TELEGRAM_WEBHOOK_SECRET)
 *
 * ZERO AI providers, ZERO AI secrets, ZERO AI calls inside Cloudflare Worker.
 * API key verification runs inside GitHub Actions (`.github/workflows/check-keys.yml`)
 * using Repository Secrets directly.
 *
 * Guarantees:
 * - Exact 6 main Reply Keyboard buttons + 4th tuner row + 5th release row ("ملخص التحديث", "تحديث كبير الآن").
 * - Secure callback_query handler for BOTH Tuner PR (`tuner_*`) and Major Release PR (`release_*`).
 * - `/brief` & `/context` read `lab/state/CURRENT_RELEASE_BRIEF.md` from GitHub API without cache.
 * - Strict no-cache reads (`Cache-Control: no-cache`, `Pragma: no-cache`,
 *   `cf: { cacheTtl: 0, cacheEverything: false }`, unique `?t=${Date.now()}` query param)
 *   — NEVER uses `cache:` inside fetch options (unsupported in Cloudflare Workers).
 * - Full `try/catch` returning HTTP 200 fast to Telegram with sanitized Arabic error messages.
 */

const WORKFLOW_FILE = "chesslab-loop.yml";
const CHECK_KEYS_WORKFLOW_FILE = "check-keys.yml";
const STATE_PATH = "lab/state/state.json";
const CONTROL_PATH = "lab/state/control.json";
const DEFECTS_PATH = "lab/state/defects.json";
const CONFIG_PATH = "lab/config.json";
const BRIEF_PATH = "lab/state/CURRENT_RELEASE_BRIEF.md";
const DEFAULT_WATCH_PATHS = [
  "scripts/analyze_pgn.py",
  "scripts/analyzer_core/__init__.py",
  "scripts/analyzer_core/engine_io.py",
  "scripts/analyzer_core/scoring.py",
  "scripts/analyzer_core/mate_rules.py",
  "scripts/analyzer_core/tactics_meta.py",
  "scripts/analyzer_core/classifier.py",
  "scripts/analyzer_core/reporting.py",
  "scripts/review_config.json",
  "src/review/reviewPipeline.ts",
  "src/review/classifier.ts",
  "src/review/math.ts",
  "src/review/tactics.ts",
  "src/review/normalizer.ts",
  "src/review/auditor.ts",
];
const NOT_MEASURED = "لم يُقَس بعد";

export const REPLY_KEYBOARD = {
  keyboard: [
    ["تشغيل / استئناف", "إيقاف مؤقت"],
    ["الحالة الحية", "فحص المفاتيح"],
    ["اصنع برومبت الآن", "الأخطاء الحالية"],
    ["تشغيل المُحسّن", "حالة المُحسّن"],
    ["ملخص التحديث", "تحديث كبير الآن"],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

// Cooldowns & deduplication (ms)
const READ_COOLDOWN_MS = 15_000;
const CONTROL_COOLDOWN_MS = 30_000;
const DEDUP_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 250;

const _seenUpdateIds = new Map();
const _buttonCooldowns = new Map();

function _pruneMap(map, ttlMs, nowMs) {
  if (map.size <= MAX_CACHE_ENTRIES) return;
  for (const [k, ts] of map.entries()) {
    if (nowMs - ts >= ttlMs || map.size > MAX_CACHE_ENTRIES) {
      map.delete(k);
    }
  }
}

function normalizeButtonKey(text) {
  const cmd = String(text || "").trim();
  if (cmd === "تشغيل / استئناف" || cmd === "/run" || cmd === "/resume") return { key: "run", kind: "control" };
  if (cmd === "إيقاف مؤقت" || cmd === "/pause") return { key: "pause", kind: "control" };
  if (cmd === "اصنع برومبت الآن" || cmd === "/prompt") return { key: "generate_prompt", kind: "control" };
  if (cmd === "الحالة الحية" || cmd === "/status" || cmd === "/start") return { key: "status", kind: "read" };
  if (cmd === "فحص المفاتيح" || cmd === "/keys") return { key: "keys", kind: "control" };
  if (cmd === "الأخطاء الحالية" || cmd === "/defects") return { key: "defects", kind: "read" };
  if (cmd === "تشغيل المُحسّن" || cmd === "تشغيل المُحسِّن" || cmd === "/tuner_run") return { key: "tuner_run", kind: "control" };
  if (cmd === "حالة المُحسّن" || cmd === "حالة المُحسِّن" || cmd === "/tuner_status") return { key: "tuner_status", kind: "read" };
  if (cmd === "ملخص التحديث" || cmd === "/brief" || cmd === "/context") return { key: "brief", kind: "read" };
  if (cmd === "تحديث كبير الآن" || cmd === "/release") return { key: "release", kind: "control" };
  return null;
}

function checkAndGetRemainingCooldownSec(chatId, btnInfo, nowMs = Date.now()) {
  if (!btnInfo) return 0;
  const cdMs = btnInfo.kind === "control" ? CONTROL_COOLDOWN_MS : READ_COOLDOWN_MS;
  const mapKey = `${String(chatId || "global")}:${btnInfo.key}`;
  const last = _buttonCooldowns.get(mapKey) || 0;
  if (last > 0 && nowMs - last < cdMs) {
    return Math.max(1, Math.ceil((cdMs - (nowMs - last)) / 1000));
  }
  return 0;
}

function markButtonUsed(chatId, btnInfo, nowMs = Date.now()) {
  if (!btnInfo) return;
  const mapKey = `${String(chatId || "global")}:${btnInfo.key}`;
  _buttonCooldowns.set(mapKey, nowMs);
  _pruneMap(_buttonCooldowns, CONTROL_COOLDOWN_MS * 2, nowMs);
}

function isDuplicateUpdateId(updateId, nowMs = Date.now()) {
  if (updateId === undefined || updateId === null || updateId === "") return false;
  const key = String(updateId);
  const prev = _seenUpdateIds.get(key) || 0;
  if (prev > 0 && nowMs - prev < DEDUP_TTL_MS) {
    return true;
  }
  _seenUpdateIds.set(key, nowMs);
  _pruneMap(_seenUpdateIds, DEDUP_TTL_MS, nowMs);
  return false;
}

function getPersistentControlCooldownSec(controlData, targetCmd, nowMs = Date.now()) {
  if (!controlData || typeof controlData !== "object") return 0;
  const prevCmd = String(controlData.command || "").trim();
  if (prevCmd !== targetCmd) return 0;
  const rawTs = controlData.lastCommandAt || controlData.updatedAt || controlData.requestedAtUtc;
  if (!rawTs) return 0;
  const parsed = Date.parse(String(rawTs));
  if (!Number.isFinite(parsed)) return 0;
  const elapsed = nowMs - parsed;
  if (elapsed >= 0 && elapsed < CONTROL_COOLDOWN_MS) {
    return Math.max(1, Math.ceil((CONTROL_COOLDOWN_MS - elapsed) / 1000));
  }
  return 0;
}

export function _resetWorkerCooldownCachesForTests() {
  _seenUpdateIds.clear();
  _buttonCooldowns.clear();
}

function readEnv(env, key, fallback = "") {
  const raw = env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
  const val = String(raw || "").trim();
  return val || String(fallback || "").trim();
}

function getRepoConfig(env) {
  const rawRepo = readEnv(env, "GITHUB_REPO") || readEnv(env, "GH_REPO") || "anlayzer";
  const explicitOwner = readEnv(env, "GITHUB_OWNER");
  let owner = explicitOwner || "omarshomann-blip";
  let repo = rawRepo;

  if (rawRepo.includes("/")) {
    const parts = rawRepo.split("/").map((p) => String(p || "").trim()).filter(Boolean);
    if (parts.length >= 2) {
      owner = parts[0];
      repo = parts[1].replace(/\.git$/i, "");
    }
  } else {
    repo = rawRepo.replace(/\.git$/i, "");
  }

  return {
    owner,
    repo,
    branch: readEnv(env, "GITHUB_BRANCH", "main"),
    token: readEnv(env, "GITHUB_PAT") || readEnv(env, "GH_PAT") || readEnv(env, "GITHUB_TOKEN"),
  };
}

function getWebhookSecret(env) {
  return readEnv(env, "WEBHOOK_SECRET") || readEnv(env, "TELEGRAM_WEBHOOK_SECRET");
}

function timingSafeEqualString(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

export function redactSecrets(text, env) {
  let out = String(text || "");
  const secretFields = [
    "TELEGRAM_BOT_TOKEN",
    "WEBHOOK_SECRET",
    "TELEGRAM_WEBHOOK_SECRET",
    "GITHUB_PAT",
    "GH_PAT",
    "GITHUB_TOKEN",
  ];
  for (const field of secretFields) {
    const raw = readEnv(env, field);
    if (!raw) continue;
    for (const part of raw.split(/[\s,;"'\[\]]+/)) {
      if (part.length >= 8) {
        out = out.split(part).join("[REDACTED]");
      }
    }
  }
  return out
    .replace(/gh[pousr]_[A-Za-z0-9_]{12,}/g, "[REDACTED]")
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED]")
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, "[REDACTED]")
    .replace(/AQ\.[0-9A-Za-z\-_]{16,}/g, "[REDACTED]")
    .replace(/gsk_[A-Za-z0-9]{16,}/g, "[REDACTED]")
    .replace(/sk-or-v1-[A-Za-z0-9]{16,}/g, "[REDACTED]")
    .replace(/sk-[A-Za-z0-9\-_]{20,}/g, "[REDACTED]")
    .replace(/\b\d{8,12}:[A-Za-z0-9_\-]{30,}\b/g, "[REDACTED]");
}

function decodeBase64Utf8(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

function encodeUtf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function noCacheHeaders(token, extra = {}) {
  const h = {
    Accept: "application/vnd.github+json",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    "User-Agent": "ChessLab-Worker/8.0",
    ...extra,
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function fmtVal(val) {
  return val === null || val === undefined || val === "" ? NOT_MEASURED : String(val);
}

async function readRepoJson(env, path, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return { ok: false, status: 0, error: "GITHUB_PAT (أو GH_PAT) غير مضبوط في متغيرات Worker.", data: null, sha: null };
  }
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const baseUrl = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
  const url = `${baseUrl}/contents/${encodedPath}?ref=${encodeURIComponent(cfg.branch)}&t=${Date.now()}`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: noCacheHeaders(cfg.token, { Accept: "application/vnd.github.raw+json" }),
    cf: { cacheTtl: 0, cacheEverything: false },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { ok: false, status: res.status, error: redactSecrets(`HTTP ${res.status}: ${body.slice(0, 120)}`, env), data: null, sha: null };
  }
  const rawBody = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(rawBody);
  } catch (err) {
    return { ok: false, status: res.status, error: `JSON parse error: ${err.message}`, data: null, sha: null };
  }
  // If GitHub returned a Contents metadata wrapper (e.g. >1MB encoding: "none"), fetch via git/blobs/{sha}
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.type === "file" && parsed.sha && (parsed.encoding === "none" || (typeof parsed.content === "string" && parsed.content === ""))) {
    const blobRes = await fetchImpl(`${baseUrl}/git/blobs/${encodeURIComponent(parsed.sha)}`, {
      method: "GET",
      headers: noCacheHeaders(cfg.token, { Accept: "application/vnd.github+json" }),
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    if (!blobRes.ok) {
      return { ok: false, status: blobRes.status, error: `Blob fetch HTTP ${blobRes.status}`, data: null, sha: parsed.sha };
    }
    const blobJson = await blobRes.json();
    const text = decodeBase64Utf8(blobJson.content || "");
    return { ok: true, status: blobRes.status, data: JSON.parse(text), sha: parsed.sha, error: null };
  }
  return { ok: true, status: res.status, data: parsed, sha: res.headers.get("etag") || null, error: null };
}

async function readRepoText(env, path, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return { ok: false, status: 0, error: "GITHUB_PAT (أو GH_PAT) غير مضبوط في متغيرات Worker.", text: "" };
  }
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(cfg.branch)}&t=${Date.now()}`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: noCacheHeaders(cfg.token, { Accept: "application/vnd.github.raw+json" }),
    cf: { cacheTtl: 0, cacheEverything: false },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { ok: false, status: res.status, error: redactSecrets(`HTTP ${res.status}: ${body.slice(0, 120)}`, env), text: "" };
  }
  const text = await res.text();
  return { ok: true, status: res.status, text, error: null };
}

function concatUint8Arrays(chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function bytesToHex(buffer) {
  const arr = new Uint8Array(buffer);
  let hex = "";
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Compute deterministic SHA-256 across live analyzer files from GitHub API,
 * matching lab/core/storage.py:compute_analyzer_hash byte-for-byte.
 * State files (`lab/state/*`) are strictly excluded.
 */
export async function computeLiveAnalyzerHash(env, watchPaths, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return { ok: false, hash: null, error: "GITHUB_PAT (أو GH_PAT) غير مضبوط." };
  }
  const list = Array.isArray(watchPaths) && watchPaths.length > 0 ? watchPaths : DEFAULT_WATCH_PATHS;
  const sortedPaths = list
    .map((p) => String(p || "").trim())
    .filter((p) => p && !p.startsWith("lab/state/") && !p.startsWith("lab/archive/"))
    .sort();

  const encoder = new TextEncoder();
  const chunks = [];
  const missingBytes = encoder.encode("<MISSING>");
  const sepBytes = encoder.encode("\n---\n");

  for (const rel of sortedPaths) {
    const encodedPath = rel.split("/").map(encodeURIComponent).join("/");
    const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(cfg.branch)}&t=${Date.now()}`;
    const res = await fetchImpl(url, {
      method: "GET",
      headers: noCacheHeaders(cfg.token, { Accept: "application/vnd.github.raw+json" }),
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    chunks.push(encoder.encode(`PATH:${rel}\n`));
    if (res.status === 404) {
      chunks.push(missingBytes);
    } else if (res.ok) {
      const ab = await res.arrayBuffer();
      chunks.push(new Uint8Array(ab));
    } else {
      const body = await res.text().catch(() => "");
      return {
        ok: false,
        hash: null,
        error: redactSecrets(`HTTP ${res.status} أثناء قراءة ${rel}: ${body.slice(0, 80)}`, env),
      };
    }
    chunks.push(sepBytes);
  }

  const digest = await crypto.subtle.digest("SHA-256", concatUint8Arrays(chunks));
  return { ok: true, hash: bytesToHex(digest), error: null };
}

async function writeControlJson(env, commandObj, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return { ok: false, error: "GITHUB_PAT (أو GH_PAT) غير مضبوط في متغيرات Worker." };
  }
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const payload = {
    schemaVersion: "8.0",
    command: commandObj.command,
    commandId: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    requestedAtUtc: nowIso,
    lastCommandAt: nowIso,
    updatedAt: nowIso,
    requestedBy: commandObj.requestedBy || "telegram",
    forcePromptRequested: Boolean(commandObj.forcePromptRequested),
  };
  const encodedPath = CONTROL_PATH.split("/").map(encodeURIComponent).join("/");
  const putUrl = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodedPath}`;
  const bodyStr = JSON.stringify(payload, null, 2) + "\n";

  for (let attempt = 1; attempt <= 2; attempt++) {
    const cur = await readRepoJson(env, CONTROL_PATH, fetchImpl);
    const putBody = {
      message: `chore(control): ${payload.command} [skip ci]`,
      content: encodeUtf8ToBase64(bodyStr),
      branch: cfg.branch,
    };
    if (cur.ok && cur.sha) putBody.sha = cur.sha;
    const putRes = await fetchImpl(putUrl, {
      method: "PUT",
      headers: noCacheHeaders(cfg.token, { "Content-Type": "application/json" }),
      body: JSON.stringify(putBody),
    });
    if (putRes.ok) {
      return { ok: true, commandId: payload.commandId };
    }
    if (putRes.status === 409 && attempt === 1) {
      continue;
    }
    const errText = await putRes.text().catch(() => "");
    return { ok: false, error: redactSecrets(`HTTP ${putRes.status}: ${errText.slice(0, 140)}`, env) };
  }
  return { ok: false, error: "تعذر تحديث control.json بعد إعادة المحاولة." };
}

async function dispatchWorkflow(env, workflowFile, inputs = null, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return { ok: false, status: 0, error: "GITHUB_PAT (أو GH_PAT) غير مضبوط." };
  }
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;
  const payload = inputs ? { ref: cfg.branch, inputs } : { ref: cfg.branch };
  const res = await fetchImpl(url, {
    method: "POST",
    headers: noCacheHeaders(cfg.token, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  if (res.status === 204 || res.ok) return { ok: true, status: res.status };
  const txt = await res.text().catch(() => "");
  return { ok: false, status: res.status, error: redactSecrets(`HTTP ${res.status}: ${txt.slice(0, 140)}`, env) };
}

async function fetchGitHubRateLimit(env, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) return { ok: false, remaining: null, limit: null };
  try {
    const res = await fetchImpl(`https://api.github.com/rate_limit?t=${Date.now()}`, {
      method: "GET",
      headers: noCacheHeaders(cfg.token),
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    if (!res.ok) return { ok: false, remaining: null, limit: null };
    const json = await res.json();
    const core = (json.resources && json.resources.core) || {};
    return { ok: true, remaining: core.remaining, limit: core.limit };
  } catch {
    return { ok: false, remaining: null, limit: null };
  }
}

async function handleCheckKeysDispatch(env, fetchImpl = fetch) {
  const [dispatchRes, quotaRes] = await Promise.all([
    dispatchWorkflow(env, CHECK_KEYS_WORKFLOW_FILE, null, fetchImpl),
    fetchGitHubRateLimit(env, fetchImpl),
  ]);
  const quotaLine = quotaRes.ok
    ? `المتبقي من حد GitHub API: ${fmtVal(quotaRes.remaining)} / ${fmtVal(quotaRes.limit)}`
    : `حد GitHub API: ${NOT_MEASURED}`;

  if (!dispatchRes.ok) {
    return `تعذر إطلاق مسار فحص المفاتيح (${CHECK_KEYS_WORKFLOW_FILE}): ${dispatchRes.error}\n${quotaLine}`;
  }
  return [
    "تم بدء فحص المفاتيح الفعلي داخل GitHub Actions (check-keys.yml).",
    "سيصلك التقرير الكامل هنا فور انتهاء الفحص (يستخدم أسرار المستودع الفعلية مباشرة).",
    quotaLine,
  ].join("\n");
}

function formatElapsedArabic(startIso, nowMs = Date.now()) {
  if (!startIso) return "غير معروفة";
  const parsed = Date.parse(String(startIso));
  if (!Number.isFinite(parsed)) return "غير معروفة";
  const sec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    return `${hrs} س ${mins % 60} د`;
  }
  if (mins > 0) return `${mins} د ${remSec} ث`;
  return `${remSec} ث`;
}

async function fetchActiveWorkflowRun(env, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) return { ok: false, activeRun: null, latestRun: null };
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/${encodeURIComponent(WORKFLOW_FILE)}/runs?per_page=3&t=${Date.now()}`;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: noCacheHeaders(cfg.token),
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    if (!res.ok) return { ok: false, activeRun: null, latestRun: null };
    const data = await res.json();
    const runs = Array.isArray(data && data.workflow_runs) ? data.workflow_runs : [];
    const activeRun = runs.find((r) => r && (r.status === "queued" || r.status === "in_progress")) || null;
    const latestRun = runs[0] || null;
    return { ok: true, activeRun, latestRun };
  } catch {
    return { ok: false, activeRun: null, latestRun: null };
  }
}

function formatGameRatingsLine(lg) {
  if (!lg || typeof lg !== "object") return NOT_MEASURED;
  const src = String(lg.source || "").toLowerCase();
  const miss = "غير متوفر في اللقطة";
  if (src === "stockfish") {
    const level = lg.whiteRating !== undefined && lg.whiteRating !== null && lg.blackRating !== undefined && lg.blackRating !== null
      ? `${lg.whiteRating} vs ${lg.blackRating}`
      : (lg.rating || miss);
    return `${fmtVal(lg.id)} (${fmtVal(lg.source)} | مستوى=${level})`;
  }
  if (src === "edgecase") {
    return `${fmtVal(lg.id)} (EdgeCase | ${lg.category || miss} | halfmove=${lg.halfmoveClock !== undefined && lg.halfmoveClock !== null ? lg.halfmoveClock : miss})`;
  }
  const rText = lg.whiteRating || lg.blackRating
    ? `${lg.whiteRating || miss}/${lg.blackRating || miss}`
    : (lg.rating || miss);
  return `${fmtVal(lg.id)} (${fmtVal(lg.source)} | ${lg.timeControl || miss} | rating=${rText})`;
}

async function handleLiveStatus(env, fetchImpl = fetch) {
  const [res, runsRes] = await Promise.all([
    readRepoJson(env, STATE_PATH, fetchImpl),
    fetchActiveWorkflowRun(env, fetchImpl),
  ]);
  if (!res.ok) {
    return `تعذر قراءة state.json (بدون كاش): ${res.error}`;
  }
  const s = res.data || {};
  const gsp = s.gamesSinceLastPrompt || {};
  const odc = s.openDefectsCount || {};
  const lg = s.lastGame || null;
  const lp = s.lastPromptSent || null;

  const versionLabel = s.version ? `v${String(s.version)}` : "v8.0";
  const epochId = s.epochId || "epoch-001";
  const campDone = s.campaignGamesAnalyzed !== undefined ? s.campaignGamesAnalyzed : gsp.total;
  const campTarget = s.campaignTargetGames !== undefined ? s.campaignTargetGames : 50;
  const watchCount = s.watchedBuckets && typeof s.watchedBuckets === "object" ? Object.keys(s.watchedBuckets).length : 0;
  const confCount = s.confirmedBuckets && typeof s.confirmedBuckets === "object" ? Object.keys(s.confirmedBuckets).length : 0;

  const lines = [`الحالة الحية — ChessLab ${versionLabel} (rev ${fmtVal(s.scriptRev)}) | ${epochId}`];

  if (runsRes && runsRes.activeRun) {
    const ar = runsRes.activeRun;
    const stAr = ar.status === "queued" ? "في قائمة الانتظار (queued)" : "قيد التنفيذ الآن (in_progress)";
    const elapsed = formatElapsedArabic(ar.run_started_at || ar.created_at);
    lines.push(
      `🟢 دورة نشطة الآن: run #${fmtVal(ar.run_number)} (id: ${fmtVal(ar.id)})`,
      `• حالة التشغيل: ${stAr} | المدة المنقضية: ${elapsed}`,
      `────────────────────`,
      `آخر لقطة مكتملة في state.json:`
    );
  } else if (runsRes && runsRes.latestRun && runsRes.latestRun.status === "completed") {
    const lr = runsRes.latestRun;
    lines.push(`آخر دورة Actions: run #${fmtVal(lr.run_number)} (${fmtVal(lr.conclusion || lr.status)})`);
  }

  lines.push(
    `الحالة: ${fmtVal(s.status)}`,
    `السبب: ${fmtVal(s.statusReason)}`,
    `الحملة: ${fmtVal(campDone)} / ${fmtVal(campTarget)} مباراة | WATCHLIST=${watchCount} | CONFIRMED=${confCount}`,
    `آخر تحديث: ${fmtVal(s.lastUpdatedCairo || s.lastUpdatedUtc)}`,
    `المباريات منذ آخر برومبت: ${fmtVal(gsp.total)} (CC:${fmtVal(gsp.chesscom)} | Li:${fmtVal(gsp.lichess)} | SF:${fmtVal(gsp.stockfish)} | Edge:${fmtVal(gsp.edgeCase)})`,
    `إجمالي المباريات: ${fmtVal(s.totalGamesAllTime)}`,
    `العيوب المفتوحة: blocker=${fmtVal(odc.blocker)} | significant=${fmtVal(odc.significant)} | minor=${fmtVal(odc.minor)}`
  );
  if (lg) {
    lines.push(
      `آخر مباراة: ${formatGameRatingsLine(lg)}`,
      `أحكام المراجعة: Gemini=${fmtVal(lg.geminiVerdict)} | Groq=${fmtVal(lg.groqVerdict)} | OR=${fmtVal(lg.openrouterVerdict)}`
    );
  } else {
    lines.push(`آخر مباراة: ${NOT_MEASURED}`);
  }
  if (lp) {
    const lpName = lp.filename || (lp.promptSeq ? `${lp.promptSeq}.md` : fmtVal(lp.id));
    lines.push(`آخر برومبت: ${lpName} (${fmtVal(lp.defectsCount)} عيب) — ${fmtVal(lp.sentAtUtc)}`);
  }
  if (s.lastError) {
    lines.push(`آخر خطأ تقني: ${String(s.lastError).slice(0, 220)}`);
  }
  return lines.join("\n");
}

async function handleOpenDefects(env, fetchImpl = fetch) {
  const res = await readRepoJson(env, DEFECTS_PATH, fetchImpl);
  if (!res.ok) {
    return `تعذر قراءة defects.json (بدون كاش): ${res.error}`;
  }
  const all = Array.isArray(res.data && res.data.openDefects) ? res.data.openDefects : [];
  const active = all.filter((d) => d.status !== "verified_fixed");
  if (active.length === 0) {
    return "لا توجد عيوب مفتوحة حالياً في defects.json.";
  }
  const lines = [`الأخطاء الحالية (${active.length} عيب غير مغلق):`];
  for (const d of active.slice(0, 12)) {
    const gamesCount = Array.isArray(d.distinctGameIds) ? d.distinctGameIds.length : 0;
    lines.push(`• [${String(d.severity || "minor").toUpperCase()}] ${d.id} (${d.status}) — ${d.fingerprint} | مباريات: ${gamesCount}`);
  }
  if (active.length > 12) {
    lines.push(`… وهناك ${active.length - 12} عيباً إضافياً في lab/state/defects.json.`);
  }
  return lines.join("\n");
}

async function handleReleaseBrief(env, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  const briefRes = await readRepoText(env, BRIEF_PATH, fetchImpl);
  if (!briefRes.ok) {
    if (briefRes.status === 404) {
      return `لا يوجد ملخص تحديث منشور بعد في ${BRIEF_PATH}. سيُنشأ تلقائياً مع نهاية الدفعة أو بعد الضغط على "تحديث كبير الآن".`;
    }
    return `تعذر قراءة ${BRIEF_PATH} (بدون كاش): ${briefRes.error}`;
  }
  const safe = redactSecrets(briefRes.text.trim(), env);
  if (!safe) return `الملف ${BRIEF_PATH} فارغ حالياً.`;
  const url = `https://github.com/${cfg.owner}/${cfg.repo}/blob/${cfg.branch}/${BRIEF_PATH}`;
  return safe.length > 3900 ? `${safe}\n\nالرابط الكامل:\n${url}` : safe;
}

function splitTelegramChunks(text, maxLen = 3900) {
  const safe = String(text || "");
  if (safe.length <= maxLen) return [safe];
  const chunks = [];
  let i = 0;
  while (i < safe.length) {
    let end = Math.min(safe.length, i + maxLen);
    if (end < safe.length) {
      const nl = safe.lastIndexOf("\n", end);
      if (nl > i + 1000) end = nl;
    }
    chunks.push(safe.slice(i, end));
    i = end;
  }
  return chunks;
}

async function sendTelegramMessage(env, chatId, text, fetchImpl = fetch) {
  const botToken = readEnv(env, "TELEGRAM_BOT_TOKEN");
  const targetChatId = String(chatId || "").trim() || readEnv(env, "TELEGRAM_CHAT_ID");
  if (!botToken || !targetChatId) {
    console.error("ChessLab Worker: Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID.");
    return { ok: false, status: 0 };
  }
  const safeFull = redactSecrets(text, env);
  const chunks = splitTelegramChunks(safeFull, 3900);
  let lastStatus = 0;
  for (let idx = 0; idx < chunks.length; idx++) {
    const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: targetChatId,
        text: chunks[idx],
        disable_web_page_preview: true,
        reply_markup: REPLY_KEYBOARD,
      }),
    });
    lastStatus = res.status;
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error(`ChessLab Worker: sendMessage failed HTTP ${res.status}: ${redactSecrets(errBody.slice(0, 200), env)}`);
      return { ok: false, status: res.status };
    }
  }
  return { ok: true, status: lastStatus };
}

export async function routeCommand(text, env, fromUser = "telegram", fetchImpl = fetch, chatId = "") {
  const cmd = String(text || "").trim();
  const btnInfo = normalizeButtonKey(cmd);
  const nowMs = Date.now();
  const effectiveChatId = String(chatId || "").trim() || readEnv(env, "TELEGRAM_CHAT_ID") || "global";

  if (!btnInfo) {
    return "استخدم أحد الأزرار في لوحة التحكم بالأسفل فقط.";
  }

  const memWaitSec = checkAndGetRemainingCooldownSec(effectiveChatId, btnInfo, nowMs);
  if (memWaitSec > 0) {
    return `تم تجاهل الضغط المكرر على هذا الزر. انتظر ${memWaitSec} ثانية قبل إعادة المحاولة.`;
  }

  try {
    if (btnInfo.key === "run") {
      const [ctrlRes, stateRes] = await Promise.all([
        readRepoJson(env, CONTROL_PATH, fetchImpl),
        readRepoJson(env, STATE_PATH, fetchImpl),
      ]);
      const ctrlData = ctrlRes.ok && ctrlRes.data ? ctrlRes.data : {};
      const stateData = stateRes.ok && stateRes.data ? stateRes.data : {};

      const persistWaitSec = getPersistentControlCooldownSec(ctrlData, "run", nowMs);
      if (persistWaitSec > 0) {
        markButtonUsed(effectiveChatId, btnInfo, nowMs);
        return `تم تجاهل أمر (تشغيل / استئناف) المكرر. انتظر ${persistWaitSec} ثانية قبل إعادة المحاولة.`;
      }

      let unlockDetectedMsg = "";
      if (stateData.status === "WAITING_FOR_UPDATE") {
        const cfgRes = await readRepoJson(env, CONFIG_PATH, fetchImpl);
        const watchPaths =
          cfgRes.ok && cfgRes.data && Array.isArray(cfgRes.data.analyzerWatchPaths)
            ? cfgRes.data.analyzerWatchPaths
            : DEFAULT_WATCH_PATHS;
        const liveHashRes = await computeLiveAnalyzerHash(env, watchPaths, fetchImpl);
        if (!liveHashRes.ok) {
          markButtonUsed(effectiveChatId, btnInfo, nowMs);
          return `تعذر التحقق المباشر من analyzerHash عبر GitHub API: ${liveHashRes.error}`;
        }
        const lockedHash = typeof stateData.lockedAnalyzerHash === "string" ? stateData.lockedAnalyzerHash.trim() : "";
        if (lockedHash && liveHashRes.hash === lockedHash) {
          markButtonUsed(effectiveChatId, btnInfo, nowMs);
          return `النظام مقفل حالياً: analyzerHash الفعلي (${liveHashRes.hash.slice(0, 12)}…) مطابق للقفل (${lockedHash.slice(0, 12)}…). ارفع تحديثاً حقيقياً يغيّر ملفات المحلل ثم أعد الضغط.`;
        }
        unlockDetectedMsg = lockedHash
          ? `\nتم قبول الاستئناف بعد رصد تغيّر حقيقي في analyzerHash (${lockedHash.slice(0, 12)}… ← ${liveHashRes.hash.slice(0, 12)}…). تم الحفاظ على سجل المباريات السابقة.`
          : `\nanalyzerHash الفعلي: ${liveHashRes.hash.slice(0, 12)}….`;
      }
      if (stateData.status === "RUNNING" && ctrlData.command !== "pause") {
        markButtonUsed(effectiveChatId, btnInfo, nowMs);
        return "النظام يعمل بالفعل.";
      }

      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      const w = await writeControlJson(env, { command: "run", requestedBy: fromUser, forcePromptRequested: false }, fetchImpl);
      if (!w.ok) return `تعذر تسجيل أمر التشغيل: ${w.error}`;
      const d = await dispatchWorkflow(env, WORKFLOW_FILE, { reason: "telegram_run" }, fetchImpl);
      if (!d.ok) return `تم تسجيل أمر التشغيل لكن تعذر إطلاق السلسلة: ${d.error}`;
      return `تم قبول وإرسال أمر (تشغيل / استئناف).${unlockDetectedMsg}`;
    }

    if (btnInfo.key === "pause") {
      const [ctrlRes, stateRes] = await Promise.all([
        readRepoJson(env, CONTROL_PATH, fetchImpl),
        readRepoJson(env, STATE_PATH, fetchImpl),
      ]);
      const ctrlData = ctrlRes.ok && ctrlRes.data ? ctrlRes.data : {};
      const stateData = stateRes.ok && stateRes.data ? stateRes.data : {};

      const persistWaitSec = getPersistentControlCooldownSec(ctrlData, "pause", nowMs);
      if (persistWaitSec > 0) {
        markButtonUsed(effectiveChatId, btnInfo, nowMs);
        return `تم تجاهل أمر (إيقاف مؤقت) المكرر. انتظر ${persistWaitSec} ثانية قبل إعادة المحاولة.`;
      }

      if (stateData.status === "PAUSED_MANUAL" && ctrlData.command !== "run") {
        markButtonUsed(effectiveChatId, btnInfo, nowMs);
        return "النظام متوقف مؤقتاً بالفعل.";
      }

      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      const w = await writeControlJson(env, { command: "pause", requestedBy: fromUser, forcePromptRequested: false }, fetchImpl);
      if (!w.ok) return `تعذر تسجيل أمر الإيقاف المؤقت: ${w.error}`;
      await dispatchWorkflow(env, WORKFLOW_FILE, { reason: "telegram_pause" }, fetchImpl);
      return "تم إرسال أمر (إيقاف مؤقت). سيتوقف التشغيل بأمان بعد حفظ الحالة.";
    }

    if (btnInfo.key === "status") {
      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      return await handleLiveStatus(env, fetchImpl);
    }

    if (btnInfo.key === "keys") {
      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      return await handleCheckKeysDispatch(env, fetchImpl);
    }

    if (btnInfo.key === "generate_prompt") {
      const [ctrlRes, stateRes] = await Promise.all([
        readRepoJson(env, CONTROL_PATH, fetchImpl),
        readRepoJson(env, STATE_PATH, fetchImpl),
      ]);
      const ctrlData = ctrlRes.ok && ctrlRes.data ? ctrlRes.data : {};
      const stateData = stateRes.ok && stateRes.data ? stateRes.data : {};
      const persistWaitSec = getPersistentControlCooldownSec(ctrlData, "generate_prompt", nowMs);
      if (persistWaitSec > 0) {
        markButtonUsed(effectiveChatId, btnInfo, nowMs);
        return `تم تجاهل طلب (اصنع برومبت الآن) المكرر. انتظر ${persistWaitSec} ثانية قبل إعادة المحاولة.`;
      }
      const nextSeq = (Number(stateData.promptSeq) || 0) + 1;
      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      const w = await writeControlJson(env, { command: "generate_prompt", requestedBy: fromUser, forcePromptRequested: true }, fetchImpl);
      if (!w.ok) return `تعذر تسجيل طلب البرومبت: ${w.error}`;
      const d = await dispatchWorkflow(env, WORKFLOW_FILE, { reason: "telegram_prompt" }, fetchImpl);
      if (!d.ok) return `تم تسجيل الطلب لكن تعذر إطلاق السلسلة: ${d.error}`;
      return `تم طلب توليد وإرسال البرومبت المتسلسل (${nextSeq}.md) فوراً. سيصلك كمرفق فور اكتمال التشغيل.`;
    }

    if (btnInfo.key === "defects") {
      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      return await handleOpenDefects(env, fetchImpl);
    }

    if (btnInfo.key === "tuner_run") {
      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      const d = await dispatchWorkflow(env, AUTO_TUNER_WORKFLOW_FILE, { dry_run: "false" }, fetchImpl);
      if (!d.ok) {
        return formatPatScopeHint(d.status, `تعذر إطلاق المُحسِّن اليومي (auto-tuner.yml): ${d.error}`);
      }
      return "تم إطلاق المُحسِّن الرياضي المعزول (auto-tuner.yml). سيصلك إشعار تليجرام بالنتيجة أو طلب الدمج فور الانتهاء.";
    }

    if (btnInfo.key === "tuner_status") {
      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      return await handleTunerStatus(env, fetchImpl);
    }

    if (btnInfo.key === "brief") {
      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      return await handleReleaseBrief(env, fetchImpl);
    }

    if (btnInfo.key === "release") {
      const ctrlRes = await readRepoJson(env, CONTROL_PATH, fetchImpl);
      const ctrlData = ctrlRes.ok && ctrlRes.data ? ctrlRes.data : {};
      const persistWaitSec = getPersistentControlCooldownSec(ctrlData, "release_now", nowMs);
      if (persistWaitSec > 0) {
        markButtonUsed(effectiveChatId, btnInfo, nowMs);
        return `تم تجاهل طلب (تحديث كبير الآن) المكرر. انتظر ${persistWaitSec} ثانية قبل إعادة المحاولة.`;
      }
      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      const w = await writeControlJson(env, { command: "release_now", requestedBy: fromUser, forcePromptRequested: true }, fetchImpl);
      if (!w.ok) return `تعذر تسجيل أمر التحديث الكبير: ${w.error}`;
      const d = await dispatchWorkflow(env, WORKFLOW_FILE, { reason: "telegram_release_now" }, fetchImpl);
      if (!d.ok) return `تم تسجيل release_now لكن تعذر إطلاق السلسلة: ${d.error}`;
      return "تم تسجيل أمر (تحديث كبير الآن) وإطلاق إغلاق الدفعة وتجهيز ملخص التحديث.";
    }
  } catch (err) {
    const safeErr = redactSecrets(err && err.message ? err.message : String(err), env).slice(0, 260);
    return `حدث خطأ مؤقت أثناء التواصل مع GitHub API:\n${safeErr}`;
  }

  return "استخدم أحد الأزرار في لوحة التحكم بالأسفل فقط.";
}

const AUTO_TUNER_WORKFLOW_FILE = "auto-tuner.yml";
const TUNED_PARAMS_PATH = "tuned_params.json";

async function handleTunerStatus(env, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return "توكن GitHub (GITHUB_PAT) مفقود لقراءة حالة المُحسِّن.";
  }
  const [runsRes, prsRes, tpRes] = await Promise.all([
    fetchImpl(
      `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/actions/workflows/${AUTO_TUNER_WORKFLOW_FILE}/runs?per_page=3`,
      { headers: noCacheHeaders(cfg.token) }
    ),
    fetchImpl(
      `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/pulls?state=open&per_page=10`,
      { headers: noCacheHeaders(cfg.token) }
    ),
    readRepoJson(env, TUNED_PARAMS_PATH, fetchImpl),
  ]);

  const lines = ["حالة المُحسِّن الرياضي اليومي (auto-tuner.yml):"];
  if (tpRes.ok && tpRes.data) {
    lines.push(`• tuned_params.json: enabled=${tpRes.data.enabled === true ? "true" : "false"} | schema=${tpRes.data.schemaVersion || "غير محدد"}`);
  } else {
    lines.push(`• tuned_params.json: ${tpRes.error || "غير متاح"}`);
  }

  if (runsRes.ok) {
    const rData = await runsRes.json();
    const last = Array.isArray(rData.workflow_runs) ? rData.workflow_runs[0] : null;
    if (last) {
      lines.push(`• آخر تشغيل: #${last.run_number || last.id} — status=${last.status} | conclusion=${last.conclusion || "running"}`);
      if (last.created_at) lines.push(`• وقت البدء (UTC): ${last.created_at}`);
    } else {
      lines.push("• آخر تشغيل: لا توجد تشغيلات مسجلة بعد.");
    }
  } else {
    lines.push(`• تعذر قراءة تشغيلات auto-tuner.yml: ${formatPatScopeHint(runsRes.status, `HTTP ${runsRes.status}`)}`);
  }

  if (prsRes.ok) {
    const prs = await prsRes.json();
    const tunerPrs = Array.isArray(prs)
      ? prs.filter((p) => p && ((p.head && String(p.head.ref || "").startsWith("tuner/")) || /tuner|tuned_params/i.test(String(p.title || ""))))
      : [];
    if (tunerPrs.length === 0) {
      lines.push("• طلبات الدمج المفتوحة (PR): لا يوجد.");
    } else {
      for (const p of tunerPrs.slice(0, 3)) {
        lines.push(`• PR مفتوح #${p.number}: ${String(p.title || "").slice(0, 80)}`);
      }
    }
  } else {
    lines.push(`• تعذر قراءة طلبات الدمج: ${formatPatScopeHint(prsRes.status, `HTTP ${prsRes.status}`)}`);
  }

  return lines.join("\n");
}

function formatPatScopeHint(status, fallback) {
  if (status === 403 || status === 404) {
    return `${fallback}\nتأكد من صلاحيات GITHUB_PAT: Contents (Read & Write) وPull requests (Read & Write) وActions (Read & Write).`;
  }
  return fallback;
}

async function clearInlineButtons(env, chatId, messageId, fetchImpl = fetch) {
  const botToken = readEnv(env, "TELEGRAM_BOT_TOKEN");
  if (!botToken || !chatId || !messageId) return;
  await fetchImpl(`https://api.telegram.org/bot${botToken}/editMessageReplyMarkup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }),
  }).catch(() => {});
}

async function sendTelegramWithInline(env, chatId, text, inlineKeyboard, fetchImpl = fetch) {
  const botToken = readEnv(env, "TELEGRAM_BOT_TOKEN");
  if (!botToken || !chatId) return;
  await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: redactSecrets(text, env).slice(0, 3800),
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: inlineKeyboard },
    }),
  }).catch(() => {});
}

async function isMainLoopActive(env, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  const res = await fetchImpl(
    `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=10`,
    { headers: noCacheHeaders(cfg.token) }
  );
  if (!res.ok) {
    return { ok: false, status: res.status, active: false, error: formatPatScopeHint(res.status, `HTTP ${res.status}`) };
  }
  const data = await res.json();
  const runs = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
  const activeRun = runs.find((r) => r && (r.status === "in_progress" || r.status === "queued" || r.status === "waiting"));
  return { ok: true, active: Boolean(activeRun), runId: activeRun ? activeRun.id : null };
}

export async function handleTunerCallback(callbackData, env, fetchImpl = fetch, chatId = "", messageId = null) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return { text: "توكن GitHub (GITHUB_PAT) مفقود. يلزم Contents/Pull requests/Actions (Read & Write).", buttons: null };
  }

  try {
    const raw = String(callbackData || "").trim();

    if (raw === "tuner_run") {
      const d = await dispatchWorkflow(env, AUTO_TUNER_WORKFLOW_FILE, { dry_run: "false" }, fetchImpl);
      if (!d.ok) return { text: formatPatScopeHint(d.status, `تعذر تشغيل المُحسِّن اليومي: ${d.error}`), buttons: null };
      return { text: "تم إطلاق تشغيل المُحسِّن الرياضي المعزول (auto-tuner.yml).", buttons: null };
    }

    const approveMatch = /^tuner_approve:(\d+)$/.exec(raw);
    if (approveMatch) {
      const prNum = approveMatch[1];
      const prRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/pulls/${prNum}`,
        { headers: noCacheHeaders(cfg.token) }
      );
      if (!prRes.ok) {
        return { text: formatPatScopeHint(prRes.status, `تعذر قراءة PR #${prNum} (HTTP ${prRes.status}).`), buttons: null };
      }
      const pr = await prRes.json();
      if (pr.state !== "open") {
        await clearInlineButtons(env, chatId, messageId, fetchImpl);
        return { text: `الطلب PR #${prNum} ليس مفتوحاً (state=${pr.state}).`, buttons: null };
      }
      if (!pr.base || pr.base.ref !== cfg.branch) {
        return { text: `رُفض الدمج: PR #${prNum} لا يستهدف الفرع ${cfg.branch}.`, buttons: null };
      }
      if (Number(pr.changed_files) !== 1) {
        return { text: `رُفض الدمج أمنياً: PR #${prNum} يعدّل ${pr.changed_files} ملفات بدلاً من tuned_params.json فقط.`, buttons: null };
      }
      const filesRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/pulls/${prNum}/files?per_page=10`,
        { headers: noCacheHeaders(cfg.token) }
      );
      if (!filesRes.ok) {
        return { text: formatPatScopeHint(filesRes.status, `تعذر فحص ملفات PR #${prNum} (HTTP ${filesRes.status}).`), buttons: null };
      }
      const files = await filesRes.json();
      if (!Array.isArray(files) || files.length !== 1 || files[0].filename !== TUNED_PARAMS_PATH) {
        return { text: `رُفض الدمج أمنياً: PR #${prNum} لا يقتصر على ${TUNED_PARAMS_PATH} فقط.`, buttons: null };
      }
      const loopCheck = await isMainLoopActive(env, fetchImpl);
      if (!loopCheck.ok) {
        return { text: `تعذر التأكد من حالة chesslab-loop.yml: ${loopCheck.error}`, buttons: null };
      }
      if (loopCheck.active) {
        return { text: `تم تأجيل الدمج: الحلقة chesslab-loop.yml تعمل حالياً (run ${loopCheck.runId}). أعد الضغط بعد انتهائها.`, buttons: null };
      }
      if (pr.head && pr.head.sha) {
        const chkRes = await fetchImpl(
          `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/commits/${pr.head.sha}/check-runs`,
          { headers: noCacheHeaders(cfg.token) }
        );
        if (chkRes.ok) {
          const chkData = await chkRes.json();
          const runs = Array.isArray(chkData.check_runs) ? chkData.check_runs : [];
          const bad = runs.find((c) => c && (c.conclusion === "failure" || c.conclusion === "cancelled" || c.conclusion === "timed_out"));
          if (bad) {
            return { text: `رُفض الدمج: فحص مطلوب (${bad.name}) غير أخضر (${bad.conclusion}).`, buttons: null };
          }
        }
      }
      const mergeRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/pulls/${prNum}/merge`,
        {
          method: "PUT",
          headers: noCacheHeaders(cfg.token, { "Content-Type": "application/json" }),
          body: JSON.stringify({ merge_method: "squash", commit_title: `chore(tuner): approve PR #${prNum} (tuned_params.json)` }),
        }
      );
      if (!mergeRes.ok) {
        return { text: formatPatScopeHint(mergeRes.status, `تعذر دمج PR #${prNum} (HTTP ${mergeRes.status}).`), buttons: null };
      }
      const merged = await mergeRes.json();
      const sha = String(merged.sha || "");
      await clearInlineButtons(env, chatId, messageId, fetchImpl);
      return {
        text: `✅ تم دمج PR #${prNum} (squash) بنجاح.\nCommit SHA: ${sha ? sha.slice(0, 12) : "unknown"}\nالملف الوحيد: ${TUNED_PARAMS_PATH}`,
        buttons: sha ? [[{ text: "↩️ تراجع عن التعديل", callback_data: `tuner_revert:${sha}` }]] : null,
      };
    }

    const rejectMatch = /^tuner_reject:(\d+)$/.exec(raw);
    if (rejectMatch) {
      const prNum = rejectMatch[1];
      const prRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/pulls/${prNum}`,
        { headers: noCacheHeaders(cfg.token) }
      );
      if (!prRes.ok) {
        return { text: formatPatScopeHint(prRes.status, `تعذر قراءة PR #${prNum} (HTTP ${prRes.status}).`), buttons: null };
      }
      const pr = await prRes.json();
      const closeRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/pulls/${prNum}`,
        {
          method: "PATCH",
          headers: noCacheHeaders(cfg.token, { "Content-Type": "application/json" }),
          body: JSON.stringify({ state: "closed" }),
        }
      );
      if (!closeRes.ok) {
        return { text: formatPatScopeHint(closeRes.status, `تعذر إغلاق PR #${prNum} (HTTP ${closeRes.status}).`), buttons: null };
      }
      const headRef = pr && pr.head ? String(pr.head.ref || "") : "";
      if (headRef && headRef !== cfg.branch && headRef.startsWith("tuner/")) {
        await fetchImpl(
          `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/git/refs/heads/${encodeURIComponent(headRef)}`,
          { method: "DELETE", headers: noCacheHeaders(cfg.token) }
        ).catch(() => {});
      }
      await clearInlineButtons(env, chatId, messageId, fetchImpl);
      return { text: `❌ تم رفض وإغلاق PR #${prNum} دون لمس ${TUNED_PARAMS_PATH}.`, buttons: null };
    }

    const revertMatch = /^tuner_revert:([0-9a-f]{7,40})$/i.exec(raw);
    if (revertMatch) {
      const sha = revertMatch[1];
      const loopCheck = await isMainLoopActive(env, fetchImpl);
      if (!loopCheck.ok || loopCheck.active) {
        return { text: "تم تأجيل التراجع: تأكد أن الحلقة chesslab-loop.yml ليست قيد التشغيل حالياً.", buttons: null };
      }
      const cRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/commits/${sha}`,
        { headers: noCacheHeaders(cfg.token) }
      );
      if (!cRes.ok) {
        return { text: formatPatScopeHint(cRes.status, `تعذر قراءة commit ${sha.slice(0, 12)} (HTTP ${cRes.status}).`), buttons: null };
      }
      const commit = await cRes.json();
      const cFiles = Array.isArray(commit.files) ? commit.files : [];
      if (cFiles.length !== 1 || cFiles[0].filename !== TUNED_PARAMS_PATH) {
        return { text: `رُفض التراجع أمنياً: الالتزام ${sha.slice(0, 12)} لم يقتصر على ${TUNED_PARAMS_PATH}.`, buttons: null };
      }
      const parentSha = commit.parents && commit.parents[0] ? commit.parents[0].sha : "";
      if (!parentSha) {
        return { text: "تعذر تحديد الالتزام الأب للتراجع.", buttons: null };
      }
      const [prevRes, curRes] = await Promise.all([
        fetchImpl(`https://api.github.com/repos/${cfg.owner}/${cfg.repo}/contents/${TUNED_PARAMS_PATH}?ref=${parentSha}`, { headers: noCacheHeaders(cfg.token) }),
        fetchImpl(`https://api.github.com/repos/${cfg.owner}/${cfg.repo}/contents/${TUNED_PARAMS_PATH}?ref=${cfg.branch}`, { headers: noCacheHeaders(cfg.token) }),
      ]);
      if (!prevRes.ok || !curRes.ok) {
        return { text: "تعذر قراءة نسخة tuned_params.json السابقة أو الحالية.", buttons: null };
      }
      const prevFile = await prevRes.json();
      const curFile = await curRes.json();
      const putRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/contents/${TUNED_PARAMS_PATH}`,
        {
          method: "PUT",
          headers: noCacheHeaders(cfg.token, { "Content-Type": "application/json" }),
          body: JSON.stringify({
            message: `revert(tuner): restore ${TUNED_PARAMS_PATH} before ${sha.slice(0, 12)}`,
            content: String(prevFile.content || "").replace(/\s+/g, ""),
            sha: curFile.sha,
            branch: cfg.branch,
          }),
        }
      );
      if (!putRes.ok) {
        return { text: formatPatScopeHint(putRes.status, `تعذر التراجع عن ${sha.slice(0, 12)} (HTTP ${putRes.status}).`), buttons: null };
      }
      await clearInlineButtons(env, chatId, messageId, fetchImpl);
      return { text: `↩️ تم التراجع عن التعديل (${sha.slice(0, 12)}) واستعادة ${TUNED_PARAMS_PATH} السابق بنجاح.`, buttons: null };
    }

    return { text: "أمر callback غير مدعوم.", buttons: null };
  } catch (err) {
    const safeErr = redactSecrets(err && err.message ? err.message : String(err), env).slice(0, 260);
    return { text: `حدث خطأ أثناء معالجة زر المُحسِّن:\n${safeErr}`, buttons: null };
  }
}

export async function handleReleaseCallback(callbackData, env, fetchImpl = fetch, chatId = "", messageId = null) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return { text: "توكن GitHub (GITHUB_PAT) مفقود. يلزم Contents/Pull requests/Actions (Read & Write).", buttons: null };
  }
  try {
    const raw = String(callbackData || "").trim();
    const approveMatch = /^release_approve:(\d+)$/.exec(raw);
    if (approveMatch) {
      const prNum = approveMatch[1];
      const prRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/pulls/${prNum}`,
        { headers: noCacheHeaders(cfg.token) }
      );
      if (!prRes.ok) {
        return { text: formatPatScopeHint(prRes.status, `تعذر قراءة PR #${prNum} (HTTP ${prRes.status}).`), buttons: null };
      }
      const pr = await prRes.json();
      if (pr.state !== "open") {
        await clearInlineButtons(env, chatId, messageId, fetchImpl);
        return { text: `الطلب PR #${prNum} ليس مفتوحاً (state=${pr.state}).`, buttons: null };
      }
      if (!pr.base || pr.base.ref !== cfg.branch) {
        return { text: `رُفض الدمج: PR #${prNum} لا يستهدف الفرع ${cfg.branch}.`, buttons: null };
      }
      const loopCheck = await isMainLoopActive(env, fetchImpl);
      if (!loopCheck.ok) {
        return { text: `تعذر التأكد من حالة chesslab-loop.yml: ${loopCheck.error}`, buttons: null };
      }
      if (loopCheck.active) {
        return { text: `تم تأجيل الدمج: الحلقة chesslab-loop.yml تعمل حالياً (run ${loopCheck.runId}). أعد الضغط بعد انتهائها.`, buttons: null };
      }
      if (pr.head && pr.head.sha) {
        const chkRes = await fetchImpl(
          `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/commits/${pr.head.sha}/check-runs`,
          { headers: noCacheHeaders(cfg.token) }
        );
        if (!chkRes.ok) {
          return { text: formatPatScopeHint(chkRes.status, `تعذر التحقق من فحوص PR Guard (HTTP ${chkRes.status}).`), buttons: null };
        }
        const chkData = await chkRes.json();
        const runs = Array.isArray(chkData.check_runs) ? chkData.check_runs : [];
        const guardRun = runs.find((c) => c && /pr\s*guard/i.test(String(c.name || "")));
        if (!guardRun || guardRun.status !== "completed" || guardRun.conclusion !== "success") {
          return {
            text: `رُفض الدمج: فحص PR Guard غير مكتمل بنجاح (${guardRun ? `${guardRun.status}/${guardRun.conclusion}` : "غير موجود"}).`,
            buttons: null,
          };
        }
        const bad = runs.find((c) => c && (c.conclusion === "failure" || c.conclusion === "cancelled" || c.conclusion === "timed_out"));
        if (bad) {
          return { text: `رُفض الدمج: فحص مطلوب (${bad.name}) غير أخضر (${bad.conclusion}).`, buttons: null };
        }
      }
      const mergeRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/pulls/${prNum}/merge`,
        {
          method: "PUT",
          headers: noCacheHeaders(cfg.token, { "Content-Type": "application/json" }),
          body: JSON.stringify({ merge_method: "squash", commit_title: `chore(release): approve PR #${prNum}` }),
        }
      );
      if (!mergeRes.ok) {
        return { text: formatPatScopeHint(mergeRes.status, `تعذر دمج PR #${prNum} (HTTP ${mergeRes.status}).`), buttons: null };
      }
      const merged = await mergeRes.json();
      const sha = String(merged.sha || "");
      await clearInlineButtons(env, chatId, messageId, fetchImpl);
      return {
        text: `✅ تم دمج تحديث الإصدار PR #${prNum} (squash) بعد نجاح PR Guard.\nCommit SHA: ${sha ? sha.slice(0, 12) : "unknown"}`,
        buttons: null,
      };
    }

    const rejectMatch = /^release_reject:(\d+)$/.exec(raw);
    if (rejectMatch) {
      const prNum = rejectMatch[1];
      const closeRes = await fetchImpl(
        `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/pulls/${prNum}`,
        {
          method: "PATCH",
          headers: noCacheHeaders(cfg.token, { "Content-Type": "application/json" }),
          body: JSON.stringify({ state: "closed" }),
        }
      );
      if (!closeRes.ok) {
        return { text: formatPatScopeHint(closeRes.status, `تعذر إغلاق PR #${prNum} (HTTP ${closeRes.status}).`), buttons: null };
      }
      await clearInlineButtons(env, chatId, messageId, fetchImpl);
      return { text: `❌ تم رفض وإغلاق تحديث الإصدار PR #${prNum}.`, buttons: null };
    }

    return { text: "أمر callback غير مدعوم.", buttons: null };
  } catch (err) {
    const safeErr = redactSecrets(err && err.message ? err.message : String(err), env).slice(0, 260);
    return { text: `حدث خطأ أثناء معالجة زر التحديث:\n${safeErr}`, buttons: null };
  }
}

export async function handleWebhookRequest(request, env, fetchImpl = fetch) {
  if (request.method === "GET") {
    return new Response("ChessLab Worker OK", { status: 200 });
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const expectedSecret = getWebhookSecret(env);
  if (expectedSecret) {
    const got = String(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "").trim();
    if (!got || !timingSafeEqualString(got, expectedSecret)) {
      console.error(
        `ChessLab Worker: WEBHOOK_SECRET mismatch (HTTP 401) — header ${got ? "did not match" : "is missing"}.`
      );
      return new Response("Unauthorized", { status: 401 });
    }
  }

  const allowedChatId = readEnv(env, "TELEGRAM_CHAT_ID");
  let targetChatId = allowedChatId;

  try {
    const update = await request.json();
    const msg = update && (update.message || update.edited_message);
    const cb = update && update.callback_query;
    const incomingChatId =
      msg && msg.chat
        ? String(msg.chat.id || "").trim()
        : cb && cb.message && cb.message.chat
          ? String(cb.message.chat.id || "").trim()
          : "";
    const text =
      msg && typeof msg.text === "string"
        ? msg.text
        : cb && typeof cb.data === "string"
          ? cb.data
          : "";
    const fromUser =
      (msg && msg.from && msg.from.username) ||
      (cb && cb.from && cb.from.username) ||
      "telegram";

    if (!incomingChatId || (allowedChatId && incomingChatId !== allowedChatId)) {
      console.error(`ChessLab Worker: Ignored update (missing or unauthorized chat_id: ${incomingChatId || "none"}).`);
      return new Response("OK", { status: 200 });
    }

    targetChatId = incomingChatId;

    if (cb && cb.id) {
      const botToken = readEnv(env, "TELEGRAM_BOT_TOKEN");
      if (botToken) {
        await fetchImpl(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callback_query_id: cb.id }),
        }).catch(() => {});
      }
    }

    if (isDuplicateUpdateId(update && update.update_id)) {
      return new Response("OK", { status: 200 });
    }

    if (cb && typeof cb.data === "string" && cb.data.startsWith("tuner_")) {
      const msgId = cb.message && cb.message.message_id ? cb.message.message_id : null;
      const res = await handleTunerCallback(cb.data, env, fetchImpl, targetChatId, msgId);
      if (res.buttons) {
        await sendTelegramWithInline(env, targetChatId, res.text, res.buttons, fetchImpl);
      } else {
        await sendTelegramMessage(env, targetChatId, res.text, fetchImpl);
      }
      return new Response("OK", { status: 200 });
    }

    if (cb && typeof cb.data === "string" && cb.data.startsWith("release_")) {
      const msgId = cb.message && cb.message.message_id ? cb.message.message_id : null;
      const res = await handleReleaseCallback(cb.data, env, fetchImpl, targetChatId, msgId);
      if (res.buttons) {
        await sendTelegramWithInline(env, targetChatId, res.text, res.buttons, fetchImpl);
      } else {
        await sendTelegramMessage(env, targetChatId, res.text, fetchImpl);
      }
      return new Response("OK", { status: 200 });
    }

    const replyText = await routeCommand(text, env, fromUser, fetchImpl, targetChatId);
    await sendTelegramMessage(env, targetChatId, replyText, fetchImpl);
    return new Response("OK", { status: 200 });
  } catch (err) {
    const safeErr = redactSecrets(err && err.message ? err.message : String(err), env).slice(0, 350);
    console.error(`ChessLab Worker: Internal error: ${safeErr}`);
    try {
      const notifyChatId = allowedChatId || targetChatId;
      if (notifyChatId) {
        await sendTelegramMessage(
          env,
          notifyChatId,
          `خطأ تقني داخل Worker:\n${safeErr}`,
          fetchImpl
        );
      }
    } catch (notifyErr) {
      console.error(`ChessLab Worker: Failed to notify Telegram: ${redactSecrets(String(notifyErr), env).slice(0, 200)}`);
    }
    return new Response("OK", { status: 200 });
  }
}

export default {
  async fetch(request, env) {
    return handleWebhookRequest(request, env, fetch);
  },
};
