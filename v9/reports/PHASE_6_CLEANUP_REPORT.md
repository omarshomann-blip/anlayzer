# ChessLab V9 — Phase 6 Repository Cleanup & Archival Report

- **الحالة:** **COMPLETED & VERIFIED**
- **حجم مساحة العمل قبل التنظيف:** `59,021,620 B` (`56.29 MB`)
- **حجم مساحة العمل بعد التنظيف:** `32,384,273 B` (`30.88 MB`)
- **صافي التوفير:** **`26,637,347 B` (`-45.1%`)**
- **حالة مجلد `results/`:** محفوظ فارغًا (`resultsDirPreservedEmpty: true`)
- **مخلفات كاش مؤقتة محذوفة:** `cacheDeleted: []` (لم يُرصد كاش قديم)

---

## 1. التحقق المسبق من GitHub قبل الحذف

- **المستودع:** `https://github.com/omarshomann-blip/anlayzer` (الفرع `main`)
- **نتيجة التحقق:** **`15/15` ملفًا مطابقًا بايتًا ببايت (`HTTP 200` + مطابقة SHA-256 كاملة)** عبر `raw.githubusercontent.com`.
- **فحص الاعتمادات البرمجية:** `0` مراجع نشطة في الشيفرة المصدرية لأي ملف من ملفات `results/*.json` (المرجع الوحيد هو Manifest تاريخي ثابت في `public/assets/aistudio/ChessLab_ZIP_Manifest_41b825d8.json`).

---

## 2. أرشيفات الاسترداد المتحقق منها (CRC + فك ضغط + SHA-256 لكل ملف)

| الأرشيف | المسار | الحجم (Bytes) | SHA-256 |
|---|---|---:|---|
| أرشيف المستودع | `lab/archive/results_phase6_archive_20261231.zip` | `2,282,708` | `e2c0250bc02eba89f503c8ee989b11acf64632c83138381ec27ae2a85a3980b7` |
| Manifest الأرشيف | `lab/archive/results_phase6_archive_manifest.json` | `4,142` | — |
| حزمة التسليم المستقلة للبيانات | `chesslab-v9-phase6-data-archive.zip` | `2,282,708` | `e2421c1271fc7595a40716e063f46be6c4a80a6a6032b5a8a84feab687ec9926` |

> إجمالي حجم الملفات الخام قبل الضغط: `31,206,905 B` → بعد الضغط (`ZIP_DEFLATED`, level 9): `2,282,708 B`.

---

## 3. قائمة ملفات `results/` الـ15 المؤرشفة والمحذوفة محليًا

| # | المسار | الحجم (Bytes) | SHA-256 | GitHub `main` |
|---:|---|---:|---|---|
| 1 | `results/bench_1797764208748_fv7f1y.json` | `3,135,033` | `1ed948a68f56e7fece8d1840a985226cb3e43ae6a1ee1b89199f90681536c1e9` | `HTTP 200` / مطابقة |
| 2 | `results/bench_1797850557333_qdjrx6.json` | `3,242,468` | `e6ace7fa1239ce8d0864b210260eb7d6ebb9edd22f0dd4637e3cc1bdd508aa01` | `HTTP 200` / مطابقة |
| 3 | `results/bench_1797851798680_mfjia3.json` | `3,408,363` | `3d18d48d4fc1f92d9d62c83fd1994216c884ccff8b096429c5d96b4ab1f2a055` | `HTTP 200` / مطابقة |
| 4 | `results/bench_1797855222951_vh9qc9.json` | `3,574,524` | `37dbe21d64b2d147298d21cb5f47a33abd5ac620c7c95985376befca655ce25b` | `HTTP 200` / مطابقة |
| 5 | `results/bench_1797860602022_k7kh4b.json` | `3,578,269` | `953d71a2e965dce75238b2e4e2af668aff6400aa7745cb750dbe81a3cb2b02f4` | `HTTP 200` / مطابقة |
| 6 | `results/bench_1797936400168_qatc5a.json` | `3,567,865` | `98155ce1887be23993d21280ae696fffc6ed13d9fe30e41a4fbc384b0d2c115d` | `HTTP 200` / مطابقة |
| 7 | `results/bench_1797941315602_g1dffy.json` | `3,661,738` | `c3f05013e097ba244b40249e0f2fe65960266de3f6e4dccc80cc1eb61a46af32` | `HTTP 200` / مطابقة |
| 8 | `results/bench_1797947420386_mzmady.json` | `3,821,126` | `9030cc33f20b9e8ed1440d99ff488d923a88c2f33597f7b399ae0169ece696f4` | `HTTP 200` / مطابقة |
| 9 | `results/job_1797582709177_lxv9ap.json` | `137,786` | `9b8ab15379e82c9e413d5d653468d5ef0ab116368364c5e4b30c69ea20753ae6` | `HTTP 200` / مطابقة |
| 10 | `results/job_1797585640113_ur3dbm.json` | `363,837` | `fe1bdecdcab89c6c70af9daf3e328cfa7f4279827def18a0383c16ed2973cbf1` | `HTTP 200` / مطابقة |
| 11 | `results/job_1797691813659_gzo6q7.json` | `385,719` | `353bdd8cf8e3090d3dd7db2b9d2045512e6fd92715e5095920f0964b8674fb75` | `HTTP 200` / مطابقة |
| 12 | `results/job_1797693213557_fte3rw.json` | `951,630` | `7664863af2a5a5fdbcf80e46f0a811ed8c4b24045a0c7b2a01230046e1d764f8` | `HTTP 200` / مطابقة |
| 13 | `results/job_1797694720352_cicmuu.json` | `534,222` | `c7eb23c0ad57d9f6c59b66d4335406c737c17c1542702094258329b0c7cc0161` | `HTTP 200` / مطابقة |
| 14 | `results/job_1797704076455_7dw2en.json` | `489,190` | `ea0e181a2ae4f3d87a42ad3c8dbf7c93121dde87c56d6d9be7363064c48bafa0` | `HTTP 200` / مطابقة |
| 15 | `results/job_1798506256166_i5w339.json` | `355,135` | `b8a090ba24215997e93533e25b9739adfb48220dda5c8aac7261052ac3b30f23` | `HTTP 200` / مطابقة |

---

## 4. المسارات المحمية التي لم تُمس

- ملفات Phase 1–4 داخل `v9/`: **`57/57` مطابقة لبصمة SHA-256 الأساسية** (`missing=0, changed=0`).
- لم يُعدَّل أو يُحذف أي من: `AGENTS.md`, `PROTECTED_PATHS.txt`, `tuned_params.json`, ملفات Anchor/Holdout، `lab/state/**`, الملفات القديمة في `lab/archive/pre_v8`, `labBundle.ts`, `backendBundle.ts`, `public/stockfish/stockfish-19-lite-single.wasm`, `.chesslab-sync/checkpoints/`, `.aistudio/**`, `package.json`, `bun.lock`, `.github/workflows/**`.
- حُذفت آثار التحقق المؤقتة في `.playwright-cli/` بعد انتهاء فحص المتصفح.
