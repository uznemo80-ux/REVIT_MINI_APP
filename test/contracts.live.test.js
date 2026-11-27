'use strict';
/**
 * Elektron shartnoma — JONLI rejim (production default'lari) integratsiya testi.
 * Server hech qanday CONTRACTS_* / OTP_* / CONTRACT_* o'zgaruvchisiz ishga tushiriladi (Railway'dagidek).
 * Zanjir: versiyani faollashtirish → haqiqiy shartnoma → SMS'siz tasdiqlash → chek → admin tasdiqlaydi →
 *         kirish beriladi → o'quvchi pullik darsni ochadi.
 *   TEST_DATABASE_URL=postgres://... node --test test/contracts.live.test.js
 * ALOHIDA, BO'SH test bazasida ishlaydi (prod bazaga ulamang): public sxema tozalanadi.
 */
var test = require('node:test');
var assert = require('node:assert/strict');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var spawn = require('child_process').spawn;

var DB = process.env.TEST_DATABASE_URL;
var BOT_TOKEN = '123:CONTRACT_LIVE_TEST';
var SUPER = 111, STUDENT = 701;
var PORT = 3900 + Math.floor(Math.random() * 90);
var BASE = 'http://127.0.0.1:' + PORT;
var skip = !DB && 'TEST_DATABASE_URL berilmagan';

function sign(tgId) {
  var p = new URLSearchParams();
  p.set('auth_date', String(Math.floor(Date.now() / 1000)));
  p.set('user', JSON.stringify({ id: tgId, first_name: 'U' + tgId }));
  var dcs = Array.from(p.entries()).sort(function (a, b) { return a[0].localeCompare(b[0]); })
    .map(function (e) { return e[0] + '=' + e[1]; }).join('\n');
  var key = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  p.set('hash', crypto.createHmac('sha256', key).update(dcs).digest('hex'));
  return p.toString();
}

var ipSeq = 0;
function testIp() { ipSeq++; return '10.78.' + Math.floor(ipSeq / 250) + '.' + (ipSeq % 250 + 1); }
async function post(url, body, headers) {
  var r = await fetch(BASE + url, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json', 'x-forwarded-for': testIp() }, headers || {}), body: JSON.stringify(body || {}) });
  var j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}
function adm(url, body) { return post('/api/admin/contracts' + url, Object.assign({ initData: sign(SUPER) }, body || {})); }
function pub(p, body) { return post('/api/contract-public/' + p, body); }
async function upload(url, buf, headers) {
  var r = await fetch(BASE + url, { method: 'POST', body: buf, headers: Object.assign({ 'content-type': 'application/octet-stream', 'x-forwarded-for': testIp() }, headers || {}) });
  var j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}
async function waitFor(fn, tries) {
  for (var i = 0; i < (tries || 120); i++) {
    try { if (await fn()) return true; } catch (e) {}
    await new Promise(function (r) { setTimeout(r, 500); });
  }
  return false;
}

var pool, server, serverErr = '';

test.before(async function () {
  if (skip) return;
  var Pool = require('pg').Pool;
  pool = new Pool({ connectionString: DB });
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  await pool.query("INSERT INTO courses (title, price, status) VALUES ('INTPRO — Revit dasturida interyer loyihalash', '1 200 000 so''m', 'published')");
  // Faqat mavjud server o'zgaruvchilari — shartnoma sozlamalari BERILMAYDI (production default'lari)
  var env = Object.assign({}, process.env, {
    DATABASE_URL: DB, BOT_TOKEN: BOT_TOKEN, ADMIN_TELEGRAM_ID: String(SUPER), PORT: String(PORT),
    MATERIAL_AGENT_ENABLED: 'false', APP_URL: 'https://intpro-live.example'
  });
  Object.keys(env).forEach(function (k) { if (/^(CONTRACTS?_|OTP_|ESKIZ_|TELEGRAM_BOT_USERNAME)/.test(k)) delete env[k]; });
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: env, stdio: ['ignore', 'ignore', 'pipe'] });
  server.stderr.on('data', function (d) { serverErr += d.toString(); });
  var up = await waitFor(async function () { var r = await fetch(BASE + '/api/contract-public/status'); return r.status === 200 && (await r.json()).ready; });
  assert.ok(up, 'modul env\'siz ishga tushmadi: ' + serverErr.slice(-2000));
  await post('/api/auth', { initData: sign(STUDENT) });
});

