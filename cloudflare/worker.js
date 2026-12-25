/**
 * ChessLab v5.0 Cloudflare Worker Telegram Command Center (scriptRev = 532)
 * - Persistent Reply Keyboard on every reply (zero remove_keyboard).
 * - Handles message.text with callback_query fallback.
 * - Reads strictly from GitHub Contents API (never raw static host)
 *   with no-cache headers and Cloudflare cache bypass (cacheTtl: 0, cacheEverything: false).
 * - 4 instant reads directly inside the Worker: Status, Today, Last Audit, Keys.
 * - Safe Pause/Resume toggle on lab/state/remote_control.json via GET meta+sha -> PUT Base64 UTF-8 [skip ci].
 *   Refuses to PUT if GET fails with any HTTP status other than 404.
 * - Dispatches GitHub Actions workflows with exact verified file names and input schemas:
 *     - auto-evolution.yml (no inputs)
 *     - hourly-auditor.yml (no inputs)
 *     - telegram-actions.yml (inputs: { command: "test_keys" | "rollback" })
 */

const SCRIPT_REV = 532;
const SCHEMA_VERSION = "5.0";
const DEFAULT_REPO = "omarshomann-blip/anlayzer";
const DEFAULT_BRANCH = "main";
const CAIRO_TZ = "Africa/Cairo";
const MAX_TELEGRAM_LEN = 3900;

