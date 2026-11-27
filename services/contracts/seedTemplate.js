'use strict';
// ======================================================
// INTPRO shartnoma LOYIHASI — versiya 1.0 (DRAFT)
// ------------------------------------------------------
// DIQQAT: bu matn yuridik maslahat EMAS. U ishlab chiqish va sinov uchun yozilgan loyiha.
// requires_legal_review=true bandlar yurist tekshiruvidan o'tmaguncha versiyani faollashtirib
// bo'lmaydi (server tomonda tekshiriladi). Matn bazada saqlanadi va admin paneldan tahrirlanadi —
// bu fayl faqat birinchi marta bo'sh bazaga loyiha qo'yish uchun.
// ======================================================

var TERMS = {
  seller_name: '[IJROCHI NOMI — YaTT yoki MChJ, to‘ldirilishi kerak]',
  seller_details: '[STIR, yuridik manzil, bank rekvizitlari, telefon — to‘ldirilishi kerak]',
  city: 'Toshkent shahri',
  course_title: 'INTPRO',
  // Darslar yozilish davridagi maxsus narx. Kurs to'liq tayyor bo'lgach yangi versiyada o'zgartiriladi
  // (reja: chegirmadagi narx 1 500 000, to'liq narx 2 000 000) — eski shartnomalar o'zgarmaydi.
  full_price: 2000000,
  price: 1200000,
  discount_percent: 0,
  price_note: 'Kurs darslari hozir yozilish jarayonida va bosqichma-bosqich joylashtiriladi, shu sababli kurs vaqtincha maxsus narxda taklif etiladi. Kurs to‘liq tayyor bo‘lgach yangi xaridorlar uchun narx o‘zgarishi mumkin; ushbu shartnoma bo‘yicha to‘langan summa va shartlar o‘zgarmaydi.',
  course_duration: '11 ta modul (darslar yozilish jarayonida)',
  access_period_days: 365,
  lesson_schedule: 'Kurs darslari hozir yozilish jarayonida. Modullar tayyor bo‘lishi bilan YOSHUZBEKK Mini App platformasida bosqichma-bosqich joylashtiriladi; Buyurtmachiga faqat joylashtirilgan modullar ko‘rinadi. Qolgan modullar tayyor bo‘lgach kirish muddati davomida qo‘shimcha to‘lovsiz ochiladi. Keyingi modul oldingi modul testi muvaffaqiyatli topshirilgach ochiladi.',
  payment_types: ['full'],
  installment_terms: '',
  payment_method: 'To‘lov Ijrochining bank kartasiga (Uzcard yoki Humo) bir martada o‘tkaziladi. Karta raqamlari shartnoma sahifasida va Mini App’da ko‘rsatiladi. Buyurtmachi to‘lov chekini (rasm yoki PDF) yuboradi; to‘lov Ijrochi chekni tekshirib tasdiqlagandan so‘ng qabul qilingan hisoblanadi. To‘lov va pul qaytarish cheklari shartnoma bilan birga saqlanadi va ikkala Tomonga ham ko‘rinadi.',
  refund_withheld_percent: 0,
  refund_window_days: 3,
  support_contact: 'Telegram: @texnikuzb',
  privacy_policy: 'Shaxsga doir ma’lumotlarni qayta ishlash siyosati (LOYIHA)\n\n' +
    '1. Qaysi ma’lumotlar yig‘iladi: ism, familiya, tug‘ilgan sana, telefon raqami, ixtiyoriy ravishda elektron pochta, shartnomaga rozilik vaqti va texnik ma’lumotlar (IP-manzil, brauzer turi).\n' +
    '2. Maqsad: shartnoma tuzish va ijro etish, to‘lovlarni hisobga olish, kursga kirish huquqini berish, nizolarda dalil sifatida foydalanish.\n' +
    '3. Saqlash muddati: shartnoma amal qilgan davr va undan keyin qonunchilikda belgilangan muddat.\n' +
    '4. Uchinchi shaxslarga berilmaydi, qonunchilikda nazarda tutilgan hollar va SMS orqali tasdiqlash xizmati bundan mustasno.\n' +
    '5. Siz o‘z ma’lumotlaringiz bilan tanishish, ularni tuzatish va qonunchilikda nazarda tutilgan hollarda o‘chirishni talab qilish huquqiga egasiz.\n' +
    '6. Murojaat uchun: {{support_contact}}.\n\n' +
    '[YURIST TEKSHIRUVI KERAK: “Shaxsga doir ma’lumotlar to‘g‘risida”gi Qonun, jumladan ma’lumotlarni O‘zbekiston hududida saqlash talabi.]'
};

