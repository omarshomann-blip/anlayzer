/**
 * ChessLab v6.0 (rev 600) — Silent 6-Button Cloudflare Worker Control Plane.
 *
 * Strictly enforces:
 * - Zero legacy buttons or commands (old 10-button menu permanently removed).
 * - Exact 6 persistent Reply Keyboard buttons:
 *     1. تشغيل / استئناف
 *     2. إيقاف مؤقت
 *     3. الحالة الحية
 *     4. فحص المفاتيح
 *     5. اصنع برومبت الآن
 *     6. الأخطاء الحالية
 * - Reads `lab/state/{state,control,defects}.json` strictly via GitHub Contents API
 *   with zero caching (`Cache-Control: no-cache`, `Pragma: no-cache`, `cf: { cacheTtl: 0, cacheEverything: false }`,
 *   unique timestamp query param). Never uses uncached CDN static endpoints.
 * - Live pings ALL 6 Gemini keys + Groq + OpenRouter + GitHub API on `فحص المفاتيح`.
 *   Explicitly distinguishes real API/header values from local tracking and `لم يُقَس بعد`.
 * - Zero secret leakage in responses or logs.
 */

const WORKFLOW_FILE = "chesslab-loop.yml";
const STATE_PATH = "lab/state/state.json";
const CONTROL_PATH = "lab/state/control.json";
const DEFECTS_PATH = "lab/state/defects.json";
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

function getEnv(env, key, fallback = "") {
  const val = env && env[key];
  return val == null ? fallback : String(val).trim();
}

function getRepoConfig(env) {
  return {
    owner: getEnv(env, "GITHUB_OWNER", "omarshomann-blip"),
    repo: getEnv(env, "GITHUB_REPO", "anlayzer"),
    branch: getEnv(env, "GITHUB_BRANCH", "main"),
    token: getEnv(env, "GITHUB_PAT") || getEnv(env, "GITHUB_TOKEN"),
  };
}

