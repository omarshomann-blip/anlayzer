/**
 * ChessLab v6.0 (rev 600) — Silent 6-Button Cloudflare Worker Control Plane + Read-Only Live Advisor.
 *
 * Production secret / env names (every value trimmed with String(value || "").trim()):
 * - GITHUB_PAT (fallback: GH_PAT, then GITHUB_TOKEN)
 * - GITHUB_REPO (fallback: GH_REPO; supports both "owner/repo" and "repo")
 * - GITHUB_OWNER (optional when GITHUB_REPO is "owner/repo")
 * - GITHUB_BRANCH (default: "main")
 * - TELEGRAM_BOT_TOKEN
 * - TELEGRAM_CHAT_ID
 * - WEBHOOK_SECRET (fallback: TELEGRAM_WEBHOOK_SECRET)
 * - GEMINI_API_KEYS / GEMINI_API_KEY / GEMINI_API_KEY_1..12
 * - GROQ_API_KEY
 * - OPENROUTER_API_KEYS / OPENROUTER_API_KEY
 *
 * Guarantees:
 * - Exact 6 persistent Reply Keyboard buttons remain 100% deterministic.
 * - Free-text messages from TELEGRAM_CHAT_ID invoke the read-only live advisor (Gemini -> Groq -> OpenRouter).
 * - Strict no-cache reads (`Cache-Control: no-cache`, `Pragma: no-cache`,
 *   `cf: { cacheTtl: 0, cacheEverything: false }`, unique timestamp query param)
 *   — NEVER uses `cache:` inside fetch options (unsupported in Cloudflare Workers).
 * - Unified AI routing: Gemini (x-goog-api-key header, v1beta -> v1 fallback, per-key cached discovery,
 *   iterates ranked models on HTTP 404) -> Groq (cached /openai/v1/models discovery, fallback on 404)
 *   -> OpenRouter (multi-key, enforces :free/zero-cost models when measured balance <= 0).
 * - Zero secret leakage (including AIza... and AQ.... keys).
 */

const WORKFLOW_FILE = "chesslab-loop.yml";
const STATE_PATH = "lab/state/state.json";
const CONTROL_PATH = "lab/state/control.json";
const DEFECTS_PATH = "lab/state/defects.json";
const CONFIG_PATH = "lab/config.json";
const DEFAULT_WATCH_PATHS = [
  "scripts/analyze_pgn.py",
  "scripts/review_config.json",
  "src/review/reviewPipeline.ts",
  "src/review/classifier.ts",
  "src/review/math.ts",
  "src/review/tactics.ts",
  "src/review/normalizer.ts",
  "src/review/auditor.ts",
];
const NOT_MEASURED = "لم يُقَس بعد";
const LOCAL_TRACKING_LABEL = "(تتبع محلي — لا يعرض API رصيداً مباشراً)";

