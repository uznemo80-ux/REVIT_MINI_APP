'use strict';

// INTPRO kursining 5-moduli uchun YouTube darslarini bir martalik joylash.
// Manba: YouTube playlist "PRO / INT / M5" (list=PLHAg242Cp9_A), 5 ta video.
//
// Xavfsizlik qoidalari:
// - Faqat bir marta ishlaydi (academy_settings'dagi bayroq). Admin keyin darsni o'chirsa, qayta qo'shilmaydi.
// - Video kursda allaqachon bor bo'lsa (shu video ID), o'sha dars tegilmaydi.
// - 5-modulda videosi yo'q bo'sh dars bo'lsa, o'sha dars to'ldiriladi (nomi saqlanadi); bo'lmasa yangi dars qo'shiladi.
// - Kurs yoki modulni aniq topa olmasa, hech narsa o'zgartirmaydi va sababini logga yozadi.

var FLAG_KEY = 'seed_intpro_m5_youtube_v1';
var MODULE_POSITION = 5;
var NEW_MODULE_TITLE = '5-Modul — 3ds Max';

var LESSONS = [
  { videoId: 'UVhLObQFg94', title: 'M5 D1 / 3ds Max o‘rnatish (2024 versiyasi)' },
  { videoId: 'rrHmt_ul2Vk', title: 'M5 D2 / Renderlarni ko‘rib chiqish va tahlil qilish' },
  { videoId: 'DU5ADuwtz1U', title: 'M5 D3 / 3ds Max’da harakatlanish' },
  { videoId: 'QilA6kfBRxU', title: 'M5 D4 / 3ds Max’da o‘lcham olish' },
  { videoId: 'OXYhqG8g80A', title: 'M5 D5 / Model yasashda boshlang‘ich ma’lumotlar' }
];

function videoUrl(id) { return 'https://youtu.be/' + id; }

async function findIntproCourse(db) {
  var r = await db.query("SELECT id, title FROM courses WHERE title ILIKE '%intpro%' ORDER BY id ASC");
  if (r.rows.length === 1) return { course: r.rows[0] };
  if (r.rows.length > 1) return { reason: 'INTPRO nomli kurs bir nechta (' + r.rows.length + ' ta)' };
  r = await db.query("SELECT id, title FROM courses WHERE title ILIKE '%revit%' AND title ILIKE '%interyer%' ORDER BY id ASC");
  if (r.rows.length === 1) return { course: r.rows[0] };
  return { reason: 'INTPRO kursi topilmadi' };
}

async function findOrCreateModule(db, courseId) {
  var mods = (await db.query(
    'SELECT id, title, order_index FROM modules WHERE course_id = $1 ORDER BY order_index ASC, id ASC',
    [courseId]
  )).rows;
  if (mods.length >= MODULE_POSITION) return { module: mods[MODULE_POSITION - 1], created: false };
  if (mods.length === MODULE_POSITION - 1) {
    var created = (await db.query(
      'INSERT INTO modules (course_id, title, order_index) VALUES ($1, $2, (SELECT COALESCE(MAX(order_index), 0) + 1 FROM modules WHERE course_id = $1)) RETURNING id, title, order_index',
      [courseId, NEW_MODULE_TITLE]
    )).rows[0];
    return { module: created, created: true };
  }
  return { reason: 'kursda ' + mods.length + ' ta modul bor, 5-modulni aniqlab bo‘lmadi' };
}

function hasVideoSource(l) {
  return Boolean((l.youtube_url && String(l.youtube_url).trim()) || l.bunny_video_id || l.telegram_file_id || l.telegram_message_id);
}