function redactSecrets(text, env) {
  let out = String(text || "");
  const secretFields = [
    "TELEGRAM_BOT_TOKEN",
    "WEBHOOK_SECRET",
    "GITHUB_PAT",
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
    const raw = getEnv(env, field);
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
    return { ok: false, status: 0, error: "GITHUB_PAT غير مضبوط في متغيرات Worker.", data: null, sha: null };
  }
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(cfg.branch)}&t=${Date.now()}`;
  const res = await fetchImpl(url, {
    method: "GET",
    cache: "no-store",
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

async function writeControlJson(env, commandObj, fetchImpl = fetch) {
  const cfg = getRepoConfig(env);
  if (!cfg.token) {
    return { ok: false, error: "GITHUB_PAT غير مضبوط في متغيرات Worker." };
  }
  const payload = {
    schemaVersion: "6.0",
    command: commandObj.command,
    commandId: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    requestedAtUtc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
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
    return { ok: false, error: "GITHUB_PAT غير مضبوط." };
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
  const multi = getEnv(env, "GEMINI_API_KEYS");
  if (multi) {
    if (multi.startsWith("[")) {
      try {
        const parsed = JSON.parse(multi);
        if (Array.isArray(parsed)) items.push(...parsed.map(String));
      } catch {
        items.push(...multi.split(/[\s,;]+/));
      }
    } else {
      items.push(...multi.split(/[\s,;]+/));
    }
  }
  const single = getEnv(env, "GEMINI_API_KEY");
  if (single) items.push(single);
  for (let i = 1; i <= 9; i++) {
    const k = getEnv(env, `GEMINI_API_KEY_${i}`);
    if (k) items.push(k);
  }
  const seen = new Set();
  const unique = [];
  for (const raw of items) {
    const clean = raw.trim().replace(/^["']|["']$/g, "");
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
  const groqKey = getEnv(env, "GROQ_API_KEY");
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
  const orKey = getEnv(env, "OPENROUTER_API_KEY");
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
      const ghRes = await fetchImpl("https://api.github.com/rate_limit", {
        method: "GET",
        cache: "no-store",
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

async function handleLiveStatus(env, fetchImpl = fetch) {
  const res = await readRepoJson(env, STATE_PATH, fetchImpl);
  if (!res.ok) {
    return `تعذر قراءة state.json (بدون كاش): ${res.error}`;
  }
  const s = res.data || {};
  const gsp = s.gamesSinceLastPrompt || {};
  const odc = s.openDefectsCount || {};
  const lg = s.lastGame || null;
  const lp = s.lastPromptSent || null;

  const lines = [
    `الحالة الحية — ChessLab v6.0 (rev ${fmtVal(s.scriptRev)})`,
    `الحالة: ${fmtVal(s.status)}`,
    `السبب: ${fmtVal(s.statusReason)}`,
    `آخر تحديث: ${fmtVal(s.lastUpdatedCairo || s.lastUpdatedUtc)}`,
    `المباريات منذ آخر برومبت: ${fmtVal(gsp.total)} (CC:${fmtVal(gsp.chesscom)} | Li:${fmtVal(gsp.lichess)} | SF:${fmtVal(gsp.stockfish)} | Edge:${fmtVal(gsp.edgeCase)})`,
    `إجمالي المباريات: ${fmtVal(s.totalGamesAllTime)}`,
    `العيوب المفتوحة: blocker=${fmtVal(odc.blocker)} | significant=${fmtVal(odc.significant)} | minor=${fmtVal(odc.minor)}`,
  ];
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
  const botToken = getEnv(env, "TELEGRAM_BOT_TOKEN");
  if (!botToken) return;
  const safeText = redactSecrets(text, env).slice(0, 3950);
  await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: safeText,
      disable_web_page_preview: true,
      reply_markup: REPLY_KEYBOARD,
    }),
  });
}

export async function routeCommand(text, env, fromUser = "telegram", fetchImpl = fetch) {
  const cmd = String(text || "").trim();

  if (cmd === "تشغيل / استئناف" || cmd === "/run" || cmd === "/resume") {
    const w = await writeControlJson(env, { command: "run", requestedBy: fromUser, forcePromptRequested: false }, fetchImpl);
    if (!w.ok) return `تعذر تسجيل أمر التشغيل: ${w.error}`;
    const d = await dispatchWorkflow(env, "telegram_run", fetchImpl);
    if (!d.ok) return `تم تسجيل أمر التشغيل لكن تعذر إطلاق السلسلة: ${d.error}`;
    return "تم إرسال أمر (تشغيل / استئناف). إذا كان النظام مقفلاً بعد برومبت، فلن يستأنف إلا بعد التحقق من تغيّر analyzerHash الحقيقي.";
  }

  if (cmd === "إيقاف مؤقت" || cmd === "/pause") {
    const w = await writeControlJson(env, { command: "pause", requestedBy: fromUser, forcePromptRequested: false }, fetchImpl);
    if (!w.ok) return `تعذر تسجيل أمر الإيقاف المؤقت: ${w.error}`;
    await dispatchWorkflow(env, "telegram_pause", fetchImpl);
    return "تم إرسال أمر (إيقاف مؤقت). سيتوقف التشغيل بأمان بعد حفظ الحالة.";
  }

  if (cmd === "الحالة الحية" || cmd === "/status" || cmd === "/start") {
    return handleLiveStatus(env, fetchImpl);
  }

  if (cmd === "فحص المفاتيح" || cmd === "/keys") {
    return handleCheckKeys(env, fetchImpl);
  }

  if (cmd === "اصنع برومبت الآن" || cmd === "/prompt") {
    const w = await writeControlJson(env, { command: "generate_prompt", requestedBy: fromUser, forcePromptRequested: true }, fetchImpl);
    if (!w.ok) return `تعذر تسجيل طلب البرومبت: ${w.error}`;
    const d = await dispatchWorkflow(env, "telegram_prompt", fetchImpl);
    if (!d.ok) return `تم تسجيل الطلب لكن تعذر إطلاق السلسلة: ${d.error}`;
    return "تم طلب توليد وإرسال ملف latest_prompt.md فوراً. سيصلك كمرفق فور اكتمال التشغيل.";
  }

  if (cmd === "الأخطاء الحالية" || cmd === "/defects") {
    return handleOpenDefects(env, fetchImpl);
  }

  return "استخدم أحد الأزرار الستة في لوحة التحكم بالأسفل فقط.";
}

export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      return new Response("ChessLab v6.0 Worker OK", { status: 200 });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    // Optional Telegram webhook secret header verification
    const expectedSecret = getEnv(env, "WEBHOOK_SECRET");
    if (expectedSecret) {
      const got = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      if (got !== expectedSecret) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    let update = null;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    const allowedChatId = getEnv(env, "TELEGRAM_CHAT_ID");
    const msg = update && update.message;
    const cb = update && update.callback_query;
    const chatId = msg && msg.chat ? String(msg.chat.id) : cb && cb.message && cb.message.chat ? String(cb.message.chat.id) : "";
    const text = msg && typeof msg.text === "string" ? msg.text : cb && typeof cb.data === "string" ? cb.data : "";
    const fromUser = (msg && msg.from && msg.from.username) || (cb && cb.from && cb.from.username) || "telegram";

    if (!chatId || (allowedChatId && chatId !== allowedChatId)) {
      return new Response("OK", { status: 200 });
    }

    const replyText = await routeCommand(text, env, fromUser);
    await sendTelegramMessage(env, chatId, replyText);
    return new Response("OK", { status: 200 });
  },
};