function c(key, title, body, legal) {
  return { key: key, title: title, body: body, requires_legal_review: Boolean(legal), legal_category: legal || null };
}

var CLAUSES = [
  c('parties', 'Tomonlar',
    '{{seller_name}} (keyingi o‘rinlarda — “Ijrochi”) bir tomondan, va {{buyer_full_name}}, tug‘ilgan sanasi {{buyer_birth_date}}, telefon raqami {{buyer_phone}} (keyingi o‘rinlarda — “Buyurtmachi”) ikkinchi tomondan, ushbu shartnomani quyidagilar haqida tuzdilar.'),
  c('subject', 'Shartnoma predmeti',
    'Ijrochi Buyurtmachiga “{{course_title}}” (keyingi o‘rinlarda — “Kurs”) onlayn videokursiga shaxsiy foydalanish uchun kirish huquqini beradi, Buyurtmachi esa ushbu shartnomada belgilangan haqni to‘laydi.'),
  c('content', 'Kurs mazmuni va darslarni joylashtirish tartibi',
    'Kurs hajmi: {{course_duration}}.\n{{lesson_schedule}}\nIjrochi kurs mazmunini sifatini oshirish maqsadida yangilashi mumkin; bunda umumiy hajm kamaytirilmaydi.'),
  c('access', 'Kursga kirish muddati',
    'Kursga kirish huquqi Ijrochi to‘lovni tasdiqlab, kirishni faollashtirgan kundan boshlab {{access_period_days}} kun muddatga beriladi. Kirish qachondan qachongacha amal qilishi Buyurtmachining shaxsiy kabinetida (Mini App → Profil → Mening shartnomalarim) ko‘rsatiladi. Kirish muddati davomida Buyurtmachi joylashtirilgan darslarni ko‘rishi va darslar ostida savol berishi mumkin. Bitta akkauntdan bir vaqtning o‘zida faqat bitta qurilmada foydalanish mumkin.'),
  c('price', 'Narx va to‘lov tartibi',
    'Kursning to‘liq narxi (chegirmasiz): {{full_price_formatted}}.\nUshbu shartnoma bo‘yicha kurs narxi: {{price_formatted}}. {{price_note}}\nChegirma: {{discount_formatted}}.\nTo‘lanadigan yakuniy summa: {{final_price_formatted}}.\nTo‘lov turi: {{payment_type_label}}.\n{{payment_method}}\n{{installment_block}}'),
  c('rights', 'Tomonlarning huquq va majburiyatlari',
    'Ijrochi majburiyatlari: to‘lov tasdiqlangach kursga kirishni ta’minlash; texnik nosozliklarni oqilona muddatda bartaraf etish; Buyurtmachi savollariga {{support_contact}} orqali javob berish.\n' +
    'Buyurtmachi majburiyatlari: to‘lovni o‘z vaqtida amalga oshirish; akkaunt ma’lumotlarini uchinchi shaxslarga bermaslik; kurs materiallaridan faqat shaxsiy o‘qish maqsadida foydalanish.\n' +
    'Buyurtmachi huquqlari: kurs materiallaridan kirish muddati davomida foydalanish; kurs bo‘yicha savol berish; ushbu shartnomada belgilangan tartibda shartnomani bekor qilish.'),
  c('personal_use', 'Shaxsiy foydalanish shartlari',
    'Kursga kirish huquqi faqat Buyurtmachining shaxsan o‘zi uchun beriladi. Akkauntni boshqa shaxsga berish, birgalikda foydalanish yoki tijoriy maqsadda guruhga ko‘rsatish taqiqlanadi. Qoidabuzarlik aniqlansa, Ijrochi kirishni to‘xtatib qo‘yishi mumkin.', 'personal_use'),
  c('copyright', 'Mualliflik huquqi va darslarni tarqatish taqiqi',
    'Kursdagi barcha video darslar, fayllar, shablonlar va matnlar Ijrochining intellektual mulki hisoblanadi. Ularni yuklab olish, ekrandan yozib olish, nusxalash, boshqa shaxslarga yuborish, internetga joylash yoki sotish qat’iyan taqiqlanadi — bu taqiq pulni qaytarish muddati davomida ham amal qiladi. Ushbu band buzilgan taqdirda Ijrochi kirishni pul qaytarmasdan bekor qilish va qonunchilikka muvofiq zararni undirish huquqiga ega.', 'copyright'),
  c('refund', 'Pulni qaytarish shartlari',
    'Agar darslar Buyurtmachiga mos kelmasa, u kursga kirish faollashtirilgan kundan boshlab {{refund_window_days}} kun ichida Mini App (Mening shartnomalarim → “Pulni qaytarishni so‘rash”), shartnoma sahifasi yoki {{support_contact}} orqali murojaat qilishi mumkin. Bunda {{refund_amount_text}} bir martada qaytariladi va kursga kirish bekor qilinadi. Pul qaytarilganini tasdiqlovchi chek shartnoma bilan birga saqlanadi va Buyurtmachiga ko‘rinadi.\n' +
    'Agar Buyurtmachi shu {{refund_window_days}} kun ichida kurs materiallarini yuklab olgan, ekrandan yozib olgan, nusxalagan, boshqa shaxslarga bergan yoki tarqatgan bo‘lsa yoxud foydalanish qoidalarini buzgan bo‘lsa, to‘lov qaytarilmaydi. Bunday harakatlar Ijrochining mualliflik huquqi va intellektual mulkiga oid huquqlarining buzilishi hisoblanadi va Buyurtmachi O‘zbekiston Respublikasi qonunchiligiga muvofiq javobgar bo‘ladi.\n' +
    '{{refund_window_days}} kunlik muddat o‘tgach to‘lov qaytarilmaydi. [YURIST TEKSHIRUVI KERAK: qaytarish muddati va summasi, iste’molchilar huquqlarini himoya qilish qonunchiligiga mosligi.]', 'refund'),
  c('cancellation', 'Shartnomani bekor qilish tartibi',
    'Shartnoma Tomonlarning kelishuvi bilan yoki ushbu shartnomada nazarda tutilgan asoslar bo‘yicha bir tomonlama bekor qilinishi mumkin. Bekor qilish to‘g‘risidagi xabar {{support_contact}} orqali yuboriladi. Bekor qilinganda kursga kirish to‘xtatiladi va hisob-kitob “Pulni qaytarish shartlari” bandiga muvofiq amalga oshiriladi.', 'cancellation'),
  c('liability', 'Javobgarlik',
    'Tomonlar o‘z majburiyatlarini bajarmaganlik uchun O‘zbekiston Respublikasi qonunchiligiga muvofiq javob beradilar. Ijrochi Buyurtmachining internet aloqasi, qurilmasi yoki uchinchi shaxs xizmatlaridagi nosozliklar uchun javob bermaydi. [YURIST TEKSHIRUVI KERAK: jarima va javobgarlik chegaralari.]', 'penalty'),
  c('personal_data', 'Shaxsga doir ma’lumotlar',
    'Buyurtmachi ushbu shartnomani tuzish va ijro etish maqsadida o‘zining ism-familiyasi, tug‘ilgan sanasi va telefon raqami qayta ishlanishiga rozilik beradi. Ma’lumotlar “Shaxsga doir ma’lumotlarni qayta ishlash siyosati”ga muvofiq saqlanadi va uchinchi shaxslarga berilmaydi, qonunchilikda nazarda tutilgan hollar bundan mustasno.', 'personal_data'),
  c('electronic', 'Elektron shaklda tuzish',
    'Buyurtmachi shartnoma matni bilan to‘liq tanishib, elektron sahifadagi “Shartnomani to‘liq o‘qib chiqdim” va “Shartnoma shartlariga roziman” belgilarini qo‘yib, “Shartnomani tasdiqlash” tugmasini bosgan paytdan boshlab shartnoma tuzilgan hisoblanadi. Bu oddiy elektron rozilik bo‘lib, elektron raqamli imzo (ERI) hisoblanmaydi. Tasdiqlangan matn o‘zgarmas nusxa sifatida saqlanadi va Buyurtmachiga PDF shaklida taqdim etiladi.', 'electronic_acceptance'),
  c('disputes', 'Nizolarni hal qilish',
    'Nizolar avvalo muzokaralar yo‘li bilan hal qilinadi. Kelishuvga erishilmasa, nizo O‘zbekiston Respublikasi qonunchiligiga muvofiq vakolatli sudda ko‘rib chiqiladi.'),
  c('final', 'Yakuniy qoidalar va rekvizitlar',
    'Shartnoma tasdiqlangan kundan boshlab kuchga kiradi va Tomonlar o‘z majburiyatlarini to‘liq bajargunga qadar amal qiladi.\nIjrochi rekvizitlari: {{seller_name}}; {{seller_details}}.\nBuyurtmachi: {{buyer_full_name}}, tug‘ilgan sanasi {{buyer_birth_date}}, telefon {{buyer_phone}}.')
];