export const REPLY_KEYBOARD = {
  keyboard: [
    ["تشغيل / استئناف", "إيقاف مؤقت"],
    ["الحالة الحية", "فحص المفاتيح"],
    ["اصنع برومبت الآن", "الأخطاء الحالية"],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

const EXCLUDED_GEMINI_PARTS = ["image", "tts", "embedding", "whisper", "imagen", "veo", "aqa", "robotics", "computer-use"];
const EXCLUDED_GROQ_PARTS = ["whisper", "tts", "guard", "playai", "prompt-guard", "distil-whisper", "orpheus"];
const GEMINI_FALLBACK_MODELS = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-flash-latest", "gemini-1.5-flash"];
const GROQ_FALLBACK_MODELS = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"];
const OPENROUTER_FREE_FALLBACK_MODELS = [
  "meta-llama/llama-3.3-70b-instruct:free",
  "qwen/qwen3-8b:free",
  "google/gemma-3-27b-it:free",
];

// Cooldowns & TTL caches (ms)
const READ_COOLDOWN_MS = 15_000;
const CONTROL_COOLDOWN_MS = 30_000;
const ADVISOR_COOLDOWN_MS = 20_000;
const KEY_COOLDOWN_MS = 15 * 60_000;
const MODEL_CACHE_TTL_MS = 30 * 60_000;
const CREDITS_CACHE_TTL_MS = 15 * 60_000;
const DEDUP_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 250;

const _seenUpdateIds = new Map();
const _buttonCooldowns = new Map();
const _advisorCooldowns = new Map();
const _keyCooldowns = new Map();
const _modelCache = new Map();
const _creditsCache = new Map();

const ADVISOR_ALLOWLISTED_FILES = [
  "scripts/analyze_pgn.py",
  "scripts/review_config.json",
  "scripts/golden_test.py",
  "scripts/benchmark_runner.py",
  "src/review/classifier.ts",
  "src/review/math.ts",
  "lab/core/oracle_verifier.py",
  "lab/core/prompt_builder.py",
  "lab/core/ai_reviewer.py",
  "lab/core/storage.py",
  "lab/core/game_factory.py",
  "lab/main.py",
  "cloudflare/worker.js",
];

function _pruneMap(map, ttlMs, nowMs) {
  if (map.size <= MAX_CACHE_ENTRIES) return;
  for (const [k, v] of map.entries()) {
    const ts = typeof v === "number" ? v : (v && typeof v.ts === "number" ? v.ts : 0);
    if (nowMs - ts >= ttlMs || map.size > MAX_CACHE_ENTRIES) {
      map.delete(k);
    }
  }
}

function _cacheGet(map, key, nowMs = Date.now()) {
  const entry = map.get(key);
  if (entry && entry.expiresAt > nowMs) return entry.value;
  if (entry) map.delete(key);
  return undefined;
}

function _cacheSet(map, key, value, ttlMs, nowMs = Date.now()) {
  map.set(key, { value, ts: nowMs, expiresAt: nowMs + ttlMs });
  _pruneMap(map, ttlMs, nowMs);
}

function _keyCacheId(key) {
  const s = String(key || "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${s.length}_${(h >>> 0).toString(16)}`;
}

function normalizeButtonKey(text) {
  const cmd = String(text || "").trim();
  if (cmd === "تشغيل / استئناف" || cmd === "/run" || cmd === "/resume") return { key: "run", kind: "control" };
  if (cmd === "إيقاف مؤقت" || cmd === "/pause") return { key: "pause", kind: "control" };
  if (cmd === "اصنع برومبت الآن" || cmd === "/prompt") return { key: "generate_prompt", kind: "control" };
  if (cmd === "الحالة الحية" || cmd === "/status" || cmd === "/start") return { key: "status", kind: "read" };
  if (cmd === "فحص المفاتيح" || cmd === "/keys") return { key: "keys", kind: "read" };
  if (cmd === "الأخطاء الحالية" || cmd === "/defects") return { key: "defects", kind: "read" };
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
  _advisorCooldowns.clear();
  _keyCooldowns.clear();
  _modelCache.clear();
  _creditsCache.clear();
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
    "GEMINI_API_KEYS",
    "GEMINI_API_KEY",
    "GROQ_API_KEY",
    "OPENROUTER_API_KEYS",
    "OPENROUTER_API_KEY",
  ];
  for (let i = 1; i <= 12; i++) secretFields.push(`GEMINI_API_KEY_${i}`);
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

function parseMultiKeys(env, names, numberedPrefix = "", maxNum = 0) {
  const items = [];
  for (const name of names) {
    const val = readEnv(env, name);
    if (!val) continue;
    if (val.startsWith("[")) {
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed)) {
          items.push(...parsed.map((x) => String(x || "").trim()));
          continue;
        }
      } catch {
        // Fall through to delimiter split
      }
    }
    items.push(...val.split(/[\r\n,;]+/));
  }
  if (numberedPrefix && maxNum > 0) {
    for (let i = 1; i <= maxNum; i++) {
      const k = readEnv(env, `${numberedPrefix}${i}`);
      if (k) items.push(k);
    }
  }
  const seen = new Set();
  const unique = [];
  for (const raw of items) {
    const clean = String(raw || "").trim().replace(/^["']|["']$/g, "");
    if (clean.length >= 12 && !seen.has(clean)) {
      seen.add(clean);
      unique.push(clean);
    }
  }
  return unique;
}

export function loadGeminiKeys(env) {
  return parseMultiKeys(env, ["GEMINI_API_KEYS", "GEMINI_API_KEY"], "GEMINI_API_KEY_", 12);
}

export function loadOpenRouterKeys(env) {
  return parseMultiKeys(env, ["OPENROUTER_API_KEYS", "OPENROUTER_API_KEY"]);
}

export function formatStatusLabelAr(status, reason = "", inCooldown = false) {
  if (inCooldown) return "تخطٍ بسبب التهدئة";
  const low = String(reason || "").toLowerCase();
  if (low.includes("timeout") || low.includes("timed out") || low.includes("aborted")) return "مهلة منتهية";
  if (status === 401) return "401 مفتاح غير صالح";
  if (status === 403) return "403 صلاحية مرفوضة";
  if (status === 404) return "404 نموذج أو مسار غير متاح";
  if (status === 429) return "429 تجاوز الحصة";
  if (status === 0 || status === null || status === undefined) return "خطأ شبكة";
  return `HTTP ${status}`;
}

function extractApiErrorSnippet(rawBody, env) {
  const txt = String(rawBody || "").trim();
  if (!txt) return "";
  try {
    const parsed = JSON.parse(txt);
    if (parsed && typeof parsed === "object") {
      if (parsed.error && typeof parsed.error === "object") {
        const msg = String(parsed.error.message || parsed.error.status || parsed.error.code || "");
        if (msg) return redactSecrets(msg, env).slice(0, 140);
      } else if (typeof parsed.error === "string") {
        return redactSecrets(parsed.error, env).slice(0, 140);
      }
      if (parsed.message) return redactSecrets(String(parsed.message), env).slice(0, 140);
    }
  } catch {
    // Plain text fallback
  }
  return redactSecrets(txt.replace(/\s+/g, " "), env).slice(0, 140);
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
    "User-Agent": "ChessLab-Worker/6.0",
    ...extra,
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function readRepoJson(env, path, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return { ok: false, status: 0, error: "GITHUB_PAT (أو GH_PAT) غير مضبوط في متغيرات Worker.", data: null, sha: null };
  }
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(cfg.branch)}&t=${Date.now()}`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: noCacheHeaders(cfg.token),
    cf: { cacheTtl: 0, cacheEverything: false },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { ok: false, status: res.status, error: redactSecrets(`HTTP ${res.status}: ${body.slice(0, 120)}`, env), data: null, sha: null };
  }
  const meta = await res.json();
  const text = decodeBase64Utf8(meta.content || "");
  return { ok: true, status: res.status, data: JSON.parse(text), sha: meta.sha || null, error: null };
}

async function readRepoRawText(env, path, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) return { ok: false, text: "" };
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(cfg.branch)}&t=${Date.now()}`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: noCacheHeaders(cfg.token, { Accept: "application/vnd.github.raw+json" }),
    cf: { cacheTtl: 0, cacheEverything: false },
  });
  if (!res.ok) return { ok: false, text: "" };
  const text = await res.text().catch(() => "");
  return { ok: true, text };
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
    .filter((p) => p && !p.startsWith("lab/state/"))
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
    schemaVersion: "6.0",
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
      message: `chore(control): ${payload.command} (rev 600) [skip ci]`,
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

