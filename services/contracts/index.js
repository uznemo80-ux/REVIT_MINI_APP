'use strict';
// ======================================================
// INTPRO — Elektron shartnoma moduli (HTTP mount)
// ------------------------------------------------------
// server.js dan chaqiriladi:
//   require('./services/contracts').mount(app, { pool, requireAdmin, getOrCreateUser, notifyAdmin, grantCourseAccess, sendTelegram })
// CONTRACTS_ENABLED=false bo'lsa HECH NARSA qo'shilmaydi (route ham, jadval ham).
// Equipment moduli namunasida: alohida fayllar, mavjud endpointlarga tegmaydi.
// ======================================================
var path = require('path');
var fs = require('fs');
var configModule = require('./config');
var migrate = require('./migrate');
var seed = require('./seedTemplate');
var createService = require('./service');
var cu = require('./crypto');
var xlsx = require('./xlsx');

var PAGE_DIR = path.join(__dirname, 'public');
var state = { service: null, cfg: null, ready: false, error: null };

function clientIp(req) {
  var f = req.headers['x-forwarded-for'];
  return (f ? String(f).split(',')[0].trim() : null) || (req.socket && req.socket.remoteAddress) || null;
}

// Mijoz endpointlari uchun qo'shimcha IP limiti (umumiy limiterdan tashqari)
var publicHits = new Map();
setInterval(function () {
  var now = Date.now();
  publicHits.forEach(function (v, k) { if (now > v.reset) publicHits.delete(k); });
}, 5 * 60 * 1000).unref();

function publicLimiter(req, res, next) {
  var key = clientIp(req) || 'unknown';
  var now = Date.now();
  var rec = publicHits.get(key);
  if (!rec || now > rec.reset) { rec = { n: 0, reset: now + 60000 }; publicHits.set(key, rec); }
  rec.n++;
  if (rec.n > 40) return res.status(429).json({ ok: false, error: 'Juda ko‘p so‘rov. Bir daqiqadan keyin qayta urinib ko‘ring.' });
  next();
}

function send(res, err) {
  if (err && err.expose) {
    var body = Object.assign({ ok: false, error: err.message }, err.extra || {});
    return res.status(err.status || 400).json(body);
  }
  console.error('CONTRACTS ERROR:', err && err.message);
  return res.status(500).json({ ok: false, error: 'Nimadir noto‘g‘ri ketdi. Qayta urinib ko‘ring.' });
}

function handle(fn) {
  return function (req, res) {
    if (!state.ready) {
      return res.status(503).json({ ok: false, error: state.error ? 'Shartnoma moduli ishga tushmadi.' : 'Shartnoma moduli tayyorlanmoqda. Birozdan keyin qayta urinib ko‘ring.' });
    }
    Promise.resolve().then(function () { return fn(req, res, state.service); })
      .then(function (out) { if (!res.headersSent && out !== undefined) res.json(Object.assign({ ok: true }, out)); })
      .catch(function (e) { if (!res.headersSent) send(res, e); });
  };
}

function admin(req) {
  return { telegram_id: String(req.admin.telegram_id), first_name: req.admin.first_name || (req.user && req.user.first_name) || 'admin', role: req.admin.role };
}

function b(req) { return req.body || {}; }

function pageHeaders(res) {
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
}

