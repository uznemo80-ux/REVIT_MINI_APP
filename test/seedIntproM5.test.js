'use strict';
/**
 * INTPRO 5-modul YouTube darslari seed testi.
 *   TEST_DATABASE_URL=postgres://... node --test test/seedIntproM5.test.js
 * O'zining vaqtinchalik sxemasida ishlaydi va oxirida uni o'chiradi.
 */
var test = require('node:test');
var assert = require('node:assert/strict');
var seed = require('../services/seedIntproM5');

var DB = process.env.TEST_DATABASE_URL;
var skip = !DB && 'TEST_DATABASE_URL berilmagan';
var SCHEMA = 'm5seed_' + process.pid;
var pool;
var silent = { log: function () {}, warn: function () {} };

async function reset() {
  await pool.query('DROP SCHEMA IF EXISTS ' + SCHEMA + ' CASCADE');
  await pool.query('CREATE SCHEMA ' + SCHEMA);
  await pool.query('SET search_path TO ' + SCHEMA);
  await pool.query('CREATE TABLE courses (id SERIAL PRIMARY KEY, title TEXT NOT NULL)');
  await pool.query('CREATE TABLE modules (id SERIAL PRIMARY KEY, course_id INT REFERENCES courses(id), title TEXT NOT NULL, order_index INT NOT NULL DEFAULT 0)');
  await pool.query('CREATE TABLE lessons (id SERIAL PRIMARY KEY, module_id INT NOT NULL REFERENCES modules(id), title TEXT NOT NULL, order_index INT NOT NULL DEFAULT 0, youtube_url TEXT, bunny_video_id TEXT, task_text TEXT, is_free BOOLEAN DEFAULT FALSE, telegram_chat_id TEXT, telegram_message_id BIGINT, telegram_file_id TEXT)');
  await pool.query('CREATE TABLE academy_settings (key TEXT PRIMARY KEY, value TEXT)');
}
async function course(title, moduleCount) {
  var c = (await pool.query('INSERT INTO courses (title) VALUES ($1) RETURNING id', [title])).rows[0].id;
  var ids = [];
  for (var i = 1; i <= moduleCount; i++) {
    ids.push((await pool.query('INSERT INTO modules (course_id, title, order_index) VALUES ($1, $2, $3) RETURNING id', [c, i + '-Modul', i])).rows[0].id);
  }
  return { id: c, modules: ids };
}
async function lessonsOf(moduleId) {
  return (await pool.query('SELECT title, order_index, youtube_url, task_text FROM lessons WHERE module_id = $1 ORDER BY order_index, id', [moduleId])).rows;
}

test.before(async function () {
  if (skip) return;
  var pg = require('pg');
  pool = new pg.Pool({ connectionString: DB, max: 1 });
});
test.after(async function () {
  if (!pool) return;
  await pool.query('DROP SCHEMA IF EXISTS ' + SCHEMA + ' CASCADE');
  await pool.end();
});

test('4 ta modul bo‘lsa 5-modul yaratiladi va 5 ta dars tartib bilan qo‘shiladi; ikkinchi ishga tushishda hech narsa qilmaydi', { skip: skip }, async function () {
  await reset();
  var c = await course('INTPRO — Revit dasturida interyer loyihalash', 4);
  await course('Boshqa kurs', 6);
  var r = await seed.seedIntproM5(pool, silent);
  assert.equal(r.createdModule, true);
  assert.equal(r.added, 5);
  var mod = (await pool.query('SELECT course_id, order_index, title FROM modules WHERE id = $1', [r.moduleId])).rows[0];
  assert.equal(mod.course_id, c.id);
  assert.equal(mod.order_index, 5);
  var ls = await lessonsOf(r.moduleId);
  assert.deepEqual(ls.map(function (l) { return l.order_index; }), [1, 2, 3, 4, 5]);
  assert.deepEqual(ls.map(function (l) { return l.youtube_url; }), seed.LESSONS.map(function (x) { return 'https://youtu.be/' + x.videoId; }));
  assert.match(ls[0].title, /^M5 D1/);

  var again = await seed.seedIntproM5(pool, silent);
  assert.equal(again.skipped, 'already_done');
  assert.equal((await lessonsOf(r.moduleId)).length, 5);
});

