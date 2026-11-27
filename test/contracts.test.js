'use strict';
/**
 * Elektron shartnoma moduli — integratsiya testlari (TZ 12-bo'lim: TEST 1–15).
 *   TEST_DATABASE_URL=postgres://... npm run test:contracts
 * ALOHIDA, BO'SH test bazasida ishlaydi (prod bazaga ulamang): public sxema tozalanadi.
 * Lokal baza: cd tools/testdb && npm install && node start.js
 * Server haqiqiy jarayon sifatida ishga tushiriladi va API'ga real HTTP so'rovlar yuboriladi.
 */
var test = require('node:test');
var assert = require('node:assert/strict');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var spawn = require('child_process').spawn;

var DB = process.env.TEST_DATABASE_URL;
var BOT_TOKEN = '123:CONTRACT_TEST';
var SUPER = 111, ADMIN2 = 222, STUDENT_A = 601, STUDENT_B = 602;
var PORT = 3800 + Math.floor(Math.random() * 90);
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

// Mavjud global rate limiter (/admin va /auth yo'llari uchun 40/daqiqa/IP) tez ketma-ket testlarni to'xtatadi.
// U IP'ni X-Forwarded-For'ning birinchi qiymatidan oladi, shuning uchun har so'rovga alohida test IP beramiz.
var ipSeq = 0;
function testIp() { ipSeq++; return '10.77.' + Math.floor(ipSeq / 250) + '.' + (ipSeq % 250 + 1); }

async function post(url, body, headers) {
  var r = await fetch(BASE + url, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json', 'x-forwarded-for': testIp() }, headers || {}), body: JSON.stringify(body || {}) });
  var j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}
function adm(url, body, who) { return post('/api/admin/contracts' + url, Object.assign({ initData: sign(who || SUPER) }, body || {})); }
function pub(p, body) { return post('/api/contract-public/' + p, body); }
function tokenOf(link) { return link.split('#')[1]; }
async function getBytes(url) {
  var r = await fetch(BASE + url);
  return { status: r.status, type: r.headers.get('content-type'), sha: r.headers.get('x-content-sha256'), buf: Buffer.from(await r.arrayBuffer()) };
}
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

var pool, server, serverErr = '';
var ctx = {};

function startServer(env, port) {
  var proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, {
      DATABASE_URL: DB, BOT_TOKEN: BOT_TOKEN, ADMIN_TELEGRAM_ID: String(SUPER), PORT: String(port),
      MATERIAL_AGENT_ENABLED: 'false', APP_URL: ''
    }, env),
    stdio: ['ignore', 'ignore', 'pipe']
  });
  proc.stderr.on('data', function (d) { serverErr += d.toString(); });
  return proc;
}

async function waitFor(fn, tries) {
  for (var i = 0; i < (tries || 120); i++) {
    try { if (await fn()) return true; } catch (e) {}
    await new Promise(function (r) { setTimeout(r, 500); });
  }
  return false;
}

