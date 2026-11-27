# INTPRO elektron shartnomalar — Railway deployment yo'riqnomasi

> **Asosiy qoida:** production'da hozircha **hech narsa yoqilmaydi**. Kod production'ga tushsa ham, `CONTRACTS_ENABLED`
> berilmagan bo'lsa modul ishlamaydi: yangi route, jadval, bot menyusi va admin bo'limi paydo bo'lmaydi
> (`TEST 15b` buni tekshiradi). Sinov **alohida staging muhitida** o'tkaziladi.

## 1. O'zgarishlar ro'yxati

### Yangi fayllar
| Fayl | Vazifasi |
|---|---|
| `services/contracts/index.js` | HTTP mount: mijoz sahifasi, mijoz/o'quvchi/admin API, imzolangan fayl havolalari |
| `services/contracts/service.js` | Biznes mantiq (versiyalar, shartnomalar, rozilik, to'lov, kirish, audit) |
| `services/contracts/render.js` | Matnni yig'ish, narx hisobi, versiyalar farqi |
| `services/contracts/pdf.js` | PDF (pdfkit + DejaVu shrifti) |
| `services/contracts/xlsx.js` | Excel eksport |
| `services/contracts/otp.js` | Telefon tasdiqlash (test / Eskiz.uz) |
| `services/contracts/validate.js`, `crypto.js`, `config.js`, `migrate.js` | Validatsiya, token/imzo, sozlamalar, migratsiya |
| `services/contracts/seedTemplate.js` | INTPRO shartnoma LOYIHASI v1.0 (Draft) |
| `services/contracts/bot.js` | Telegram: `/shartnoma` menyusi, wizard, `/start c_<kod>` |
| `services/contracts/migrations/001_contracts.sql` | 10 ta jadval + triggerlar |
| `services/contracts/migrations/002_payments_receipts_refunds.sql` | To‘lov cheklari (fayl bazada), qaytarish so‘rovlari, kirish muddati ustunlari |
| `services/contracts/payments.js` | Chek yuklash/tasdiqlash/rad etish, pulni qaytarish + kirishni yopish |
| `services/contracts/public/index.html`, `contract.css`, `contract.js` | Mijoz sahifasi (`/contract#TOKEN`) |
| `public/contractsAdminUi.js`, `public/contractsUi.js`, `public/contracts.css` | Admin bo'limi va "Mening shartnomalarim" |
| `test/contracts.test.js`, `test/contracts.unit.test.js` | Testlar |
| `tools/testdb/` | Lokal test PostgreSQL (Railway buildiga kirmaydi) |
| `docs/contracts/*.md` | Hujjatlar |

### O'zgartirilgan mavjud fayllar (faqat qo'shimcha, hech narsa o'chirilmagan)
| Fayl | O'zgarish |
|---|---|
| `server.js` | Shartnoma moduli mount bloki (kirish berish va pul qaytarilganda kirishni yopish funksiyalari bilan); **modul ko‘rinishi:** `modules.is_visible` ustuni (`ADD COLUMN IF NOT EXISTS`, default `true`), `studentModuleFilterSql()` — yashirin va darsi yo‘q modullar o‘quvchiga `/api/content`, `/api/course/:id/modules`, `/api/lesson/:id` va ketma-ket ochilishda ko‘rinmaydi; `POST /api/admin/modules/:id/visibility` |
| `bot.js` | +10 qator: `bot.start` dan oldin shartnoma bot handlerlarini ro'yxatga olish |
| `public/app.js` | Admin navigatsiya/render tarmog‘i, breadcrumb nomlari, admin menyu qatori, profil qatori, umumiy `onBack`; Kurslar → modul kartasida “O‘quvchilarga ko‘rinadi / yashirin / bo‘sh” holati va “Ko‘rsatish/Yashirish” tugmasi |
| `public/index.html` | 1 CSS + 2 script, `app.js?v=99` |
| `package.json` | `pdfkit`, `exceljs`, `dejavu-fonts-ttf`; `test:contracts`, `testdb` skriptlari; `check` kengaytirildi |
| `.env.example` | Yangi o'zgaruvchilar |
| `.gitignore` | test baza ma'lumotlari, `package-lock.json`, skrinshotlar |

## 2. Yangi environment variables

| O'zgaruvchi | Staging qiymati | Production (hozir) | Izoh |
|---|---|---|---|
| `CONTRACTS_ENABLED` | `true` | berilmaydi (default **yoqilgan**) | O'chirish: `false` |
| `CONTRACTS_MODE` | `test` | berilmaydi (default **live**) | Haqiqiy shartnomalar; `test` — sinov uchun |
| `CONTRACT_SESSION_SECRET` | 64 belgili tasodifiy | ixtiyoriy | Berilmasa `BOT_TOKEN` dan hosila kalit (ogohlantirish bilan). `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `CONTRACT_PUBLIC_BASE_URL` | staging domeni | — | Masalan `https://intpro-staging.up.railway.app`; keyinchalik `https://intpro.uz` |
| `TELEGRAM_BOT_USERNAME` | test bot username | — | `@`siz |
| `OTP_PROVIDER` | `test` (keyin `eskiz`) | berilmaydi (SMS o'chiq) | SMS'siz: rozilik belgilar + Telegram orqali qayd etiladi. `eskiz` qo'yilsa SMS majburiy bo'ladi |
| `ESKIZ_EMAIL`, `ESKIZ_PASSWORD`, `ESKIZ_FROM` | Eskiz akkaunti | — | Eskiz'da SMS matn shabloni oldindan tasdiqlanishi kerak |
| `CONTRACT_LINK_TTL_DAYS` | `14` | — | ixtiyoriy |
| `CONTRACT_NUMBER_PREFIX` | `INTPRO` | — | ixtiyoriy |
| `CONTRACT_AUTO_GRANT` | berilmaydi | — | Hozir e'tiborsiz qoldiriladi |
| `CONTRACT_TEST_ALLOW_GRANT` | `true` | **berilmaydi** | Staging’da test shartnoma bo‘yicha ham kirish haqiqatan beriladi (darslarni ochib ko‘rish uchun) |

Mavjud o'zgaruvchilar (`DATABASE_URL`, `BOT_TOKEN`, `ADMIN_TELEGRAM_ID`, `APP_URL`) o'zgarmaydi.

## 3. Staging muhitini tayyorlash (tavsiya)

Bitta bot tokeni bilan ikki joyda polling ishlatib bo'lmaydi (409 Conflict). Shuning uchun staging'ga **alohida test bot** kerak.

1. **@BotFather** → `/newbot` → masalan `intpro_staging_bot`; tokenni saqlang.
2. Railway → loyiha → **Environments → New Environment → `staging`** (production'dan nusxa olmasdan, bo'sh).
3. Staging'da: **+ New → Database → PostgreSQL** (production bazasidan alohida!).
4. Servis → **Settings → Source**: repo, branch `feat/contracts`.
5. **Variables** (staging):
   ```
   DATABASE_URL        = ${{Postgres.DATABASE_URL}}
   BOT_TOKEN           = <test bot tokeni>
   ADMIN_TELEGRAM_ID   = <sizning Telegram ID>
   APP_URL             = <staging domeni>
   CONTRACTS_ENABLED   = true
   CONTRACTS_MODE      = test
   CONTRACT_SESSION_SECRET = <64 belgi>
   CONTRACT_PUBLIC_BASE_URL = <staging domeni>
   TELEGRAM_BOT_USERNAME = intpro_staging_bot
   OTP_PROVIDER        = test
   MATERIAL_AGENT_ENABLED = false
   CONTRACT_TEST_ALLOW_GRANT = true
   ```
6. **Settings → Networking → Generate Domain** → domenni `APP_URL` va `CONTRACT_PUBLIC_BASE_URL` ga qo'ying → redeploy.
7. Bo'sh bazada `schema.sql` ni bir marta ishga tushiring (README 3-bo'lim) yoki server o'zi yaratadi.
8. Deploy logida quyidagilar bo'lishi kerak:
   ```
   [OK] Shartnoma API mount qilindi (...)
   [OK] Shartnoma migratsiyasi qo'llandi: 001_contracts.sql
   [OK] Shartnoma shabloni loyihasi (INTPRO v1.0, Draft) yaratildi
   [OK] Shartnoma moduli tayyor (rejim: test, OTP: test)
   ```

## 3a. Hozirgi savdo sozlamalari (darslar yozilish davri)

| Nima | Qayerda | Qiymat |
|---|---|---|
| Shartnoma narxi | Shartnomalar → Shablonlar → v1.0 → “Shartnoma bo‘yicha kurs narxi” | 1 200 000 so‘m (seed’da shunday) |
| To‘liq narx (chegirmasiz) | o‘sha joyda “Kursning to‘liq narxi” | 2 000 000 so‘m |
| To‘lov turi | o‘sha joyda “To‘lov turi” | faqat **To‘liq** (bo‘lib to‘lash o‘chiq) |
| Qaytarish | “Qaytarish uchun murojaat muddati” / “ushlab qolinadigan foiz” | 3 kun / 0% (to‘liq qaytariladi) |
| Kurs kartochkasidagi narx (Mini App) | Admin → Kurslar → INTPRO → “Kursni tahrirlash” | **qo‘lda 1 200 000 so‘m qiling** — bu mavjud kurs ma’lumoti, kod o‘zgartirmaydi |
| To‘lov kartalari | Admin → Sozlamalar → “To‘lov va qo‘llab-quvvatlash kartalari” | **Haqiqiy Uzcard/Humo raqamlaringizni tekshiring.** Yangi bazada kod namunaviy raqamlar qo‘yadi; faol kartalar mijozga to‘lov uchun ko‘rsatiladi |
| Modullar | Admin → Kurslar → INTPRO → har modulda “Yashirish/Ko‘rsatish” | Darsi yo‘q modullar avtomatik yashirin; tayyor bo‘lmagan, lekin darsi bor modulni “Yashirish” bilan yoping |

**Kurs to‘liq tayyor bo‘lgach** (narx 1 500 000 chegirmada, 2 000 000 to‘liq): Shablonlar → faol versiya → “Yangi versiya” → narx, izoh va kurs hajmini o‘zgartiring → yurist belgilari → Tasdiqlash → Faollashtirish. Eski shartnomalar 1 200 000 shartida qoladi. Chegirma muddati (10–15 kun) tugagach yana yangi versiya (narx 2 000 000) faollashtiriladi.

### To‘lov → kirish → qaytarish oqimi
1. Mijoz shartnomani tasdiqlaydi → shartnoma sahifasida va Mini App’da faol kartalar va “To‘lov chekini yuklash” paydo bo‘ladi.
2. Mijoz chekni yuklaydi (sahifa / Mini App) yoki botga rasm qilib yuboradi (bot “Bu to‘lov chekimi?” deb so‘raydi).
3. Bosh adminga botda chekning o‘zi “✅ To‘lovni tasdiqlash / ❌ Rad etish” tugmalari bilan keladi (yoki Admin → Shartnomalar → “Tekshiruvdagi cheklar”).
4. Tasdiqlangach botda “🎓 Kursga kirish huquqini berish” tugmasi chiqadi → 1 yillik kirish (mavjud access tizimi orqali). Mijoz darslarni ko‘radi va savol beradi; kirish qachondan qachongacha ekanini “Mening shartnomalarim”da ko‘radi.
5. 3 kun ichida mijoz “Pulni qaytarishni so‘rash” tugmasini bosishi mumkin → adminga xabar.
6. Admin pulni qaytaradi, qaytarish chekini yuklaydi → “Pulni qaytarish va kirishni bekor qilish” (super admin): qaytarish yozuvi, kirish yopiladi (progress o‘chirilmaydi), shartnoma bekor qilinadi. Mijoz shartnomani, ikkala chekni va tarixni (kim, qachon) ko‘rib turadi.

## 4. Staging'da qo'lda tekshirish ro'yxati (real qurilmalarda)

- [ ] Test botga `/start` → Mini App ochiladi, mavjud bo'limlar (Bosh sahifa, Darslar, Kutubxona, Chat, Profil, Admin) ishlaydi
- [ ] Botga `/shartnoma` → 5 tugmali menyu; "Shartnoma yuborish" wizardi oxirigacha
- [ ] Admin panel → Shartnomalar → Shablonlar → v1.0 ni o'qing, sotuvchi rekvizitlarini to'ldiring, saqlang
- [ ] Yangi shartnoma (Instagram) → havolani **Instagram DM** orqali o'zingizga yuboring va Instagram ichida oching (iPhone va Android)
- [ ] Xuddi shu havolani **Telegram** ichida va Safari/Chrome'da oching
- [ ] Ma'lumot → OTP (test kodi) → matn → belgilar → tasdiqlash → PDF ko'rish va yuklab olish (iOS'da ham)
- [ ] "Telegram'dagi shaxsiy kabinetga ulash" → bot → Mini App → Profil → Mening shartnomalarim
- [ ] E'tiroz yuborish → adminga bot xabari → admin panelda javob
- [ ] To'lov qayd etish → "Kursga kirish huquqini berish" → test rejimida "kirish BERILMADI" xabari
- [ ] Excel eksport Telegram Desktop va telefonda ochiladi
- [ ] Audit → "Zanjirni tekshirish" ✅
- [ ] Ekranlar: 360, 390, 430, 768, 1024, 1280, 1440 px (AGENTS.md)

## 5. Production'ga chiqarish (faqat sizning alohida ruxsatingiz bilan)

1. **Yurist:** v1.0 (yoki yangi versiya) bandlari, ayniqsa qaytarish, jarima, mualliflik, shaxsiy ma'lumotlar va elektron tasdiqlash; shaxsiy ma'lumotlarni O'zbekiston hududida saqlash talabi (`01-audit-va-reja.md`, 6-bo'lim).
2. Admin panelda: yurist tekshirgan har bandga "Yurist tekshirdi" belgisi → Tasdiqlash → Faol holatga o'tkazish.
3. Eskiz akkaunti va SMS shabloni → `OTP_PROVIDER=eskiz`.
4. PR'ni `main` ga merge qilish (Railway production avtomatik deploy qiladi — modul hali o'chiq).
5. Production'da backup tekshirilgach (6-bo'lim): `CONTRACTS_ENABLED=true`, `CONTRACTS_MODE=test` → bir nechta ichki sinov.
6. Faqat shundan keyin: `CONTRACTS_MODE=live`, `CONTRACT_SESSION_SECRET` (yangi), `CONTRACT_PUBLIC_BASE_URL=https://intpro.uz`.
   Jonli rejimda bu qiymatlar bo'lmasa modul o'zi ishga tushmaydi (logda sabab yoziladi).

