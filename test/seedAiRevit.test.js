'use strict';
/**
 * "AI bilan Revit" kurs seed testi.
 *   TEST_DATABASE_URL=postgres://... node --test test/seedAiRevit.test.js
 * O'zining vaqtinchalik sxemasida ishlaydi va oxirida uni o'chiradi.
 */
var test = require('node:test');
var assert = require('node:assert/strict');
var seed = require('../services/seedAiRevit');

var DB = process.env.TEST_DATABASE_URL;
var skip = !DB && 'TEST_DATABASE_URL berilmagan';
var SCHEMA = 'airevit_' + process.pid;
var pool;
var silent = { log: function () {}, warn: function () {} };

async function reset() {
  await pool.query('DROP SCHEMA IF EXISTS ' + SCHEMA + ' CASCADE');
  await pool.query('CREATE SCHEMA ' + SCHEMA);
  await pool.query('CREATE TABLE courses (id SERIAL PRIMARY KEY, title TEXT NOT NULL, subtitle TEXT, price TEXT, total_modules INT, total_lessons INT, release_date TEXT, cover_url TEXT, status TEXT, order_index INT DEFAULT 0, category TEXT, categories TEXT[], is_free BOOLEAN, show_on_home BOOLEAN DEFAULT false, separate_access BOOLEAN NOT NULL DEFAULT false)');
  await pool.query('CREATE TABLE modules (id SERIAL PRIMARY KEY, course_id INT REFERENCES courses(id), title TEXT NOT NULL, order_index INT NOT NULL DEFAULT 0, is_visible BOOLEAN NOT NULL DEFAULT true)');
  await pool.query('CREATE TABLE lessons (id SERIAL PRIMARY KEY, module_id INT NOT NULL REFERENCES modules(id), title TEXT NOT NULL, order_index INT NOT NULL DEFAULT 0, youtube_url TEXT, is_free BOOLEAN DEFAULT FALSE, youtube_private BOOLEAN NOT NULL DEFAULT false)');
  await pool.query('CREATE TABLE academy_settings (key TEXT PRIMARY KEY, value TEXT)');
}

test.before(async function () {
  if (skip) return;
  var pg = require('pg');
  // search_path har bir ulanishga qo'yiladi (seed tranzaksiya uchun alohida client oladi)
  pool = new pg.Pool({ connectionString: DB, max: 2, options: '-c search_path=' + SCHEMA });
});
test.after(async function () {
  if (!pool) return;
  await pool.query('DROP SCHEMA IF EXISTS ' + SCHEMA + ' CASCADE');
  await pool.end();
});

test('kurs 800 000 so‘m, 7 modul, 10 dars tartib bilan, Private; ikkinchi marta ishlamaydi', { skip: skip }, async function () {
  await reset();
  await pool.query("INSERT INTO courses (title, order_index) VALUES ('INTPRO', 1)");
  var r = await seed.seedAiRevit(pool, silent);
  assert.ok(r.courseId);

  var c = (await pool.query('SELECT * FROM courses WHERE id = $1', [r.courseId])).rows[0];
  assert.equal(c.title, 'AI bilan Revit');
  assert.equal(c.price, '800 000 so‘m');
  assert.equal(c.status, 'published');
  assert.equal(c.is_free, false);
  assert.equal(c.order_index, 2);

  var mods = (await pool.query('SELECT id, title, order_index FROM modules WHERE course_id = $1 ORDER BY order_index', [r.courseId])).rows;
  assert.equal(mods.length, 7);
  assert.match(mods[0].title, /Asoslar/);
  assert.match(mods[6].title, /Photoshop/);

  var ls = (await pool.query(
    'SELECT m.order_index AS m, l.order_index AS o, l.title, l.youtube_url, l.youtube_private FROM lessons l JOIN modules m ON m.id = l.module_id WHERE m.course_id = $1 ORDER BY m.order_index, l.order_index', [r.courseId])).rows;
  assert.equal(ls.length, 10);
  assert.deepEqual(ls.map(function (l) { return l.m + '.' + l.o; }), ['1.1', '1.2', '1.3', '1.4', '2.1', '2.2', '2.3', '2.4', '2.5', '3.1']);
  assert.ok(ls.every(function (l) { return l.youtube_private === true; }));
  assert.equal(ls[0].youtube_url, 'https://youtu.be/m81dYMrwjAQ');
  assert.match(ls[9].title, /^10-dars/);

  var again = await seed.seedAiRevit(pool, silent);
  assert.equal(again.skipped, 'already_done');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM courses')).rows[0].n, 2);
});