test('mavjud 5-modul: bo‘sh darslar to‘ldiriladi, bor video takrorlanmaydi, matnli dars tegilmaydi', { skip: skip }, async function () {
  await reset();
  var c = await course('INTPRO kursi', 6);
  var m5 = c.modules[4];
  await pool.query("INSERT INTO lessons (module_id, title, order_index) VALUES ($1, '1-dars', 1)", [m5]);
  await pool.query("INSERT INTO lessons (module_id, title, order_index, task_text) VALUES ($1, 'Amaliy topshiriq', 2, 'Uyga vazifa')", [m5]);
  await pool.query("INSERT INTO lessons (module_id, title, order_index, youtube_url) VALUES ($1, 'Harakatlanish', 3, 'https://www.youtube.com/watch?v=DU5ADuwtz1U')", [m5]);
  var r = await seed.seedIntproM5(pool, silent);
  assert.equal(r.moduleId, m5);
  assert.equal(r.createdModule, false);
  assert.equal(r.kept, 1);
  assert.equal(r.filled, 1);
  assert.equal(r.added, 3);
  var ls = await lessonsOf(m5);
  assert.equal(ls.length, 6);
  assert.equal(ls[0].title, '1-dars');
  assert.equal(ls[0].youtube_url, 'https://youtu.be/UVhLObQFg94');
  assert.equal(ls[1].youtube_url, null);
  assert.equal(ls[1].task_text, 'Uyga vazifa');
  var urls = ls.map(function (l) { return l.youtube_url || ''; }).join(' ');
  assert.equal(urls.split('DU5ADuwtz1U').length - 1, 1);
});

test('4-modul alohida ochilgan o‘quvchilarga 5-modul ham bir marta ochiladi', { skip: skip }, async function () {
  await reset();
  await pool.query('CREATE TABLE users (id SERIAL PRIMARY KEY)');
  await pool.query('CREATE TABLE module_access_grants (id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), module_id INT NOT NULL REFERENCES modules(id), UNIQUE(user_id, module_id))');
  var c = await course('INTPRO kursi', 5);
  var other = await course('Boshqa kurs', 5);
  await pool.query('INSERT INTO users (id) SELECT generate_series(1, 4)');
  // 1: 2–4 ochiq; 2: faqat 2-modul; 3: 4 va 5 allaqachon; 4: boshqa kursning 4-moduli
  await pool.query('INSERT INTO module_access_grants (user_id, module_id) VALUES (1,$1),(1,$2),(1,$3),(2,$1),(3,$3),(3,$4),(4,$5)',
    [c.modules[1], c.modules[2], c.modules[3], c.modules[4], other.modules[3]]);

  var r = await seed.grantM5LikeM4(pool, silent);
  assert.equal(r.toModuleId, c.modules[4]);
  assert.equal(r.granted, 1);
  var m5Users = (await pool.query('SELECT user_id FROM module_access_grants WHERE module_id = $1 ORDER BY user_id', [c.modules[4]])).rows.map(function (x) { return x.user_id; });
  assert.deepEqual(m5Users, [1, 3]);

  await pool.query('DELETE FROM module_access_grants WHERE user_id = 1 AND module_id = $1', [c.modules[4]]);
  assert.equal((await seed.grantM5LikeM4(pool, silent)).skipped, 'already_done');
  assert.equal((await pool.query('SELECT COUNT(*)::int AS c FROM module_access_grants WHERE module_id = $1', [c.modules[4]])).rows[0].c, 1);
});

test('kursni yoki modulni aniq topa olmasa hech narsa o‘zgarmaydi', { skip: skip }, async function () {
  await reset();
  await course('INTPRO A', 4);
  await course('INTPRO B', 4);
  var r = await seed.seedIntproM5(pool, silent);
  assert.match(r.skipped, /bir nechta/);

  await reset();
  await course('INTPRO kursi', 2);
  r = await seed.seedIntproM5(pool, silent);
  assert.match(r.skipped, /2 ta modul/);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS c FROM lessons')).rows[0].c, 0);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS c FROM academy_settings')).rows[0].c, 0);
});
