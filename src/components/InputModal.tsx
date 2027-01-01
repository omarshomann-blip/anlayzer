import React, { useEffect, useRef, useState } from 'react';
import { SAMPLE_GAMES } from '../engine/chessLogic';
import {
  fetchRecentGamesByPlatform,
  type ImportedGameItem,
  type ImportPlatform,
  loadRecentImporterUsers,
  saveRecentImporterUser,
} from '../engine/gameImporter';
import { Download, FileUp, Grid3X3, Sparkles, X, Zap } from 'lucide-react';

interface InputModalProps {
  open: boolean;
  defaultChessComUsername?: string;
  onClose: () => void;
  onLoadPgn: (pgn: string) => string | null;
  onAnalyzePgnViaGitHub?: (pgn: string) => void;
  onLoadFen: (fen: string) => string | null;
  onStartManualBoard: () => void;
  onSaveChessComUsername?: (username: string) => void;
}

type InputTab = 'importer' | 'pgn' | 'fen' | 'file' | 'samples';

export const InputModal: React.FC<InputModalProps> = ({
  open,
  defaultChessComUsername = 'omarshoman1',
  onClose,
  onLoadPgn,
  onAnalyzePgnViaGitHub,
  onLoadFen,
  onStartManualBoard,
  onSaveChessComUsername,
}) => {
  const [tab, setTab] = useState<InputTab>('importer');
  const [pgnText, setPgnText] = useState('');
  const [fenText, setFenText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  // Unified Chess.com & Lichess importer state
  const [platform, setPlatform] = useState<ImportPlatform>('chesscom');
  const [recentUsers, setRecentUsers] = useState(() => loadRecentImporterUsers());
  const [username, setUsername] = useState(defaultChessComUsername || 'omarshoman1');
  const [fetching, setFetching] = useState(false);
  const [games, setGames] = useState<ImportedGameItem[]>([]);

  useEffect(() => {
    if (open) {
      const saved = loadRecentImporterUsers();
      setRecentUsers(saved);
    }
  }, [open]);

  if (!open) return null;

  const switchPlatform = (nextPlatform: ImportPlatform) => {
    setPlatform(nextPlatform);
    setError(null);
    setGames([]);
    const list = recentUsers[nextPlatform];
    if (list.length > 0) {
      setUsername(list[0]);
    } else if (nextPlatform === 'chesscom') {
      setUsername(defaultChessComUsername || 'omarshoman1');
    } else {
      setUsername('');
    }
  };

  const handleFetchGames = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setFetching(true);
    try {
      const cleanUser = username.trim();
      const updated = saveRecentImporterUser(platform, cleanUser);
      setRecentUsers(updated);
      if (platform === 'chesscom' && cleanUser) {
        onSaveChessComUsername?.(cleanUser);
      }
      const fetched = await fetchRecentGamesByPlatform(platform, cleanUser, 20);
      setGames(fetched);
    } catch (err) {
      setGames([]);
      setError(err instanceof Error ? err.message : 'تعذر جلب المباريات.');
    } finally {
      setFetching(false);
    }
  };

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
              { id: 'importer', label: 'سحب المباريات' },
              { id: 'pgn', label: 'لصق PGN' },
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

          {tab === 'importer' && (
            <div className="space-y-3" data-testid="game-importer-panel">
              {/* Platform Toggle */}
              <div className="grid grid-cols-2 gap-1.5 bg-slate-100 dark:bg-[#111820] p-1 rounded-[3px]">
                <button
                  type="button"
                  onClick={() => switchPlatform('chesscom')}
                  className={`py-1.5 text-xs font-semibold font-mono-ltr rounded-[2px] transition-colors ${
                    platform === 'chesscom'
                      ? 'bg-emerald-700 text-white'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-[#1E2B38]'
                  }`}
                >
                  Chess.com
                </button>
                <button
                  type="button"
                  onClick={() => switchPlatform('lichess')}
                  className={`py-1.5 text-xs font-semibold font-mono-ltr rounded-[2px] transition-colors ${
                    platform === 'lichess'
                      ? 'bg-emerald-700 text-white'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-[#1E2B38]'
                  }`}
                >
                  Lichess
                </button>
              </div>

              <form onSubmit={handleFetchGames} className="space-y-2">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300">
                  اسم المستخدم في {platform === 'chesscom' ? 'Chess.com' : 'Lichess'} (مجاني بدون مفتاح API):
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    dir="ltr"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={platform === 'chesscom' ? 'omarshoman1' : 'DrNykterstein'}
                    className="flex-1 min-w-0 px-2.5 py-2 text-xs font-mono bg-slate-50 dark:bg-[#111820] border border-slate-300 dark:border-[#2C3B4B] rounded-[3px] text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600"
                  />
                  <button
                    type="submit"
                    disabled={fetching || !username.trim()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-[3px] shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {fetching ? 'جارٍ الجلب...' : 'جلب آخر 20'}
                  </button>
                </div>

                {/* Recent saved usernames */}
                {recentUsers[platform].length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">الأخيرة:</span>
                    {recentUsers[platform].map((u) => (
                      <button
                        key={u}
                        type="button"
                        onClick={() => setUsername(u)}
                        className="px-2 py-0.5 text-[10px] font-mono-ltr bg-slate-100 dark:bg-[#111820] border border-slate-200 dark:border-[#273545] rounded-[2px] text-slate-700 dark:text-slate-200 hover:border-emerald-600"
                      >
                        {u}
                      </button>
                    ))}
                  </div>
                )}
              </form>

              {games.length > 0 && (
                <div className="max-h-64 overflow-y-auto space-y-1.5 border-t border-slate-200 dark:border-[#253240] pt-2.5">
                  {games.map((g) => (
                    <div
                      key={g.id}
                      className="px-3 py-2 bg-slate-50 dark:bg-[#111820] border border-slate-200 dark:border-[#253240] rounded-[3px] flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={`text-[10px] font-bold px-1.5 py-0.5 rounded-[2px] shrink-0 ${
                              g.outcome === 'win'
                                ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
                                : g.outcome === 'loss'
                                  ? 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300'
                                  : 'bg-slate-200 dark:bg-[#23303E] text-slate-700 dark:text-slate-200'
                            }`}
                          >
                            {g.outcome === 'win' ? 'فوز' : g.outcome === 'loss' ? 'خسارة' : 'تعادل'}
                          </span>
                          <span className="font-semibold text-slate-900 dark:text-slate-100 truncate font-mono-ltr" dir="ltr">
                            vs {g.opponent}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                          {g.timeControl} · {g.opening} · {g.date}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const err = onLoadPgn(g.pgn);
                          if (err) {
                            setError(err);
                            return;
                          }
                          onClose();
                          if (onAnalyzePgnViaGitHub) {
                            onAnalyzePgnViaGitHub(g.pgn);
                          }
                        }}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-[11px] font-semibold bg-emerald-700 hover:bg-emerald-800 text-white rounded-[2px] shrink-0"
                      >
                        <Zap className="w-3 h-3" />
                        تحليل
                      </button>
                    </div>
                  ))}
                </div>
              )}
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
