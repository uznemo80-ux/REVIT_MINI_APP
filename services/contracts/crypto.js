'use strict';
// ======================================================
// Tokenlar, imzolangan qisqa muddatli URL'lar va hashlar
// Hech qachon xom token loglarga yoki bazaga yozilmaydi — faqat SHA-256.
// ======================================================
var crypto = require('crypto');

function sha256(s) {
  return crypto.createHash('sha256').update(Buffer.isBuffer(s) ? s : String(s), Buffer.isBuffer(s) ? undefined : 'utf8').digest('hex');
}

// 32 bayt = 256 bit tasodifiylik, base64url (43 belgi)
function newToken(bytes) {
  return crypto.randomBytes(bytes || 32).toString('base64url');
}

function isTokenShape(t) {
  return typeof t === 'string' && /^[A-Za-z0-9_-]{40,64}$/.test(t);
}

function hmac(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

function safeEqual(a, b) {
  var ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// Imzolangan, muddatli ma'lumot (mijoz sessiyasi, PDF/XLSX yuklash havolasi)
function sign(secret, payload, ttlSeconds) {
  var body = Object.assign({}, payload, { exp: Math.floor(Date.now() / 1000) + (ttlSeconds || 300) });
  var b64 = Buffer.from(JSON.stringify(body)).toString('base64url');
  return b64 + '.' + hmac(secret, b64);
}

function verify(secret, token, purpose) {
  if (typeof token !== 'string' || token.length > 4096 || token.indexOf('.') === -1) return null;
  var parts = token.split('.');
  if (parts.length !== 2) return null;
  if (!safeEqual(hmac(secret, parts[0]), parts[1])) return null;
  var body;
  try { body = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch (e) { return null; }
  if (!body || typeof body.exp !== 'number' || body.exp < Math.floor(Date.now() / 1000)) return null;
  if (purpose && body.p !== purpose) return null;
  return body;
}

// 6 xonali OTP; bazada faqat HMAC hash
function newOtpCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}
function otpHash(secret, contractId, code) {
  return crypto.createHmac('sha256', secret).update('otp:' + contractId + ':' + code).digest('hex');
}

// Barqaror JSON (kalitlar tartiblangan) — snapshot hash uchun
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().filter(function (k) { return v[k] !== undefined; })
    .map(function (k) { return JSON.stringify(k) + ':' + stableStringify(v[k]); }).join(',') + '}';
}

module.exports = {
  sha256: sha256, newToken: newToken, isTokenShape: isTokenShape, sign: sign, verify: verify,
  newOtpCode: newOtpCode, otpHash: otpHash, stableStringify: stableStringify, safeEqual: safeEqual
};
