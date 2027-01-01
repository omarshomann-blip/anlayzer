# ChessLab V9 — Size Optimization & Review Package Audit

- **هدف التحسين:** تقليص حجم حزمة المراجعة `chesslab-v9-hardening-review.zip` بصورة حقيقية ومدروسة دون حذف أي ملف أصلي مطلوب أو المساس بالبناء أو الاختبارات أو ملفات Phase 1–4 المحمية.

---

## 1. خط الأساس (Workspace & Build)

| المقياس | القيمة المقيسة |
|---|---:|
| حجم مساحة العمل (باستثناء `node_modules` و`.git`) | **`26,193,365 B` (`24.98 MB`)** |
| حجم Build الأساسي قبل Phase 5 (`index-BMdMjKFG.js`) | `4,747,036 B` خام / `1,252,510 B` gzip |
| حجم Build بعد Phase 6 (`index-CfWIyqah.js`) | `1,382,566 B` خام / `402,439 B` gzip |
| حجم Build بعد Hardening (`index-BF_OrFs6.js`) | **`1,389,625 B` خام (`-70.7%`)** / **`404,860 B` gzip (`-67.7%`)** |
| حزمة `V9AnalysisPanel` المحمَّلة كسولًا | `38.80 kB` خام / `8.10 kB` gzip |
| إجمالي `dist/` (`22` chunks + Stockfish WASM) | `7,317,666 B` (`6.98 MB`) |
| زمن البناء (`npm run build`) | **`1.25s`** |
| حجم حزمة المراجعة السابقة (`chesslab-v9-phase6-review.zip`) | **`2,423,708 B`** (`282` ملفًا) |

---

## 2. أكبر المجلدات في مساحة العمل

| المجلد | الحجم (Bytes) | الحالة |
|---|---:|---|
| `<root>` | `7,273,270` | يحتوي حزم Phase 5/6 السابقة (`~7.1 MB` — مستبعدة من ZIP الجديد) |
| `.aistudio` | `5,325,735` | لقطات وسجلات منصة داخلية (مستبعدة من ZIP الجديد) |
| `src` | `5,025,200` | يضم `labBundle.ts` (`2.60 MB`) و`backendBundle.ts` (`618 KB`) المولّدين آليًا |
| `lab` | `3,807,631` | يضم أرشيف الاسترداد المحمي `results_phase6_archive_20261231.zip` (`2.28 MB`) |
| `public` | `2,316,665` | يضم `stockfish-19-lite-single.wasm` (`1.85 MB`) و`public/assets/aistudio/` (`420 KB`) |
| `scripts` | `834,234` | سكربتات Python المرجعية والتحقق |
| `.chesslab-sync` | `752,628` | نقاط تحقق محمية (مستبعدة من ZIP الجديد) |
| `v9` | `550,772` | العقود + الاختبارات + التقارير + Manifests |

---

## 3. الملفات المكررة والأرشيفات المفحوصة

1. **تطابق أرشيف البيانات بنسبة 100%:**
   - `chesslab-v9-phase6-data-archive.zip` (`2,282,708 B`) و`lab/archive/results_phase6_archive_20261231.zip` (`2,282,708 B`) يحتويان نفس الـ`16` عنصرًا ببصمة SHA-256 متطابقة (`identical_entries=True`).
   - أُبقي الأصل على القرص (احترامًا لقاعدة عدم حذف ملفات الأصل دون تفويض)، واستُبعد كلاهما من حزمة المراجعة الجديدة.
2. **الحزم المولَّدة آليًا (محفوظة على القرص لأن التطبيق يبني بها، ومستبعدة من حزمة المراجعة الخفيفة):**
   - `src/components/lab/labBundle.ts`: `2,602,014 B` خام (`610,566 B` مضغوطًا في ZIP Phase 6).
   - `src/review/backendBundle.ts`: `618,480 B` خام (`161,543 B` مضغوطًا في ZIP Phase 6).
   - سبب الاستبعاد: مولَّدة آليًا من `scripts/build_bundles.py` (ممنوع قراءتها أو تعديلها يدويًا وفق `AGENTS.md`).
3. **الوسائط والمستندات غير المستخدمة في `public/assets/aistudio/` (محفوظة على القرص، ومستبعدة من حزمة المراجعة):**
   - `Screenshot_____-__-__-__-__-__-___40deb401b9ffe8e1df2f1cc5ba480b12_c7f3a3ad.jpg`: `255,079 B` خام (`209,137 B` مضغوطًا) — `0` مراجع برمجية في المشروع.
   - `1_b66def8c.md`, `latest_prompt_*.md`, `ChessLab_ZIP_Manifest_41b825d8.json` — مرفقات تاريخية غير مستخدمة برمجيًا.
   - `mammoth_book_part2_pgn_3306a19f.txt` (`74,268 B`) — مصدر خام تم توليده بالفعل داخل `src/review/mammoth63Data.ts`.
4. **ملفات مكررة نصيًا حرفيًا:**
   - `lab/prompts/4.md` و`lab/prompts/latest_prompt.md` متطابقان (`86,745 B` لكل منهما، `sha256: 47486f6da3a9...`). حُفظا على القرص، واستُبعدت النسخة المكررة `lab/prompts/4.md` فقط من حزمة المراجعة.
5. **المخرجات المؤقتة والمخلفات:**
   - أُزيل مجلد `.playwright-cli/` المؤقت بعد اكتمال فحص المتصفح.
   - كل الاستبعادات مسجلة كاملةً بالحجم والبصمة (SHA-256) والسبب داخل `CHESSLAB_HARDENING_PACKAGE_MANIFEST.json`.
   - يُراجع الحجم الفعلي النهائي لـ`chesslab-v9-hardening-review.zip` ونسبة التخفيض الدقيقة مقابل `2,423,708 B` في `v9/manifests/hardening_manifest.json` و`v9/HARDENING_STATUS.json`.
