import React, { useRef, useState } from 'react';
import { SAMPLE_GAMES } from '../engine/chessLogic';
import { ChessComArchivedGame, fetchChessComMonthArchive } from '../engine/chessComImport';
import { Download, FileUp, Grid3X3, Sparkles, X } from 'lucide-react';

interface InputModalProps {
  open: boolean;
  defaultChessComUsername?: string;
  onClose: () => void;
  onLoadPgn: (pgn: string) => string | null;
  onLoadFen: (fen: string) => string | null;
  onStartManualBoard: () => void;
  onSaveChessComUsername?: (username: string) => void;
}

type InputTab = 'pgn' | 'chesscom' | 'fen' | 'file' | 'samples';

export const InputModal: React.FC<InputModalProps> = ({
  open,
  defaultChessComUsername = 'omarshoman1',
  onClose,
  onLoadPgn,
  onLoadFen,
  onStartManualBoard,
  onSaveChessComUsername,
}) => {
  const now = new Date();
  const [tab, setTab] = useState<InputTab>('pgn');
  const [pgnText, setPgnText] = useState('');
  const [fenText, setFenText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  // Chess.com archive importer state
  const [ccUser, setCcUser] = useState(defaultChessComUsername || 'omarshoman1');
  const [ccYear, setCcYear] = useState(now.getUTCFullYear());
  const [ccMonth, setCcMonth] = useState(now.getUTCMonth() + 1);
  const [ccLoading, setCcLoading] = useState(false);
  const [ccGames, setCcGames] = useState<ChessComArchivedGame[]>([]);

  if (!open) return null;

  const handleSubmitPgn = (e: React.FormEvent) => {
    e.preventDefault();
    const err = onLoadPgn(pgnText);
    if (err) {
      setError(err);
    } else {
      setError(null);
      onClose();
    }
  };

  const handleSubmitFen = (e: React.FormEvent) => {
    e.preventDefault();
    const err = onLoadFen(fenText);
    if (err) {
      setError(err);
    } else {
      setError(null);
      onClose();
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const err = onLoadPgn(text);
      if (err) {
        setError(err);
      } else {
        setError(null);
        onClose();
      }
    } catch {
      setError('تعذر قراءة ملف PGN المختار.');
    }
  };

  const handleFetchChessCom = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setCcLoading(true);
    try {
      onSaveChessComUsername?.(ccUser.trim() || 'omarshoman1');
      const games = await fetchChessComMonthArchive(ccUser, ccYear, ccMonth);
      setCcGames(games);
    } catch (err) {
      setCcGames([]);
      setError(err instanceof Error ? err.message : 'تعذر جلب مباريات Chess.com.');
    } finally {
      setCcLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="input-modal-title"
    >
      <div className="w-full max-w-xl bg-white dark:bg-[#18222D] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] shadow-xl overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 dark:border-[#253240]">
          <h2 id="input-modal-title" className="text-sm font-bold text-slate-900 dark:text-slate-100">
            إدخال أو استيراد مباراة شطرنج
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="إغلاق نافذة الإدخال"
            className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Method Tabs */}
        <div className="flex items-center gap-1 px-4 pt-3 border-b border-slate-200 dark:border-[#253240] overflow-x-auto">
          {(
            [
              { id: 'pgn', label: 'لصق PGN' },
              { id: 'chesscom', label: 'Chess.com' },
              { id: 'fen', label: 'وضعية FEN' },
              { id: 'file', label: 'رفع ملف .pgn' },
              { id: 'samples', label: 'مباريات نموذجية' },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTab(t.id);
                setError(null);
              }}
              className={`px-3 py-2 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap ${
                tab === t.id
                  ? 'border-emerald-700 text-emerald-700 dark:text-emerald-400'
                  : 'border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="p-4 space-y-4">
          {error && (
            <div className="p-2.5 bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-[3px] text-xs text-rose-800 dark:text-rose-200">
              {error}
            </div>
          )}

          {tab === 'pgn' && (
            <form onSubmit={handleSubmitPgn} className="space-y-3">
              <label htmlFor="pgn-textarea" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                الصق نص المباراة بصيغة PGN:
              </label>
              <textarea
                id="pgn-textarea"
                rows={7}
                dir="ltr"
                value={pgnText}
                onChange={(e) => setPgnText(e.target.value)}
                placeholder={'1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 ...'}
                className="w-full p-2.5 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600"
              />
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    onStartManualBoard();
                    onClose();
                  }}
                  className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#212D3A]"
                >
                  <Grid3X3 className="w-3.5 h-3.5" />
                  تفريغ الرقعة للإدخال اليدوي
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[3px]"
                >
                  تحميل المباراة
                </button>
              </div>
            </form>
          )}

          {tab === 'chesscom' && (
            <div className="space-y-3">
              <form onSubmit={handleFetchChessCom} className="space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                      اسم اللاعب في Chess.com
                    </label>
                    <input
                      type="text"
                      dir="ltr"
                      value={ccUser}
                      onChange={(e) => setCcUser(e.target.value)}
                      placeholder="omarshoman1"
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                      السنة
                    </label>
                    <input
                      type="number"
                      min={2007}
                      max={2100}
                      dir="ltr"
                      value={ccYear}
                      onChange={(e) => setCcYear(Number(e.target.value))}
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                      الشهر
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={12}
                      dir="ltr"
                      value={ccMonth}
                      onChange={(e) => setCcMonth(Number(e.target.value))}
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={ccLoading}
                  className="w-full flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-[3px]"
                >
                  <Download className="w-3.5 h-3.5" />
                  {ccLoading ? 'جاري جلب الأرشيف...' : 'جلب آخر مباريات الشهر'}
                </button>
              </form>

              {ccGames.length > 0 && (
                <div className="max-h-56 overflow-y-auto space-y-1.5 border-t border-slate-200 dark:border-[#253240] pt-2.5">
                  {ccGames.slice(0, 20).map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      onClick={() => {
                        const err = onLoadPgn(g.pgn);
                        if (err) {
                          setError(err);
                        } else {
                          onClose();
                        }
                      }}
                      className="w-full text-right px-3 py-2 bg-slate-50 dark:bg-[#111820] hover:bg-emerald-50 dark:hover:bg-emerald-950/40 border border-slate-200 dark:border-[#253240] rounded-[3px] flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900 dark:text-slate-100 truncate font-mono-ltr">
                          {g.white} vs {g.black}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          {g.date} {g.eco ? `· ${g.eco}` : ''}
                        </div>
                      </div>
                      <span className="font-mono-ltr font-bold text-emerald-700 dark:text-emerald-400 shrink-0">
                        {g.result}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'fen' && (
            <form onSubmit={handleSubmitFen} className="space-y-3">
              <label htmlFor="fen-input" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                أدخل نص الوضعية بصيغة FEN:
              </label>
              <input
                id="fen-input"
                type="text"
                dir="ltr"
                value={fenText}
                onChange={(e) => setFenText(e.target.value)}
                placeholder="rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1"
                className="w-full p-2.5 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600"
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                بعد تحميل وضعية FEN يمكنك تحريك القطع يدوياً على الرقعة ثم تشغيل التحليل الكامل.
              </p>
              <div className="flex justify-end">
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[3px]"
                >
                  تحميل الوضعية
                </button>
              </div>
            </form>
          )}

          {tab === 'file' && (
            <div className="space-y-3 py-4 text-center">
              <input
                ref={fileRef}
                type="file"
                accept=".pgn,text/plain"
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="inline-flex items-center gap-2 px-4 py-3 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[3px]"
              >
                <FileUp className="w-4 h-4" />
                اختر ملف PGN من جهازك
              </button>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                يدعم ملفات ‎.pgn القياسية من جميع تطبيقات ومواقع الشطرنج.
              </p>
            </div>
          )}

          {tab === 'samples' && (
            <div className="space-y-2">
              {SAMPLE_GAMES.map((sample) => (
                <button
                  key={sample.id}
                  type="button"
                  onClick={() => {
                    onLoadPgn(sample.pgn);
                    onClose();
                  }}
                  className="w-full text-right p-3 bg-slate-50 dark:bg-[#111820] hover:bg-emerald-50 dark:hover:bg-emerald-950/40 border border-slate-200 dark:border-[#253240] rounded-[3px] transition-colors flex items-center justify-between gap-3"
                >
                  <div>
                    <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                      {sample.title}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      {sample.subtitle}
                    </div>
                  </div>
                  <Sparkles className="w-4 h-4 text-emerald-600 shrink-0" />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