async function seedIntproM5(db, log) {
  log = log || console;
  var flag = await db.query('SELECT value FROM academy_settings WHERE key = $1 LIMIT 1', [FLAG_KEY]);
  if (flag.rows.length) return { skipped: 'already_done' };

  var c = await findIntproCourse(db);
  if (!c.course) { log.warn('⚠️ INTPRO M5 SEED: ' + c.reason + ' — darslar joylanmadi'); return { skipped: c.reason }; }
  var m = await findOrCreateModule(db, c.course.id);
  if (!m.module) { log.warn('⚠️ INTPRO M5 SEED: ' + m.reason + ' — darslar joylanmadi'); return { skipped: m.reason }; }
  var moduleId = m.module.id;

  var courseLessons = (await db.query(
    'SELECT l.id, l.youtube_url FROM lessons l JOIN modules mm ON mm.id = l.module_id WHERE mm.course_id = $1',
    [c.course.id]
  )).rows;
  var existingIds = new Set();
  courseLessons.forEach(function (l) {
    var u = String(l.youtube_url || '');
    LESSONS.forEach(function (x) { if (u.indexOf(x.videoId) !== -1) existingIds.add(x.videoId); });
  });

  var emptyLessons = (await db.query(
    'SELECT id, title, youtube_url, bunny_video_id, telegram_file_id, telegram_message_id, task_text FROM lessons WHERE module_id = $1 ORDER BY order_index ASC, id ASC',
    [moduleId]
  )).rows.filter(function (l) { return !hasVideoSource(l) && !String(l.task_text || '').trim(); });

  var added = 0, filled = 0, kept = 0;
  for (var i = 0; i < LESSONS.length; i++) {
    var item = LESSONS[i];
    if (existingIds.has(item.videoId)) { kept++; continue; }
    var slot = emptyLessons.shift();
    if (slot) {
      await db.query('UPDATE lessons SET youtube_url = $1 WHERE id = $2', [videoUrl(item.videoId), slot.id]);
      filled++;
    } else {
      await db.query(
        'INSERT INTO lessons (module_id, title, order_index, youtube_url, is_free) VALUES ($1, $2, (SELECT COALESCE(MAX(order_index), 0) + 1 FROM lessons WHERE module_id = $1), $3, false)',
        [moduleId, item.title, videoUrl(item.videoId)]
      );
      added++;
    }
  }

  await db.query(
    'INSERT INTO academy_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
    [FLAG_KEY, JSON.stringify({ module_id: moduleId, added: added, filled: filled, kept: kept, at: new Date().toISOString() })]
  );
  log.log('✅ INTPRO M5 SEED: modul "' + m.module.title + '" (id=' + moduleId + (m.created ? ', yangi' : '') + '): ' +
    added + ' ta yangi dars, ' + filled + ' ta bo‘sh dars to‘ldirildi, ' + kept + ' ta oldindan bor edi');
  return { moduleId: moduleId, createdModule: m.created, added: added, filled: filled, kept: kept };
}

// 5-modul yangi bo'lgani uchun unga hech kimda alohida ruxsat yo'q edi, 2–4-modullar esa ko'p o'quvchiga
// admin tomonidan alohida ochilgan. Bir martalik: 4-modulga alohida ruxsati bor har bir o'quvchiga
// 5-modulga ham xuddi shunday ruxsat beriladi. Keyin admin olib tashlasa, qayta berilmaydi.
var GRANTS_FLAG_KEY = 'seed_intpro_m5_grants_v1';

async function grantM5LikeM4(db, log) {
  log = log || console;
  var flag = await db.query('SELECT value FROM academy_settings WHERE key = $1 LIMIT 1', [GRANTS_FLAG_KEY]);
  if (flag.rows.length) return { skipped: 'already_done' };

  var c = await findIntproCourse(db);
  if (!c.course) { log.warn('⚠️ INTPRO M5 GRANTS: ' + c.reason); return { skipped: c.reason }; }
  var mods = (await db.query(
    'SELECT id, title FROM modules WHERE course_id = $1 ORDER BY order_index ASC, id ASC',
    [c.course.id]
  )).rows;
  if (mods.length < MODULE_POSITION) {
    log.warn('⚠️ INTPRO M5 GRANTS: kursda ' + mods.length + ' ta modul bor');
    return { skipped: 'kursda ' + mods.length + ' ta modul bor' };
  }
  var m4 = mods[MODULE_POSITION - 2], m5 = mods[MODULE_POSITION - 1];
  var r = await db.query(
    'INSERT INTO module_access_grants (user_id, module_id) SELECT g.user_id, $2 FROM module_access_grants g WHERE g.module_id = $1 ON CONFLICT (user_id, module_id) DO NOTHING',
    [m4.id, m5.id]
  );
  await db.query(
    'INSERT INTO academy_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
    [GRANTS_FLAG_KEY, JSON.stringify({ from_module_id: m4.id, to_module_id: m5.id, granted: r.rowCount, at: new Date().toISOString() })]
  );
  log.log('✅ INTPRO M5 GRANTS: 4-modul ochiq ' + r.rowCount + ' ta o‘quvchiga 5-modul ham ochildi (module_id=' + m5.id + ')');
  return { fromModuleId: m4.id, toModuleId: m5.id, granted: r.rowCount };
}

module.exports = { seedIntproM5: seedIntproM5, grantM5LikeM4: grantM5LikeM4, LESSONS: LESSONS, FLAG_KEY: FLAG_KEY, GRANTS_FLAG_KEY: GRANTS_FLAG_KEY };
