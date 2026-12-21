'use strict';

// "AI bilan Revit" kursini bir martalik joylash: 7 modul (kurs rejasi bo'yicha), tayyor 10 ta dars.
// Videolar YouTube'da Private rejimda (faqat taklif qilingan emaillar ko'radi), shuning uchun
// darslarga youtube_private = true qo'yiladi va Mini App "YouTube'da ochish" tugmasini ko'rsatadi.
//
// Xavfsizlik qoidalari:
// - Faqat bir marta ishlaydi (academy_settings bayrog'i). Admin keyin o'zgartirsa, qayta tegilmaydi.
// - Shu nomli kurs allaqachon bo'lsa, hech narsa yaratmaydi.
// - Darslardan birortasining video havolasi bo'lmasa, umuman ishlamaydi (yarim kurs yaratilmaydi).
// - Hammasi bitta tranzaksiyada: xato bo'lsa, hech narsa qolmaydi.

var FLAG_KEY = 'seed_ai_bilan_revit_v1';

var COURSE = {
  title: 'AI bilan Revit',
  subtitle: 'Claude AI yordamida Revit 2024 da modellashtirish, hujjatlar va o‘z plaginlaringiz. 7 modul, 26 dars.',
  price: '800 000 so‘m',
  totalModules: 7,
  totalLessons: 26,
  releaseDate: '2026',
  categories: ['Revit', 'BIM']
};

// Kurs rejasi (1-dars slaydi "Kurs: 7 modul, 26 dars")
var MODULES = [
  '1-Modul — Asoslar',
  '2-Modul — Claude bilan samarali ishlash',
  '3-Modul — Revitga ulash',
  '4-Modul — Modellashtirish',
  '5-Modul — Hujjatlar va tekshiruv',
  '6-Modul — Plagin va AI agent',
  '7-Modul — Photoshop, animatsiya, yakun'
];

// youtube: YouTube video ID (Private, pleylist PLSO8lPBcomuE).
var LESSONS = [
  { module: 1, title: '1-dars. AI bilan Revit', youtube: 'm81dYMrwjAQ' },
  { module: 1, title: '2-dars. Tayyorgarlik', youtube: 'YuewMEojyyA' },
  { module: 1, title: '3-dars. AI bilan to‘g‘ri gaplashish', youtube: '3FeA7F2NrnQ' },
  { module: 1, title: '4-dars. Fayl tartibi va xavfsizlik', youtube: 'FvcEXHm0Dj0' },
  { module: 2, title: '5-dars. Limit', youtube: 'IvCzhEHjL6A' },
  { module: 2, title: '6-dars. Kontekst va sessiyalar', youtube: 'S5tfXGxqqSg' },
  { module: 2, title: '7-dars. Project va doimiy qoidalar', youtube: 'ceNbYzc6mYs' },
  { module: 2, title: '8-dars. Skill, plugin, connector', youtube: '679d1CYrHCg' },
  { module: 2, title: '9-dars. GitHub', youtube: 'dl2FQc7_Tj0' },
  { module: 3, title: '10-dars. Revitga ulash usullari', youtube: 'G1Sod_Ks8HE' }
];

function isVideoId(s) { return /^[A-Za-z0-9_-]{11}$/.test(String(s || '')); }

