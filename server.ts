import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT) || 3000;

interface ExplainMoveBody {
  fen: string;
  moveSan: string;
  bestMoveSan: string | null;
  classification: string;
  evalBeforeText: string;
  evalAfterText: string;
  winLoss: number;
  pvSan: string[];
  tacticalTags: string[];
  color: 'w' | 'b';
}

const CLASSIFICATION_AR: Record<string, string> = {
  book: 'كتابية',
  brilliant: 'رائعة (!!)',
  great: 'عظيمة (!)',
  best: 'الأفضل',
  excellent: 'ممتازة',
  good: 'جيدة',
  inaccuracy: 'غير دقيقة (?!) ',
  mistake: 'خطأ (?)',
  miss: 'فرصة ضائعة',
  blunder: 'خطأ فادح (??)',
};

let cachedAiClient: GoogleGenAI | null = null;
function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  if (!cachedAiClient) {
    cachedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedAiClient;
}

app.post('/api/explain-move', async (req, res) => {
  const ai = getAiClient();
  if (!ai) {
    res.status(503).json({ error: 'GEMINI_NOT_CONFIGURED' });
    return;
  }

  const body = req.body as Partial<ExplainMoveBody>;
  if (!body || typeof body.fen !== 'string' || typeof body.moveSan !== 'string') {
    res.status(400).json({ error: 'INVALID_PAYLOAD' });
    return;
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const playerAr = body.color === 'w' ? 'الأبيض' : 'الأسود';
    const clsAr = CLASSIFICATION_AR[body.classification ?? 'good'] ?? body.classification;
    const pvList = Array.isArray(body.pvSan) ? body.pvSan.slice(0, 6).join(' ') : '';
    const tagsList = Array.isArray(body.tacticalTags) && body.tacticalTags.length > 0
      ? body.tacticalTags.join('، ')
      : 'لا توجد وسوم إضافية';

    const prompt = [
      `وضعية FEN: ${body.fen}`,
      `اللاعب: ${playerAr}`,
      `النقلة الملعوبة: ${body.moveSan}`,
      `تصنيف النقلة: ${clsAr}`,
      `التقييم قبل النقلة: ${body.evalBeforeText ?? '0.0'}`,
      `التقييم بعد النقلة: ${body.evalAfterText ?? '0.0'}`,
      `خسارة احتمال الفوز: ${Number(body.winLoss ?? 0).toFixed(1)}%`,
      `أفضل نقلة من Stockfish: ${body.bestMoveSan ?? 'غير متوفرة'}`,
      `أفضل خط PV من Stockfish: ${pvList || 'غير متوفر'}`,
      `الوسوم التكتيكية المستخرجة: ${tagsList}`,
    ].join('\n');

    const interactionPromise = ai.interactions.create({
      model: 'gemini-3.5-flash-lite',
      system_instruction:
        'أنت مدرب شطرنج محترف تشرح باللغة العربية الفصحى الواضحة والمختصرة (من جملتين إلى أربع جمل فقط). ' +
        'قواعد صارمة: اشرح سبب تصنيف النقلة بالاعتماد الحصري على بيانات Stockfish والوسوم التكتيكية الممررة لك. ' +
        'يُمنع منعاً باتاً اختراع أو ذكر أي نقلة شطرنجية ليست موجودة نصاً في النقلة الملعوبة أو أفضل نقلة أو خط PV الممرر في الرسالة. ' +
        'اذكر النقلات الجبرية بالصيغة اللاتينية كما وردت تماماً.',
      input: prompt,
      generation_config: {
        thinking_level: 'minimal',
      },
      store: false,
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('GEMINI_TIMEOUT')), 20000);
    });

    const interaction = await Promise.race([interactionPromise, timeoutPromise]);

    const text = interaction.output_text?.trim();
    if (!text) {
      res.status(502).json({ error: 'EMPTY_GEMINI_RESPONSE' });
      return;
    }

    res.json({ text, source: 'gemini' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'GEMINI_UPSTREAM_FAILED';
    res.status(502).json({ error: msg });
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