async function dispatchWorkflow(env, reason, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return { ok: false, error: "GITHUB_PAT (أو GH_PAT) غير مضبوط." };
  }
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/${encodeURIComponent(WORKFLOW_FILE)}/dispatches`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: noCacheHeaders(cfg.token, { "Content-Type": "application/json" }),
    body: JSON.stringify({ ref: cfg.branch, inputs: { reason: String(reason || "telegram") } }),
  });
  if (res.status === 204 || res.ok) return { ok: true, status: res.status };
  const txt = await res.text().catch(() => "");
  return { ok: false, status: res.status, error: redactSecrets(`HTTP ${res.status}: ${txt.slice(0, 140)}`, env) };
}

function fmtVal(val) {
  return val === null || val === undefined || val === "" ? NOT_MEASURED : String(val);
}

async function discoverGeminiModels(key, apiVer, env, fetchImpl = fetch) {
  const nowMs = Date.now();
  const cKey = `gemini:${apiVer}:${_keyCacheId(key)}`;
  const cached = _cacheGet(_modelCache, cKey, nowMs);
  if (cached) return { ok: true, status: 200, models: cached, error: "" };

  const res = await fetchImpl(
    `https://generativelanguage.googleapis.com/${apiVer}/models`,
    {
      method: "GET",
      headers: {
        "x-goog-api-key": key,
        "Cache-Control": "no-cache",
        "User-Agent": "ChessLab-Worker/6.0",
      },
    }
  );
  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      models: GEMINI_FALLBACK_MODELS.slice(),
      error: extractApiErrorSnippet(raw, env),
    };
  }
  const data = await res.json().catch(() => ({}));
  const usable = (Array.isArray(data.models) ? data.models : [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => String(m.name || "").replace("models/", ""))
    .filter((n) => n.toLowerCase().startsWith("gemini-") && !EXCLUDED_GEMINI_PARTS.some((b) => n.toLowerCase().includes(b)));

  const ranked = [];
  for (const pref of GEMINI_FALLBACK_MODELS) {
    if (usable.includes(pref) && !ranked.includes(pref)) ranked.push(pref);
  }
  for (const m of usable.filter((x) => x.toLowerCase().includes("flash")).sort()) {
    if (!ranked.includes(m)) ranked.push(m);
  }
  for (const m of usable.sort()) {
    if (!ranked.includes(m)) ranked.push(m);
  }
  const result = ranked.length > 0 ? ranked.slice(0, 8) : GEMINI_FALLBACK_MODELS.slice();
  _cacheSet(_modelCache, cKey, result, MODEL_CACHE_TTL_MS, nowMs);
  return { ok: true, status: 200, models: result, error: "" };
}

