'use strict';
// Shartnoma moduli — bazasiz unit testlar (render, validatsiya, token, imzo, PDF, diff)
//   node --test test/contracts.unit.test.js
var test = require('node:test');
var assert = require('node:assert/strict');
var render = require('../services/contracts/render');
var validate = require('../services/contracts/validate');
var cu = require('../services/contracts/crypto');
var pdf = require('../services/contracts/pdf');
var config = require('../services/contracts/config');
var seed = require('../services/contracts/seedTemplate');

var version = { id: 1, title: 'Shartnoma', version_label: '1.0', clauses: seed.DEFAULT_CLAUSES, terms: seed.DEFAULT_TERMS };
var buyer = { id: 9, first_name: 'Aziz', last_name: 'Gʻofurov', birth_date: '1995-04-12', phone: '+998901234567' };

test('render: individual narx, chegirma va xaridor matnga qo‘yiladi, o‘zgaruvchi qolmaydi', function () {
  var r = render.renderDocument(version, { contract_number: 'X-1', individual_terms: { price: 2000000, discount_percent: 25, payment_type: 'installment', installment_plan: '2 qism' } }, buyer);
  var text = render.documentToText(r.doc);
  assert.deepEqual(r.missing, []);
  assert.match(text, /2 000 000 so‘m/);
  assert.match(text, /1 500 000 so‘m/);
  assert.match(text, /Gʻofurov Aziz/);
  assert.match(text, /12\.04\.1995/);
  assert.match(text, /To‘lov jadvali: 2 qism/);
  assert.equal(/\{\{/.test(text), false);
  assert.match(r.hash, /^[a-f0-9]{64}$/);
});

test('render: bir xil kirish — bir xil hash; o‘zgarsa — boshqa hash', function () {
  var a = render.renderDocument(version, { contract_number: 'X-1', individual_terms: {} }, buyer).hash;
  var b = render.renderDocument(version, { contract_number: 'X-1', individual_terms: {} }, buyer).hash;
  var c = render.renderDocument(version, { contract_number: 'X-1', individual_terms: { price: 1 } }, buyer).hash;
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('seed: hozirgi shartlar — 1 200 000, faqat to‘liq to‘lov, 3 kun ichida to‘liq qaytarish', function () {
  var r = render.renderDocument(version, { contract_number: 'X-2', individual_terms: {} }, buyer);
  var text = render.documentToText(r.doc);
  assert.deepEqual(seed.DEFAULT_TERMS.payment_types, ['full']);
  assert.equal(r.doc.pricing.final_price, 1200000);
  assert.equal(r.doc.course_title, 'INTPRO');
  assert.match(text, /Kursning to‘liq narxi \(chegirmasiz\): 2 000 000 so‘m/);
  assert.match(text, /3 kun ichida/);
  assert.match(text, /to‘langan summa to‘liq bir martada qaytariladi/);
  assert.match(text, /tarqatgan bo‘lsa/);
  assert.match(text, /chek/);
  assert.deepEqual(r.missing, []);
});

test('payments.sniffMime: faqat rasm va PDF', function () {
  var sniff = require('../services/contracts/payments')({}).sniffMime;
  assert.equal(sniff(Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(20)])), 'image/jpeg');
  assert.equal(sniff(Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47]), Buffer.alloc(20)])), 'image/png');
  assert.equal(sniff(Buffer.from('%PDF-1.7 xxxxxxxxxxxx')), 'application/pdf');
  assert.equal(sniff(Buffer.from('<html><script>alert(1)</script>')), null);
  assert.equal(sniff(Buffer.from('MZ\x90\x00 executable file')), null);
});

test('computePricing: chegaralar', function () {
  assert.equal(render.computePricing({ price: 1000 }, { discount_percent: 150 }).final_price, 0);
  assert.equal(render.computePricing({ price: 1000, discount_percent: 10 }, {}).final_price, 900);
  assert.equal(render.computePricing({ price: 1000 }, { payment_type: 'xyz' }).payment_type, 'full');
});

test('diffVersions: qo‘shilgan, o‘chirilgan, o‘zgargan band va shart', function () {
  var b = JSON.parse(JSON.stringify(version));
  b.clauses = b.clauses.filter(function (c) { return c.key !== 'disputes'; });
  b.clauses[0].body += ' qo‘shimcha';
  b.clauses.push({ key: 'new_one', title: 'Yangi', body: 'x' });
  b.terms.refund_withheld_percent = 15;
  var d = render.diffVersions(version, b);
  assert.deepEqual(d.added.map(function (x) { return x.key; }), ['new_one']);
  assert.deepEqual(d.removed.map(function (x) { return x.key; }), ['disputes']);
  assert.ok(d.changed.some(function (x) { return x.key === 'parties'; }));
  assert.ok(d.terms.some(function (x) { return x.key === 'refund_withheld_percent' && x.before === 0 && x.after === 15; }));
});