test('shu nomli kurs bor bo‘lsa, hech narsa yaratilmaydi', { skip: skip }, async function () {
  await reset();
  await pool.query("INSERT INTO courses (title) VALUES ('AI bilan Revit')");
  var r = await seed.seedAiRevit(pool, silent);
  assert.equal(r.skipped, 'course_exists');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM modules')).rows[0].n, 0);
});

test('kurs bosh sahifaga (show_on_home) bir marta qo‘shiladi; kurs yo‘q bo‘lsa bayroq qo‘yilmaydi', { skip: skip }, async function () {
  await reset();
  var none = await seed.featureAiRevit(pool, silent);
  assert.equal(none.skipped, 'no_course');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM academy_settings WHERE key = $1', [seed.HOME_FLAG_KEY])).rows[0].n, 0);

  var s = await seed.seedAiRevit(pool, silent);
  var r = await seed.featureAiRevit(pool, silent);
  assert.equal(r.courseId, s.courseId);
  assert.equal(r.lessons, 10);
  assert.equal((await pool.query('SELECT show_on_home FROM courses WHERE id = $1', [s.courseId])).rows[0].show_on_home, true);

  await pool.query('UPDATE courses SET show_on_home = false WHERE id = $1', [s.courseId]); // admin keyin olib tashlasa
  assert.equal((await seed.featureAiRevit(pool, silent)).skipped, 'already_done');
  assert.equal((await pool.query('SELECT show_on_home FROM courses WHERE id = $1', [s.courseId])).rows[0].show_on_home, false);
});

test('muqova faqat bo‘sh bo‘lsa qo‘yiladi, bir marta', { skip: skip }, async function () {
  await reset();
  assert.equal((await seed.coverAiRevit(pool, silent)).skipped, 'no_course');
  var s = await seed.seedAiRevit(pool, silent);
  var r = await seed.coverAiRevit(pool, silent);
  assert.equal(r.set, true);
  assert.equal((await pool.query('SELECT cover_url FROM courses WHERE id = $1', [s.courseId])).rows[0].cover_url, seed.COVER_URL);
  assert.equal((await seed.coverAiRevit(pool, silent)).skipped, 'already_done');

  await reset();
  await pool.query("INSERT INTO courses (title, cover_url) VALUES ('AI bilan Revit', 'https://example.com/admin.jpg')");
  var k = await seed.coverAiRevit(pool, silent);
  assert.equal(k.set, false);
  assert.equal((await pool.query('SELECT cover_url FROM courses')).rows[0].cover_url, 'https://example.com/admin.jpg');
});

test('kurs alohida a‘zolikli qilinadi, boshqa kurslarga tegilmaydi', { skip: skip }, async function () {
  await reset();
  assert.equal((await seed.separateAiRevit(pool, silent)).skipped, 'no_course');
  await pool.query("INSERT INTO courses (title) VALUES ('INTPRO')");
  var s = await seed.seedAiRevit(pool, silent);
  var r = await seed.separateAiRevit(pool, silent);
  assert.equal(r.courseId, s.courseId);
  var rows = (await pool.query('SELECT title, separate_access FROM courses ORDER BY id')).rows;
  assert.deepEqual(rows.map(function (x) { return x.title + ':' + x.separate_access; }), ['INTPRO:false', 'AI bilan Revit:true']);
  assert.equal((await seed.separateAiRevit(pool, silent)).skipped, 'already_done');
});

test('video ID bo‘lmasa, bazaga umuman tegmaydi', { skip: skip }, async function () {
  await reset();
  var lessons = seed.LESSONS.map(function (l, i) { return Object.assign({}, l, { youtube: i === 3 ? '' : l.youtube }); });
  var r = await seed.seedAiRevit(pool, silent, { lessons: lessons });
  assert.equal(r.skipped, 'no_videos');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM courses')).rows[0].n, 0);
});