async function callGeminiWithKey(key, promptText, maxTokens, env, fetchImpl = fetch) {
  const nowMs = Date.now();
  const cdKey = `gemini:${_keyCacheId(key)}`;
  if ((_keyCooldowns.get(cdKey) || 0) > nowMs) {
    return { ok: false, status: 429, inCooldown: true, labelAr: formatStatusLabelAr(429, "", true), model: "", apiVer: "", error: "", text: "" };
  }

  let lastStatus = 0;
  let lastError = "";
  let lastModel = "";
  let lastVer = "";

  for (const apiVer of ["v1beta", "v1"]) {
    lastVer = apiVer;
    const disc = await discoverGeminiModels(key, apiVer, env, fetchImpl);
    if (!disc.ok && (disc.status === 401 || disc.status === 403)) {
      return { ok: false, status: disc.status, inCooldown: false, labelAr: formatStatusLabelAr(disc.status, disc.error), model: "", apiVer, error: disc.error, text: "" };
    }
    if (!disc.ok && disc.status === 429) {
      _keyCooldowns.set(cdKey, nowMs + KEY_COOLDOWN_MS);
      return { ok: false, status: 429, inCooldown: false, labelAr: formatStatusLabelAr(429, disc.error), model: "", apiVer, error: disc.error, text: "" };
    }

    let hitFatal = false;
    for (const model of disc.models) {
      lastModel = model;
      const res = await fetchImpl(
        `https://generativelanguage.googleapis.com/${apiVer}/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": key,
            "User-Agent": "ChessLab-Worker/6.0",
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: promptText }] }],
            generationConfig: { maxOutputTokens: maxTokens, temperature: 0.1 },
          }),
        }
      );
      lastStatus = res.status;
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        const candidates = Array.isArray(data.candidates) ? data.candidates : [];
        const parts = (candidates[0] && candidates[0].content && Array.isArray(candidates[0].content.parts)) ? candidates[0].content.parts : [];
        const text = parts.map((p) => String((p && p.text) || "")).join("").trim();
        return { ok: true, status: 200, inCooldown: false, labelAr: "200", model, apiVer, error: "", text };
      }
      const rawErr = await res.text().catch(() => "");
      lastError = extractApiErrorSnippet(rawErr, env) || disc.error;
      if (res.status === 404) continue;
      if (res.status === 429) {
        _keyCooldowns.set(cdKey, nowMs + KEY_COOLDOWN_MS);
        hitFatal = true;
        break;
      }
      hitFatal = true;
      break;
    }
    if (hitFatal) break;
  }

  return {
    ok: false,
    status: lastStatus,
    inCooldown: false,
    labelAr: formatStatusLabelAr(lastStatus, lastError),
    model: lastModel,
    apiVer: lastVer,
    error: lastError,
    text: "",
  };
}

async function pingGeminiKey(key, idx, env, fetchImpl = fetch) {
  try {
    const res = await callGeminiWithKey(key, "ok", 4, env, fetchImpl);
    const keyTag = key.startsWith("AQ.") ? "AQ" : (key.startsWith("AIza") ? "AIza" : "key");
    if (res.ok) return `k${idx} (${keyTag}): ✅ 200 (${res.model}, ${res.apiVer})`;
    const detail = res.error ? ` — ${res.error.slice(0, 90)}` : "";
    const modelPart = res.model ? ` (${res.model}, ${res.apiVer})` : "";
    return `k${idx} (${keyTag}): ❌ ${res.labelAr}${modelPart}${detail}`;
  } catch (err) {
    const msg = redactSecrets(err && err.message ? err.message : String(err), env);
    return `k${idx}: ❌ ${formatStatusLabelAr(0, msg)} — ${msg.slice(0, 80)}`;
  }
}

async function discoverGroqModels(groqKey, fetchImpl = fetch) {
  const nowMs = Date.now();
  const cKey = `groq:${_keyCacheId(groqKey)}`;
  const cached = _cacheGet(_modelCache, cKey, nowMs);
  if (cached) return cached;

  try {
    const res = await fetchImpl("https://api.groq.com/openai/v1/models", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${groqKey}`,
        "User-Agent": "Mozilla/5.0 ChessLab/6.0",
      },
    });
    if (!res.ok) return GROQ_FALLBACK_MODELS.slice();
    const data = await res.json().catch(() => ({}));
    const usable = (Array.isArray(data.data) ? data.data : [])
      .filter((m) => m && m.active !== false && m.id)
      .map((m) => String(m.id).trim())
      .filter((id) => !EXCLUDED_GROQ_PARTS.some((b) => id.toLowerCase().includes(b)));

    const ranked = [];
    for (const pref of GROQ_FALLBACK_MODELS) {
      if (usable.includes(pref) && !ranked.includes(pref)) ranked.push(pref);
    }
    for (const id of usable) {
      if (!ranked.includes(id)) ranked.push(id);
    }
    const result = ranked.length > 0 ? ranked.slice(0, 6) : GROQ_FALLBACK_MODELS.slice();
    _cacheSet(_modelCache, cKey, result, MODEL_CACHE_TTL_MS, nowMs);
    return result;
  } catch {
    return GROQ_FALLBACK_MODELS.slice();
  }
}

async function callGroq(groqKey, promptText, maxTokens, env, fetchImpl = fetch) {
  const nowMs = Date.now();
  const cdKey = `groq:${_keyCacheId(groqKey)}`;
  if ((_keyCooldowns.get(cdKey) || 0) > nowMs) {
    return { ok: false, status: 429, inCooldown: true, labelAr: formatStatusLabelAr(429, "", true), model: "", error: "", remReq: null, remTok: null, text: "" };
  }
  const models = await discoverGroqModels(groqKey, fetchImpl);
  let lastStatus = 0;
  let lastError = "";
  let lastModel = models[0] || GROQ_FALLBACK_MODELS[0];
  let remReq = null;
  let remTok = null;

  for (const model of models) {
    lastModel = model;
    const res = await fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${groqKey}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 ChessLab/6.0",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: promptText }],
        temperature: 0.1,
        max_tokens: maxTokens,
      }),
    });
    lastStatus = res.status;
    remReq = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-ratelimit-remaining-requests") : null;
    remTok = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-ratelimit-remaining-tokens") : null;
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const text = String((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "").trim();
      return { ok: true, status: 200, inCooldown: false, labelAr: "200", model, error: "", remReq, remTok, text };
    }
    const raw = await res.text().catch(() => "");
    lastError = extractApiErrorSnippet(raw, env);
    if (res.status === 404) continue;
    if (res.status === 429) {
      _keyCooldowns.set(cdKey, nowMs + KEY_COOLDOWN_MS);
    }
    break;
  }

  return {
    ok: false,
    status: lastStatus,
    inCooldown: false,
    labelAr: formatStatusLabelAr(lastStatus, lastError),
    model: lastModel,
    error: lastError,
    remReq,
    remTok,
    text: "",
  };
}