const REPLY_KEYBOARD = {
  keyboard: [
    ["الحالة", "ملخص اليوم"],
    ["آخر مراجعة", "المفاتيح"],
    ["تشغيل دورة", "مراجعة فورية"],
    ["استئناف", "إيقاف مؤقت"],
    ["اختبار المفاتيح", "تراجع"],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

const WORKFLOW_DISPATCH_MAP = {
  run_cycle: {
    workflowFile: "auto-evolution.yml",
    labelAr: "تشغيل دورة التطور الذاتي",
    inputs: null,
  },
  run_audit: {
    workflowFile: "hourly-auditor.yml",
    labelAr: "مراجعة ساعية فورية",
    inputs: null,
  },
  test_keys: {
    workflowFile: "telegram-actions.yml",
    labelAr: "اختبار المفاتيح",
    inputs: { command: "test_keys" },
  },
  rollback: {
    workflowFile: "telegram-actions.yml",
    labelAr: "تراجع لآخر نسخة سليمة (LKG)",
    inputs: { command: "rollback" },
  },
};

const BUTTON_TO_ACTION = {
  "الحالة": "status",
  "ملخص اليوم": "today",
  "آخر مراجعة": "audit",
  "المفاتيح": "keys",
  "تشغيل دورة": "run_cycle",
  "مراجعة فورية": "run_audit",
  "استئناف": "resume",
  "إيقاف مؤقت": "pause",
  "اختبار المفاتيح": "test_keys",
  "تراجع": "rollback",
};

const COMMAND_TO_ACTION = {
  "/start": "menu",
  "/menu": "menu",
  "/status": "status",
  "/today": "today",
  "/audit": "audit",
  "/keys": "keys",
  "/pause": "pause",
  "/resume": "resume",
  "/run_cycle": "run_cycle",
  "/run_audit": "run_audit",
  "/test_keys": "test_keys",
  "/rollback": "rollback",
};

function cleanEnvValue(raw) {
  let val = String(raw || "").replace(/[\r\n\t\ufeff\u200b\u200c\u200d\u2060\u00a0\u200e\u200f]/g, "").trim();
  while (
    val.length >= 2 &&
    ((val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'")))
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function getConfig(env) {
  const e = env || {};
  return {
    botToken: cleanEnvValue(e.BOT_TOKEN || e.TELEGRAM_BOT_TOKEN || e.TELEGRAM_TOKEN || ""),
    webhookSecret: cleanEnvValue(e.WEBHOOK_SECRET || e.TELEGRAM_WEBHOOK_SECRET || e.SECRET_TOKEN || ""),
    ghToken: cleanEnvValue(e.GITHUB_PAT || e.GITHUB_TOKEN || e.GH_PAT || e.GH_TOKEN || ""),
    repo: cleanEnvValue(e.GITHUB_REPO || e.REPO || DEFAULT_REPO) || DEFAULT_REPO,
    branch: cleanEnvValue(e.GITHUB_BRANCH || e.BRANCH || DEFAULT_BRANCH) || DEFAULT_BRANCH,
    allowedChat: cleanEnvValue(e.TELEGRAM_CHAT_ID || e.ALLOWED_CHAT_ID || e.CHAT_ID || e.OWNER_CHAT_ID || ""),
  };
}

function maskSecrets(text, cfg) {
  let out = String(text || "");
  if (cfg?.ghToken) out = out.replaceAll(cfg.ghToken, "[REDACTED]");
  if (cfg?.botToken) out = out.replaceAll(cfg.botToken, "[REDACTED]");
  if (cfg?.webhookSecret) out = out.replaceAll(cfg.webhookSecret, "[REDACTED]");
  out = out.replace(/gh[pousr]_[A-Za-z0-9_]{12,}/g, "[REDACTED]");
  out = out.replace(/github_pat_[A-Za-z0-9_]{12,}/g, "[REDACTED]");
  out = out.replace(/bot[0-9]+:[A-Za-z0-9_-]{8,}/g, "bot[REDACTED]");
  return out;
}

function timingSafeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function encodeUtf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str || ""));
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function decodeBase64ToUtf8(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

function encodeRepoPath(filePath) {
  return String(filePath || "")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

function formatCairoTime(isoOrDate) {
  if (!isoOrDate) return "غير متاح";
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(String(isoOrDate));
  if (Number.isNaN(d.getTime())) return String(isoOrDate);
  try {
    const fmt = new Intl.DateTimeFormat("ar-EG", {
      timeZone: CAIRO_TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    return `${fmt.format(d)} (القاهرة)`;
  } catch {
    return d.toISOString();
  }
}

function getCairoDateKey(isoOrDate) {
  if (!isoOrDate) return "";
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(String(isoOrDate));
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: CAIRO_TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

function fmtNum(val, digits = null) {
  if (val === null || val === undefined || val === "") return "-";
  const num = Number(val);
  if (Number.isNaN(num)) return String(val);
  return digits === null ? String(val) : num.toFixed(digits);
}

function fmtPct(ratio) {
  if (ratio === null || ratio === undefined || ratio === "") return "-";
  const num = Number(ratio);
  if (Number.isNaN(num)) return String(ratio);
  if (num >= 0 && num <= 1) return `${(num * 100).toFixed(1)}%`;
  return `${num.toFixed(1)}%`;
}

function ghBaseHeaders(cfg, accept) {
  const headers = {
    Accept: accept,
    "User-Agent": `ChessLab-Telegram-Worker/${SCRIPT_REV}`,
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
  };
  if (cfg.ghToken) {
    headers.Authorization = `Bearer ${cfg.ghToken}`;
  }
  return headers;
}

async function fetchGitHubRaw(cfg, filePath) {
  const encPath = encodeRepoPath(filePath);
  const encBranch = encodeURIComponent(cfg.branch);
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${encPath}?ref=${encBranch}&t=${Date.now()}`;
  const res = await fetch(url, {
    method: "GET",
    headers: ghBaseHeaders(cfg, "application/vnd.github.raw+json"),
    cf: { cacheTtl: 0, cacheEverything: false },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      text: "",
      error: maskSecrets(errText.slice(0, 180), cfg),
    };
  }
  const text = await res.text();
  return { ok: true, status: res.status, text, error: "" };
}

async function fetchGitHubJson(cfg, filePath) {
  const res = await fetchGitHubRaw(cfg, filePath);
  if (!res.ok) return { ok: false, status: res.status, data: null, error: res.error };
  try {
    return { ok: true, status: res.status, data: JSON.parse(res.text), error: "" };
  } catch (err) {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: `invalid_json:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function fetchGitHubMeta(cfg, filePath) {
  const encPath = encodeRepoPath(filePath);
  const encBranch = encodeURIComponent(cfg.branch);
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${encPath}?ref=${encBranch}&t=${Date.now()}`;
  const res = await fetch(url, {
    method: "GET",
    headers: ghBaseHeaders(cfg, "application/vnd.github+json"),
    cf: { cacheTtl: 0, cacheEverything: false },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      sha: null,
      content: null,
      error: maskSecrets(errText.slice(0, 180), cfg),
    };
  }
  const meta = await res.json().catch(() => null);
  let decoded = null;
  if (meta && typeof meta.content === "string") {
    try {
      decoded = decodeBase64ToUtf8(meta.content);
    } catch {
      decoded = null;
    }
  }
  return {
    ok: true,
    status: res.status,
    sha: meta?.sha || null,
    content: decoded,
    error: "",
  };
}

async function putGitHubFile(cfg, filePath, contentText, sha, message) {
  const encPath = encodeRepoPath(filePath);
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${encPath}`;
  const body = {
    message,
    content: encodeUtf8ToBase64(contentText),
    branch: cfg.branch,
  };
  if (sha) body.sha = sha;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      ...ghBaseHeaders(cfg, "application/vnd.github+json"),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cf: { cacheTtl: 0, cacheEverything: false },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      commitSha: null,
      error: maskSecrets(errText.slice(0, 180), cfg),
    };
  }
  const data = await res.json().catch(() => ({}));
  return {
    ok: true,
    status: res.status,
    commitSha: data?.commit?.sha || null,
    error: "",
  };
}

async function dispatchWorkflow(cfg, spec) {
  if (!cfg.ghToken) {
    return "⚠️ لا يمكن إطلاق Workflow لأن توكن GitHub (GITHUB_PAT / GH_PAT) غير مضبوط في متغيرات الـ Worker.";
  }
  const url = `https://api.github.com/repos/${cfg.repo}/actions/workflows/${encodeURIComponent(spec.workflowFile)}/dispatches`;
  const payload = { ref: cfg.branch };
  if (spec.inputs && Object.keys(spec.inputs).length > 0) {
    payload.inputs = spec.inputs;
  }
  const res = await fetch(url, {
    method: "POST",
    headers: {
      ...ghBaseHeaders(cfg, "application/vnd.github+json"),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    cf: { cacheTtl: 0, cacheEverything: false },
  });
  if (res.status === 204 || res.ok) {
    const extra = spec.inputs?.command ? ` (command=${spec.inputs.command})` : "";
    return `🚀 تم إطلاق ${spec.labelAr} بنجاح.\n• الملف: ${spec.workflowFile}${extra}\n• الفرع: ${cfg.branch}\n• الحالة: HTTP ${res.status}`;
  }
  const errText = await res.text().catch(() => "");
  const safeErr = maskSecrets(errText.slice(0, 200), cfg);
  return `⚠️ تعذر إطلاق ${spec.labelAr}.\n• الملف: ${spec.workflowFile}\n• HTTP ${res.status}: ${safeErr || "بدون تفاصيل"}`;
}

function parseJsonLines(text) {
  const rows = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const ln = raw.trim();
    if (!ln) continue;
    try {
      const obj = JSON.parse(ln);
      if (obj && typeof obj === "object") rows.push(obj);
    } catch {
      // Skip malformed line safely
    }
  }
  return rows;
}

async function handleStatus(cfg) {
  const [rcRes, digestRes] = await Promise.all([
    fetchGitHubJson(cfg, "lab/state/remote_control.json"),
    fetchGitHubJson(cfg, "lab/state/digest.json"),
  ]);

  if (!rcRes.ok && !digestRes.ok) {
    return `⚠️ تعذر قراءة ملفات الحالة من GitHub.\n• remote_control.json: HTTP ${rcRes.status}\n• digest.json: HTTP ${digestRes.status}`;
  }

  const rc = rcRes.data || {};
  const d = digestRes.data || {};
  const mb = d.metricsBreakdown || {};
  const realM = mb.realGamesMetrics || {};
  const edgeM = mb.edgeCasesMetrics || {};
  const sumM = d.summaryMetrics || {};
  const canary = d.canarySummary || {};
  const audit = d.auditChecks || {};
  const rev = d.scriptRev ?? rc.scriptRev ?? SCRIPT_REV;
  const paused = Boolean(rc.paused);
  const cont = Boolean(rc.continuousEnabled ?? rc.continuousMode ?? false);
  const lastTs = d.updatedAtUtc || d.completedAtUtc || d.timestampUtc || rc.updatedAtUtc || rc.updatedAt || rc.updatedUtc || "";

  const lines = [
    `📊 حالة المختبر المرجعي v${SCHEMA_VERSION} (rev ${rev})`,
    `• paused: ${paused ? "نعم ⏸" : "لا 🟢"} | continuousEnabled: ${cont ? "مفعّل ♾️" : "موقوف"}`,
    `• المباريات: ${d.completedGames ?? "-"}/${d.expectedGames ?? "-"} | الحالة: ${d.overallStatus ?? "-"}`,
    "",
    `🎯 الحقيقية (${realM.count ?? "-"}): CAPS=${fmtNum(realM.meanCaps)} | ACPL=${fmtNum(realM.meanAcpl)} | crit=${fmtNum(realM.criticalAccuracy)} | HP=${fmtPct(realM.horizonProtectedRatio)}`,
    `🧪 الحدّية (${edgeM.count ?? "-"}): CAPS=${fmtNum(edgeM.meanCaps)} | ACPL=${fmtNum(edgeM.meanAcpl)} | crit=${fmtNum(edgeM.criticalAccuracy)}`,
    `📈 الإجمالي (summaryMetrics): CAPS=${fmtNum(sumM.meanCaps)} | ACPL=${fmtNum(sumM.meanAcpl)}`,
    "",
    `• anchorOk: ${d.anchorOk ?? "-"} | canarySummary: ${canary.passed ?? "-"}/${canary.total ?? "-"} | auditChecks: ${audit.passedCount ?? "-"}/${audit.totalCount ?? "-"}`,
    `• آخر تحديث: ${formatCairoTime(lastTs)}`,
  ];
  return lines.join("\n");
}

async function handleToday(cfg) {
  const [digestRes, logRes, auditRes, tpRes] = await Promise.all([
    fetchGitHubJson(cfg, "lab/state/digest.json"),
    fetchGitHubRaw(cfg, "lab/state/learning_log.jsonl"),
    fetchGitHubJson(cfg, "lab/state/hourly_audit.json"),
    fetchGitHubJson(cfg, "lab/state/tuned_params.json"),
  ]);

  const todayKey = getCairoDateKey(new Date());
  const rows = logRes.ok ? parseJsonLines(logRes.text) : [];
  let trialsToday = 0;
  let mergesToday = 0;
  let rejectsToday = 0;
  for (const r of rows) {
    const ts = r.timestampUtc || r.updatedAtUtc || r.timestamp || "";
    if (!ts || getCairoDateKey(ts) !== todayKey) continue;
    trialsToday += 1;
    const dec = String(r.decision || "").toUpperCase();
    if (dec === "MERGED" || dec === "ACCEPTED" || dec === "PR_OPENED") {
      mergesToday += 1;
    } else if (dec === "REJECTED" || dec === "FAILED" || dec === "CRASHED") {
      rejectsToday += 1;
    }
  }

  const d = digestRes.data || {};
  const mb = d.metricsBreakdown || {};
  const realM = mb.realGamesMetrics || {};
  const edgeM = mb.edgeCasesMetrics || {};
  const ha = auditRes.data || {};
  const tp = tpRes.data || {};
  const cpLossCap = tp.params?.cpLossCap ?? d.tunedParamsUsed?.cpLossCap ?? d.tunedParamsUsed?.values?.cpLossCap ?? "-";
  const verdict = ha.verdict || "غير متاح";

  const lines = [
    `📅 ملخص اليوم (${todayKey} — القاهرة)`,
    `• التجارب: ${trialsToday} | الدمج/القبول: ${mergesToday} | الرفض: ${rejectsToday}`,
    `• cpLossCap: ${cpLossCap} | حكم المراجعة: ${verdict}`,
    "",
    `🎯 المقاييس الحقيقية (${realM.count ?? "-"}): CAPS=${fmtNum(realM.meanCaps)} | ACPL=${fmtNum(realM.meanAcpl)} | crit=${fmtNum(realM.criticalAccuracy)} | HP=${fmtPct(realM.horizonProtectedRatio)}`,
    `🧪 المقاييس الحدّية (${edgeM.count ?? "-"}): CAPS=${fmtNum(edgeM.meanCaps)} | ACPL=${fmtNum(edgeM.meanAcpl)} | crit=${fmtNum(edgeM.criticalAccuracy)}`,
  ];
  if (!logRes.ok) {
    lines.push(`⚠️ ملاحظة: تعذر قراءة learning_log.jsonl (HTTP ${logRes.status})`);
  }
  return lines.join("\n");
}

async function handleAudit(cfg) {
  const res = await fetchGitHubJson(cfg, "lab/state/hourly_audit.json");
  if (!res.ok || !res.data) {
    return `⚠️ تعذر قراءة lab/state/hourly_audit.json (HTTP ${res.status}).`;
  }
  const ha = res.data;
  const verdict = ha.verdict || "UNKNOWN";
  const ts = ha.checkedAtUtc || ha.updatedAtUtc || ha.timestampUtc || "";
  const summary = ha.summary || "لا يوجد ملخص.";
  const rawEvidence = Array.isArray(ha.suspicions) && ha.suspicions.length > 0
    ? ha.suspicions
    : Array.isArray(ha.deterministicFailures)
      ? ha.deterministicFailures
      : [];
  const evidence = rawEvidence.slice(0, 6);

  const lines = [
    `🔍 آخر مراجعة ساعية — ${verdict}`,
    `• الوقت: ${formatCairoTime(ts)}`,
    `• الملخص: ${summary}`,
  ];
  if (evidence.length > 0) {
    lines.push("", "الأدلة:");
    for (const item of evidence) {
      lines.push(`• ${String(item).slice(0, 220)}`);
    }
  } else {
    lines.push("• الأدلة: لا توجد شكوك أو أعطال مسجّلة.");
  }
  return lines.join("\n");
}

async function handleKeys(cfg) {
  let res = await fetchGitHubJson(cfg, "lab/state/keys_status.json");
  let sourceFile = "lab/state/keys_status.json";
  if (!res.ok) {
    res = await fetchGitHubJson(cfg, "lab/state/key_health.json");
    sourceFile = "lab/state/key_health.json";
  }
  if (!res.ok || !res.data) {
    return "🔑 لا يتوفر ملف حالة المفاتيح حالياً (keys_status.json أو key_health.json غير موجودين).\nاضغط زر «اختبار المفاتيح» لفحص جميع المفاتيح وإصدار تقرير فوري.";
  }

  const data = res.data;
  const ts = data.updatedAtUtc || data.checkedAtUtc || data.timestampUtc || "";
  const lines = [
    `🔑 حالة المفاتيح (${sourceFile})`,
    `• الوقت: ${formatCairoTime(ts)}`,
  ];

  const providers = data.providers || data.results || data;
  if (providers && typeof providers === "object") {
    let added = 0;
    for (const [key, val] of Object.entries(providers)) {
      if (["schemaVersion", "scriptRev", "updatedAtUtc", "checkedAtUtc", "timestampUtc", "summary"].includes(key)) {
        continue;
      }
      if (val && typeof val === "object") {
        const st = val.status || (val.ok === true ? "OK" : val.ok === false ? "FAIL" : "-");
        const code = val.httpCode || val.lastErrorCode || val.code || "";
        const model = val.workingModel || val.model || "";
        lines.push(`• ${key}: ${st}${code ? ` (HTTP ${code})` : ""}${model ? ` · ${model}` : ""}`);
      } else {
        lines.push(`• ${key}: ${String(val).slice(0, 120)}`);
      }
      added += 1;
      if (added >= 10) break;
    }
    if (added === 0 && typeof data.summary === "string") {
      lines.push(`• ${data.summary}`);
    }
  }
  lines.push("", "يمكنك دائماً الضغط على «اختبار المفاتيح» لإجراء فحص حيّ جديد.");
  return lines.join("\n");
}

async function handleTogglePause(cfg, paused) {
  if (!cfg.ghToken) {
    return "⚠️ لا يمكن تعديل remote_control.json لأن توكن GitHub (GITHUB_PAT / GH_PAT) غير مضبوط.";
  }
  const targetPath = "lab/state/remote_control.json";
  const meta = await fetchGitHubMeta(cfg, targetPath);
  if (!meta.ok && meta.status !== 404) {
    return `⛔ تم إلغاء التعديل لحماية الحالة: فشل GET لملف ${targetPath} (HTTP ${meta.status}: ${meta.error || "خطأ غير معروف"}).`;
  }

  let current = {};
  if (meta.ok && meta.content) {
    try {
      const parsed = JSON.parse(meta.content);
      if (parsed && typeof parsed === "object") current = parsed;
    } catch {
      return `⛔ تم إلغاء التعديل: محتوى ${targetPath} الحالي ليس JSON صالحاً.`;
    }
  }

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const updated = {
    ...current,
    schemaVersion: current.schemaVersion || SCHEMA_VERSION,
    scriptRev: current.scriptRev || SCRIPT_REV,
    paused: Boolean(paused),
    pauseReason: paused ? "telegram_pause_button" : "",
    updatedAt: nowIso,
    updatedAtUtc: nowIso,
    updatedUtc: nowIso,
    updatedBy: "cloudflare_worker",
  };
  const bodyText = `${JSON.stringify(updated, null, 2)}\n`;
  const commitMsg = `chore(remote-control): set paused=${paused ? "true" : "false"} via worker [skip ci]`;
  const putRes = await putGitHubFile(cfg, targetPath, bodyText, meta.status === 404 ? null : meta.sha, commitMsg);
  if (!putRes.ok) {
    return `⚠️ فشل تحديث ${targetPath} (HTTP ${putRes.status}: ${putRes.error || "خطأ غير معروف"}).`;
  }
  const shaNote = putRes.commitSha ? `\n• commit: ${putRes.commitSha.slice(0, 10)}` : "";
  return paused
    ? `⏸ تم تفعيل الإيقاف المؤقت (paused=true) في remote_control.json.${shaNote}\n• الوقت: ${formatCairoTime(nowIso)}`
    : `▶️ تم استئناف تشغيل المختبر (paused=false) في remote_control.json.${shaNote}\n• الوقت: ${formatCairoTime(nowIso)}`;
}

function buildMenuText(cfg) {
  return [
    `🎛 مركز قيادة ChessLab v${SCHEMA_VERSION} (rev ${SCRIPT_REV})`,
    `• المستودع: ${cfg.repo} (${cfg.branch})`,
    "استخدم الأزرار الثابتة بالأسفل أو الأوامر: /status /today /audit /keys /pause /resume /run_cycle /run_audit /test_keys /rollback",
  ].join("\n");
}

function resolveAction(rawText) {
  const txt = String(rawText || "").trim();
  if (!txt) return "";
  if (BUTTON_TO_ACTION[txt]) return BUTTON_TO_ACTION[txt];
  const firstToken = txt.split(/\s+/)[0].split("@")[0].toLowerCase();
  if (COMMAND_TO_ACTION[firstToken]) return COMMAND_TO_ACTION[firstToken];
  return "";
}

async function routeAction(action, cfg) {
  switch (action) {
    case "menu":
      return buildMenuText(cfg);
    case "status":
      return await handleStatus(cfg);
    case "today":
      return await handleToday(cfg);
    case "audit":
      return await handleAudit(cfg);
    case "keys":
      return await handleKeys(cfg);
    case "pause":
      return await handleTogglePause(cfg, true);
    case "resume":
      return await handleTogglePause(cfg, false);
    case "run_cycle":
    case "run_audit":
    case "test_keys":
    case "rollback":
      return await dispatchWorkflow(cfg, WORKFLOW_DISPATCH_MAP[action]);
    default:
      return buildMenuText(cfg);
  }
}

async function sendTelegramMessage(cfg, chatId, text) {
  if (!cfg.botToken || !chatId) return;
  const safeText = maskSecrets(text, cfg).slice(0, MAX_TELEGRAM_LEN);
  const url = `https://api.telegram.org/bot${cfg.botToken}/sendMessage`;
  await fetch(url, {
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

async function answerCallbackQuery(cfg, callbackQueryId, text = "") {
  if (!cfg.botToken || !callbackQueryId) return;
  const url = `https://api.telegram.org/bot${cfg.botToken}/answerCallbackQuery`;
  const payload = { callback_query_id: callbackQueryId };
  if (text) payload.text = maskSecrets(text, cfg).slice(0, 180);
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export default {
  async fetch(request, env, ctx) {
    const cfg = getConfig(env);
    const method = (request.method || "GET").toUpperCase();

    if (method === "GET" || method === "HEAD") {
      return new Response(
        JSON.stringify({
          ok: true,
          worker: "tele",
          scriptRev: SCRIPT_REV,
          repo: cfg.repo,
          branch: cfg.branch,
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-cache",
          },
        },
      );
    }

    if (method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    if (cfg.webhookSecret) {
      const provided = cleanEnvValue(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "");
      if (!timingSafeEqual(provided, cfg.webhookSecret)) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    let update = null;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    const cb = update?.callback_query || null;
    const msg = update?.message || cb?.message || null;
    const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id) : "";
    const fromId = cb?.from?.id !== undefined
      ? String(cb.from.id)
      : update?.message?.from?.id !== undefined
        ? String(update.message.from.id)
        : "";
    const rawText = cb ? String(cb.data || "") : String(update?.message?.text || "");

    if (!chatId) {
      return new Response("OK", { status: 200 });
    }

    if (cfg.allowedChat && (chatId !== cfg.allowedChat || (fromId && fromId !== cfg.allowedChat))) {
      return new Response("OK", { status: 200 });
    }

    const action = resolveAction(rawText);
    const work = (async () => {
      if (cb?.id) {
        await answerCallbackQuery(cfg, cb.id, "جاري التنفيذ...");
      }
      let reply = "";
      try {
        reply = await routeAction(action, cfg);
      } catch (err) {
        const msgErr = maskSecrets(err instanceof Error ? err.message : String(err), cfg);
        reply = `⚠️ حدث خطأ غير متوقع داخل الـ Worker: ${msgErr.slice(0, 240)}`;
      }
      await sendTelegramMessage(cfg, chatId, reply);
    })();

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(work);
      return new Response("OK", { status: 200 });
    }
    await work;
    return new Response("OK", { status: 200 });
  },
};