test.after(async function () {
  if (server) server.kill();
  if (pool) await pool.end();
});

test('LIVE: env\'siz modul jonli rejimda, SMS\'siz ishlaydi va to‘liq zanjir o‘tadi', { skip: skip }, async function () {
  var st = await (await fetch(BASE + '/api/contract-public/status')).json();
  assert.equal(st.mode, 'live');
  var conf = await adm('/config');
  assert.equal(conf.body.otp_required, false);
  assert.equal(conf.body.otp_provider, 'none');

  // Seed shablon: 1 200 000 so'm, faqat to'liq to'lov
  var t = await adm('/templates');
  var intpro = t.body.templates.find(function (x) { return x.code === 'INTPRO'; });
  var v1 = (await adm('/templates/' + intpro.id)).body.versions[0].id;
  var ver = await adm('/versions/' + v1);
  assert.equal(ver.body.version.terms.price, 1200000);

  // Jonli rejimda faol bo'lmagan versiyadan haqiqiy shartnoma yaratilmaydi
  var early = await adm('/create', { version_id: v1, channel: 'telegram', telegram_id: STUDENT, payment_type: 'full' });
  assert.equal(early.status, 409, JSON.stringify(early.body));

  // Faollashtirish botdagi "✅ Shartnoma shablonini faollashtirish" oqimi bilan (xuddi o'sha bazada, o'sha servis kodi)
  var cfg = require('../services/contracts/config').load({ APP_URL: 'https://intpro-live.example', BOT_TOKEN: BOT_TOKEN });
  cfg.adminTelegramId = String(SUPER);
  var svc = require('../services/contracts/service')({ pool: pool, cfg: cfg, notifyAdmin: async function () {}, sendTelegram: async function () {} });
  var ctBot = require('../services/contracts/bot');
  ctBot.register({ use: function () {}, on: function () {}, action: function () {}, command: function () {} }, function () { return pool; });
  var superAdmin = { telegram_id: String(SUPER), first_name: 'Egasi', role: 'super_admin' };
  assert.ok(await ctBot.inactiveIntproVersion(svc), 'faol bo‘lmagan versiya topiladi');
  var act = await ctBot.activateIntpro(svc, superAdmin, { name: 'YaTT Sinov Sotuvchi', details: 'STIR 123456789, Toshkent sh., tel. +998901112233' });
  assert.equal(act.version_label, '1.0');
  assert.equal(await ctBot.inactiveIntproVersion(svc), null, 'endi faol');
  assert.ok((await ctBot.activateIntpro(svc, superAdmin, { name: 'x', details: 'y' })).already, 'qayta faollashtirilmaydi');
  var activeText = JSON.stringify((await adm('/versions/' + v1)).body.version);
  assert.ok(activeText.indexOf('YaTT Sinov Sotuvchi') !== -1, 'sotuvchi nomi yozildi');
  assert.equal(/YURIST TEKSHIRUVI KERAK|to‘ldirilishi kerak|\(LOYIHA\)/.test(activeText), false, 'loyiha eslatmalari mijozga ko‘rinmaydi');

  // Haqiqiy shartnoma (TEST emas), o'quvchining Telegram'iga bog'langan
  var c = await adm('/create', { version_id: v1, channel: 'telegram', telegram_id: STUDENT, payment_type: 'full' });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(c.body.contract.is_test, false);
  assert.match(c.body.contract.contract_number, /^INTPRO-\d{4}-\d{6}$/);
  assert.match(c.body.link, /^https:\/\/intpro-live\.example\/contract#/);
  var id = c.body.contract.id, token = c.body.link.split('#')[1];

  // O'quvchi ma'lumotlarini kiritadi, matnni o'qiydi, SMS'siz tasdiqlaydi
  var part = await pub('participant', { token: token, first_name: 'Aziz', last_name: 'Gʻofurov', birth_date: '1995-04-12', phone: '+998901234567', privacy_consent: true });
  assert.equal(part.status, 200, JSON.stringify(part.body));
  var session = part.body.session;
  var doc = await pub('document', { token: token, session: session });
  assert.equal(doc.status, 200);
  assert.ok(JSON.stringify(doc.body.doc).indexOf('1 200 000 so‘m') !== -1, 'narx matnda');
  assert.ok(JSON.stringify(doc.body.doc).indexOf('YaTT Sinov Sotuvchi') !== -1, 'mijoz shartnomasida sotuvchi nomi');

  // "Mening shartnomalarim": shartnoma berilgan o'quvchida bor, boshqasida bo'sh (bo'lim ko'rinmaydi)
  var mine = await post('/api/contracts/my', { initData: sign(STUDENT) });
  assert.equal(mine.body.contracts.length, 1);
  await post('/api/auth', { initData: sign(702) });
  assert.equal((await post('/api/contracts/my', { initData: sign(702) })).body.contracts.length, 0);
  var noBoxes = await pub('accept', { token: token, session: session, read_confirmed: true, agree_confirmed: false, content_hash: doc.body.hash });
  assert.equal(noBoxes.status, 400, 'belgilarsiz tasdiqlanmaydi');
  var acc = await pub('accept', { token: token, session: session, read_confirmed: true, agree_confirmed: true, content_hash: doc.body.hash });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  var row = (await pool.query('SELECT c.status, a.otp_verified FROM contracts c JOIN contract_acceptances a ON a.contract_id = c.id WHERE c.id = $1', [id])).rows[0];
  assert.equal(row.status, 'accepted');
  assert.equal(row.otp_verified, false);

  // To'lovsiz kirish berilmaydi
  assert.equal((await adm('/' + id + '/grant-access')).status, 409);

  // O'quvchi Mini App orqali chek yuklaydi, admin tasdiqlaydi
  var JPG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(300, 9)]);
  var upf = await upload('/api/contracts/my/' + id + '/receipt', JPG, { 'x-telegram-init-data': sign(STUDENT), 'x-file-name': 'chek.jpg' });
  assert.equal(upf.status, 200, JSON.stringify(upf.body));
  var cf = await adm('/files/' + upf.body.file.id + '/confirm', { method: 'karta' });
  assert.equal(cf.status, 200, JSON.stringify(cf.body));
  assert.equal(cf.body.amount, 1200000);
  assert.equal(cf.body.payment_status, 'paid');

  // Kirish beriladi va o'quvchi pullik darsni ochadi
  var course = (await pool.query("SELECT id FROM courses WHERE title ILIKE 'INTPRO%' ORDER BY id LIMIT 1")).rows[0].id;
  var mod = (await pool.query("INSERT INTO modules (course_id, title, order_index) VALUES ($1, '1-modul', 1) RETURNING id", [course])).rows[0].id;
  var lesson = (await pool.query("INSERT INTO lessons (module_id, title, order_index, youtube_url, is_free) VALUES ($1, '1-dars', 1, 'https://youtu.be/PAIDLIVE01', false) RETURNING id", [mod])).rows[0].id;
  assert.equal((await post('/api/lesson/' + lesson, { initData: sign(STUDENT) })).status, 403, 'kirishsiz dars yopiq');
  var g = await adm('/' + id + '/grant-access');
  assert.equal(g.status, 200, JSON.stringify(g.body));
  assert.equal(g.body.dry_run, false, 'jonli rejimda kirish haqiqatan beriladi');
  var u = (await pool.query('SELECT access_until FROM users WHERE telegram_id = $1', [STUDENT])).rows[0];
  var days = (new Date(u.access_until) - Date.now()) / 86400000;
  assert.ok(days > 364 && days < 366, '1 yillik kirish');
  assert.equal((await post('/api/lesson/' + lesson, { initData: sign(STUDENT) })).status, 200, 'o‘quvchi darsni ko‘ra oladi');
});