function isOpenRouterFreeModel(row) {
  const id = String((row && row.id) || "");
  if (id.endsWith(":free")) return true;
  const pricing = row && row.pricing;
  if (pricing && typeof pricing === "object") {
    const pIn = Number(pricing.prompt);
    const pOut = Number(pricing.completion);
    if (Number.isFinite(pIn) && Number.isFinite(pOut) && pIn === 0 && pOut === 0) return true;
  }
  return false;
}

async function measureOpenRouterCredits(orKey, fetchImpl = fetch) {
  const nowMs = Date.now();
  const cKey = `or_credits:${_keyCacheId(orKey)}`;
  const cached = _cacheGet(_creditsCache, cKey, nowMs);
  if (cached !== undefined) return cached;

  try {
    const res = await fetchImpl("https://openrouter.ai/api/v1/credits", {
      method: "GET",
      headers: { Authorization: `Bearer ${orKey}`, "User-Agent": "ChessLab-Worker/6.0" },
    });
    if (!res.ok) return { ok: false, status: res.status, remaining: null };
    const json = await res.json().catch(() => ({}));
    const d = json.data || {};
    const total = typeof d.total_credits === "number" ? d.total_credits : null;
    const used = typeof d.total_usage === "number" ? d.total_usage : null;
    const remaining = total !== null && used !== null ? Number((total - used).toFixed(4)) : null;
    const out = { ok: true, status: 200, remaining };
    _cacheSet(_creditsCache, cKey, out, CREDITS_CACHE_TTL_MS, nowMs);
    return out;
  } catch {
    return { ok: false, status: 0, remaining: null };
  }
}

async function discoverOpenRouterModels(orKey, freeOnly, fetchImpl = fetch) {
  const nowMs = Date.now();
  const cKey = `or_models:${freeOnly ? "free" : "any"}`;
  const cached = _cacheGet(_modelCache, cKey, nowMs);
  if (cached) return cached;

  try {
    const res = await fetchImpl("https://openrouter.ai/api/v1/models", {
      method: "GET",
      headers: { Authorization: `Bearer ${orKey}`, "User-Agent": "ChessLab-Worker/6.0" },
    });
    if (!res.ok) return OPENROUTER_FREE_FALLBACK_MODELS.slice();
    const data = await res.json().catch(() => ({}));
    const usable = (Array.isArray(data.data) ? data.data : [])
      .filter((row) => row && row.id && (!freeOnly || isOpenRouterFreeModel(row)))
      .map((row) => String(row.id).trim());
    const ranked = [];
    for (const pref of OPENROUTER_FREE_FALLBACK_MODELS) {
      if (usable.includes(pref) && !ranked.includes(pref)) ranked.push(pref);
    }
    for (const id of usable) {
      if (!ranked.includes(id)) ranked.push(id);
    }
    const result = ranked.length > 0 ? ranked.slice(0, 6) : OPENROUTER_FREE_FALLBACK_MODELS.slice();
    _cacheSet(_modelCache, cKey, result, MODEL_CACHE_TTL_MS, nowMs);
    return result;
  } catch {
    return OPENROUTER_FREE_FALLBACK_MODELS.slice();
  }
}

async function callOpenRouterWithKey(orKey, promptText, maxTokens, env, fetchImpl = fetch) {
  const nowMs = Date.now();
  const cdKey = `or:${_keyCacheId(orKey)}`;
  if ((_keyCooldowns.get(cdKey) || 0) > nowMs) {
    return { ok: false, status: 429, inCooldown: true, labelAr: formatStatusLabelAr(429, "", true), model: "", error: "", remaining: null, freeOnly: false, text: "" };
  }
  const cred = await measureOpenRouterCredits(orKey, fetchImpl);
  const freeOnly = Boolean(cred.remaining !== null && cred.remaining <= 0);
  const models = await discoverOpenRouterModels(orKey, freeOnly, fetchImpl);

  let lastStatus = 0;
  let lastError = "";
  let lastModel = models[0] || "";
  for (const model of models) {
    lastModel = model;
    const res = await fetchImpl("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${orKey}`,
        "Content-Type": "application/json",
        "User-Agent": "ChessLab-Worker/6.0",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: promptText }],
        temperature: 0.1,
        max_tokens: maxTokens,
      }),
    });
    lastStatus = res.status;
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const text = String((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "").trim();
      return { ok: true, status: 200, inCooldown: false, labelAr: "200", model, error: "", remaining: cred.remaining, freeOnly, text };
    }
    const raw = await res.text().catch(() => "");
    lastError = extractApiErrorSnippet(raw, env);
    if (res.status === 404) continue;
    if (res.status === 429) {
      _keyCooldowns.set(cdKey, nowMs + KEY_COOLDOWN_MS);
    }
    break;
  }

  return {
    ok: false,
    status: lastStatus,
    inCooldown: false,
    labelAr: formatStatusLabelAr(lastStatus, lastError),
    model: lastModel,
    error: lastError,
    remaining: cred.remaining,
    freeOnly,
    text: "",
  };
}