test('validate.participant: majburiy maydonlar, telefon, sana, yosh', function () {
  var bad = validate.participant({ first_name: 'A1', last_name: '', birth_date: '30.02.2000', phone: '123', email: 'x@', privacy_consent: false });
  assert.equal(bad.ok, false);
  ['first_name', 'last_name', 'birth_date', 'phone', 'email', 'privacy_consent'].forEach(function (k) { assert.ok(bad.errors[k], k); });
  var ok = validate.participant({ first_name: 'Aziz', last_name: 'Gʻofurov', birth_date: '12.04.1995', phone: '90 123-45-67', privacy_consent: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.phone, '+998901234567');
  assert.equal(ok.value.birth_date, '1995-04-12');
  assert.equal(validate.participant({ first_name: 'Ali', last_name: 'Ali', birth_date: '2015-01-01', phone: '901234567', privacy_consent: true }).ok, false);
  assert.equal(validate.maskPhone('+998901234567'), '+99890***4567');
});

test('validate.clauses/terms', function () {
  assert.equal(validate.clauses([]).ok, false);
  assert.equal(validate.clauses([{ key: 'a', title: 'A', body: 'b' }, { key: 'a', title: 'B', body: 'c' }]).ok, false);
  assert.equal(validate.terms({ discount_percent: 120 }).ok, false);
  assert.deepEqual(validate.terms({ payment_types: 'full,installment,bad' }).value.payment_types, ['full', 'installment']);
});

test('crypto: token shakli, imzo, muddat va maqsad', function () {
  var t = cu.newToken(32);
  assert.ok(cu.isTokenShape(t));
  assert.equal(t.length, 43);
  var s = cu.sign('k', { p: 'pdf', cid: 5 }, 60);
  assert.equal(cu.verify('k', s, 'pdf').cid, 5);
  assert.equal(cu.verify('k', s, 'xlsx'), null, 'boshqa maqsad uchun ishlamaydi');
  assert.equal(cu.verify('other', s, 'pdf'), null, 'boshqa kalit bilan ishlamaydi');
  assert.equal(cu.verify('k', s.slice(0, -2) + 'xx', 'pdf'), null);
  assert.equal(cu.verify('k', cu.sign('k', { p: 'pdf' }, -1), 'pdf'), null, 'muddati o‘tgan');
  assert.equal(cu.stableStringify({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
});

test('config: xavfsiz default qiymatlar, jonli rejim talablari', function () {
  // Default: yoqilgan, jonli, SMS'siz (kalit BOT_TOKEN'dan), avtomatik kirish yo'q
  var c = config.load({ APP_URL: 'https://app.example' });
  assert.equal(c.enabled, true);
  assert.equal(c.mode, 'live');
  assert.equal(c.isTest, false);
  assert.equal(c.autoGrant, false);
  assert.equal(c.otpProvider, 'none');
  assert.equal(c.otpRequired, false);
  assert.equal(c.testAllowGrant, false);
  assert.deepEqual(config.liveModeProblems(c), []);
  assert.equal(config.load({ CONTRACTS_ENABLED: 'false' }).enabled, false, 'o‘chirish kaliti ishlaydi');
  assert.equal(config.load({ CONTRACTS_MODE: 'test' }).mode, 'test');
  assert.equal(config.load({ CONTRACTS_MODE: 'test' }).otpRequired, true, 'test rejimida test OTP');
  var live = config.load({ CONTRACTS_ENABLED: 'true', CONTRACTS_MODE: 'live', OTP_PROVIDER: 'test' });
  assert.equal(live.otpProvider, 'none', 'jonli rejimda test OTP o‘chadi');
  assert.ok(config.liveModeProblems(live).length >= 1, 'domen bo‘lmasa jonli rejim ishga tushmaydi');
  assert.ok(config.liveModeProblems(config.load({ APP_URL: 'https://a.b', OTP_PROVIDER: 'eskiz' })).length >= 1, 'Eskiz login/parolsiz bo‘lmaydi');
  var good = config.load({ CONTRACTS_MODE: 'live', OTP_PROVIDER: 'eskiz', ESKIZ_EMAIL: 'a', ESKIZ_PASSWORD: 'b', CONTRACT_SESSION_SECRET: 'x'.repeat(40), CONTRACT_PUBLIC_BASE_URL: 'https://intpro.uz' });
  assert.deepEqual(config.liveModeProblems(good), []);
});

test('pdf: o‘zbek harflari bilan PDF yaratiladi', async function () {
  var r = render.renderDocument(version, { contract_number: 'X-1', individual_terms: {}, is_test: true }, buyer);
  var b = await pdf.generatePdf(r.doc, { contentHash: r.hash, acceptance: { accepted_at: new Date(), otp_verified: true, phone_verify_method: 'eskiz', ip: '1.2.3.4' }, watermark: 'TEST' });
  assert.equal(b.slice(0, 5).toString(), '%PDF-');
  assert.ok(b.length > 20000);
});