async function seedAiRevit(db, log, opts) {
  log = log || console;
  var lessons = (opts && opts.lessons) || LESSONS;

  var missing = lessons.filter(function (l) { return !isVideoId(l.youtube); });
  if (missing.length) return { skipped: 'no_videos', missing: missing.length };

  var flag = await db.query('SELECT 1 FROM academy_settings WHERE key = $1 LIMIT 1', [FLAG_KEY]);
  if (flag.rows.length) return { skipped: 'already_done' };

  var exists = await db.query('SELECT id FROM courses WHERE lower(title) = lower($1) LIMIT 1', [COURSE.title]);
  if (exists.rows.length) {
    log.warn('⚠️ AI REVIT SEED: "' + COURSE.title + '" kursi allaqachon bor (id=' + exists.rows[0].id + ') — tegilmadi');
    await db.query('INSERT INTO academy_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [FLAG_KEY, JSON.stringify({ skipped: 'course_exists', course_id: exists.rows[0].id })]);
    return { skipped: 'course_exists' };
  }

  var client = db.connect ? await db.connect() : db;
  try {
    await client.query('BEGIN');
    var course = (await client.query(
      'INSERT INTO courses (title, subtitle, price, total_modules, total_lessons, release_date, cover_url, status, category, categories, is_free, order_index) ' +
      "VALUES ($1, $2, $3, $4, $5, $6, '', 'published', $7, $8, false, (SELECT COALESCE(MAX(order_index), 0) + 1 FROM courses)) RETURNING id",
      [COURSE.title, COURSE.subtitle, COURSE.price, COURSE.totalModules, COURSE.totalLessons, COURSE.releaseDate, COURSE.categories[0], COURSE.categories]
    )).rows[0];

    var moduleIds = [];
    for (var i = 0; i < MODULES.length; i++) {
      moduleIds.push((await client.query(
        'INSERT INTO modules (course_id, title, order_index) VALUES ($1, $2, $3) RETURNING id',
        [course.id, MODULES[i], i + 1]
      )).rows[0].id);
    }

    var perModule = {};
    for (var j = 0; j < lessons.length; j++) {
      var l = lessons[j];
      perModule[l.module] = (perModule[l.module] || 0) + 1;
      await client.query(
        'INSERT INTO lessons (module_id, title, order_index, youtube_url, is_free, youtube_private) VALUES ($1, $2, $3, $4, false, true)',
        [moduleIds[l.module - 1], l.title, perModule[l.module], 'https://youtu.be/' + l.youtube]
      );
    }

    await client.query('INSERT INTO academy_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [FLAG_KEY, JSON.stringify({ course_id: course.id, modules: moduleIds.length, lessons: lessons.length, at: new Date().toISOString() })]);
    await client.query('COMMIT');
    log.log('✅ AI REVIT SEED: "' + COURSE.title + '" kursi (id=' + course.id + '): ' + moduleIds.length + ' modul, ' + lessons.length + ' dars, narx ' + COURSE.price);
    return { courseId: course.id, moduleIds: moduleIds, lessons: lessons.length };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (re) {}
    throw e;
  } finally {
    if (client !== db && client.release) client.release();
  }
}

// Bosh sahifada faqat show_on_home = true kurslar chiqadi: sotuvdagi yangi kursni u yerga ham qo'shish (bir martalik).
var HOME_FLAG_KEY = 'seed_ai_bilan_revit_home_v1';

async function featureAiRevit(db, log) {
  log = log || console;
  var flag = await db.query('SELECT 1 FROM academy_settings WHERE key = $1 LIMIT 1', [HOME_FLAG_KEY]);
  if (flag.rows.length) return { skipped: 'already_done' };
  var c = await db.query(
    'SELECT c.id, c.status, c.show_on_home, (SELECT count(*)::int FROM lessons l JOIN modules m ON m.id = l.module_id WHERE m.course_id = c.id) AS lessons ' +
    'FROM courses c WHERE lower(c.title) = lower($1) ORDER BY c.id LIMIT 1', [COURSE.title]);
  if (!c.rows.length) {
    log.warn('⚠️ AI REVIT HOME: "' + COURSE.title + '" kursi bazada yo‘q (seed ishlamagan) — keyingi ishga tushishda qayta tekshiriladi');
    return { skipped: 'no_course' };
  }
  var row = c.rows[0];
  await db.query('UPDATE courses SET show_on_home = true WHERE id = $1', [row.id]);
  await db.query('INSERT INTO academy_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
    [HOME_FLAG_KEY, JSON.stringify({ course_id: row.id, at: new Date().toISOString() })]);
  log.log('✅ AI REVIT HOME: kurs id=' + row.id + ' (' + row.status + ', ' + row.lessons + ' dars) bosh sahifaga qo‘shildi');
  return { courseId: row.id, lessons: row.lessons };
}

// Kurs muqovasi (public/img/courses/ai-bilan-revit.jpg, YouTube dars muqovalari uslubida).
// Faqat muqova bo'sh bo'lsa qo'yiladi — admin o'zi qo'ygan rasm ustidan yozilmaydi. Bir martalik.
var COVER_FLAG_KEY = 'seed_ai_bilan_revit_cover_v1';
var COVER_URL = '/img/courses/ai-bilan-revit.jpg';

async function coverAiRevit(db, log) {
  log = log || console;
  var flag = await db.query('SELECT 1 FROM academy_settings WHERE key = $1 LIMIT 1', [COVER_FLAG_KEY]);
  if (flag.rows.length) return { skipped: 'already_done' };
  var c = await db.query('SELECT id, cover_url FROM courses WHERE lower(title) = lower($1) ORDER BY id LIMIT 1', [COURSE.title]);
  if (!c.rows.length) return { skipped: 'no_course' };
  var row = c.rows[0];
  var set = !String(row.cover_url || '').trim();
  if (set) await db.query('UPDATE courses SET cover_url = $1 WHERE id = $2', [COVER_URL, row.id]);
  await db.query('INSERT INTO academy_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
    [COVER_FLAG_KEY, JSON.stringify({ course_id: row.id, set: set, at: new Date().toISOString() })]);
  log.log('✅ AI REVIT COVER: kurs id=' + row.id + (set ? ' muqovasi qo‘yildi' : ' muqovasi bor edi, tegilmadi'));
  return { courseId: row.id, set: set };
}

// Kurs alohida sotiladi: umumiy (INTPRO) a'zolik bu kursni ochmasin (courses.separate_access = true). Bir martalik.
var SEPARATE_FLAG_KEY = 'seed_ai_bilan_revit_separate_v1';

async function separateAiRevit(db, log) {
  log = log || console;
  var flag = await db.query('SELECT 1 FROM academy_settings WHERE key = $1 LIMIT 1', [SEPARATE_FLAG_KEY]);
  if (flag.rows.length) return { skipped: 'already_done' };
  var c = await db.query('SELECT id FROM courses WHERE lower(title) = lower($1) ORDER BY id LIMIT 1', [COURSE.title]);
  if (!c.rows.length) return { skipped: 'no_course' };
  var id = c.rows[0].id;
  await db.query('UPDATE courses SET separate_access = true WHERE id = $1', [id]);
  await db.query('INSERT INTO academy_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
    [SEPARATE_FLAG_KEY, JSON.stringify({ course_id: id, at: new Date().toISOString() })]);
  log.log('✅ AI REVIT SEPARATE: kurs id=' + id + ' alohida a‘zolikli qilindi (umumiy a‘zolik uni ochmaydi)');
  return { courseId: id };
}

module.exports = { seedAiRevit: seedAiRevit, featureAiRevit: featureAiRevit, coverAiRevit: coverAiRevit, separateAiRevit: separateAiRevit, COVER_URL: COVER_URL, HOME_FLAG_KEY: HOME_FLAG_KEY, COURSE: COURSE, MODULES: MODULES, LESSONS: LESSONS, FLAG_KEY: FLAG_KEY };