## 6. Ma'lumotlar bazasi backup

Kod bu talabni bajara olmaydi — Railway'da sozlanadi:
- Railway → Postgres servisi → **Backups**: tarifingizda avtomatik backup yoqilganini va saqlash muddatini tekshiring.
- Production'da modulni yoqishdan oldin qo'lda bitta backup oling.
- Qo'shimcha nusxa (ixtiyoriy): `pg_dump "$DATABASE_URL" -Fc -f intpro-$(date +%F).dump` — faylni shifrlangan joyda saqlang (unda shaxsiy ma'lumotlar bor).

## 7. Orqaga qaytarish (rollback)

- **Tez:** `CONTRACTS_ENABLED` ni o'chiring → redeploy. Route'lar, bot menyusi va admin bo'limi yo'qoladi; jadvallar va ma'lumotlar saqlanib qoladi.
- **Kod:** oldingi deploy'ni Railway'da "Redeploy" qiling. Shartnoma jadvallari mavjud kodga xalaqit bermaydi.
- Jadvallarni o'chirish faqat test bazada (SQL migratsiya fayli boshida). Production'da tasdiqlangan shartnomalar dalil hisoblanadi — o'chirmang.

## 8. Lokal ishga tushirish

```
cd tools/testdb && npm install && node start.js      # 1-terminal: test PostgreSQL (UTF8, port 54329)
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:54329/intpro_test npm run test:contracts
```
