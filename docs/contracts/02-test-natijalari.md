# INTPRO elektron shartnoma moduli — test natijalari va xavfsizlik auditi

Sana: 2026-11-27 · Branch: `feat/contracts` · Muhit: lokal PostgreSQL 17.12 (UTF8), Node 24, `CONTRACTS_MODE=test`

## 1. Avtomatik testlar

Ishga tushirish:
```
npm run testdb                    # alohida terminalda: lokal test PostgreSQL (tools/testdb)
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:54329/intpro_test npm run test:contracts
```
Testlar real `server.js` jarayonini ishga tushiradi va API'ga haqiqiy HTTP so'rovlar yuboradi.
Test bazasi har safar tozalanadi — **production bazaga hech qachon ulamang.**

### `npm run test:contracts` — 26 / 26 ✅

| TZ testi | Natija | Nima tekshirildi |
|---|---|---|
| TEST 1 — Admin yangi shartnoma yaratadi | ✅ | Seed INTPRO v1.0 Draft (faol versiya yo'q); bandlarni qo'shish/o'chirish/tartiblash; bo'sh band rad etiladi; oldindan ko'rish va PDF ko'rinishi; yangi shablon yaratish, takroriy kod 409 |
| TEST 2 — Individual havola | ✅ | `https://…/contract#<43 belgi>`; tayyor xabar matni; test rejimida har doim TEST; bazada faqat SHA-256 hash, xom token yo'q; oddiy admin ham yarata oladi |
| TEST 3 — Telegram va Instagram brauzerida ochiladi | ✅ | Instagram iOS va Telegram Android user-agent'lari bilan 200; Telegram SDK talab qilinmaydi; CSP `frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `noindex`; eski `/contract/<token>` formati ishlaydi; path traversal 404 |
| TEST 4 — Ma'lumot kiritish | ✅ | Bo'sh/noto'g'ri maydonlar aniq xatolar bilan rad etiladi (31.02 sana, 5 xonali telefon, rozilik yo'q); 18 yoshdan kichik rad etiladi; `Gʻ` UTF8 saqlanadi; sessiyasiz qayta ochilganda faqat yashirilgan telefon ko'rinadi |
| TEST 5 — To'liq ko'rish | ✅ | Barcha bandlar; xaridor ismi va individual narx matnda; to'ldirilmagan `{{…}}` yo'q; tasdiqlanmagan PDF nusxasi; sessiyasiz matn berilmaydi (401) |
| TEST 6 — Rozilik bo'lmasa tasdiqlanmaydi | ✅ | Belgisiz 400; OTP'siz 403; bazada `accepted_at`, PDF bo'sh qoladi |
| TEST 7 — E'tiroz admin panelda | ✅ | Ochiq e'tirozlar ro'yxatida; shartnoma `objected`; statistika; admin javobi |
| TEST 8 — Rozilikda PDF yaratiladi | ✅ | OTP 60 s kutish; noto'g'ri kod 400; boshqa matn hashi bilan 409; ikki marta tasdiqlash 409; PDF hash = saqlangan hash; snapshot matni |
| TEST 9 — Admin va xaridor bir xil PDF | ✅ | Ikki tomondan yuklangan PDF baytlari SHA-256 bo'yicha bir xil; imzosiz havola 403; tasdiqlangan shartnomani qayta ochish OTP talab qiladi |
| TEST 10 — "Mening shartnomalarim" | ✅ | Bog'langandan keyin ro'yxatda; raqam, F.I.Sh., sana, telefon, versiya, holat, to'lov; to'liq matn; tarix; kabinetdagi PDF aynan rozilik bildirilgan PDF |
| TEST 11 — Excel eksport | ✅ | XLSX ochiladi; TZ'dagi barcha 10 ustun bor; filtr + qidiruv (telefon qismi, shartnoma raqami) |
| TEST 12 — Yangi versiya eskisini o'zgartirmaydi | ✅ | Yurist belgisisiz tasdiqlanmaydi; belgini va faollashtirishni faqat super admin qo'yadi; v1.1 da qaytarish 10% → 15%; diff ko'rsatiladi; eski shartnoma snapshot/PDF/hash o'zgarmadi (10% qoldi); DB to'g'ridan-to'g'ri UPDATE/DELETE trigger bilan bloklandi |
| TEST 13 — To'lovsiz kirish yo'q | ✅ | To'lovsiz 409 + qaysi shart bajarilmagani; oddiy admin 403; to'lovdan keyin test rejimida `dry_run`, `users.access_until` o'zgarmadi; to'lov yozuvini o'chirib bo'lmaydi |
| TEST 14 — Boshqa xaridor ko'ra olmaydi | ✅ | Begona shartnoma 404 (mavjudligi ham oshkor qilinmaydi); boshqa shartnoma sessiyasi ishlamaydi; o'quvchi admin API'ga 403; initData'siz 401; bekor qilingan havola 410; muddati o'tgan havola 410 |
| Audit | ✅ | Hash zanjiri butun; UPDATE/DELETE/TRUNCATE taqiqlangan; audit va server logida token yo'q; barcha asosiy amallar qayd etilgan |
| TEST 15 — Mavjud funksiyalar buzilmagan | ✅ | `/api/health`, `/api/auth`, `/api/content`, `/api/admin/stats`, bosh sahifa |
| TEST 15b — Modul o'chiq | ✅ | `CONTRACTS_ENABLED=false`: shartnoma jadvallari yaratilmaydi, `/contract` va admin API 404 |
| Unit (9 ta) | ✅ | render, narx hisobi, diff, validatsiya, token/imzo/muddat, sozlamalar, PDF |

### Mavjud test to'plamlari (regressiya)

| To'plam | Natija |
|---|---|
| `npm run test:i18n` | 5 / 5 ✅ |
| `npm run test:access` | 12 / 12 ✅ |
| `npm run test:material-agent` | 14 / 15 — **avvaldan mavjud muammo.** O'zgarishlarim olib tashlangan asl `main` kodida bu to'plam 2 ta xato bergan (13/15); xato beruvchi "integratsiya" testlari beqaror va shartnoma moduliga aloqasi yo'q |
| `npm run check` (sintaksis) | ✅ (Linux/Railway shell sintaksisi; Windows'da fayllar alohida `node --check` bilan tekshirildi) |

### 2-bosqich (to‘lov cheklari, kirish, qaytarish, modul ko‘rinishi) — `npm run test:contracts` 30 / 30 ✅

| Test | Nima tekshirildi |
|---|---|
| TEST 2 (yangilangan) | Bo‘lib to‘lash bilan shartnoma yaratib bo‘lmaydi (400) — hozir faqat bir martalik to‘lov |
| TEST 12 (yangilangan) | v1.1 da qaytarish muddati 3 → 5 kun, narx 1 200 000 → 1 500 000; eski shartnoma “3 kun ichida” matni bilan qoladi |
| TEST 13 | Faol kartalar mijozga ko‘rinadi; matn fayl (rasm emas) 415; sessiyasiz 401; PNG chek qabul qilinadi; admin aynan o‘sha baytlarni ko‘radi; sababsiz rad etilmaydi; rad etilgan chek tasdiqlanmaydi; Mini App orqali chek; begona shartnomaga chek 404; summa berilmasa qolgan qarz yoziladi; chek faylini o‘zgartirish/o‘chirish DB’da taqiqlangan; kirishsiz dars 403 → kirish berilgach 200; kirish 365 kun; o‘quvchi “qachondan–qachongacha”, cheklar holati va “Admin: …” tarixini ko‘radi |
| TEST 16 | 3 kundan keyin qaytarish so‘rovi 409; begona 404; takroriy 409; admin qaytarish chekini (PDF) yuklaydi; oddiy admin qaytara olmaydi (403); to‘langandan ko‘p qaytarib bo‘lmaydi; qaytarish → kirish yopiladi, dars yana 403, shartnoma bekor, to‘lov holati “qaytarilgan”, tasdiqlangan matn saqlanadi; o‘quvchi qaytarish chekini ochadi (baytlar bir xil); mijoz sahifasida arxiv shartnoma, cheklar va PDF ko‘rinadi; bekor qilingan shartnomaga chek yuklanmaydi |
| TEST 17 | Darsli + yashirin + bo‘sh modullar: o‘quvchiga faqat ko‘rinadigan va darsli modullar (`/api/course/:id/modules`, `/api/content`); yashirin modul darsi 404; admin hammasini ko‘radi; o‘quvchi visibility endpointiga kira olmaydi (403); admin ko‘rsatgach modul o‘quvchiga chiqadi |
| Unit | Seed: 1 200 000, faqat to‘liq to‘lov, to‘liq narx 2 000 000, 3 kunlik to‘liq qaytarish va tarqatish javobgarligi matnda; fayl turi baytlar bo‘yicha (HTML/EXE rad etiladi) |
| Bot (simulyatsiya) | Mijoz rasm yuboradi → “Bu to‘lov chekimi?” → saqlanadi → adminga rasm + “Tasdiqlash/Rad etish” → tasdiqlash → mijozga xabar → “Kursga kirish berish” → 27.11.2026—27.11.2027; to‘langandan keyin rasm chek deb so‘ralmaydi |
| Regressiya | `test:access` 12/12, `test:i18n` 5/5 (modul filtri mavjud dars ochilishini buzmadi) |

## 2. Qo'lda (brauzerda) tekshiruv — Playwright, Chromium

| Ekran | 390 px (telefon) | 1300 px (desktop) | Izoh |
|---|---|---|---|
| Mijoz: ma'lumotlar formasi | ✅ | — | Maydon xatolari maydon ostida; birinchi xatoli maydonga fokus; gorizontal scroll yo'q |
| Mijoz: OTP | ✅ | — | Test kodi "TEST" belgisi bilan; 60 s qayta yuborish taymeri |
| Mijoz: shartnoma matni | ✅ | — | 15 band, mundarija, belgilar qo'yilmaguncha tugma o'chiq |
| Mijoz: tasdiqlandi | ✅ | — | PDF ko'rish / yuklab olish / Telegram'ga ulash |
| PDF | ✅ | ✅ | ʻ/ʼ harflari, jadval, bandlar, tasdiqlash bloki, hash, ERI ogohlantirishi, sahifa raqami, TEST suv belgisi |
| Admin: bosh menyu qatori | — | ✅ | Mavjud uslubda, "TEST" belgisi, e'tirozlar soni |
| Admin: Shartnomalar bosh sahifasi | — | ✅ | 6 ta filtr kartochkasi |
| Admin: xaridorlar bazasi | ✅ kartalar | ✅ jadval | Desktop'da admin konteyneri tor (~880 px) — 11 ustunli jadval o'z ichida gorizontal scroll bo'ladi (AGENTS.md 18-qoida) |
| Admin: shartnoma tafsiloti | — | ✅ | Kirish tekshiruvlari, audit, to'lov |
| Admin: versiya muharriri | ✅ | — | Saqlash holati ("Saqlash *" → "Saqlangan"), band qo'shish |
| Admin: yangi shartnoma va natija | ✅ | — | Havola/xabar nusxalash, bot orqali yuborish |
| O'quvchi: Mening shartnomalarim | ✅ | — | Ro'yxat, tafsilot, tarix |

Tekshiruv paytida topilib tuzatilgan xatolar: (1) muvaffaqiyatli qadamdan keyin double-submit himoyasi qulfda qolib, OTP formasi yuborilmasdi; (2) sahifaning qat'iy CSP'si inline `style` atributlarini bloklardi; (3) uzun havola mobil xabar qutisidan chiqib ketardi; (4) yangi bazada ikki migratsiya ishga tushiruvchisi `app_migrations` jadvalini bir vaqtda yaratib poyga holati (race condition) yuzaga kelardi — qayta urinish qo'shildi.

**Telegram bot** — real Telegraf + real handlerlar + test baza bilan simulyatsiya (Telegram API stub): `/shartnoma` menyusi (5 tugma), 7 qadamli wizard (@username orqali mijoz, boshqa narx, 10% chegirma, bo'lib to'lash jadvali), yaratish, bot orqali yuborish, ro'yxat, admin bo'lmagan foydalanuvchiga menyu ko'rinmasligi, `/start c_<kod>` bilan kabinetga ulash va kodning bir martaligi — hammasi ✅.

**Qo'lda tekshirilmagan (real qurilma kerak):** haqiqiy Instagram va Telegram ilovalari ichidagi brauzer, iOS Safari'da PDF yuklab olish, haqiqiy Eskiz SMS, haqiqiy Telegram bot (token kerak). Bular staging'da qilinadi — `03-railway-deploy.md` dagi ro'yxat.

## 3. Xavfsizlik auditi (11-bosqich)

| Talab | Holat |
|---|---|
| Admin autentifikatsiyasi | Mavjud `requireAdmin` (Telegram initData HMAC + `admins` jadvali) |
| RBAC | `admin`: ko'rish, yaratish, yuborish, e'tirozga javob, to'lov qayd etish, eksport. `super_admin`: yurist belgisi, tasdiqlash, faollashtirish, kursga kirish berish, qaytarish/tuzatish yozuvi, tasdiqlangan shartnomani bekor qilish |
| Xaridor faqat o'z shartnomasini ko'radi | Mini App: `user_id` mosligi, begona → 404. Havola: token + imzolangan sessiya (shartnoma va token hashiga bog'langan), tasdiqlangandan keyin OTP |
| PDF himoyasi | Ommaviy URL yo'q. 5 daqiqalik HMAC-imzoli havola, `Cache-Control: private, no-store`, `no-referrer` |
| Token xavfsizligi | 256-bit tasodifiy; bazada faqat SHA-256; URL fragmentida (`#`) — serverga, HTTP loglarga va Referer'ga tushmaydi; muddat (14 kun), bekor qilish, qayta yaratish |
| Admin harakatlari va tasdiqlash tarixi | `contract_audit_logs` — barcha amallar |
| Audit loglarni himoyalash | Faqat INSERT (UPDATE/DELETE/TRUNCATE trigger bilan taqiqlangan) + SHA-256 hash zanjiri va tekshirish tugmasi |
| Tasdiqlangan matnni bloklash | DB trigger: snapshot, PDF, versiya, shartlar, ishtirokchi ma'lumotlari o'zgarmaydi; shartnomani o'chirib bo'lmaydi |
| SQL injection | Barcha so'rovlar parametrlangan |
| XSS | Barcha foydalanuvchi matnlari escape qilinadi; mijoz sahifasida `script-src 'self'`, `style-src 'self'` CSP |
| Brute force | Mijoz API: 40 so'rov/daqiqa/IP; OTP: 60 s oraliq, soatiga 5 ta, kodga 5 urinish, 5 daqiqa muddat |
| Loglarda shaxsiy ma'lumot | Token, OTP kodi, telefon loglanmaydi; audit tafsilotlarida token yo'q |
| Ma'lumotlar bazasi backup | **Kod bilan hal qilinmaydi** — Railway'da tekshiring (`03-railway-deploy.md`, 6-bo'lim) |

### Cheklovlar (ochiq aytilgan)
- DB triggerlari ilova va admin xatolaridan himoya qiladi; Railway DB egasi (superuser) triggerlarni o'chira oladi. To'liq kafolat uchun audit zanjiri hashini vaqti-vaqti bilan tashqariga eksport qilish kerak.
- Shaxsiy ma'lumotlar bazada shifrlanmagan (Railway disk darajasida shifrlaydi deb hisoblanadi — tasdiqlang). Maydon darajasida shifrlash keyingi bosqich.
- Imzolangan PDF havolasi 5 daqiqa ichida qayta ishlatilishi mumkin (bir martalik emas).

### Mavjud koddagi topilmalar (bu vazifa doirasidan tashqari — tegilmadi)
1. **Rate limiter IP'ni `X-Forwarded-For`ning birinchi qiymatidan oladi** (`server.js` ~164-qator). Bu qiymatni mijoz o'zi yuboradi, shuning uchun limitni aylanib o'tish mumkin. Railway proksisi haqiqiy IP'ni oxiriga qo'shadi — oxirgi qiymatni olish kerak.
2. Shu limiter `/admin` va `/auth` yo'llari uchun 40 so'rov/daqiqa/IP — shartnomalar paneli faol ishlatilganda adminni ham cheklashi mumkin.
3. `ADMIN_TELEGRAM_ID` berilmasa kod qattiq yozilgan ID'ga qaytadi (`server.js:66`, `bot.js:14`).
4. `cors()` barcha domenlarga ochiq.
