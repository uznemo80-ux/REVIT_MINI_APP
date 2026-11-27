'use strict';
// Kiritilgan ma'lumotlarni tekshirish — xatolar aniq maydon nomi bilan (AGENTS.md 15-qoida)

var NAME_RE = /^[\p{L}ʻʼ'‘’`\- ]{2,60}$/u;

function normName(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

function normPhone(v) {
  var d = String(v == null ? '' : v).replace(/\D/g, '');
  if (d.length === 9) d = '998' + d;
  if (!/^998\d{9}$/.test(d)) return null;
  return '+' + d;
}

function parseBirthDate(v) {
  var s = String(v == null ? '' : v).trim();
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s) || null;
  var y, mo, d;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else {
    m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(s);
    if (!m) return null;
    d = +m[1]; mo = +m[2]; y = +m[3];
  }
  var dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

function ageOn(iso, now) {
  now = now || new Date();
  var p = iso.split('-').map(Number);
  var age = now.getUTCFullYear() - p[0];
  if (now.getUTCMonth() + 1 < p[1] || (now.getUTCMonth() + 1 === p[1] && now.getUTCDate() < p[2])) age--;
  return age;
}

function participant(input) {
  input = input || {};
  var errors = {};
  var first = normName(input.first_name), last = normName(input.last_name);
  if (!first) errors.first_name = 'Ismingizni kiriting.';
  else if (!NAME_RE.test(first)) errors.first_name = 'Ism faqat harflardan iborat bo‘lishi kerak (2–60 belgi).';
  if (!last) errors.last_name = 'Familiyangizni kiriting.';
  else if (!NAME_RE.test(last)) errors.last_name = 'Familiya faqat harflardan iborat bo‘lishi kerak (2–60 belgi).';
  var bd = parseBirthDate(input.birth_date);
  if (!input.birth_date) errors.birth_date = 'Tug‘ilgan sanangizni kiriting.';
  else if (!bd) errors.birth_date = 'Tug‘ilgan sana noto‘g‘ri. Masalan: 12.04.1995';
  else {
    var age = ageOn(bd);
    if (age < 0 || age > 100) errors.birth_date = 'Tug‘ilgan sana noto‘g‘ri kiritildi.';
    else if (age < 18) errors.birth_date = '18 yoshdan kichik bo‘lsangiz, shartnoma ota-onangiz yoki qonuniy vakilingiz nomidan tuziladi. Iltimos, admin bilan bog‘laning.';
  }
  var phone = normPhone(input.phone);
  if (!input.phone) errors.phone = 'Telefon raqamingizni kiriting.';
  else if (!phone) errors.phone = 'Telefon raqami noto‘g‘ri kiritildi. Masalan: +998 90 123 45 67';
  var email = String(input.email == null ? '' : input.email).trim();
  if (email && (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email))) errors.email = 'Elektron pochta manzili noto‘g‘ri.';
  if (!input.privacy_consent) errors.privacy_consent = 'Shaxsiy ma’lumotlarni qayta ishlashga rozilik bering.';
  return {
    ok: Object.keys(errors).length === 0,
    errors: errors,
    value: { first_name: first, last_name: last, birth_date: bd, phone: phone, email: email || null }
  };
}

function maskPhone(p) {
  if (!p) return '';
  return p.slice(0, 6) + '***' + p.slice(-4);
}

// Admin tahrir qiladigan versiya bandlari
function clauses(list) {
  if (!Array.isArray(list)) return { ok: false, error: 'Bandlar ro‘yxati noto‘g‘ri' };
  if (list.length === 0) return { ok: false, error: 'Kamida bitta band bo‘lishi kerak' };
  if (list.length > 80) return { ok: false, error: 'Bandlar soni 80 tadan oshmasin' };
  var seen = {};
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var c = list[i] || {};
    var key = String(c.key || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 80);
    if (!key) key = 'band_' + (i + 1);
    if (seen[key]) return { ok: false, error: (i + 1) + '-band kaliti takrorlangan: ' + key };
    seen[key] = true;
    var title = String(c.title || '').trim();
    var body = String(c.body || '').trim();
    if (!title) return { ok: false, error: (i + 1) + '-band sarlavhasi bo‘sh' };
    if (!body) return { ok: false, error: (i + 1) + '-band matni bo‘sh' };
    if (title.length > 300 || body.length > 20000) return { ok: false, error: (i + 1) + '-band juda uzun' };
    out.push({
      key: key, title: title, body: body,
      requires_legal_review: Boolean(c.requires_legal_review),
      legal_category: c.legal_category ? String(c.legal_category).slice(0, 40) : null
    });
  }
  return { ok: true, value: out };
}

var TERM_NUMBERS = ['price', 'full_price', 'discount_percent', 'access_period_days', 'refund_withheld_percent', 'refund_window_days'];

function terms(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'Shartlar noto‘g‘ri' };
  var out = {};
  var keys = Object.keys(obj);
  if (keys.length > 60) return { ok: false, error: 'Shartlar soni juda ko‘p' };
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (!/^[a-z0-9_]{1,60}$/.test(k)) return { ok: false, error: 'Shart nomi noto‘g‘ri: ' + k };
    var v = obj[k];
    if (TERM_NUMBERS.indexOf(k) !== -1) {
      var n = Number(String(v).replace(/\s/g, ''));
      if (!isFinite(n) || n < 0) return { ok: false, error: k + ' son bo‘lishi kerak' };
      if ((k === 'discount_percent' || k === 'refund_withheld_percent') && n > 100) return { ok: false, error: k + ' 0–100 oralig‘ida bo‘lsin' };
      out[k] = n;
    } else if (k === 'payment_types') {
      var arr = Array.isArray(v) ? v : String(v || '').split(',');
      out[k] = arr.map(function (x) { return String(x).trim(); }).filter(function (x) { return x === 'full' || x === 'installment'; });
      if (!out[k].length) out[k] = ['full'];
    } else {
      out[k] = String(v == null ? '' : v).slice(0, 20000);
    }
  }
  return { ok: true, value: out };
}

module.exports = { participant: participant, normPhone: normPhone, maskPhone: maskPhone, clauses: clauses, terms: terms, parseBirthDate: parseBirthDate };