async function seedIfEmpty(pool) {
  var existing = await pool.query("SELECT id FROM contract_templates WHERE code = 'INTPRO' LIMIT 1");
  if (existing.rows.length) return null;
  var course = await pool.query("SELECT id, title FROM courses WHERE title ILIKE '%INTPRO%' ORDER BY id LIMIT 1");
  var courseId = course.rows[0] ? course.rows[0].id : null;
  var client = await pool.connect();
  try {
    await client.query('BEGIN');
    var t = await client.query(
      "INSERT INTO contract_templates (code, title, description, course_id) VALUES ('INTPRO', $1, $2, $3) ON CONFLICT (code) DO NOTHING RETURNING id",
      ['INTPRO onlayn kursi shartnomasi', 'Revit 2024 onlayn videokursi uchun elektron shartnoma (oferta) shabloni', courseId]
    );
    if (!t.rows.length) { await client.query('ROLLBACK'); return null; }
    var v = await client.query(
      `INSERT INTO contract_versions (template_id, major, minor, version_label, status, title, clauses, terms, change_note, created_by_name)
       VALUES ($1, 1, 0, '1.0', 'draft', $2, $3, $4, $5, 'system') RETURNING id`,
      [t.rows[0].id, 'Onlayn videokurs xizmatlarini ko‘rsatish shartnomasi', JSON.stringify(CLAUSES), JSON.stringify(TERMS),
        'Birinchi loyiha (tizim tomonidan). Yurist tekshiruvi kerak.']
    );
    await client.query(
      "INSERT INTO contract_audit_logs (actor_type, actor_name, version_id, action, details) VALUES ('system', 'seed', $1, 'version_seeded', $2)",
      [v.rows[0].id, JSON.stringify({ version: '1.0', status: 'draft' })]
    );
    await client.query('COMMIT');
    console.log('  [OK] Shartnoma shabloni loyihasi (INTPRO v1.0, Draft) yaratildi');
    return v.rows[0].id;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (rb) {}
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { seedIfEmpty: seedIfEmpty, DEFAULT_TERMS: TERMS, DEFAULT_CLAUSES: CLAUSES };