async function callUnifiedAi(promptText, maxTokens, env, fetchImpl = fetch) {
  const attempts = [];
  // 1. Gemini FIRST (all keys rotated)
  const gKeys = loadGeminiKeys(env);
  for (let i = 0; i < gKeys.length; i++) {
    const r = await callGeminiWithKey(gKeys[i], promptText, maxTokens, env, fetchImpl);
    if (r.ok && r.text) return { ok: true, provider: `Gemini k${i + 1} (${r.model})`, text: r.text, attempts };
    attempts.push(`Gemini k${i + 1}: ${r.labelAr}`);
  }
  // 2. Groq FALLBACK
  const groqKey = readEnv(env, "GROQ_API_KEY");
  if (groqKey) {
    const r = await callGroq(groqKey, promptText, Math.min(700, maxTokens), env, fetchImpl);
    if (r.ok && r.text) return { ok: true, provider: `Groq (${r.model})`, text: r.text, attempts };
    attempts.push(`Groq: ${r.labelAr}`);
  }
  // 3. OpenRouter FINAL FALLBACK
  const orKeys = loadOpenRouterKeys(env);
  for (let i = 0; i < orKeys.length; i++) {
    const r = await callOpenRouterWithKey(orKeys[i], promptText, maxTokens, env, fetchImpl);
    if (r.ok && r.text) return { ok: true, provider: `OpenRouter k${i + 1} (${r.model})`, text: r.text, attempts };
    attempts.push(`OpenRouter k${i + 1}: ${r.labelAr}`);
  }
  return { ok: false, provider: "none", text: "", attempts };
}

async function handleCheckKeys(env, fetchImpl = fetch) {
  const lines = [
    "فحص المفاتيح الحي — ChessLab v6.0 (rev 600)",
    "ℹ️ نطاق الفحص: يفحص هذا الزر أسرار Cloudflare Worker فقط.",
    "أسرار GitHub Repository Secrets مستقلة وتُفحص فعلياً داخل chesslab-loop.yml.",
    "",
  ];

  // 1. All Gemini keys
  const gKeys = loadGeminiKeys(env);
  if (gKeys.length === 0) {
    lines.push("• Gemini: مفتاح مفقود (GEMINI_API_KEYS / GEMINI_API_KEY)");
  } else {
    const results = [];
    for (let i = 0; i < gKeys.length; i++) {
      results.push(await pingGeminiKey(gKeys[i], i + 1, env, fetchImpl));
    }
    lines.push(`• Gemini (${gKeys.length} مفاتيح) ${LOCAL_TRACKING_LABEL}:`);
    for (const r of results) lines.push(`  - ${r}`);
  }

  // 2. Groq (dynamic model discovery + fallback on 404)
  const groqKey = readEnv(env, "GROQ_API_KEY");
  if (!groqKey) {
    lines.push("• Groq: مفتاح مفقود");
  } else {
    try {
      const r = await callGroq(groqKey, "ok", 2, env, fetchImpl);
      const quotaNote = r.remReq || r.remTok
        ? `المتبقي (ترويسات API): طلبات=${fmtVal(r.remReq)} | توكن=${fmtVal(r.remTok)}`
        : LOCAL_TRACKING_LABEL;
      if (r.ok) {
        lines.push(`• Groq: ✅ 200 (${r.model}) — ${quotaNote}`);
      } else {
        const detail = r.error ? ` — ${r.error.slice(0, 90)}` : "";
        lines.push(`• Groq: ❌ ${r.labelAr} (${r.model})${detail} | ${quotaNote}`);
      }
    } catch (err) {
      const msg = redactSecrets(String(err), env);
      lines.push(`• Groq: ❌ ${formatStatusLabelAr(0, msg)} — ${msg.slice(0, 80)}`);
    }
  }

  // 3. OpenRouter (multi-key + strict :free enforcement when balance <= 0)
  const orKeys = loadOpenRouterKeys(env);
  if (orKeys.length === 0) {
    lines.push("• OpenRouter: مفتاح مفقود (OPENROUTER_API_KEYS / OPENROUTER_API_KEY)");
  } else {
    lines.push(`• OpenRouter (${orKeys.length} مفتاح):`);
    for (let i = 0; i < orKeys.length; i++) {
      try {
        const r = await callOpenRouterWithKey(orKeys[i], "ok", 4, env, fetchImpl);
        const balNote = r.remaining !== null ? `الرصيد المقيس (API): ${r.remaining}` : LOCAL_TRACKING_LABEL;
        const warnNote = r.freeOnly ? " ⚠️ رصيد ≤ 0: مقيّد بنماذج :free المجانية فقط" : "";
        if (r.ok) {
          lines.push(`  - k${i + 1}: ✅ 200 (${r.model}) — ${balNote}${warnNote}`);
        } else {
          const detail = r.error ? ` — ${r.error.slice(0, 90)}` : "";
          lines.push(`  - k${i + 1}: ❌ ${r.labelAr} (${r.model})${detail} — ${balNote}${warnNote}`);
        }
      } catch (err) {
        const msg = redactSecrets(String(err), env);
        lines.push(`  - k${i + 1}: ❌ ${formatStatusLabelAr(0, msg)} — ${msg.slice(0, 80)}`);
      }
    }
  }

  // 4. GitHub API
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    lines.push("• GitHub API: مفتاح مفقود");
  } else {
    try {
      const ghRes = await fetchImpl(`https://api.github.com/rate_limit?t=${Date.now()}`, {
        method: "GET",
        headers: noCacheHeaders(cfg.token),
        cf: { cacheTtl: 0, cacheEverything: false },
      });
      if (ghRes.ok) {
        const ghJson = await ghRes.json();
        const core = (ghJson.resources && ghJson.resources.core) || {};
        lines.push(`• GitHub API: ✅ 200 — المتبقي: ${fmtVal(core.remaining)} / ${fmtVal(core.limit)}`);
      } else {
        const raw = await ghRes.text().catch(() => "");
        lines.push(`• GitHub API: ❌ ${formatStatusLabelAr(ghRes.status, raw)} — ${extractApiErrorSnippet(raw, env).slice(0, 80)}`);
      }
    } catch (err) {
      const msg = redactSecrets(String(err), env);
      lines.push(`• GitHub API: ❌ ${formatStatusLabelAr(0, msg)} — ${msg.slice(0, 80)}`);
    }
  }

  return lines.join("\n");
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

  const lines = [`الحالة الحية — ChessLab v6.0 (rev ${fmtVal(s.scriptRev)})`];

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

