import type { LabSuiteModeInfo } from './labTypes';

export const LAB_SCHEMA_VERSION = '8.0';
export const LAB_SCRIPT_REV = 800;
export const LAB_NOISE_MARGIN = 12.0;

export const LAB_SUITE_MODES: LabSuiteModeInfo[] = [
  { id: 'test_telegram', labelAr: 'فحص سريع', descAr: `تشغيل سلسلة ChessLab v${LAB_SCHEMA_VERSION} للتحقق من الحالة والأوامر`, fast: true },
  { id: 'continuous_batch', labelAr: `التشغيل المستمر (v${LAB_SCHEMA_VERSION})`, descAr: 'حلقة متتابعة: مباراة حية ← Oracle ← مراجعة ثلاثية بلا تعديل تلقائي', fast: false },
  { id: 'smoke', labelAr: 'فحص دخاني', descAr: 'تشغيل دورة تحقق سريعة للمحلل الحقيقي', fast: true },
  { id: 'core8', labelAr: 'مرجعي سريع', descAr: 'فحص أساسي عبر benchmark-suite.yml', fast: true },
  { id: 'anchor83', labelAr: 'مرجعي كامل', descAr: 'فحص كامل مقفل ببصمة SHA-256' },
];

export const LAB_REQUIRED_SUITE_MODE_IDS: string[] = LAB_SUITE_MODES.map((m) => m.id);

export const LAB_GITHUB_SECRETS_CHECKLIST = [
  { key: 'TELEGRAM_BOT_TOKEN', kind: 'Secret', required: true, note: 'توكن البوت من BotFather (يُضاف في GitHub Secrets وCloudflare Worker)' },
  { key: 'TELEGRAM_CHAT_ID', kind: 'Secret', required: true, note: 'معرّف المحادثة الرقمي الصريح (بدون مسافات)' },
  { key: 'GEMINI_API_KEYS', kind: 'Secret', required: true, note: 'جميع مفاتيح Gemini الستة مفصولة بفواصل أو سطر جديد (مع دعم GEMINI_API_KEY_1..6)' },
  { key: 'GROQ_API_KEY', kind: 'Secret', required: false, note: 'المراجعة التشغيلية والتدقيق المتبادل مع OpenRouter' },
  { key: 'OPENROUTER_API_KEY', kind: 'Secret', required: false, note: 'المراجعة التشغيلية والتدقيق المتبادل مع Groq' },
  { key: 'GH_PAT', kind: 'Secret', required: true, note: 'لتحديث control.json وإطلاق chesslab-loop.yml من Worker (صلاحيتا Contents + Actions)' },
  { key: 'CLOUDFLARE_API_TOKEN', kind: 'Secret', required: false, note: 'جاهز لنشر Worker عبر deploy-worker.yml (لا تطبعه أو تغيّره)' },
  { key: 'CLOUDFLARE_ACCOUNT_ID', kind: 'Secret', required: false, note: 'جاهز لنشر Worker عبر deploy-worker.yml (لا تطبعه أو تغيّره)' },
];
