# INTPRO — Elektron shartnoma moduli: 1-bosqich audit va implementatsiya rejasi

Sana: 2026-11-27 · Manba: `github.com/uznemo80-ux/REVIT_MINI_APP`, `main` @ `a2ac572`
Holat: **faqat tahlil va reja. Kodga hali o'zgartirish kiritilmagan.**

---

## 1. Mavjud loyiha — audit natijasi

### 1.1 Arxitektura
| Qatlam | Hozirgi holat |
|---|---|
| Server | Bitta jarayon: `server.js` (~12 600 qator, Express 4). `npm start` → `node server.js`. |
| Bot | `bot.js` (Telegraf 4, **polling**). `server.js` uni `require('./bot')` qiladi, ya'ni bot va server **bitta Railway servisida** ishlaydi. |
| Frontend | `public/` statik (vanilla JS, build yo'q). `public/app.js` (~23 500 qator) — Mini App va admin panel bitta faylda. |
| Modul namunasi | **Equipment (Jihozlar)** — ajratilgan modul: `equipmentApi.js` (backend, `mount(app, deps)`), `public/equipmentUi.js` / `equipmentAdminUi.js` (frontend, `window.*` obyekti), `migrations/004..007_*.sql`. Yangi modul aynan shu namunada quriladi. |
| API uslubi | Deyarli barcha endpointlar `POST`, `initData` body ichida. Javob: `{ ok, error }`. |
| Hosting | Railway. Repoda `railway.json`/`Procfile` yo'q — Railway `npm start` ni avtomatik ishlatadi. |

### 1.2 Database
- PostgreSQL, `pg` Pool. Sxema 3 manbadan yig'iladi: `schema.sql` (yangi baza uchun), `server.js` ichidagi `initExtendedTables()` (`CREATE ... IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`), va `migrations/*.sql`.
- `runSqlMigrations()` (`server.js:1960`) `migrations/NNN_*.sql` fayllarini tartib bilan **bir marta** qo'llaydi va `app_migrations` jadvalida belgilaydi; har fayl o'z `BEGIN/COMMIT`iga ega. **Yangi jadvallar shu mexanizm orqali qo'shiladi** (`migrations/008_contracts.sql`).
- Asosiy jadvallar: `users` (telegram_id UNIQUE, first/last_name, phone, `access_until` / `access_started_at` / `access_expires_at` / `access_revoked_at`), `admins` (telegram_id, role), `courses` (INTPRO = birinchi kurs, narx `VARCHAR`), `modules`, `lessons`, `payment_requests` (pending/approved/rejected), `module_access_grants`, `user_restrictions`.

### 1.3 Autentifikatsiya va rollar
- O'quvchi: `verifyTelegram.js` — Telegram WebApp `initData` HMAC tekshiruvi, 24 soat muddat. `getOrCreateUser(initData)` foydalanuvchini yaratadi/qaytaradi.
- Admin: `requireAdmin` — `ADMIN_TELEGRAM_ID` (super admin) yoki `admins` jadvalidagi yozuv. `requireSuperAdmin` — faqat `super_admin`.
- **Muhim:** hozirgi tizimda Telegramsiz foydalanuvchi tushunchasi yo'q. Instagram mijozi uchun alohida token asosidagi kirish kerak bo'ladi (pastda).

### 1.4 Kursga kirish mexanizmi
- Kirish **global**: `users.access_until` (+ `access_expires_at`) 1 yilga beriladi. `getUserAccessState()` → `ACTIVE / EXPIRED / REVOKED / NO_ACCESS / ADMIN`.
- Kirish berish yo'llari: (a) bot `/approve <tg_id>`, (b) botdagi "🟢 Ruxsat berish" tugmasi, (c) admin panel `POST /api/admin/student/:id/access` (`grant_1year`). Uchalasi ham kirishni **darhol** beradi.
- O'quvchi "a'zo bo'lish" → `POST /api/request-access` → `payment_requests` + adminga bot xabari.
- Yangi modul bu yo'llarning **hech biriga tegmaydi**. Shartnoma orqali kirish berish — alohida, qo'shimcha tekshiruvli tugma bo'ladi (9-bo'lim).