async function handleFreeTextAdvisor(question, env, chatId, fetchImpl = fetch) {
  const nowMs = Date.now();
  const key = String(chatId || "global");
  const last = _advisorCooldowns.get(key) || 0;
  if (last > 0 && nowMs - last < ADVISOR_COOLDOWN_MS) {
    const waitSec = Math.max(1, Math.ceil((ADVISOR_COOLDOWN_MS - (nowMs - last)) / 1000));
    return `انتظر ${waitSec} ثانية قبل إرسال سؤال جديد للمستشار الحي.`;
  }
  _advisorCooldowns.set(key, nowMs);
  _pruneMap(_advisorCooldowns, ADVISOR_COOLDOWN_MS * 2, nowMs);

  const [stateRes, defectsRes, runsRes] = await Promise.all([
    readRepoJson(env, STATE_PATH, fetchImpl).catch(() => ({ ok: false, data: null })),
    readRepoJson(env, DEFECTS_PATH, fetchImpl).catch(() => ({ ok: false, data: null })),
    fetchActiveWorkflowRun(env, fetchImpl).catch(() => ({ ok: false, activeRun: null, latestRun: null })),
  ]);

  const qLower = String(question || "").toLowerCase();
  const mentionedFile = ADVISOR_ALLOWLISTED_FILES.find((f) => {
    const base = f.split("/").pop().toLowerCase();
    return qLower.includes(f.toLowerCase()) || qLower.includes(base);
  });
  let fileSnippet = "";
  if (mentionedFile) {
    const rawFile = await readRepoRawText(env, mentionedFile, fetchImpl).catch(() => ({ ok: false, text: "" }));
    if (rawFile.ok && rawFile.text) {
      fileSnippet = `\nملف مرفق (${mentionedFile} — أول 1800 حرف):\n${rawFile.text.slice(0, 1800)}`;
    }
  }

  const stateSummary = stateRes.ok && stateRes.data ? JSON.stringify({
    status: stateRes.data.status,
    statusReason: stateRes.data.statusReason,
    promptSeq: stateRes.data.promptSeq,
    totalGamesAllTime: stateRes.data.totalGamesAllTime,
    gamesSinceLastPrompt: stateRes.data.gamesSinceLastPrompt,
    openDefectsCount: stateRes.data.openDefectsCount,
    lastGame: stateRes.data.lastGame,
    lastPromptSent: stateRes.data.lastPromptSent,
    lastError: stateRes.data.lastError,
  }) : "غير متوفر";

  const defectsList = defectsRes.ok && defectsRes.data && Array.isArray(defectsRes.data.openDefects)
    ? defectsRes.data.openDefects
        .filter((d) => d && d.status !== "verified_fixed")
        .slice(0, 6)
        .map((d) => ({ id: d.id, sev: d.severity, status: d.status, fp: d.fingerprint, games: (d.distinctGameIds || []).length }))
    : [];

  const runSummary = runsRes && runsRes.activeRun
    ? `نشط الآن: run #${runsRes.activeRun.run_number} (${runsRes.activeRun.status})`
    : runsRes && runsRes.latestRun
      ? `آخر تشغيل: run #${runsRes.latestRun.run_number} (${runsRes.latestRun.conclusion || runsRes.latestRun.status})`
      : "غير متوفر";

  const safeContext = redactSecrets(
    `Actions: ${runSummary}\nState: ${stateSummary}\nOpenDefects: ${JSON.stringify(defectsList)}${fileSnippet}`,
    env
  );
  const prompt = (
    "أنت مستشار تشخيص حي قراءة فقط لمشروع ChessLab v6.0 داخل تليجرام.\n"
    + "القواعد الصارمة:\n"
    + "1. يُمنع اختراع أي رقم أو حالة غير موجودة في اللقطة الحية أدناه. إن غابت معلومة قل: غير متوفر في اللقطة.\n"
    + "2. يُمنع الادعاء بأنك عدّلت أي ملف أو رفعت أي commit.\n"
    + "3. أجب بالعربية الموجزة والدقيقة (حد أقصى 10 أسطر).\n\n"
    + `سؤال المستخدم:\n${redactSecrets(question, env).slice(0, 500)}\n\n`
    + `اللقطة الحية من GitHub:\n${safeContext}`
  );

  const aiRes = await callUnifiedAi(prompt, 650, env, fetchImpl);
  if (aiRes.ok && aiRes.text) {
    return `💬 المستشار الحي (${aiRes.provider}):\n${redactSecrets(aiRes.text, env).slice(0, 3200)}`;
  }
  const diag = aiRes.attempts.length ? aiRes.attempts.join(" | ") : "لا توجد مفاتيح AI مضبوطة";
  return `تعذر الحصول على رد من المستشار الحي حالياً (${diag}).\nاستخدم أحد الأزرار الستة للحصول على الحالة الحية أو الأخطاء.`;
}

