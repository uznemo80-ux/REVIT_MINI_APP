'use strict';
// ======================================================
// Telefon raqamini tasdiqlash (OTP) — provider adapterlari
//   test  : kod SMS'siz yaratiladi va sahifada "TEST" belgisi bilan ko'rsatiladi (faqat CONTRACTS_MODE=test)
//   eskiz : Eskiz.uz SMS shlyuzi (ESKIZ_EMAIL / ESKIZ_PASSWORD / ESKIZ_FROM)
//   none  : OTP o'chiq (faqat test uchun; jonli rejimda ruxsat etilmaydi)
// Kod hech qachon logga yozilmaydi.
// ======================================================

var ESKIZ_BASE = 'https://notify.eskiz.uz/api';
var eskizToken = null;
var eskizTokenAt = 0;

async function eskizLogin(cfg) {
  if (eskizToken && Date.now() - eskizTokenAt < 20 * 24 * 3600 * 1000) return eskizToken;
  var form = new URLSearchParams();
  form.set('email', cfg.eskiz.email);
  form.set('password', cfg.eskiz.password);
  var r = await fetch(ESKIZ_BASE + '/auth/login', { method: 'POST', body: form, signal: AbortSignal.timeout(10000) });
  var j = await r.json().catch(function () { return null; });
  if (!r.ok || !j || !j.data || !j.data.token) throw new Error('Eskiz login xatosi (' + r.status + ')');
  eskizToken = j.data.token;
  eskizTokenAt = Date.now();
  return eskizToken;
}

async function eskizSend(cfg, phone, text) {
  var token = await eskizLogin(cfg);
  var form = new URLSearchParams();
  form.set('mobile_phone', phone.replace(/\D/g, ''));
  form.set('message', text);
  form.set('from', cfg.eskiz.from);
  var r = await fetch(ESKIZ_BASE + '/message/sms/send', {
    method: 'POST', body: form, headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000)
  });
  if (r.status === 401) { eskizToken = null; throw new Error('Eskiz token eskirgan'); }
  if (!r.ok) throw new Error('Eskiz SMS yuborilmadi (' + r.status + ')');
  return true;
}

/**
 * @returns {Promise<{ delivered: boolean, test_code?: string }>}
 */
async function deliver(cfg, phone, code) {
  if (cfg.otpProvider === 'test') {
    if (!cfg.isTest) throw new Error('Test OTP faqat test rejimida');
    return { delivered: true, test_code: code };
  }
  if (cfg.otpProvider === 'eskiz') {
    // Eskiz'da matn shabloni oldindan tasdiqlangan bo'lishi kerak
    await eskizSend(cfg, phone, 'INTPRO shartnomasini tasdiqlash kodi: ' + code + '. Kodni hech kimga bermang.');
    return { delivered: true };
  }
  throw new Error('OTP provider sozlanmagan');
}

module.exports = { deliver: deliver };