async function resetDb() {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await pool.query(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
}

test.before(async function () {
  if (skip) return;
  var Pool = require('pg').Pool;
  pool = new Pool({ connectionString: DB });
  await resetDb();
  await pool.query("INSERT INTO courses (title, price, status) VALUES ('INTPRO — Revit dasturida interyer loyihalash', '1 500 000 so''m', 'published')");
  server = startServer({
    CONTRACTS_ENABLED: 'true', CONTRACTS_MODE: 'test', OTP_PROVIDER: 'test',
    TELEGRAM_BOT_USERNAME: 'intpro_test_bot', CONTRACT_PUBLIC_BASE_URL: 'https://intpro.example',
    CONTRACT_SESSION_SECRET: 'test-secret-0123456789-0123456789-abcdef',
    // Staging kabi: test rejimida ham kirish haqiqatan beriladi (darsni ochish sinovi uchun)
    CONTRACT_TEST_ALLOW_GRANT: 'true'
  }, PORT);
  var up = await waitFor(async function () { return (await adm('/stats')).status === 200; });
  assert.ok(up, 'server/contract moduli ishga tushmadi: ' + serverErr.slice(-2000));
  // Foydalanuvchilar: Mini App'ga kirgan o'quvchilar va oddiy admin
  for (var u of [STUDENT_A, STUDENT_B, ADMIN2]) await post('/api/auth', { initData: sign(u) });
  await pool.query("INSERT INTO admins (telegram_id, first_name, role) VALUES ($1, 'Oddiy admin', 'admin')", [ADMIN2]);
});

test.after(async function () {
  if (server) server.kill();
  if (pool) await pool.end();
});

// ------------------------------------------------------------------
test('TEST 1: Admin shablon yaratadi, bandlarni qo‘shadi/o‘chiradi/tartiblaydi, oldindan ko‘radi', { skip: skip }, async function () {
  var t = await adm('/templates');
  assert.equal(t.status, 200);
  var intpro = t.body.templates.find(function (x) { return x.code === 'INTPRO'; });
  assert.ok(intpro, 'INTPRO shabloni seed qilinishi kerak');
  assert.equal(intpro.active_version, null, 'seed faol versiya yaratmasligi kerak');
  ctx.templateId = intpro.id;

  var tpl = await adm('/templates/' + intpro.id);
  var v1 = tpl.body.versions[0];
  assert.equal(v1.version_label, '1.0');
  assert.equal(v1.status, 'draft');
  ctx.v1 = v1.id;

  var ver = await adm('/versions/' + v1.id);
  var clauses = ver.body.version.clauses.slice();
  assert.ok(ver.body.pending_legal.length >= 4, 'yuridik sezgir bandlar belgilangan bo‘lishi kerak');
  var refund = clauses.find(function (c) { return c.key === 'refund'; });
  assert.equal(refund.requires_legal_review, true);
  // qo'shish, o'chirish, tartibni o'zgartirish
  clauses.push({ key: 'extra_note', title: 'Qo‘shimcha band', body: 'Sinov bandi: {{course_title}}', requires_legal_review: false });
  clauses = clauses.filter(function (c) { return c.key !== 'disputes'; });
  var first = clauses.shift(); clauses.splice(1, 0, first);
  var terms = Object.assign({}, ver.body.version.terms, { seller_name: 'YaTT Test Ijrochi', seller_details: 'STIR 000000000, Toshkent' });
  var saved = await adm('/versions/' + v1.id + '/save', { title: ver.body.version.title, clauses: clauses, terms: terms, change_note: 'test' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  var again = await adm('/versions/' + v1.id);
  var keys = again.body.version.clauses.map(function (c) { return c.key; });
  assert.ok(keys.indexOf('extra_note') !== -1);
  assert.equal(keys.indexOf('disputes'), -1);
  assert.equal(keys[1], 'parties');

  var bad = await adm('/versions/' + v1.id + '/save', { title: 'x', clauses: [{ key: 'a', title: '', body: '' }], terms: terms });
  assert.equal(bad.status, 400);

  var pv = await adm('/versions/' + v1.id + '/preview', { with_buyer: true });
  assert.equal(pv.status, 200);
  assert.equal(pv.body.doc.clauses.length, keys.length);
  var link = await adm('/versions/' + v1.id + '/preview-pdf-link');
  var pdfr = await getBytes(link.body.url);
  assert.equal(pdfr.status, 200);
  assert.match(pdfr.type, /application\/pdf/);
  assert.equal(pdfr.buf.slice(0, 5).toString(), '%PDF-');

  var nt = await adm('/templates/create', { code: 'REVIT0', title: 'Revit 0 dan shartnomasi' });
  assert.equal(nt.status, 200);
  var dup = await adm('/templates/create', { code: 'REVIT0', title: 'x' });
  assert.equal(dup.status, 409);
});

test('TEST 2: Admin mijoz uchun individual havola oladi', { skip: skip }, async function () {
  var r = await adm('/create', { version_id: ctx.v1, channel: 'instagram', price: 1500000, discount_percent: 10, payment_type: 'full' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.link, /^https:\/\/intpro\.example\/contract#[A-Za-z0-9_-]{43}$/);
  assert.ok(r.body.message_text.indexOf(r.body.link) !== -1);
  assert.equal(r.body.contract.is_test, true, 'test rejimida har doim test shartnoma');
  assert.match(r.body.contract.contract_number, /^INTPRO-TEST-\d{4}-\d{6}$/);
  assert.ok(r.body.warning, 'faol bo‘lmagan versiya haqida ogohlantirish');
  ctx.a = { id: r.body.contract.id, number: r.body.contract.contract_number, token: tokenOf(r.body.link) };
  // Bazada xom token yo'q, faqat hash
  var row = (await pool.query('SELECT token_hash FROM contracts WHERE id = $1', [ctx.a.id])).rows[0];
  assert.equal(row.token_hash, sha(ctx.a.token));
  var dump = JSON.stringify((await pool.query('SELECT * FROM contracts WHERE id = $1', [ctx.a.id])).rows[0]);
  assert.equal(dump.indexOf(ctx.a.token), -1);
  // Oddiy admin ham shartnoma yarata oladi
  var inst = await adm('/create', { version_id: ctx.v1, channel: 'other', payment_type: 'installment' });
  assert.equal(inst.status, 400, 'bo‘lib to‘lash hozircha o‘chirilgan (faqat bir martalik to‘lov)');
  var r2 = await adm('/create', { version_id: ctx.v1, channel: 'telegram', telegram_id: STUDENT_A, payment_type: 'full' }, ADMIN2);
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.ok(r2.body.telegram_user, 'mavjud Telegram foydalanuvchisiga bog‘lanadi');
  ctx.b = { id: r2.body.contract.id, token: tokenOf(r2.body.link) };
});

test('TEST 3: Havola istalgan brauzerda (Telegram/Instagram) ochiladi, xavfsizlik sarlavhalari bilan', { skip: skip }, async function () {
  var uas = [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0.0',
    'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36 Telegram-Android/10.0'
  ];
  for (var ua of uas) {
    var r = await fetch(BASE + '/contract', { headers: { 'user-agent': ua } });
    assert.equal(r.status, 200);
    var html = await r.text();
    assert.match(html, /contract-assets\/contract\.js/);
    assert.equal(html.indexOf('telegram-web-app.js'), -1, 'Telegram SDK talab qilinmaydi');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(r.headers.get('x-robots-tag'), /noindex/);
  }
  var legacy = await fetch(BASE + '/contract/' + ctx.a.token);
  assert.equal(legacy.status, 200);
  var js = await fetch(BASE + '/contract-assets/contract.js');
  assert.equal(js.status, 200);
  assert.equal((await fetch(BASE + '/contract-assets/../server.js')).status, 404);
  var load = await pub('load', { token: ctx.a.token });
  assert.equal(load.status, 200);
  assert.equal(load.body.contract.contract_number, ctx.a.number);
  assert.equal(load.body.contract.pricing.final_price, 1350000);
  assert.equal(load.body.contract.participant, null);
  assert.equal((await pub('load', { token: 'x'.repeat(43) })).status, 404, 'noto‘g‘ri token');
});

test('TEST 4: Xaridor ma’lumotlarini kiritadi (to‘liq bo‘lmasa o‘tkazilmaydi)', { skip: skip }, async function () {
  var bad = await pub('participant', { token: ctx.a.token, first_name: '', last_name: 'A1', birth_date: '31.02.1990', phone: '12345', privacy_consent: false });
  assert.equal(bad.status, 400);
  ['first_name', 'last_name', 'birth_date', 'phone', 'privacy_consent'].forEach(function (f) { assert.ok(bad.body.fields[f], f + ' xatosi kerak'); });
  var minor = await pub('participant', { token: ctx.a.token, first_name: 'Ali', last_name: 'Valiyev', birth_date: '2015-01-01', phone: '+998901112233', privacy_consent: true });
  assert.equal(minor.status, 400);
  assert.ok(minor.body.fields.birth_date);
  var ok = await pub('participant', { token: ctx.a.token, first_name: 'Aziz', last_name: 'Gʻofurov', birth_date: '1995-04-12', phone: '90 123 45 67', email: '', privacy_consent: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(ok.body.session);
  assert.equal(ok.body.contract.participant.phone, '+998901234567');
  assert.equal(ok.body.contract.participant.last_name, 'Gʻofurov', 'UTF8 o‘zbek harflari saqlanadi');
  ctx.a.session = ok.body.session;
  // Sessiyasiz qayta ochilsa — shaxsiy ma'lumot ko'rinmaydi (faqat yashirilgan telefon)
  var anon = await pub('load', { token: ctx.a.token });
  assert.equal(anon.body.contract.participant.first_name, undefined);
  assert.match(anon.body.contract.participant.masked_phone, /\*\*\*/);
});

test('TEST 5: Xaridor shartnomani to‘liq ko‘radi va PDF ko‘rinishini oladi', { skip: skip }, async function () {
  var d = await pub('document', { token: ctx.a.token, session: ctx.a.session });
  assert.equal(d.status, 200);
  var ver = await adm('/versions/' + ctx.v1);
  assert.equal(d.body.doc.clauses.length, ver.body.version.clauses.length, 'barcha bandlar ko‘rsatiladi');
  var text = JSON.stringify(d.body.doc);
  assert.ok(text.indexOf('Gʻofurov Aziz') !== -1, 'xaridor ismi matnga qo‘yiladi');
  assert.ok(text.indexOf('1 350 000 so‘m') !== -1, 'individual narx (10% chegirma) matnda');
  assert.equal(/\{\{|\[seller_name\]/.test(text), false, 'to‘ldirilmagan o‘zgaruvchi qolmasin');
  ctx.a.hash = d.body.hash;
  var pl = await pub('preview-pdf-link', { token: ctx.a.token, session: ctx.a.session });
  var f = await getBytes(pl.body.url);
  assert.equal(f.status, 200);
  assert.equal(f.buf.slice(0, 5).toString(), '%PDF-');
  assert.equal((await pub('document', { token: ctx.a.token })).status, 401, 'sessiyasiz matn berilmaydi');
});

test('TEST 6: Rozilik bermasa (yoki OTP/versiya mos kelmasa) tasdiqlash amalga oshmaydi', { skip: skip }, async function () {
  var noBoxes = await pub('accept', { token: ctx.a.token, session: ctx.a.session, read_confirmed: true, agree_confirmed: false, content_hash: ctx.a.hash });
  assert.equal(noBoxes.status, 400);
  var noOtp = await pub('accept', { token: ctx.a.token, session: ctx.a.session, read_confirmed: true, agree_confirmed: true, content_hash: ctx.a.hash });
  assert.equal(noOtp.status, 403, 'telefon tasdiqlanmasdan tasdiqlanmaydi');
  var row = (await pool.query('SELECT status, accepted_at, pdf_bytes FROM contracts WHERE id = $1', [ctx.a.id])).rows[0];
  assert.notEqual(row.status, 'accepted');
  assert.equal(row.accepted_at, null);
  assert.equal(row.pdf_bytes, null);
});

test('TEST 7: E’tiroz yuborilsa admin panelda ko‘rinadi', { skip: skip }, async function () {
  var o = await pub('objection', { token: ctx.a.token, session: ctx.a.session, text: 'Qaytarish bandidagi 10% juda ko‘p, 5% taklif qilaman.' });
  assert.equal(o.status, 200);
  var list = await adm('/objections', { status: 'open' });
  var mine = list.body.objections.find(function (x) { return x.contract_id === ctx.a.id; });
  assert.ok(mine, 'e’tiroz admin ro‘yxatida');
  assert.match(mine.text, /5% taklif/);
  assert.equal(mine.contract_status, 'objected');
  var stats = await adm('/stats');
  assert.ok(stats.body.stats.open_objections >= 1);
  var rep = await adm('/objections/' + mine.id + '/reply', { reply: 'Ko‘rib chiqamiz', status: 'answered' });
  assert.equal(rep.status, 200);
  ctx.a.objectionId = mine.id;
});

test('TEST 8: Telefon OTP bilan tasdiqlanib, rozilik berilganda PDF yaratiladi', { skip: skip }, async function () {
  var s1 = await pub('otp/send', { token: ctx.a.token, session: ctx.a.session, purpose: 'accept' });
  assert.equal(s1.status, 200, JSON.stringify(s1.body));
  assert.match(s1.body.test_code, /^\d{6}$/);
  var again = await pub('otp/send', { token: ctx.a.token, session: ctx.a.session, purpose: 'accept' });
  assert.equal(again.status, 429, '60 soniyalik kutish');
  var wrong = await pub('otp/verify', { token: ctx.a.token, code: s1.body.test_code === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 400);
  var v = await pub('otp/verify', { token: ctx.a.token, code: s1.body.test_code });
  assert.equal(v.status, 200);
  ctx.a.session = v.body.session;
  var stale = await pub('accept', { token: ctx.a.token, session: ctx.a.session, read_confirmed: true, agree_confirmed: true, content_hash: 'f'.repeat(64) });
  assert.equal(stale.status, 409, 'boshqa matn hashi bilan tasdiqlanmaydi');
  var acc = await pub('accept', { token: ctx.a.token, session: ctx.a.session, read_confirmed: true, agree_confirmed: true, content_hash: ctx.a.hash },
    { 'user-agent': 'Instagram 300.0 test' });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  assert.match(acc.body.pdf_sha256, /^[a-f0-9]{64}$/);
  var twice = await pub('accept', { token: ctx.a.token, session: ctx.a.session, read_confirmed: true, agree_confirmed: true, content_hash: ctx.a.hash });
  assert.equal(twice.status, 409, 'ikki marta tasdiqlanmaydi');
  var row = (await pool.query('SELECT c.status, c.pdf_bytes, c.pdf_sha256, c.snapshot_text, a.otp_verified, a.user_agent FROM contracts c JOIN contract_acceptances a ON a.contract_id = c.id WHERE c.id = $1', [ctx.a.id])).rows[0];
  assert.equal(row.status, 'accepted');
  assert.equal(sha(row.pdf_bytes), row.pdf_sha256);
  assert.equal(row.otp_verified, true);
  assert.match(row.snapshot_text, /Gʻofurov Aziz/);
  assert.ok(row.pdf_bytes.length > 10000);
  ctx.a.pdfSha = row.pdf_sha256;
  ctx.a.snapshotText = row.snapshot_text;
});

test('TEST 9: Admin va xaridor bir xil tasdiqlangan PDF’ni oladi', { skip: skip }, async function () {
  var al = await adm('/' + ctx.a.id + '/pdf-link', { disposition: 'attachment' });
  var a = await getBytes(al.body.url);
  var cl = await pub('pdf-link', { token: ctx.a.token, session: ctx.a.session, disposition: 'attachment' });
  var c = await getBytes(cl.body.url);
  assert.equal(a.status, 200); assert.equal(c.status, 200);
  assert.equal(sha(a.buf), ctx.a.pdfSha);
  assert.equal(sha(c.buf), ctx.a.pdfSha);
  assert.equal(a.sha, ctx.a.pdfSha);
  assert.equal((await getBytes('/api/contract-files/pdf?t=bad.token')).status, 403, 'imzosiz havola ishlamaydi');
  // Tasdiqlangan shartnomani qayta ochish uchun OTP talab qilinadi (havola sizib chiqsa ham)
  assert.equal((await pub('document', { token: ctx.a.token })).status, 401);
});

test('TEST 10: “Mening shartnomalarim” (Mini App) ishlaydi', { skip: skip }, async function () {
  var none = await post('/api/contracts/my', { initData: sign(STUDENT_A) });
  assert.equal(none.status, 200);
  assert.ok(!none.body.contracts.some(function (x) { return x.id === ctx.a.id; }));
  var link = await adm('/' + ctx.a.id + '/link-user', { telegram_id: STUDENT_A });
  assert.equal(link.status, 200, JSON.stringify(link.body));
  var my = await post('/api/contracts/my', { initData: sign(STUDENT_A) });
  var item = my.body.contracts.find(function (x) { return x.id === ctx.a.id; });
  assert.ok(item);
  assert.equal(item.contract_number, ctx.a.number);
  assert.equal(item.full_name, 'Gʻofurov Aziz');
  assert.equal(item.birth_date, '1995-04-12');
  assert.equal(item.phone, '+998901234567');
  assert.equal(item.version_label, '1.0');
  assert.equal(item.status, 'accepted');
  assert.ok(item.payment_label);
  var det = await post('/api/contracts/my/' + ctx.a.id, { initData: sign(STUDENT_A) });
  assert.equal(det.status, 200);
  assert.ok(det.body.doc.clauses.length > 5);
  assert.ok(det.body.history.some(function (h) { return /tasdiqlandi/.test(h.label); }));
  var pl = await post('/api/contracts/my/' + ctx.a.id + '/pdf-link', { initData: sign(STUDENT_A), disposition: 'inline' });
  var f = await getBytes(pl.body.url);
  assert.equal(sha(f.buf), ctx.a.pdfSha, 'kabinetdagi PDF aynan rozilik bildirilgan PDF');
});

test('TEST 11: Admin Excel (XLSX) eksport qila oladi', { skip: skip }, async function () {
  var l = await adm('/export-link', { filter: 'all', search: '' });
  assert.equal(l.status, 200);
  var f = await getBytes(l.body.url);
  assert.equal(f.status, 200);
  assert.match(f.type, /spreadsheetml/);
  var ExcelJS = require('exceljs');
  var wb = new ExcelJS.Workbook();
  await wb.xlsx.load(f.buf);
  var ws = wb.getWorksheet('Xaridorlar');
  var header = ws.getRow(1).values.slice(1);
  ['ID', 'Shartnoma raqami', 'Ism-familiya', 'Tug‘ilgan sana', 'Telefon raqami', 'Kurs nomi', 'Shartnoma versiyasi', 'Tasdiqlangan sana', 'To‘lov holati', 'Kursga kirish holati']
    .forEach(function (h) { assert.ok(header.indexOf(h) !== -1, 'ustun: ' + h); });
  var found = false;
  ws.eachRow(function (row) { if (row.getCell(2).value === ctx.a.number) { found = true; assert.equal(row.getCell(3).value, 'Gʻofurov Aziz'); } });
  assert.ok(found);
  // Filtr + qidiruv
  var s = await adm('/list', { filter: 'active', search: '901234' });
  assert.ok(s.body.items.some(function (x) { return x.id === ctx.a.id; }));
  var s2 = await adm('/list', { filter: 'pending', search: ctx.a.number });
  assert.equal(s2.body.items.length, 0);
});

test('TEST 12: Yangi versiya eski tasdiqlangan shartnomalarni o‘zgartirmaydi; yuridik darvoza ishlaydi', { skip: skip }, async function () {
  var before = (await pool.query('SELECT snapshot_hash, pdf_sha256, snapshot_text FROM contracts WHERE id = $1', [ctx.a.id])).rows[0];
  // v1.0 ni tekshiruvga yuborish -> yurist belgisi -> tasdiqlash -> faollashtirish
  assert.equal((await adm('/versions/' + ctx.v1 + '/submit')).status, 200);
  var editFrozen = await adm('/versions/' + ctx.v1 + '/save', { title: 'x', clauses: [{ key: 'a', title: 'a', body: 'b' }], terms: {} });
  assert.equal(editFrozen.status, 409, 'tekshiruvdagi versiya tahrirlanmaydi');
  var early = await adm('/versions/' + ctx.v1 + '/approve');
  assert.equal(early.status, 409, 'yurist belgisisiz tasdiqlanmaydi');
  assert.ok(early.body.pending_legal.length >= 4);
  var notSuper = await adm('/versions/' + ctx.v1 + '/review-clause', { clause_key: 'refund' }, ADMIN2);
  assert.equal(notSuper.status, 403, 'yurist belgisini faqat super admin qo‘yadi');
  for (var p of early.body.pending_legal) {
    var rv = await adm('/versions/' + ctx.v1 + '/review-clause', { clause_key: p.key, reviewer: 'Test yurist', note: 'ok' });
    assert.equal(rv.status, 200);
  }
  assert.equal((await adm('/versions/' + ctx.v1 + '/approve')).status, 200);
  assert.equal((await adm('/versions/' + ctx.v1 + '/activate', {}, ADMIN2)).status, 403, 'faollashtirish faqat super admin');
  assert.equal((await adm('/versions/' + ctx.v1 + '/activate')).status, 200);

  // v1.1: qaytarish muddati 3 kun -> 5 kun, narx 1 200 000 -> 1 500 000
  var nv = await adm('/versions/' + ctx.v1 + '/new-version', { bump: 'minor' });
  assert.equal(nv.status, 200);
  assert.equal(nv.body.version_label, '1.1');
  var v11 = await adm('/versions/' + nv.body.version_id);
  var terms = Object.assign({}, v11.body.version.terms, { refund_window_days: 5, price: 1500000 });
  var sv = await adm('/versions/' + nv.body.version_id + '/save', { title: v11.body.version.title, clauses: v11.body.version.clauses, terms: terms, change_note: 'Qaytarish 5 kun' });
  assert.equal(sv.status, 200);
  var diff = await adm('/versions/' + nv.body.version_id);
  assert.ok(diff.body.diff.terms.some(function (d) { return d.key === 'refund_window_days' && d.before === 3 && d.after === 5; }));
  assert.ok(diff.body.diff.terms.some(function (d) { return d.key === 'price' && d.before === 1200000 && d.after === 1500000; }));
  var pv = await adm('/versions/' + nv.body.version_id + '/preview');
  assert.ok(JSON.stringify(pv.body.doc).indexOf('5 kun ichida') !== -1);

  var after = (await pool.query('SELECT snapshot_hash, pdf_sha256, snapshot_text FROM contracts WHERE id = $1', [ctx.a.id])).rows[0];
  assert.deepEqual(after, before, 'eski shartnoma o‘zgarmadi');
  assert.ok(after.snapshot_text.indexOf('3 kun ichida') !== -1);
  assert.equal(after.snapshot_text.indexOf('5 kun ichida'), -1);

  // DB darajasida bloklash
  await assert.rejects(pool.query("UPDATE contracts SET snapshot_text = 'soxta' WHERE id = $1", [ctx.a.id]), /CONTRACT_IMMUTABLE/);
  await assert.rejects(pool.query("UPDATE contracts SET pdf_bytes = 'x' WHERE id = $1", [ctx.a.id]), /CONTRACT_IMMUTABLE/);
  await assert.rejects(pool.query('DELETE FROM contracts WHERE id = $1', [ctx.a.id]), /CONTRACT_IMMUTABLE/);
  await assert.rejects(pool.query("UPDATE contract_versions SET clauses = '[]' WHERE id = $1", [ctx.v1]), /CONTRACT_IMMUTABLE/);
  await assert.rejects(pool.query("UPDATE contract_participants SET first_name = 'Boshqa' WHERE contract_id = $1", [ctx.a.id]), /CONTRACT_IMMUTABLE/);
});

var PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(300, 7)]);
var JPG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(300, 9)]);
var PDF = Buffer.from('%PDF-1.4\n% qaytarish cheki\n' + 'x'.repeat(300));
async function upload(url, buf, headers) {
  var r = await fetch(BASE + url, { method: 'POST', body: buf, headers: Object.assign({ 'content-type': 'application/octet-stream', 'x-forwarded-for': testIp() }, headers || {}) });
  var j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}

test('TEST 13: Chek → admin tasdiqlaydi → kirish beriladi; to‘lovsiz kirish berilmaydi', { skip: skip }, async function () {
  var g1 = await adm('/' + ctx.a.id + '/grant-access');
  assert.equal(g1.status, 409);
  assert.ok(g1.body.access_checks.some(function (c) { return c.key === 'payment' && !c.ok; }));
  var ga = await adm('/' + ctx.a.id + '/grant-access', {}, ADMIN2);
  assert.equal(ga.status, 403, 'kirish berish faqat super admin');

  // To'lov ma'lumoti: faol kartalar (support_cards) va qolgan summa
  var info = await pub('payment', { token: ctx.a.token, session: ctx.a.session });
  assert.equal(info.status, 200, JSON.stringify(info.body));
  assert.ok(info.body.cards.length >= 1, 'faol to‘lov kartalari ko‘rsatiladi');
  assert.equal(info.body.remaining, 1350000);
  assert.equal(info.body.can_upload, true);

  // Mijoz chek yuklaydi: noto'g'ri fayl rad etiladi, rasm qabul qilinadi
  var hdr = { 'x-contract-token': ctx.a.token, 'x-contract-session': ctx.a.session, 'x-file-name': encodeURIComponent('chek.png') };
  assert.equal((await upload('/api/contract-public/receipt', Buffer.from('salom, bu chek emas ' + 'z'.repeat(50)), hdr)).status, 415);
  assert.equal((await upload('/api/contract-public/receipt', PNG, { 'x-contract-token': ctx.a.token })).status, 401, 'sessiyasiz yuklab bo‘lmaydi');
  var up1 = await upload('/api/contract-public/receipt?amount=1350000', PNG, hdr);
  assert.equal(up1.status, 200, JSON.stringify(up1.body));
  assert.equal(up1.body.file.status, 'pending');
  assert.equal(up1.body.file.mime, 'image/png');

  // Admin ko'radi (o'sha baytlar), rad etadi
  var pend = await adm('/pending');
  assert.ok(pend.body.receipts.some(function (f) { return f.id === up1.body.file.id; }));
  var link = await adm('/files/' + up1.body.file.id + '/link');
  var got = await getBytes(link.body.url);
  assert.equal(got.status, 200);
  assert.equal(sha(got.buf), sha(PNG));
  assert.equal((await adm('/files/' + up1.body.file.id + '/reject', { note: '' })).status, 400, 'sababsiz rad etilmaydi');
  assert.equal((await adm('/files/' + up1.body.file.id + '/reject', { note: 'Summa ko‘rinmayapti' })).status, 200);
  assert.equal((await adm('/files/' + up1.body.file.id + '/confirm')).status, 409, 'rad etilgan chek tasdiqlanmaydi');

  // Mijoz Mini App orqali yangi chek yuklaydi, admin tasdiqlaydi
  var up2 = await upload('/api/contracts/my/' + ctx.a.id + '/receipt', JPG, { 'x-telegram-init-data': sign(STUDENT_A), 'x-file-name': 'chek2.jpg' });
  assert.equal(up2.status, 200, JSON.stringify(up2.body));
  assert.equal((await upload('/api/contracts/my/' + ctx.a.id + '/receipt', JPG, { 'x-telegram-init-data': sign(STUDENT_B) })).status, 404, 'begona shartnomaga chek yuklab bo‘lmaydi');
  var cf = await adm('/files/' + up2.body.file.id + '/confirm', { method: 'karta' });
  assert.equal(cf.status, 200, JSON.stringify(cf.body));
  assert.equal(cf.body.amount, 1350000, 'summa berilmasa qolgan qarz yoziladi');
  assert.equal(cf.body.payment_status, 'paid');
  await assert.rejects(pool.query("UPDATE contract_files SET bytes = 'x' WHERE id = $1", [up2.body.file.id]), /CONTRACT_IMMUTABLE/);
  await assert.rejects(pool.query('DELETE FROM contract_files WHERE id = $1', [up2.body.file.id]), /CONTRACT_IMMUTABLE/);
  await assert.rejects(pool.query('DELETE FROM contract_payments'), /CONTRACT_IMMUTABLE/);

  // Kirish beriladi (staging rejimi: CONTRACT_TEST_ALLOW_GRANT=true) va o'quvchi pullik darsni ocha oladi
  var course = (await pool.query("SELECT id FROM courses WHERE title ILIKE 'INTPRO%' ORDER BY id LIMIT 1")).rows[0].id;
  var mod = (await pool.query("INSERT INTO modules (course_id, title, order_index) VALUES ($1, '1-modul', 1) RETURNING id", [course])).rows[0].id;
  ctx.paidLesson = (await pool.query("INSERT INTO lessons (module_id, title, order_index, youtube_url, is_free) VALUES ($1, '1-dars', 1, 'https://youtu.be/PAIDLESSON1', false) RETURNING id", [mod])).rows[0].id;
  assert.equal((await post('/api/lesson/' + ctx.paidLesson, { initData: sign(STUDENT_A) })).status, 403, 'kirishsiz dars yopiq');
  var g2 = await adm('/' + ctx.a.id + '/grant-access');
  assert.equal(g2.status, 200, JSON.stringify(g2.body));
  assert.equal(g2.body.dry_run, false);
  var u = (await pool.query('SELECT access_until, access_revoked_at FROM users WHERE telegram_id = $1', [STUDENT_A])).rows[0];
  var days = (new Date(u.access_until) - Date.now()) / 86400000;
  assert.ok(days > 364 && days < 366, '1 yillik kirish');
  assert.equal((await post('/api/lesson/' + ctx.paidLesson, { initData: sign(STUDENT_A) })).status, 200, 'o‘quvchi darsni ko‘ra oladi');
  var my = await post('/api/contracts/my/' + ctx.a.id, { initData: sign(STUDENT_A) });
  assert.ok(my.body.payment.access.from && my.body.payment.access.until, 'kirish qachondan qachongacha ko‘rinadi');
  assert.ok(my.body.payment.files.some(function (f) { return f.status === 'confirmed'; }));
  assert.ok(my.body.payment.files.some(function (f) { return f.status === 'rejected' && /Summa/.test(f.review_note); }));
  assert.ok(my.body.history.some(function (h) { return /To‘lov tasdiqlandi/.test(h.label) && /^Admin/.test(h.by); }));
  assert.ok(my.body.history.some(function (h) { return /Kursga kirish huquqi berildi \(/.test(h.label); }));
});

test('TEST 14: Bir xaridor boshqa xaridorning shartnomasini ko‘ra olmaydi', { skip: skip }, async function () {
  var r = await post('/api/contracts/my/' + ctx.a.id, { initData: sign(STUDENT_B) });
  assert.equal(r.status, 404);
  var l = await post('/api/contracts/my/' + ctx.a.id + '/pdf-link', { initData: sign(STUDENT_B) });
  assert.equal(l.status, 404);
  var my = await post('/api/contracts/my', { initData: sign(STUDENT_B) });
  assert.equal(my.body.contracts.length, 0);
  // A shartnomasining sessiyasi B tokeni bilan ishlamaydi
  await pub('participant', { token: ctx.b.token, first_name: 'Bobur', last_name: 'Karimov', birth_date: '1990-01-01', phone: '+998935556677', privacy_consent: true });
  assert.equal((await pub('document', { token: ctx.b.token, session: ctx.a.session })).status, 401);
  // O'quvchi admin API'ga kira olmaydi
  assert.equal((await post('/api/admin/contracts/list', { initData: sign(STUDENT_B) })).status, 403);
  assert.equal((await post('/api/admin/contracts/' + ctx.a.id, { initData: sign(STUDENT_B) })).status, 403);
  assert.equal((await post('/api/admin/contracts/list', {})).status, 401);
  // Bekor qilingan havola ishlamaydi
  assert.equal((await adm('/' + ctx.b.id + '/revoke-link')).status, 200);
  assert.equal((await pub('load', { token: ctx.b.token })).status, 410);
  // Muddati o'tgan havola ishlamaydi
  var e = await adm('/create', { version_id: ctx.v1, channel: 'other' });
  await pool.query("UPDATE contracts SET token_expires_at = NOW() - interval '1 minute' WHERE id = $1", [e.body.contract.id]);
  assert.equal((await pub('load', { token: tokenOf(e.body.link) })).status, 410);
});

test('Audit: hash zanjiri butun, yozuvlarni o‘zgartirib/o‘chirib bo‘lmaydi, loglarda token yo‘q', { skip: skip }, async function () {
  var v = await adm('/audit/verify');
  assert.equal(v.status, 200);
  assert.equal(v.body.ok, true, JSON.stringify(v.body));
  assert.ok(v.body.checked > 10);
  await assert.rejects(pool.query("UPDATE contract_audit_logs SET action = 'x'"), /CONTRACT_IMMUTABLE/);
  await assert.rejects(pool.query('DELETE FROM contract_audit_logs'), /CONTRACT_IMMUTABLE/);
  await assert.rejects(pool.query('TRUNCATE contract_audit_logs'), /CONTRACT_IMMUTABLE/);
  var all = JSON.stringify((await pool.query('SELECT details FROM contract_audit_logs')).rows);
  assert.equal(all.indexOf(ctx.a.token), -1, 'auditda token yo‘q');
  assert.equal(serverErr.indexOf(ctx.a.token), -1, 'server logida token yo‘q');
  var actions = (await pool.query('SELECT DISTINCT action FROM contract_audit_logs')).rows.map(function (r) { return r.action; });
  ['contract_created', 'contract_viewed', 'participant_saved', 'otp_verified', 'contract_accepted', 'objection_created', 'receipt_uploaded',
    'receipt_rejected', 'payment_confirmed', 'access_grant_refused', 'access_granted', 'version_activated', 'clause_legal_reviewed']
    .forEach(function (a) { assert.ok(actions.indexOf(a) !== -1, 'audit: ' + a); });
});

test('TEST 16: 3 kun ichida pulni qaytarish, kirishni bekor qilish, cheklar ikkala tomonga ko‘rinadi', { skip: skip }, async function () {
  // Muddat tugagan bo'lsa so'rab bo'lmaydi
  await pool.query("UPDATE contracts SET access_granted_at = NOW() - interval '4 days' WHERE id = $1", [ctx.a.id]);
  var late = await post('/api/contracts/my/' + ctx.a.id + '/refund-request', { initData: sign(STUDENT_A), reason: 'Darslar mos kelmadi' });
  assert.equal(late.status, 409);
  await pool.query("UPDATE contracts SET access_granted_at = NOW() - interval '1 day' WHERE id = $1", [ctx.a.id]);
  assert.equal((await post('/api/contracts/my/' + ctx.a.id + '/refund-request', { initData: sign(STUDENT_B), reason: 'x x x' })).status, 404);
  var rq = await post('/api/contracts/my/' + ctx.a.id + '/refund-request', { initData: sign(STUDENT_A), reason: 'Darslar menga mos kelmadi' });
  assert.equal(rq.status, 200, JSON.stringify(rq.body));
  assert.equal((await post('/api/contracts/my/' + ctx.a.id + '/refund-request', { initData: sign(STUDENT_A), reason: 'yana bir bor' })).status, 409, 'takroriy so‘rov');
  assert.ok((await adm('/pending')).body.refund_requests.some(function (r) { return r.contract_id === ctx.a.id; }));

  // Admin qaytarish chekini yuklaydi va qaytaradi
  assert.equal((await upload('/api/contracts/my/' + ctx.a.id + '/receipt', PDF, { 'x-telegram-init-data': sign(STUDENT_A) })).status, 200, 'mijoz to‘lov chekini yuklay oladi');
  var rf = await upload('/api/admin/contracts/' + ctx.a.id + '/files?kind=refund_receipt', PDF, { 'x-telegram-init-data': sign(SUPER), 'x-file-name': 'qaytarish.pdf' });
  assert.equal(rf.status, 200, JSON.stringify(rf.body));
  assert.equal(rf.body.file.status, 'attached');
  assert.equal((await adm('/' + ctx.a.id + '/refund', { reason: 'Mos kelmadi', receipt_file_id: rf.body.file.id }, ADMIN2)).status, 403, 'qaytarish faqat super admin');
  assert.equal((await adm('/' + ctx.a.id + '/refund', { reason: 'Mos kelmadi', amount: 99999999 })).status, 400, 'to‘langandan ko‘p qaytarib bo‘lmaydi');
  var done = await adm('/' + ctx.a.id + '/refund', { reason: '3 kun ichida darslar mos kelmadi', receipt_file_id: rf.body.file.id });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.amount, 1350000);
  assert.equal(done.body.within_window, true);
  assert.equal(done.body.access_revoked, true);

  var u = (await pool.query('SELECT access_until, access_revoked_at FROM users WHERE telegram_id = $1', [STUDENT_A])).rows[0];
  assert.equal(u.access_until, null);
  assert.ok(u.access_revoked_at);
  assert.equal((await post('/api/lesson/' + ctx.paidLesson, { initData: sign(STUDENT_A) })).status, 403, 'qaytarilgandan keyin dars yopiq');
  var c = (await pool.query('SELECT status, payment_status, paid_amount, refunded_at, access_status, snapshot_hash FROM contracts WHERE id = $1', [ctx.a.id])).rows[0];
  assert.equal(c.status, 'cancelled');
  assert.equal(c.payment_status, 'refunded');
  assert.equal(Number(c.paid_amount), 0);
  assert.equal(c.access_status, 'revoked');
  assert.ok(c.refunded_at && c.snapshot_hash, 'tasdiqlangan matn saqlanib qoladi');

  // O'quvchi: shartnoma, qaytarish cheki va tarix ko'rinadi; cheklarni ochadi
  var my = await post('/api/contracts/my/' + ctx.a.id, { initData: sign(STUDENT_A) });
  assert.equal(my.status, 200);
  assert.equal(my.body.contract.status, 'cancelled');
  var refundFile = my.body.payment.files.find(function (f) { return f.kind === 'refund_receipt'; });
  assert.ok(refundFile, 'qaytarish cheki o‘quvchiga ko‘rinadi');
  var fl = await post('/api/contracts/my/' + ctx.a.id + '/file-link', { initData: sign(STUDENT_A), file_id: refundFile.id });
  assert.equal(sha((await getBytes(fl.body.url)).buf), sha(PDF));
  assert.ok(my.body.history.some(function (h) { return /Pul qaytarildi/.test(h.label); }));
  assert.ok(my.body.payment.refund_requests.some(function (r) { return r.status === 'approved'; }));
  assert.equal(my.body.payment.can_upload, false);
  // Mijoz sahifasi: bekor qilingan (arxiv) shartnoma OTP bilan ko'rinadi, PDF ham
  var load = await pub('load', { token: ctx.a.token });
  assert.equal(load.status, 200);
  assert.equal(load.body.contract.status, 'cancelled');
  var pinfo = await pub('payment', { token: ctx.a.token, session: ctx.a.session });
  assert.equal(pinfo.status, 200);
  assert.ok(pinfo.body.files.some(function (f) { return f.kind === 'refund_receipt'; }));
  assert.equal((await pub('pdf-link', { token: ctx.a.token, session: ctx.a.session })).status, 200);
  assert.equal((await upload('/api/contract-public/receipt', PNG, { 'x-contract-token': ctx.a.token, 'x-contract-session': ctx.a.session })).status, 409, 'bekor qilingan shartnomaga chek yuklanmaydi');
});

test('TEST 17: Yashirin va bo‘sh modullar o‘quvchiga ko‘rinmaydi, admin hammasini ko‘radi', { skip: skip }, async function () {
  var course = (await pool.query("INSERT INTO courses (title, price, status) VALUES ('Ko‘rinish kursi', '1 200 000 so''m', 'published') RETURNING id")).rows[0].id;
  async function mod(title, order, visible, lessons) {
    var id = (await pool.query('INSERT INTO modules (course_id, title, order_index, is_visible) VALUES ($1,$2,$3,$4) RETURNING id', [course, title, order, visible])).rows[0].id;
    var ls = [];
    for (var i = 0; i < lessons; i++) ls.push((await pool.query("INSERT INTO lessons (module_id, title, order_index, youtube_url) VALUES ($1, $2, $3, 'https://youtu.be/VISLESSON01') RETURNING id", [id, title + ' dars ' + (i + 1), i + 1])).rows[0].id);
    return { id: id, lessons: ls };
  }
  var A = await mod('A modul', 1, true, 2), B = await mod('B bo‘sh', 2, true, 0), C = await mod('C yashirin', 3, false, 1), Dm = await mod('D modul', 4, true, 1);
  var PAIDU = 603;
  await post('/api/auth', { initData: sign(PAIDU) });
  await pool.query("UPDATE users SET access_until = NOW() + interval '1 year', access_expires_at = NOW() + interval '1 year' WHERE telegram_id = $1", [PAIDU]);
  function titles(r) { return r.body.modules.map(function (m) { return m.title; }); }
  var st = await post('/api/course/' + course + '/modules', { initData: sign(PAIDU) });
  assert.equal(st.status, 200);
  assert.deepEqual(titles(st), ['A modul', 'D modul']);
  var adm1 = await post('/api/course/' + course + '/modules', { initData: sign(SUPER) });
  assert.deepEqual(titles(adm1), ['A modul', 'B bo‘sh', 'C yashirin', 'D modul']);
  assert.equal((await post('/api/lesson/' + C.lessons[0], { initData: sign(PAIDU) })).status, 404, 'yashirin modul darsi ochilmaydi');
  assert.equal((await post('/api/lesson/' + A.lessons[0], { initData: sign(PAIDU) })).status, 200);
  var content = await post('/api/content', { initData: sign(PAIDU) });
  var cmods = (content.body.modules || []).filter(function (m) { return m.course_id === course; }).map(function (m) { return m.title; });
  assert.deepEqual(cmods, ['A modul', 'D modul']);
  // Admin modulni ko'rsatadi
  assert.equal((await post('/api/admin/modules/' + C.id + '/visibility', { initData: sign(PAIDU), is_visible: true })).status, 403);
  var tg = await post('/api/admin/modules/' + C.id + '/visibility', { initData: sign(SUPER), is_visible: true });
  assert.equal(tg.status, 200);
  assert.deepEqual(titles(await post('/api/course/' + course + '/modules', { initData: sign(PAIDU) })), ['A modul', 'C yashirin', 'D modul']);
  var list = await post('/api/admin/modules', { initData: sign(SUPER), course_id: course });
  var bRow = list.body.modules.find(function (m) { return m.id === B.id; });
  assert.equal(bRow.is_visible, true);
  assert.equal(bRow.lesson_count, 0);
  void Dm;
});

test('TEST 15: Mavjud INTPRO funksiyalari buzilmagan', { skip: skip }, async function () {
  var h = await fetch(BASE + '/api/health');
  assert.equal(h.status, 200);
  var a = await post('/api/auth', { initData: sign(STUDENT_A) });
  assert.equal(a.status, 200);
  assert.equal(a.body.has_access, false);
  var c = await post('/api/content', { initData: sign(STUDENT_A) });
  assert.equal(c.status, 200);
  var adminStats = await post('/api/admin/stats', { initData: sign(SUPER) });
  assert.equal(adminStats.status, 200);
  var stt = await (await fetch(BASE + '/api/contract-public/status')).json();
  assert.equal(stt.ready, true);
  assert.equal(stt.failed, false);
  var conf = await adm('/config');
  assert.equal(conf.body.ready, true);
  assert.equal(conf.body.is_super, true);
  var idx = await fetch(BASE + '/');
  assert.equal(idx.status, 200);
  assert.match(await idx.text(), /contractsUi\.js/);
});

test('TEST 15b: CONTRACTS_ENABLED=false — modul hech narsa qo‘shmaydi', { skip: skip }, async function () {
  // Asosiy serverni to'xtatib, xuddi shu bazani yangidan tozalaymiz va modul o'chiq holda ishga tushiramiz
  server.kill();
  await new Promise(function (r) { setTimeout(r, 800); });
  await resetDb();
  var port2 = PORT + 100;
  var off = startServer({ CONTRACTS_ENABLED: 'false' }, port2);
  try {
    var up = await waitFor(async function () { return (await fetch('http://127.0.0.1:' + port2 + '/api/health')).ok; });
    assert.ok(up);
    await new Promise(function (r) { setTimeout(r, 4000); });
    var t = (await pool.query("SELECT to_regclass('public.contracts') AS c, to_regclass('public.contract_templates') AS t")).rows[0];
    assert.equal(t.c, null, 'contracts jadvali yaratilmaydi');
    assert.equal(t.t, null);
    assert.equal((await fetch('http://127.0.0.1:' + port2 + '/contract')).status, 404);
    assert.equal((await fetch('http://127.0.0.1:' + port2 + '/api/contract-public/status')).status, 404, 'o‘chiq modul holati 404');
    var r = await fetch('http://127.0.0.1:' + port2 + '/api/admin/contracts/stats', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ initData: sign(SUPER) }) });
    assert.equal(r.status, 404);
  } finally {
    off.kill();
  }
});