### 1.5 Telegram bot oqimi
- `/start` → Mini App tugmasi. Admin (faqat `ADMIN_TELEGRAM_ID`) — `/approve`, approve/reject callback, video `file_id` olish, `/matagent` (material agent).
- `bot.on('text')` **barcha** oddiy matnlarga "Mini Appni oching" deb javob beradi → shartnoma wizardi matn kiritishni so'rasa, handler undan **oldin** ro'yxatga olinishi kerak (materialAgent shunday qilgan, `bot.js:429`).
- Bot `admins` jadvalidagi adminlarni tanimaydi — faqat bitta ID. Shartnoma buyruqlari uchun `admins` jadvali ham tekshiriladi.

### 1.6 Railway va environment
- `.env.example`: `DATABASE_URL`, `BOT_TOKEN`, `ADMIN_TELEGRAM_ID`, `APP_URL`, `BUNNY_*`, `PORT`, `GEMINI_*`, `MATERIAL_*`.
- **Railway konsoliga kirish imkonim yo'q** — haqiqiy env qiymatlari, Postgres backup sozlamasi va domen holatini tekshira olmadim. Bularni siz Railway panelida tasdiqlashingiz kerak (deployment yo'riqnomasida ro'yxat bo'ladi).
- Railway fayl tizimi **vaqtinchalik** (har deployda o'chadi) → shartnoma PDF'lari diskda emas, **PostgreSQL ichida** saqlanadi.

### 1.7 Testlar
- `node --test`. `test/accessControl.test.js` — real serverni ishga tushirib, bo'sh test bazasida (`TEST_DATABASE_URL`) HTTP testlar. Yangi testlar shu namunada yoziladi.
- Bu kompyuterda PostgreSQL yo'q (psql, Docker, servis topilmadi) → test bazasi masalasi 6-bo'limda.

### 1.8 Yo'l-yo'lakay topilgan xavfsizlik kuzatuvlari (mavjud kod, bu vazifa doirasidan tashqari — tegmayman)
1. `ADMIN_TELEGRAM_ID` env yo'q bo'lsa, kod qattiq yozilgan `8043641301` ga qaytadi (`server.js:66`, `bot.js:14`).
2. `cors()` barcha domenlarga ochiq.
3. Rate limiter xotirada — bir nechta instansiyada ishlamaydi (hozir bitta instansiya, muammo emas).

---

## 2. Arxitektura qarori (yangi modul)

```
services/contracts/            ← YANGI backend modul (equipment namunasida)
  index.js        mount(app, deps): barcha /api/*contract* route'lari va GET /contract/:token
  repo.js         SQL so'rovlar (faqat $1,$2 parametrlar)
  tokens.js       havola tokeni (32 bayt tasodifiy), faqat SHA-256 hash bazada
  render.js       shablon + shartlar → yakuniy matn (o'zgaruvchilar {{course_title}} va h.k.)
  pdf.js          PDF yaratish (pdfkit + DejaVu shrifti — o'zbek lotin ʻ/ʼ va kirill harflari)
  xlsx.js         Excel eksport (exceljs)
  otp.js          telefon tasdiqlash: provider adapteri (eskiz | test)
  audit.js        append-only, hash-zanjirli audit log
  bot.js          Telegram admin menyusi va wizard
  seedTemplate.js INTPRO shartnoma loyihasi v1.0 (Draft, yurist tekshiruvi uchun)
migrations/008_contracts.sql   ← YANGI jadvallar, triggerlar
public/contract/               ← YANGI mijoz sayti (Telegramsiz, istalgan brauzer)
  index.html  contract.css  contract.js
public/contractsAdminUi.js     ← YANGI admin bo'lim (equipmentAdminUi namunasida)
public/contractsAdmin.css
public/contractsProfileUi.js   ← YANGI "Mening shartnomalarim"
test/contracts.test.js         ← integratsiya testlari (TEST 1–15)
test/contracts.unit.test.js    ← token, render, diff, PDF unit testlari
docs/contracts/                ← reja, test natijalari, deployment yo'riqnomasi
```

### 2.1 Rejim bayroqlari (sotuvni yoqmaslik kafolati)
| Env | Default | Ma'nosi |
|---|---|---|
| `CONTRACTS_ENABLED` | `false` | `false` bo'lsa modul umuman mount qilinmaydi — production'da hech narsa o'zgarmaydi. Staging'da `true`. |
| `CONTRACTS_MODE` | `test` | `test`: har shartnoma `is_test=true`, PDF'da **"TEST — HAQIQIY SHARTNOMA EMAS"** suv belgisi, "Kursga kirish berish" tugmasi faqat tekshiruvlarni ko'rsatadi, `users` jadvaliga **yozmaydi**. `live` faqat siz alohida ruxsat berganingizdan keyin. |
| `CONTRACT_AUTO_GRANT` | `false` | Kelajak uchun saqlangan joy. Hozir kod uni o'qiydi, lekin avtomatik kirish **implementatsiya qilinmaydi**. |

### 2.2 Asosiy dizayn qarorlari
- **Havola tokeni:** `crypto.randomBytes(32)` → base64url (43 belgi). Bazada faqat `SHA-256(token)`. Havola faqat yaratilgan paytda bir marta ko'rsatiladi; yo'qolsa — "Havolani qayta yaratish" (eskisi bekor bo'ladi). Muddati (default 14 kun), bekor qilingan va tasdiqlangan-yopilgan havolalar ishlamaydi. Token loglarga yozilmaydi (logda faqat contract_id).
- **Versiya o'zgarmasligi:** `contract_versions` draft holatidan chiqqach (`legal_review/approved/active/retired`) matn ustunlari DB **trigger** bilan bloklanadi. Tahrir = yangi versiya (1.0 → 1.1). Tasdiqlangan `contracts` yozuvidagi snapshot matn, hash va PDF baytlari ham trigger bilan bloklanadi.
- **Yuridik tekshiruv darvozasi:** har bandda `requires_legal_review` belgisi. Qaytarish (10%), jarima, mualliflik huquqi, shaxsiy ma'lumotlar bandlari default `true`. Versiyani **faollashtirish** faqat barcha shunday bandlarga "Yurist tekshirdi" (kim, qachon) belgisi qo'yilgandan keyin va faqat super admin tomonidan. Draft/tekshiruvdagi versiyadan faqat **test** shartnoma yaratish mumkin.
- **PDF:** tasdiqlash paytida **bir marta** yaratiladi, baytlari `contracts.pdf_bytes` (BYTEA) da, `pdf_sha256` bilan. Admin ham, xaridor ham **aynan shu baytlarni** oladi (TEST 9). PDF ichida: shartnoma raqami, versiya, matn hashi, rozilik vaqti (Toshkent vaqti), telefon tasdiqlash usuli, "Elektron shaklda tasdiqlangan" va **"Bu hujjat ERI (elektron raqamli imzo) bilan imzolanmagan; oddiy elektron rozilik orqali tasdiqlangan"** izohi.
- **Instagram mijozi:** sahifa `telegram-web-app.js`siz, tashqi shriftlarsiz, Instagram/Telegram in-app brauzer va Safari/Chrome'da ishlaydi. Tasdiqlagandan keyin "Telegram'da shaxsiy kabinetga ulash" tugmasi: `t.me/<bot>?start=c_<bir martalik kod>` → bot shartnomani shu Telegram akkauntga bog'laydi va u "Mening shartnomalarim"da ko'rinadi. Telegramsiz mijoz shartnomasini o'z havolasi + telefon OTP orqali ko'radi va yuklab oladi.
- **Faylni yuklab olish Telegram ichida:** Telegram webview `blob:` yuklashni qo'llamaydi → server 5 daqiqalik, bir martalik imzolangan URL beradi va `Telegram.WebApp.openLink()` orqali ochiladi.
- **Audit:** `contract_audit_logs` — faqat `INSERT` (UPDATE/DELETE trigger bilan taqiqlangan), har yozuvda `prev_hash` + `row_hash` (o'zgartirilsa zanjir buziladi, admin panelda "Audit zanjiri butun" tekshiruvi). Eslatma: DB egasi (Railway superuser) triggerni o'chira oladi — bu ilova darajasidagi himoya, to'liq kafolat emas.
- **RBAC:** `admin` — ko'rish, shartnoma yaratish/yuborish, e'tirozga javob, to'lov qayd qilish, eksport. `super_admin` — versiyani faollashtirish, yuridik tekshiruv belgisi, kursga kirish berish, havolani bekor qilish. Xaridor — faqat o'z shartnomasi (token+OTP sessiyasi yoki `user_id` mosligi).
- **Kursga kirish:** "KURSGA KIRISH HUQUQINI BERISH" tugmasi server tomonda 3 shartni tekshiradi (shartnoma `accepted`, to'lov `paid` yoki bo'lib to'lash `agreed`, `user_id` bog'langan) va `live` rejimda mavjud `grant_1year` mantiqi bilan **bir xil** ustunlarni yangilaydi va mavjud `sendAccessGrantedMessage()` ni chaqiradi. Mavjud endpoint o'zgarmaydi.

---

## 3. Database migratsiya rejasi — `services/contracts/migrations/001_contracts.sql`

> **Implementatsiyadagi o'zgarish:** migratsiya umumiy `migrations/` papkasiga emas, modul ichiga
> (`services/contracts/migrations/`) qo'yildi va faqat `CONTRACTS_ENABLED=true` bo'lganda qo'llanadi
> (`app_migrations.key = 'contracts:001_contracts.sql'`). Sabab: production'da modul o'chiq turganda bazaga
> bitta ham jadval qo'shilmasin, va mavjud 004–007 migratsiyalardan biri xato bersa ham shartnoma jadvallari
> bloklanib qolmasin. Natijalar: `02-test-natijalari.md`, deploy: `03-railway-deploy.md`.

Barcha `CREATE TABLE IF NOT EXISTS`; mavjud jadvallarga **faqat FK orqali bog'lanish**, mavjud ustunlar o'zgarmaydi.

| Jadval | Asosiy ustunlar | Bog'lanish |
|---|---|---|
| `contract_templates` | code, title, course_id, status, created_by | `courses(id)` ON DELETE SET NULL |
| `contract_versions` | template_id, version_label (`1.0`), major, minor, parent_version_id, status, `clauses JSONB` (key, title, body, order, requires_legal_review, legal_reviewed_by/at), `terms JSONB` (kurs nomi, narx, chegirma, davomiylik, kirish muddati, darslar tartibi, to'lov turlari, bo'lib to'lash, qaytarish %, bekor qilish…), change_summary (qo'shilgan/o'chirilgan/o'zgargan bandlar), content_hash, created_by/at, approved_by/at, activated_by/at | `contract_templates`, o'ziga (`parent_version_id`) |
| `contracts` | contract_number (`INTPRO-2026-000001`), version_id, course_id, course_title (snapshot), user_id, status (`created/viewed/accepted/objected/rejected/cancelled/expired`), is_test, `individual_terms JSONB` (narx, chegirma, to'lov turi, grafik), channel (telegram/instagram/other), token_hash, token_expires_at, token_revoked_at, link_code_hash, snapshot_text, snapshot_hash, pdf_bytes, pdf_sha256, accepted_at, payment_status, installment_agreed, access_status, access_granted_by/at | `contract_versions` RESTRICT, `courses` SET NULL, `users` SET NULL |
| `contract_participants` | contract_id, role (`buyer`), first_name, last_name, birth_date, phone, phone_verified_at, email, telegram_id, privacy_consent_at | `contracts` CASCADE yo'q (RESTRICT), `users` SET NULL |
| `contract_acceptances` | contract_id, participant_id, accepted_at, read_confirmed, agree_confirmed, otp_verified, version_id, snapshot_hash, pdf_sha256, ip, user_agent | append-only (trigger) |
| `contract_objections` | contract_id, text, status (open/answered/resolved), admin_reply, replied_by/at, replacement_contract_id | `contracts` |
| `contract_payments` | contract_id, amount (BIGINT, so'm), paid_at, method, installment_no, note, recorded_by | `contracts`; to'lov holati shu yerdan hisoblanadi |
| `contract_audit_logs` | actor_type (admin/customer/system), actor_id, contract_id, version_id, action, details JSONB (tokensiz), ip, created_at, prev_hash, row_hash | append-only (trigger) |
| `contract_otp_codes` | contract_id, phone, code_hash, expires_at (5 daq), attempts (max 5), consumed_at | qisqa muddatli |

Triggerlar: (1) `contract_versions` — draftdan keyin `clauses/terms/content_hash` o'zgarmaydi; (2) `contracts` — `accepted` bo'lgach `snapshot_*`, `pdf_*`, `version_id`, `accepted_at` o'zgarmaydi; (3) `contract_audit_logs` va `contract_acceptances` — UPDATE/DELETE taqiqlangan.
Indekslar: status, user_id, contract_number (UNIQUE), token_hash (UNIQUE), participant telefon va ism bo'yicha qidiruv.

Seed: INTPRO uchun `contract_templates` + `contract_versions 1.0` (**Draft**) — o'zbekcha loyiha matni, sezgir bandlar `requires_legal_review=true`. Faol versiya yaratilmaydi.

---

## 4. O'zgaradigan mavjud fayllar (faqat qo'shimcha, mavjud kod o'chirilmaydi)

| Fayl | O'zgarish | Hajm |
|---|---|---|
| `server.js` | Equipment mount blokidan keyin `services/contracts` mount bloki (`CONTRACTS_ENABLED` tekshiruvi bilan), `app.listen()` dan oldin | ~20 qator |
| `bot.js` | `bot.on('text')` dan oldin `require('./services/contracts/bot').register(bot, getPool)` (materialAgent namunasida) | ~6 qator |
| `public/index.html` | 2 ta `<script>`, 1 ta `<link>` | 3 qator |
| `public/app.js` | `adminNavigate('contracts')` tarmog'i, `renderAdminPanel` tarmog'i, admin bosh menyusida "📄 Shartnomalar" qatori, profilda "Mening shartnomalarim" qatori | ~25 qator |
| `package.json` | `pdfkit`, `exceljs`, `dejavu-fonts-ttf`; skript `test:contracts` | ~5 qator |
| `.env.example` | yangi o'zgaruvchilar | ~15 qator |

## 5. Yangi environment variables

| O'zgaruvchi | Majburiy | Izoh |
|---|---|---|
| `CONTRACTS_ENABLED` | ha (staging'da `true`) | default `false` |
| `CONTRACTS_MODE` | yo'q | `test` (default) / `live` |
| `CONTRACT_AUTO_GRANT` | yo'q | `false`, hozircha ishlatilmaydi |
| `CONTRACT_PUBLIC_BASE_URL` | ha | masalan `https://intpro.uz` — domen Railway'ga ulanishi kerak; bo'lmasa `APP_URL` |
| `CONTRACT_LINK_TTL_DAYS` | yo'q | default 14 |
| `CONTRACT_SESSION_SECRET` | ha | mijoz OTP sessiyasi va yuklash URL'lari imzosi uchun (≥32 belgi) |
| `CONTRACT_NUMBER_PREFIX` | yo'q | default `INTPRO` |
| `OTP_PROVIDER` | ha | `test` (faqat `CONTRACTS_MODE=test`da, kod sahifada "TEST" belgisi bilan ko'rsatiladi) / `eskiz` |
| `ESKIZ_EMAIL`, `ESKIZ_PASSWORD`, `ESKIZ_FROM` | `eskiz` bo'lsa | Eskiz.uz SMS akkaunti — sizda bo'lishi kerak |
| `TELEGRAM_BOT_USERNAME` | ha | `t.me/<bot>?start=...` havolasi uchun |

---

## 6. Ochiq savollar va mening default qarorlarim

| # | Savol | Default (javob bo'lmasa shunday qilaman) |
|---|---|---|
| 1 | Test bazasi | Lokal sinov uchun `embedded-postgres` (npm devDependency, PostgreSQL binarlarini npm'dan yuklaydi, ~60 MB). Muqobil: Railway'da alohida **staging** Postgres va uning URL'ini `TEST_DATABASE_URL` sifatida berasiz. Production bazaga test hech qachon ulanmaydi. |
| 2 | SMS OTP | Provider adapteri yoziladi: `test` + `eskiz`. Haqiqiy SMS faqat Eskiz akkaunt ma'lumotlari berilgach (pullik xizmat). |
| 3 | `intpro.uz` domeni | `CONTRACT_PUBLIC_BASE_URL` orqali sozlanadi; domenni Railway'ga ulash (DNS) — sizning qadamingiz. |
| 4 | Git | Lokal `feat/contracts` branchida ishlayman, bosqichma-bosqich commit. **Push va PR faqat sizning ruxsatingiz bilan** (AGENTS.md 40-qoida). |
| 5 | Shartnoma matni | Men yozadigan matn — **yuridik maslahat emas**, faqat loyiha. Draft holatida qoladi. |

### ⚠️ Yurist bilan alohida tekshirilishi kerak bo'lgan masalalar
1. **Shaxsga doir ma'lumotlarni lokalizatsiya qilish.** "Shaxsga doir ma'lumotlar to'g'risida"gi qonunga 2021-yilda kiritilgan o'zgartirishga ko'ra, O'zbekiston fuqarolarining shaxsiy ma'lumotlari O'zbekiston hududidagi serverlarda saqlanishi talab qilinadi deb tushunaman. Railway serverlari O'zbekistonda emas. Tug'ilgan sana, F.I.Sh. va telefonni Railway Postgres'da saqlash bu talabga zid bo'lishi mumkin. **Production'dan oldin yurist bilan aniqlang.** (Mavjud `users.phone` ham shu masalaga tegishli.)
2. Oddiy elektron rozilik (oferta aksepti) shartnoma tuzilgan deb hisoblanishi uchun yetarliligi va OTP'ning dalil sifatidagi kuchi.
3. 10% ushlab qolish, jarima, mualliflik huquqi, tarqatish taqiqi bandlarining iste'molchilar huquqlarini himoya qilish qonunchiligiga mosligi.

---

## 7. Implementatsiya tartibi (sizning 13 bosqichingiz bo'yicha)

| # | Bosqich | Natija va tekshiruv |
|---|---|---|
| 1–2 | Audit, arxitektura | ✅ shu hujjat |
| 3 | Migratsiya | `008_contracts.sql` + triggerlar; bo'sh bazada va mavjud sxemada qo'llash testi |
| 4 | Admin shartnoma boshqaruvi | shablon, bandlar (qo'shish/o'chirish/tartib), versiya, diff, oldindan ko'rish, yuridik belgi, faollashtirish |
| 5 | Mijoz sayti | `/contract/:token`: ma'lumotlar → OTP → matn → rozilik / e'tiroz; 320–430px va desktop tekshiruvi |
| 6 | Elektron rozilik | snapshot + hash + acceptance yozuvi, bitta tranzaksiyada |
| 7 | PDF | pdfkit + DejaVu, BYTEA saqlash, test suv belgisi |
| 8 | Profil | "Mening shartnomalarim": ro'yxat, to'liq ko'rish, PDF, tarix |
| 9 | Telegram admin | `/shartnoma` menyusi, 8 qadamli wizard, bot orqali yuborish yoki nusxalash |
| 10 | Excel | filtr/qidiruvga mos XLSX eksport |
| 11 | Xavfsizlik auditi | RBAC, IDOR (TEST 14), token, log tozaligi, trigger testlari |
| 12 | Testlar | `test/contracts*.test.js` — TEST 1–15 avtomatik; Telegram/Instagram ochilishi qo'lda tekshiruv ro'yxati |
| 13 | Staging | Railway staging yo'riqnomasi (`docs/contracts/03-railway-deploy.md`). Deployni siz bajarasiz yoki ruxsat berasiz. |

Mavjud testlar (`test:i18n`, `test:access`, `test:material-agent`) har bosqichdan keyin qayta ishga tushiriladi.