async function sendTelegramMessage(env, chatId, text, fetchImpl = fetch) {
  const botToken = readEnv(env, "TELEGRAM_BOT_TOKEN");
  const targetChatId = String(chatId || "").trim() || readEnv(env, "TELEGRAM_CHAT_ID");
  if (!botToken || !targetChatId) {
    console.error("ChessLab Worker: Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID.");
    return { ok: false, status: 0 };
  }
  const safeText = redactSecrets(text, env).slice(0, 3950);
  const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: targetChatId,
      text: safeText,
      disable_web_page_preview: true,
      reply_markup: REPLY_KEYBOARD,
    }),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    console.error(`ChessLab Worker: sendMessage failed HTTP ${res.status}: ${redactSecrets(errBody.slice(0, 200), env)}`);
    return { ok: false, status: res.status };
  }
  return { ok: true, status: res.status };
}

export async function routeCommand(text, env, fromUser = "telegram", fetchImpl = fetch, chatId = "") {
  const cmd = String(text || "").trim();
  const btnInfo = normalizeButtonKey(cmd);
  const nowMs = Date.now();
  const effectiveChatId = String(chatId || "").trim() || readEnv(env, "TELEGRAM_CHAT_ID") || "global";

  // Deterministic 6-button routes (with cooldown & idempotency)
  if (btnInfo) {
    const memWaitSec = checkAndGetRemainingCooldownSec(effectiveChatId, btnInfo, nowMs);
    if (memWaitSec > 0) {
      return `تم تجاهل الضغط المكرر على هذا الزر. انتظر ${memWaitSec} ثانية قبل إعادة المحاولة.`;
    }
  }

  if (btnInfo && btnInfo.key === "run") {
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
    const d = await dispatchWorkflow(env, "telegram_run", fetchImpl);
    if (!d.ok) return `تم تسجيل أمر التشغيل لكن تعذر إطلاق السلسلة: ${d.error}`;
    return `تم قبول وإرسال أمر (تشغيل / استئناف).${unlockDetectedMsg}`;
  }

  if (btnInfo && btnInfo.key === "pause") {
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
    await dispatchWorkflow(env, "telegram_pause", fetchImpl);
    return "تم إرسال أمر (إيقاف مؤقت). سيتوقف التشغيل بأمان بعد حفظ الحالة.";
  }

  if (btnInfo && btnInfo.key === "status") {
    markButtonUsed(effectiveChatId, btnInfo, nowMs);
    return handleLiveStatus(env, fetchImpl);
  }

  if (btnInfo && btnInfo.key === "keys") {
    markButtonUsed(effectiveChatId, btnInfo, nowMs);
    return handleCheckKeys(env, fetchImpl);
  }

  if (btnInfo && btnInfo.key === "generate_prompt") {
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
    const d = await dispatchWorkflow(env, "telegram_prompt", fetchImpl);
    if (!d.ok) return `تم تسجيل الطلب لكن تعذر إطلاق السلسلة: ${d.error}`;
    return `تم طلب توليد وإرسال البرومبت المتسلسل (${nextSeq}.md) فوراً. سيصلك كمرفق فور اكتمال التشغيل.`;
  }

  if (btnInfo && btnInfo.key === "defects") {
    markButtonUsed(effectiveChatId, btnInfo, nowMs);
    return handleOpenDefects(env, fetchImpl);
  }

  // Free-text message from authorized TELEGRAM_CHAT_ID invokes the read-only live advisor
  if (cmd && !cmd.startsWith("/")) {
    return handleFreeTextAdvisor(cmd, env, effectiveChatId, fetchImpl);
  }

  return "استخدم أحد الأزرار الستة في لوحة التحكم بالأسفل، أو أرسل سؤالاً نصياً للمستشار الحي.";
}

export async function handleWebhookRequest(request, env, fetchImpl = fetch) {
  if (request.method === "GET") {
    return new Response("ChessLab v6.0 Worker OK", { status: 200 });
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
