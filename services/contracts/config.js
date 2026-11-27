'use strict';
// ======================================================
// Shartnoma moduli sozlamalari (environment variables)
// Hamma default qiymatlar XAVFSIZ tomonga: modul o'chiq, test rejimi, avtomatik kirish yo'q.
// ======================================================
var crypto = require('crypto');

function bool(v, def) {
  if (v === undefined || v === null || String(v).trim() === '') return def;
  return /^(1|true|yes|on)$/i.test(String(v).trim());
}

function load(env) {
  env = env || process.env;
  var mode = String(env.CONTRACTS_MODE || 'test').trim().toLowerCase() === 'live' ? 'live' : 'test';
  var otpProvider = String(env.OTP_PROVIDER || (mode === 'test' ? 'test' : 'none')).trim().toLowerCase();
  if (['test', 'eskiz', 'none'].indexOf(otpProvider) === -1) otpProvider = 'none';
  // Jonli rejimda "test" OTP (kod ekranda ko'rinadigan) hech qachon ishlamaydi
  if (mode === 'live' && otpProvider === 'test') otpProvider = 'none';

  var secret = String(env.CONTRACT_SESSION_SECRET || '').trim();
  var secretSource = 'env';
  if (secret.length < 32) {
    // Test rejimida BOT_TOKEN'dan hosila kalit (ogohlantirish bilan). Jonli rejimda modul ishga tushmaydi.
    secret = crypto.createHmac('sha256', 'intpro-contracts-v1').update(String(env.BOT_TOKEN || 'no-bot-token')).digest('hex');
    secretSource = 'derived';
  }

  var base = String(env.CONTRACT_PUBLIC_BASE_URL || env.APP_URL || '').trim().replace(/\/+$/, '');

  return {
    enabled: bool(env.CONTRACTS_ENABLED, false),
    mode: mode,
    isTest: mode === 'test',
    autoGrant: false, // CONTRACT_AUTO_GRANT kelajak uchun; hozircha ataylab implementatsiya qilinmagan
    autoGrantRequested: bool(env.CONTRACT_AUTO_GRANT, false),
    // Faqat STAGING uchun: test rejimida ham "Kursga kirish berish" haqiqatan users jadvaliga yozsin
    // (darslar, savollar ochilishini sinash uchun). Production'da hech qachon qo'ymang.
    testAllowGrant: mode === 'test' && bool(env.CONTRACT_TEST_ALLOW_GRANT, false),
    publicBaseUrl: base,
    linkTtlDays: Math.max(1, Math.min(90, parseInt(env.CONTRACT_LINK_TTL_DAYS, 10) || 14)),
    numberPrefix: String(env.CONTRACT_NUMBER_PREFIX || 'INTPRO').replace(/[^A-Z0-9-]/gi, '').toUpperCase() || 'INTPRO',
    secret: secret,
    secretSource: secretSource,
    otpProvider: otpProvider,
    otpRequired: otpProvider !== 'none' ? true : bool(env.CONTRACT_OTP_REQUIRED, mode === 'live'),
    eskiz: {
      email: String(env.ESKIZ_EMAIL || '').trim(),
      password: String(env.ESKIZ_PASSWORD || '').trim(),
      from: String(env.ESKIZ_FROM || '4546').trim()
    },
    botUsername: String(env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '').trim(),
    adminTelegramId: String(env.ADMIN_TELEGRAM_ID || '').trim()
  };
}

// Jonli rejimni yoqish uchun majburiy shartlar. Bajarilmasa modul mount qilinmaydi.
function liveModeProblems(cfg) {
  var p = [];
  if (cfg.mode !== 'live') return p;
  if (cfg.secretSource !== 'env') p.push('CONTRACT_SESSION_SECRET (kamida 32 belgi) berilmagan');
  if (!cfg.publicBaseUrl) p.push('CONTRACT_PUBLIC_BASE_URL berilmagan');
  if (cfg.otpProvider === 'eskiz' && (!cfg.eskiz.email || !cfg.eskiz.password)) p.push('ESKIZ_EMAIL / ESKIZ_PASSWORD berilmagan');
  if (!cfg.otpRequired) p.push('Jonli rejimda telefon tasdiqlash (OTP) majburiy');
  return p;
}

module.exports = { load: load, liveModeProblems: liveModeProblems };