function mount(app, deps) {
  var cfg = configModule.load();
  // server.js bilan bir xil admin ID (ADMIN_TELEGRAM_ID berilmasa server.js o'z zaxira ID'sini ishlatadi)
  if (!cfg.adminTelegramId && deps.adminTelegramId) cfg.adminTelegramId = String(deps.adminTelegramId).trim();
  state.cfg = cfg;
  state.deps = deps;
  state.disabledReason = null;
  if (!cfg.enabled) {
    state.disabledReason = 'Railway Variables’da CONTRACTS_ENABLED=true berilmagan.';
    console.log('  [--] Shartnoma moduli o‘chiq (CONTRACTS_ENABLED=false)');
    return null;
  }
  var problems = configModule.liveModeProblems(cfg);
  if (problems.length) {
    state.disabledReason = 'CONTRACTS_MODE=live, lekin sozlamalar yetishmaydi: ' + problems.join('; ') + '.';
    console.error('  [ERROR] Shartnoma moduli JONLI rejimda ishga tushmadi: ' + problems.join('; '));
    return null;
  }
  if (cfg.secretSource !== 'env') console.warn('  [WARN] CONTRACT_SESSION_SECRET berilmagan — BOT_TOKEN dan hosila kalit ishlatilmoqda');
  if (!cfg.otpRequired) console.warn('  [WARN] SMS tasdiqlash o‘chiq (OTP_PROVIDER berilmagan) — mijoz roziligi belgilar va Telegram orqali qayd etiladi');
  // TELEGRAM_BOT_USERNAME berilmasa bot nomini Telegram'dan olamiz ("Telegram kabinetga ulash" tugmasi uchun)
  if (!cfg.botUsername && deps.bot && deps.bot.telegram && typeof deps.bot.telegram.getMe === 'function') {
    deps.bot.telegram.getMe().then(function (me) {
      if (me && me.username && !cfg.botUsername) cfg.botUsername = String(me.username);
    }).catch(function (e) { console.warn('  [WARN] Bot username olinmadi:', e.message); });
  }
  if (cfg.autoGrantRequested) console.warn('  [WARN] CONTRACT_AUTO_GRANT=true e’tiborsiz qoldirildi: avtomatik kirish hozircha implementatsiya qilinmagan');

  var service = createService({
    pool: deps.pool, cfg: cfg, notifyAdmin: deps.notifyAdmin, sendTelegram: deps.sendTelegram,
    // Mijoz chek yuborganda adminga chekning o'zi + "Tasdiqlash / Rad etish" tugmalari boradi
    onReceipt: deps.bot ? function (file, contract, bytes) {
      return require('./bot').notifyReceipt(deps.bot.telegram, cfg.adminTelegramId, file, contract, bytes);
    } : null
  });
  state.service = service;

  migrate.runContractMigrations(deps.pool)
    .then(function () { return seed.seedIfEmpty(deps.pool); })
    .then(function () { state.ready = true; console.log('  [OK] Shartnoma moduli tayyor (rejim: ' + cfg.mode + ', OTP: ' + cfg.otpProvider + ')'); })
    .catch(function (e) { state.error = e; console.error('  [ERROR] Shartnoma moduli:', e.message); });

  var requireAdmin = deps.requireAdmin;

  // ---------------- MIJOZ SAHIFASI (Telegramsiz, istalgan brauzer) ----------------
  var pageHtml = null;
  function servePage(req, res) {
    pageHeaders(res);
    if (!pageHtml || cfg.isTest) pageHtml = fs.readFileSync(path.join(PAGE_DIR, 'index.html'), 'utf8');
    res.type('html').send(pageHtml);
  }
  app.get('/contract', servePage);
  app.get('/contract/:token', servePage); // eski format; JS tokenni darhol URL'dan olib tashlaydi
  app.get('/contract-assets/:file', function (req, res) {
    var allowed = { 'contract.css': 'text/css', 'contract.js': 'application/javascript' };
    var f = req.params.file;
    if (!allowed[f]) return res.status(404).end();
    res.setHeader('Cache-Control', 'no-cache');
    res.type(allowed[f]).send(fs.readFileSync(path.join(PAGE_DIR, f), 'utf8'));
  });

  // ---------------- MIJOZ API ----------------
  var pub = '/api/contract-public';
  app.post(pub + '/load', publicLimiter, handle(function (req, res, s) { return s.publicLoad(b(req).token, b(req).session, clientIp(req)); }));
  app.post(pub + '/participant', publicLimiter, handle(function (req, res, s) { return s.publicSaveParticipant(b(req).token, b(req), clientIp(req)); }));
  app.post(pub + '/otp/send', publicLimiter, handle(function (req, res, s) { return s.publicSendOtp(b(req).token, b(req).session, b(req).purpose, clientIp(req)); }));
  app.post(pub + '/otp/verify', publicLimiter, handle(function (req, res, s) { return s.publicVerifyOtp(b(req).token, b(req).code, clientIp(req)); }));
  app.post(pub + '/document', publicLimiter, handle(function (req, res, s) { return s.publicDocument(b(req).token, b(req).session, clientIp(req)); }));
  app.post(pub + '/accept', publicLimiter, handle(function (req, res, s) {
    return s.publicAccept(b(req).token, b(req).session, b(req), clientIp(req), req.headers['user-agent']);
  }));
  app.post(pub + '/objection', publicLimiter, handle(function (req, res, s) { return s.publicObjection(b(req).token, b(req).session, b(req).text, clientIp(req)); }));
  app.post(pub + '/pdf-link', publicLimiter, handle(function (req, res, s) { return s.publicPdfLink(b(req).token, b(req).session, b(req).disposition, clientIp(req)); }));
  app.post(pub + '/preview-pdf-link', publicLimiter, handle(function (req, res, s) { return s.publicPreviewPdfLink(b(req).token, b(req).session, clientIp(req)); }));
  app.get('/api/contract-files/customer-preview', publicLimiter, handle(async function (req, res, s) {
    var t = cu.verify(cfg.secret, String(req.query.t || ''), 'cpv');
    if (!t) return res.status(403).type('text').send('Havola muddati tugagan. Sahifaga qaytib, qayta oching.');
    var bytes = await s.customerPreviewPdf(t.cid, t.pid);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="shartnoma-loyihasi.pdf"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.send(bytes);
  }));
  app.post(pub + '/telegram-link', publicLimiter, handle(function (req, res, s) { return s.publicTelegramLink(b(req).token, b(req).session, clientIp(req)); }));

  // ---------------- FAYLLAR (imzolangan, 5 daqiqalik havola) ----------------
  app.get('/api/contract-files/pdf', publicLimiter, handle(async function (req, res, s) {
    var t = cu.verify(cfg.secret, String(req.query.t || ''), 'pdf');
    if (!t) return res.status(403).type('text').send('Havola muddati tugagan. Sahifaga qaytib, qayta yuklab oling.');
    var f = await s.getPdfBytes(t.cid);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', (t.d === 'inline' ? 'inline' : 'attachment') + '; filename="' + f.filename + '"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-SHA256', f.sha256);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.send(f.bytes);
  }));
  app.get('/api/contract-files/preview', handle(async function (req, res, s) {
    var t = cu.verify(cfg.secret, String(req.query.t || ''), 'preview');
    if (!t) return res.status(403).type('text').send('Havola muddati tugagan.');
    var bytes = await s.previewVersionPdf(t.vid);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="namuna-v' + t.vid + '.pdf"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(bytes);
  }));
  app.get('/api/contract-files/export.xlsx', handle(async function (req, res, s) {
    var t = cu.verify(cfg.secret, String(req.query.t || ''), 'xlsx');
    if (!t) return res.status(403).type('text').send('Havola muddati tugagan.');
    var list = await s.listContracts(Object.assign({}, t.f, { forExport: true, limit: 10000 }));
    var buf = await xlsx.buildWorkbook(list.items, t.f);
    await s.audit(null, { actor: { type: 'admin', id: t.a }, action: 'contracts_exported', details: { filter: t.f.filter, search: t.f.search ? true : false, rows: list.items.length } });
    var stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="intpro-xaridorlar-' + stamp + '.xlsx"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(Buffer.from(buf));
  }));

  // ---------------- TO'LOV CHEKLARI (fayl tanasi xom holda, 10 MB gacha) ----------------
  var rawBody = require('express').raw({ type: function () { return true; }, limit: '10mb' });
  function fileInput(req) {
    var name = req.headers['x-file-name'];
    try { name = name ? decodeURIComponent(String(name)) : ''; } catch (e) { name = ''; }
    return { bytes: Buffer.isBuffer(req.body) ? req.body : null, file_name: name, declared_amount: req.query.amount, note: req.query.note };
  }
  app.get('/api/contract-files/receipt', publicLimiter, handle(async function (req, res, s) {
    var t = cu.verify(cfg.secret, String(req.query.t || ''), 'rcpt');
    if (!t) return res.status(403).type('text').send('Havola muddati tugagan. Sahifaga qaytib, qayta oching.');
    var f = await s.getFileBytes(t.fid);
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Content-Disposition', (t.d === 'attachment' ? 'attachment' : 'inline') + '; filename="chek-' + f.id + (f.mime === 'application/pdf' ? '.pdf' : f.mime === 'image/png' ? '.png' : f.mime === 'image/webp' ? '.webp' : f.mime === 'image/heic' ? '.heic' : '.jpg') + '"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.send(f.bytes);
  }));
  app.post(pub + '/payment', publicLimiter, handle(function (req, res, s) { return s.publicPayment(b(req).token, b(req).session, clientIp(req)); }));
  app.post(pub + '/receipt', publicLimiter, rawBody, handle(function (req, res, s) {
    return s.publicUploadReceipt(req.headers['x-contract-token'], req.headers['x-contract-session'], fileInput(req), clientIp(req));
  }));
  app.post(pub + '/file-link', publicLimiter, handle(function (req, res, s) { return s.publicFileLink(b(req).token, b(req).session, b(req).file_id, b(req).disposition, clientIp(req)); }));
  app.post(pub + '/refund-request', publicLimiter, handle(function (req, res, s) { return s.publicRefundRequest(b(req).token, b(req).session, b(req).reason, clientIp(req)); }));

  // ---------------- O'QUVCHI (Mini App, Telegram initData) ----------------
  async function student(req) {
    var initData = (req.body && !Buffer.isBuffer(req.body) && req.body.initData) || req.headers['x-telegram-init-data'];
    var u = await deps.getOrCreateUser(initData);
    if (!u) { var e = new Error('Telegram foydalanuvchisi tekshirilmadi'); e.status = 401; e.expose = true; throw e; }
    return u;
  }
  app.post('/api/contracts/my', handle(async function (req, res, s) { return { contracts: await s.myContracts(await student(req)) }; }));
  app.post('/api/contracts/my/:id', handle(async function (req, res, s) { return s.myContract(await student(req), req.params.id); }));
  app.post('/api/contracts/my/:id/pdf-link', handle(async function (req, res, s) { return s.myPdfLink(await student(req), req.params.id, b(req).disposition); }));
  app.post('/api/contracts/my/:id/receipt', rawBody, handle(async function (req, res, s) { return s.myUploadReceipt(await student(req), req.params.id, fileInput(req)); }));
  app.post('/api/contracts/my/:id/file-link', handle(async function (req, res, s) { return s.myFileLink(await student(req), req.params.id, b(req).file_id, b(req).disposition); }));
  app.post('/api/contracts/my/:id/refund-request', handle(async function (req, res, s) { return s.myRefundRequest(await student(req), req.params.id, b(req).reason); }));

  // ---------------- ADMIN ----------------
  var A = '/api/admin/contracts';
  // Ochiq holat: 404 — modul yoqilmagan (yoki eski deploy); ready:false — ishga tushishda xato (sababi admin panel va logda)
  app.get('/api/contract-public/status', function (req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, module: 'contracts', mode: cfg.mode, ready: state.ready, failed: Boolean(state.error) });
  });
  app.post(A + '/config', requireAdmin, function (req, res, next) {
    // Modul tayyor bo'lmasa ham admin sababini ko'rsin (jim yashirinmasin)
    if (state.ready) return next();
    return res.json({ ok: true, ready: false, mode: cfg.mode,
      error: state.error ? String(state.error.message || state.error).slice(0, 500) : 'Shartnoma moduli tayyorlanmoqda. Bir daqiqadan keyin qayta oching.' });
  }, handle(function (req, res, s) {
    return { ready: true, mode: cfg.mode, test_allow_grant: cfg.testAllowGrant, otp_provider: cfg.otpProvider, otp_required: cfg.otpRequired, link_ttl_days: cfg.linkTtlDays,
      public_base_url: cfg.publicBaseUrl, bot_username: cfg.botUsername || null, is_super: s.isSuper(admin(req)) };
  }));
  app.post(A + '/stats', requireAdmin, handle(async function (req, res, s) { return { stats: await s.stats() }; }));
  app.post(A + '/list', requireAdmin, handle(function (req, res, s) { return s.listContracts(b(req)); }));
  app.post(A + '/create', requireAdmin, handle(function (req, res, s) { return s.createContract(b(req), admin(req)); }));
  app.post(A + '/export-link', requireAdmin, handle(function (req, res, s) { return s.exportLink(b(req), admin(req)); }));
  app.post(A + '/objections', requireAdmin, handle(async function (req, res, s) { return { objections: await s.listObjections(b(req).status) }; }));
  app.post(A + '/objections/:id/reply', requireAdmin, handle(async function (req, res, s) {
    var r = await s.replyObjection(req.params.id, b(req), admin(req));
    if (r.telegram_id && deps.sendTelegram && b(req).notify_customer) {
      deps.sendTelegram(r.telegram_id, '📝 Shartnoma bo‘yicha murojaatingizga javob:\n\n' + String(b(req).reply).slice(0, 3500)).catch(function () {});
    }
    return { ok: true };
  }));
  app.post(A + '/objections/:id/replace', requireAdmin, handle(function (req, res, s) { return s.proposeReplacement(req.params.id, b(req), admin(req)); }));
  app.post(A + '/templates', requireAdmin, handle(async function (req, res, s) { return { templates: await s.listTemplates() }; }));
  app.post(A + '/templates/create', requireAdmin, handle(function (req, res, s) { return s.createTemplate(b(req), admin(req)); }));
  app.post(A + '/templates/:id', requireAdmin, handle(function (req, res, s) { return s.getTemplate(req.params.id); }));
  app.post(A + '/versions/:id', requireAdmin, handle(function (req, res, s) { return s.getVersion(req.params.id); }));
  app.post(A + '/versions/:id/save', requireAdmin, handle(function (req, res, s) { return s.updateDraft(req.params.id, b(req), admin(req)); }));
  app.post(A + '/versions/:id/new-version', requireAdmin, handle(function (req, res, s) { return s.createVersionFrom(req.params.id, b(req).bump, admin(req)); }));
  app.post(A + '/versions/:id/submit', requireAdmin, handle(function (req, res, s) { return s.submitForReview(req.params.id, admin(req)); }));
  app.post(A + '/versions/:id/withdraw', requireAdmin, handle(function (req, res, s) { return s.returnToDraft(req.params.id, admin(req)); }));
  app.post(A + '/versions/:id/review-clause', requireAdmin, handle(function (req, res, s) {
    return s.markClauseReviewed(req.params.id, b(req).clause_key, { reviewer: b(req).reviewer, text: b(req).note }, admin(req));
  }));
  app.post(A + '/versions/:id/approve', requireAdmin, handle(function (req, res, s) { return s.approveVersion(req.params.id, admin(req)); }));
  app.post(A + '/versions/:id/activate', requireAdmin, handle(function (req, res, s) { return s.activateVersion(req.params.id, admin(req)); }));
  app.post(A + '/versions/:id/preview', requireAdmin, handle(function (req, res, s) { return s.previewVersion(req.params.id, b(req)); }));
  app.post(A + '/versions/:id/preview-pdf-link', requireAdmin, handle(function (req, res) {
    return { url: '/api/contract-files/preview?t=' + encodeURIComponent(cu.sign(cfg.secret, { p: 'preview', vid: Number(req.params.id) }, 300)) };
  }));
  app.post(A + '/audit', requireAdmin, handle(async function (req, res, s) { return { logs: await s.auditLog(b(req)) }; }));
  app.post(A + '/audit/verify', requireAdmin, handle(function (req, res, s) { return s.verifyAuditChain(); }));
  app.post(A + '/users/search', requireAdmin, handle(async function (req, res) {
    var q = String(b(req).q || '').trim().replace(/^@/, '').slice(0, 60);
    if (q.length < 2) return { users: [] };
    var digits = q.replace(/\D/g, '');
    var r = await deps.pool.query(
      `SELECT id, telegram_id::text AS telegram_id, first_name, last_name, username, phone FROM users
       WHERE lower(coalesce(first_name,'') || ' ' || coalesce(last_name,'')) LIKE $1 OR lower(coalesce(username,'')) LIKE $1
          OR ($2 <> '' AND (telegram_id::text = $2 OR regexp_replace(coalesce(phone,''), '\\D', '', 'g') LIKE '%' || $2 || '%'))
       ORDER BY id DESC LIMIT 15`, ['%' + q.toLowerCase() + '%', digits.length >= 4 ? digits : '']);
    return { users: r.rows };
  }));
  app.post(A + '/pending', requireAdmin, handle(function (req, res, s) { return s.pendingWork(); }));
  app.post(A + '/files/:fid(\\d+)/link', requireAdmin, handle(function (req, res, s) { return s.adminFileLink(req.params.fid, admin(req), b(req).disposition); }));
  app.post(A + '/files/:fid(\\d+)/confirm', requireAdmin, handle(function (req, res, s) { return s.confirmReceipt(req.params.fid, b(req), admin(req)); }));
  app.post(A + '/files/:fid(\\d+)/reject', requireAdmin, handle(function (req, res, s) { return s.rejectReceipt(req.params.fid, b(req).note, admin(req)); }));
  app.post(A + '/refund-requests/:rid(\\d+)/reject', requireAdmin, handle(function (req, res, s) { return s.rejectRefundRequest(req.params.rid, b(req).note, admin(req)); }));
  // Admin chek yuklashi: tana — xom fayl, initData sarlavhada (x-telegram-init-data); kind=payment_receipt|refund_receipt
  app.post(A + '/:id(\\d+)/files', rawBody, requireAdmin, handle(function (req, res, s) {
    return s.adminUploadFile(req.params.id, req.query.kind === 'refund_receipt' ? 'refund_receipt' : 'payment_receipt', fileInput(req), admin(req));
  }));
  app.post(A + '/:id(\\d+)/refund', requireAdmin, handle(function (req, res, s) { return s.refundAndRevoke(req.params.id, b(req), admin(req), deps.revokeCourseAccess); }));
  // /:id route'lari oxirida (yuqoridagi aniq yo'llarni yutib yubormasligi uchun)
  app.post(A + '/:id(\\d+)', requireAdmin, handle(function (req, res, s) { return s.getContractAdmin(req.params.id); }));
  app.post(A + '/:id(\\d+)/regenerate-link', requireAdmin, handle(function (req, res, s) { return s.regenerateLink(req.params.id, admin(req)); }));
  app.post(A + '/:id(\\d+)/revoke-link', requireAdmin, handle(function (req, res, s) { return s.revokeLink(req.params.id, admin(req)); }));
  app.post(A + '/:id(\\d+)/cancel', requireAdmin, handle(function (req, res, s) { return s.cancelContract(req.params.id, b(req).reason, admin(req)); }));
  app.post(A + '/:id(\\d+)/payment', requireAdmin, handle(function (req, res, s) { return s.recordPayment(req.params.id, b(req), admin(req)); }));
  app.post(A + '/:id(\\d+)/installment', requireAdmin, handle(function (req, res, s) { return s.setInstallmentAgreed(req.params.id, b(req).agreed, admin(req)); }));
  app.post(A + '/:id(\\d+)/link-user', requireAdmin, handle(function (req, res, s) { return s.linkUser(req.params.id, b(req).telegram_id, admin(req)); }));
  app.post(A + '/:id(\\d+)/grant-access', requireAdmin, handle(function (req, res, s) { return s.grantAccess(req.params.id, admin(req), deps.grantCourseAccess); }));
  app.post(A + '/:id(\\d+)/pdf-link', requireAdmin, handle(function (req, res, s) { return s.adminPdfLink(req.params.id, admin(req), b(req).disposition); }));
  app.post(A + '/:id(\\d+)/send-telegram', requireAdmin, handle(async function (req, res, s) {
    // Havola faqat shu so'rov tanasida keladi (admin yaratgan paytda olgan) — bazada xom token yo'q
    var link = String(b(req).link || '');
    if (!/^https?:\/\/[^\s]+\/contract#[A-Za-z0-9_-]{40,64}$/.test(link)) {
      var e = new Error('Havola noto‘g‘ri. Yangi havola yarating.'); e.status = 400; e.expose = true; throw e;
    }
    var full = await s.getContractAdmin(req.params.id);
    if (!full.contract.telegram_id) { var e2 = new Error('Bu shartnoma Telegram foydalanuvchisiga bog‘lanmagan.'); e2.status = 400; e2.expose = true; throw e2; }
    if (!deps.sendTelegram) { var e3 = new Error('Bot ulanmagan.'); e3.status = 503; e3.expose = true; throw e3; }
    try {
      await deps.sendTelegram(full.contract.telegram_id,
        'Assalomu alaykum! INTPRO kursiga ro‘yxatdan o‘tishdan oldin elektron shartnomamiz bilan tanishib chiqishingizni so‘raymiz.\n\n' +
        'Quyidagi tugma orqali shartnomani o‘qib, shartlarga rozilik bildirishingiz mumkin.\n\n' +
        'Shartnomani tasdiqlaganingizdan so‘ng, admin to‘lov va ro‘yxatdan o‘tish jarayonini yakunlaydi.',
        { reply_markup: { inline_keyboard: [[{ text: '📄 SHARTNOMANI KO‘RISH', url: link }]] } });
    } catch (err) {
      var e4 = new Error('Xabar yuborilmadi: foydalanuvchi botni ishga tushirmagan bo‘lishi mumkin. Havolani nusxalab, o‘zingiz yuboring.'); e4.status = 502; e4.expose = true; throw e4;
    }
    await s.audit(null, { actor: { type: 'admin', id: Number(req.admin.telegram_id), name: admin(req).first_name }, contract_id: Number(req.params.id), action: 'link_sent_via_bot', details: {} });
    return { ok: true };
  }));

  console.log('  [OK] Shartnoma API mount qilindi (/contract, /api/contract-public/*, /api/contracts/my*, /api/admin/contracts/*)');
  return service;
}

function getService() { return state.ready ? state.service : null; }
function getConfig() { return state.cfg; }
function getDeps() { return state.deps || {}; }
function getStatus() {
  return { enabled: Boolean(state.cfg && state.cfg.enabled && state.service), ready: state.ready,
    error: state.error ? String(state.error.message || state.error) : null, disabledReason: state.disabledReason || null,
    adminTelegramId: state.cfg ? state.cfg.adminTelegramId : '' };
}

module.exports = { mount: mount, getService: getService, getConfig: getConfig, getDeps: getDeps, getStatus: getStatus };
