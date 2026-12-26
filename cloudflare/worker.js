/**
 * ChessLab v6.0 (rev 600) — Silent 6-Button Cloudflare Worker Control Plane.
 *
 * Production secret / env names (every value trimmed with String(value || "").trim()):
 * - GITHUB_PAT (fallback: GH_PAT, then GITHUB_TOKEN)
 * - GITHUB_REPO (fallback: GH_REPO; supports both "owner/repo" and "repo")
 * - GITHUB_OWNER (optional when GITHUB_REPO is "owner/repo")
 * - GITHUB_BRANCH (default: "main")
 * - TELEGRAM_BOT_TOKEN
 * - TELEGRAM_CHAT_ID
 * - WEBHOOK_SECRET (fallback: TELEGRAM_WEBHOOK_SECRET)
 * - GEMINI_API_KEYS / GEMINI_API_KEY / GEMINI_API_KEY_1..6
 * - GROQ_API_KEY
 * - OPENROUTER_API_KEY
 *
 * Guarantees:
 * - Exact 6 persistent Reply Keyboard buttons (zero legacy buttons).
 * - Strict no-cache reads (`Cache-Control: no-cache`, `Pragma: no-cache`,
 *   `cf: { cacheTtl: 0, cacheEverything: false }`, unique timestamp query param)
 *   from GitHub Contents API for `lab/state/{state,control,defects}.json`.
 * - Full `try/catch` wrapping request handling: sends sanitized short error to
 *   `TELEGRAM_CHAT_ID` (no secret printed) and returns HTTP 200 to Telegram.
 * - Explicit `WEBHOOK_SECRET` check against `X-Telegram-Bot-Api-Secret-Token`
 *   logging a clear `console.error` on mismatch and returning HTTP 401.
 * - Handles both `message` (`edited_message`) and `callback_query` immediately.
 * - Zero secret leakage in responses, Telegram messages, or logs.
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

const EXCLUDED_GEMINI_PARTS = ["image", "tts", "embedding", "whisper", "imagen", "veo", "aqa"];

// Button cooldowns (ms): 15s for read buttons, 30s for state-mutating control buttons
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

function redactSecrets(text, env) {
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
    "GEMINI_API_KEY_1",
    "GEMINI_API_KEY_2",
    "GEMINI_API_KEY_3",
    "GEMINI_API_KEY_4",
    "GEMINI_API_KEY_5",
    "GEMINI_API_KEY_6",
    "GROQ_API_KEY",
    "OPENROUTER_API_KEY",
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

function loadGeminiKeys(env) {
  const items = [];
  const multi = readEnv(env, "GEMINI_API_KEYS");
  if (multi) {
    if (multi.startsWith("[")) {
      try {
        const parsed = JSON.parse(multi);
        if (Array.isArray(parsed)) items.push(...parsed.map((x) => String(x || "").trim()));
      } catch {
        items.push(...multi.split(/[\s,;]+/));
      }
    } else {
      items.push(...multi.split(/[\s,;]+/));
    }
  }
  const single = readEnv(env, "GEMINI_API_KEY");
  if (single) items.push(single);
  for (let i = 1; i <= 9; i++) {
    const k = readEnv(env, `GEMINI_API_KEY_${i}`);
    if (k) items.push(k);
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

function fmtVal(val) {
  return val === null || val === undefined || val === "" ? NOT_MEASURED : String(val);
}

async function pingGeminiKey(key, idx, env, fetchImpl = fetch) {
  try {
    const modelsRes = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`,
      { method: "GET", headers: { "User-Agent": "ChessLab-Worker/6.0" } }
    );
    if (!modelsRes.ok) {
      return `k${idx}: HTTP ${modelsRes.status}`;
    }
    const modelsData = await modelsRes.json();
    const list = (modelsData.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m) => String(m.name || "").replace("models/", ""))
      .filter((n) => n.toLowerCase().startsWith("gemini-") && !EXCLUDED_GEMINI_PARTS.some((b) => n.toLowerCase().includes(b)));

    const prefs = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash"];
    const chosen = prefs.find((p) => list.includes(p)) || list[0] || "gemini-2.5-flash";

    const pingRes = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosen)}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "ChessLab-Worker/6.0" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: "ok" }] }],
          generationConfig: { maxOutputTokens: 4, temperature: 0 },
        }),
      }
    );
    if (pingRes.ok) return `k${idx}: ✅ 200 (${chosen})`;
    return `k${idx}: ❌ HTTP ${pingRes.status} (${chosen})`;
  } catch (err) {
    return `k${idx}: ❌ ${redactSecrets(err && err.message ? err.message : String(err), env).slice(0, 60)}`;
  }
}

async function handleCheckKeys(env, fetchImpl = fetch) {
  const lines = ["فحص المفاتيح الحي — ChessLab v6.0 (rev 600)", ""];

  // 1. All Gemini keys
  const gKeys = loadGeminiKeys(env);
  if (gKeys.length === 0) {
    lines.push("• Gemini: لم تُضبط أي مفاتيح (GEMINI_API_KEYS / GEMINI_API_KEY)");
  } else {
    const results = [];
    for (let i = 0; i < gKeys.length; i++) {
      results.push(await pingGeminiKey(gKeys[i], i + 1, env, fetchImpl));
    }
    lines.push(`• Gemini (${gKeys.length} مفاتيح) ${LOCAL_TRACKING_LABEL}:`);
    for (const r of results) lines.push(`  - ${r}`);
  }

  // 2. Groq
  const groqKey = readEnv(env, "GROQ_API_KEY");
  if (!groqKey) {
    lines.push("• Groq: غير مضبوط");
  } else {
    try {
      const res = await fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${groqKey}`,
          "Content-Type": "application/json",
          "User-Agent": "Mozilla/5.0 ChessLab/6.0",
        },
        body: JSON.stringify({
          model: "llama-3.3-70b-versatile",
          messages: [{ role: "user", content: "ok" }],
          max_tokens: 2,
        }),
      });
      const remReq = res.headers.get("x-ratelimit-remaining-requests");
      const remTok = res.headers.get("x-ratelimit-remaining-tokens");
      const quotaNote = remReq || remTok
        ? `المتبقي (ترويسات API): طلبات=${fmtVal(remReq)} | توكن=${fmtVal(remTok)}`
        : LOCAL_TRACKING_LABEL;
      lines.push(`• Groq: HTTP ${res.status} — ${quotaNote}`);
    } catch (err) {
      lines.push(`• Groq: خطأ — ${redactSecrets(String(err), env).slice(0, 80)}`);
    }
  }

  // 3. OpenRouter
  const orKey = readEnv(env, "OPENROUTER_API_KEY");
  if (!orKey) {
    lines.push("• OpenRouter: غير مضبوط");
  } else {
    try {
      const credRes = await fetchImpl("https://openrouter.ai/api/v1/credits", {
        method: "GET",
        headers: { Authorization: `Bearer ${orKey}`, "User-Agent": "ChessLab-Worker/6.0" },
      });
      if (credRes.ok) {
        const credJson = await credRes.json();
        const data = credJson.data || {};
        const total = typeof data.total_credits === "number" ? data.total_credits : null;
        const used = typeof data.total_usage === "number" ? data.total_usage : null;
        const rem = total !== null && used !== null ? (total - used).toFixed(4) : null;
        lines.push(`• OpenRouter: HTTP 200 — الرصيد المتاح (API): ${fmtVal(rem)}`);
      } else {
        lines.push(`• OpenRouter: HTTP ${credRes.status} — ${LOCAL_TRACKING_LABEL}`);
      }
    } catch (err) {
      lines.push(`• OpenRouter: خطأ — ${redactSecrets(String(err), env).slice(0, 80)}`);
    }
  }

  // 4. GitHub API
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    lines.push("• GitHub API: غير مضبوط");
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
        lines.push(`• GitHub API: HTTP 200 — المتبقي: ${fmtVal(core.remaining)} / ${fmtVal(core.limit)}`);
      } else {
        lines.push(`• GitHub API: HTTP ${ghRes.status}`);
      }
    } catch (err) {
      lines.push(`• GitHub API: خطأ — ${redactSecrets(String(err), env).slice(0, 80)}`);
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
    lines.push(
      `آخر دورة Actions: run #${fmtVal(lr.run_number)} (${fmtVal(lr.conclusion || lr.status)})`
    );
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
      `آخر مباراة: ${fmtVal(lg.id)} (${fmtVal(lg.source)} | ${fmtVal(lg.timeControl)} | rating=${fmtVal(lg.rating)})`,
      `أحكام المراجعة: Gemini=${fmtVal(lg.geminiVerdict)} | Groq=${fmtVal(lg.groqVerdict)} | OR=${fmtVal(lg.openrouterVerdict)}`
    );
  } else {
    lines.push(`آخر مباراة: ${NOT_MEASURED}`);
  }
  if (lp) {
    lines.push(`آخر برومبت: ${fmtVal(lp.id)} (${fmtVal(lp.defectsCount)} عيب) — ${fmtVal(lp.sentAtUtc)}`);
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

  // Per-button, per-chat in-memory cooldown check before touching GitHub or external APIs
  const memWaitSec = checkAndGetRemainingCooldownSec(effectiveChatId, btnInfo, nowMs);
  if (memWaitSec > 0) {
    return `تم تجاهل الضغط المكرر على هذا الزر. انتظر ${memWaitSec} ثانية قبل إعادة المحاولة.`;
  }

  if (btnInfo && btnInfo.key === "run") {
    const [ctrlRes, stateRes] = await Promise.all([
      readRepoJson(env, CONTROL_PATH, fetchImpl),
      readRepoJson(env, STATE_PATH, fetchImpl),
    ]);
    const ctrlData = ctrlRes.ok && ctrlRes.data ? ctrlRes.data : {};
    const stateData = stateRes.ok && stateRes.data ? stateRes.data : {};

    // Cross-isolate persistent cooldown check via control.json lastCommandAt
    const persistWaitSec = getPersistentControlCooldownSec(ctrlData, "run", nowMs);
    if (persistWaitSec > 0) {
      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      return `تم تجاهل أمر (تشغيل / استئناف) المكرر. انتظر ${persistWaitSec} ثانية قبل إعادة المحاولة.`;
    }

    // Idempotency & live analyzerHash check against GitHub API directly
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
    const ctrlRes = await readRepoJson(env, CONTROL_PATH, fetchImpl);
    const ctrlData = ctrlRes.ok && ctrlRes.data ? ctrlRes.data : {};
    const persistWaitSec = getPersistentControlCooldownSec(ctrlData, "generate_prompt", nowMs);
    if (persistWaitSec > 0) {
      markButtonUsed(effectiveChatId, btnInfo, nowMs);
      return `تم تجاهل طلب (اصنع برومبت الآن) المكرر. انتظر ${persistWaitSec} ثانية قبل إعادة المحاولة.`;
    }
    markButtonUsed(effectiveChatId, btnInfo, nowMs);
    const w = await writeControlJson(env, { command: "generate_prompt", requestedBy: fromUser, forcePromptRequested: true }, fetchImpl);
    if (!w.ok) return `تعذر تسجيل طلب البرومبت: ${w.error}`;
    const d = await dispatchWorkflow(env, "telegram_prompt", fetchImpl);
    if (!d.ok) return `تم تسجيل الطلب لكن تعذر إطلاق السلسلة: ${d.error}`;
    return "تم طلب توليد وإرسال ملف latest_prompt.md فوراً. سيصلك كمرفق فور اكتمال التشغيل.";
  }

  if (btnInfo && btnInfo.key === "defects") {
    markButtonUsed(effectiveChatId, btnInfo, nowMs);
    return handleOpenDefects(env, fetchImpl);
  }

  return "استخدم أحد الأزرار الستة في لوحة التحكم بالأسفل فقط.";
}

export async function handleWebhookRequest(request, env, fetchImpl = fetch) {
  if (request.method === "GET") {
    return new Response("ChessLab v6.0 Worker OK", { status: 200 });
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  // Strict WEBHOOK_SECRET check against X-Telegram-Bot-Api-Secret-Token (never silent).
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

    // Immediately acknowledge callback_query to clear Telegram's loading spinner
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

    // Deduplicate repeated Telegram webhook deliveries by update_id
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
