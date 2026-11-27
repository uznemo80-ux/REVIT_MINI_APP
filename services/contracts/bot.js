'use strict';
// ======================================================
// Shartnoma moduli — Telegram bot (admin menyusi, shartnoma yuborish wizardi, kabinetga ulash)
// bot.js da bot.start() dan OLDIN ro'yxatga olinadi:
//   require('./services/contracts/bot').register(bot)
// Modul o'chiq bo'lsa (CONTRACTS_ENABLED=false) barcha handlerlar shunchaki next() qiladi.
// ======================================================
var contracts = require('./index');
var render = require('./render');

var WIZ_TTL_MS = 20 * 60 * 1000;
var wizards = new Map();     // admin tg id -> { step, data, at }
var createdLinks = new Map(); // contract id -> { link, at } — faqat xotirada, 20 daqiqa (bazada xom token yo'q)

setInterval(function () {
  var now = Date.now();
  wizards.forEach(function (v, k) { if (now - v.at > WIZ_TTL_MS) wizards.delete(k); });
  createdLinks.forEach(function (v, k) { if (now - v.at > WIZ_TTL_MS) createdLinks.delete(k); });
}, 60 * 1000).unref();

function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function appUrl(hash) {
  var u = String(process.env.APP_URL || '').trim();
  if (!u) return null;
  return u + (u.indexOf('?') === -1 ? '?' : '&') + 'v=' + Date.now() + (hash ? '#' + hash : '');
}

function menuKeyboard(needsActivation) {
  var rows = needsActivation ? [[{ text: '✅ Shartnoma shablonini faollashtirish', callback_data: 'ct:act:start' }]] : [];
  rows = rows.concat([
    [{ text: '➕ Yangi shartnoma yaratish', callback_data: 'ct:new' }],
    [{ text: '📤 Shartnoma yuborish', callback_data: 'ct:send' }],
    [{ text: '📋 Shartnomalar ro‘yxati', callback_data: 'ct:list' }]
  ]);
  var u = appUrl('admin-contracts');
  if (u) rows.push([{ text: '✏️ Shartnoma shablonini tahrirlash', web_app: { url: u } }]);
  rows.push([{ text: '👥 Xaridorlarni ko‘rish', callback_data: 'ct:buyers' }]);
  rows.push([{ text: '🧾 Tekshiruvdagi cheklar va qaytarish so‘rovlari', callback_data: 'ct:pending' }]);
  return { inline_keyboard: rows };
}

// ------------------------------------------------------
// TO'LOV CHEKLARI
// ------------------------------------------------------
var pendingUploads = new Map(); // mijoz tg id -> { file_id, file_name, contract_id, contract_number, at }

async function receiptCaption(file, contract) {
  var pool = poolGetter && poolGetter();
  var p = pool ? (await pool.query("SELECT first_name, last_name, phone FROM contract_participants WHERE contract_id = $1 AND role = 'buyer'", [contract.id])).rows[0] : null;
  var pr = render.computePricing(contract.version_terms || {}, contract.individual_terms || {});
  var remaining = Math.max(0, pr.final_price - (Number(contract.paid_amount) || 0));
  return (contract.is_test ? '🧪 TEST · ' : '') + '💳 <b>Yangi to‘lov cheki</b> #' + file.id + '\n' +
    'Shartnoma № <code>' + esc(contract.contract_number) + '</code>\n' +
    (p ? '👤 ' + esc(p.last_name + ' ' + p.first_name) + ' · ' + esc(p.phone) + '\n' : '') +
    '💰 To‘lanishi kerak: ' + render.formatMoney(remaining) +
    (file.declared_amount ? '\n🧾 Mijoz ko‘rsatgan summa: ' + render.formatMoney(file.declared_amount) : '') +
    '\n📎 Manba: ' + esc({ web: 'shartnoma sahifasi', miniapp: 'Mini App', bot: 'bot', admin: 'admin' }[file.source] || file.source);
}

function receiptButtons(file, contract) {
  var pr = render.computePricing(contract.version_terms || {}, contract.individual_terms || {});
  var amount = Number(file.declared_amount) || Math.max(0, pr.final_price - (Number(contract.paid_amount) || 0));
  return { inline_keyboard: [
    [{ text: '✅ To‘lovni tasdiqlash (' + render.formatMoney(amount) + ')', callback_data: 'ct:rc:ok:' + file.id }],
    [{ text: '❌ Rad etish', callback_data: 'ct:rc:no:' + file.id }]
  ] };
}

// Mijoz chek yuborganda (sahifa, Mini App yoki bot orqali) bosh adminga chekning o'zi tugmalar bilan yuboriladi
async function notifyReceipt(telegram, adminId, file, contract, bytes) {
  if (!telegram || !adminId) return;
  var caption = await receiptCaption(file, contract);
  var extra = { caption: caption.slice(0, 1000), parse_mode: 'HTML', reply_markup: receiptButtons(file, contract) };
  var isPhoto = /^image\/(jpeg|png|webp)$/.test(file.mime) && bytes.length < 9.5 * 1024 * 1024;
  try {
    if (isPhoto) await telegram.sendPhoto(adminId, { source: bytes }, extra);
    else await telegram.sendDocument(adminId, { source: bytes, filename: file.file_name || ('chek-' + file.id) }, extra);
  } catch (e) {
    // Fayl yuborilmasa ham admin xabardor bo'lsin
    await telegram.sendMessage(adminId, caption + '\n\n(Chek faylini admin paneldan ko‘ring.)', { parse_mode: 'HTML', reply_markup: receiptButtons(file, contract) });
  }
}

async function customerOpenContract(tgId) {
  var pool = poolGetter && poolGetter();
  if (!pool) return null;
  var r = await pool.query(
    `SELECT c.id, c.contract_number FROM contracts c JOIN users u ON u.id = c.user_id
     WHERE u.telegram_id = $1 AND c.status = 'accepted' AND c.payment_status <> 'paid'
     ORDER BY c.accepted_at DESC LIMIT 1`, [String(tgId)]);
  return r.rows[0] || null;
}

async function adminOf(ctx) {
  var s = contracts.getService();
  if (!s || !ctx.from) return null;
  var a = await s.isAdminTelegram(ctx.from.id);
  return a ? { service: s, admin: Object.assign({ first_name: ctx.from.first_name || 'admin' }, a) } : null;
}

// INTPRO shablonining hali faollashtirilmagan (draft / tekshiruvda / tasdiqlangan) versiyasi
async function inactiveIntproVersion(s) {
  var t = (await s.listTemplates()).find(function (x) { return x.code === 'INTPRO'; });
  if (!t || t.active_version) return null;
  var full = await s.getTemplate(t.id);
  return full.versions.find(function (v) { return ['draft', 'legal_review', 'approved'].indexOf(v.status) !== -1; }) || null;
}

// Loyiha matnidagi ichki eslatmalar mijozga ko'rinmasin
function cleanDraftText(s) {
  return String(s || '').replace(/\s*\[YURIST TEKSHIRUVI KERAK:[^\]]*\]/g, '').replace(/ \(LOYIHA\)/g, '').trim();
}

// Bosh admin botda bir tugma bilan: rekvizitlar → tekshiruvga → band belgilari → tasdiqlash → faollashtirish
async function activateIntpro(s, admin, seller) {
  var v = await inactiveIntproVersion(s);
  if (!v) return { already: true };
  if (v.status === 'draft') {
    var full = (await s.getVersion(v.id)).version;
    var clauses = (full.clauses || []).map(function (c) { return Object.assign({}, c, { body: cleanDraftText(c.body) }); });
    var terms = Object.assign({}, full.terms, { seller_name: seller.name, seller_details: seller.details });
    if (terms.privacy_policy) terms.privacy_policy = cleanDraftText(terms.privacy_policy);
    await s.updateDraft(v.id, { title: full.title, clauses: clauses, terms: terms, change_note: 'Sotuvchi rekvizitlari to‘ldirildi, botdan faollashtirildi' }, admin);
    await s.submitForReview(v.id, admin);
    v.status = 'legal_review';
  }
  if (v.status === 'legal_review') {
    var pend = (await s.getVersion(v.id)).pending_legal;
    for (var i = 0; i < pend.length; i++) {
      await s.markClauseReviewed(v.id, pend[i].key, { reviewer: 'Egasi tasdiqladi (yurist tekshiruvisiz)', text: 'Botdan faollashtirildi' }, admin);
    }
    await s.approveVersion(v.id, admin);
  }
  await s.activateVersion(v.id, admin);
  return { version_label: v.version_label };
}

async function showMenu(ctx, edit) {
  var s = contracts.getService();
  var mode = s ? s.cfg.mode : 'test';
  var pending = null;
  if (s && mode === 'live') pending = await inactiveIntproVersion(s).catch(function () { return null; });
  var text = '📄 <b>SHARTNOMALAR</b>\n' + (mode === 'test'
    ? '🧪 <i>Test rejimi: barcha shartnomalar TEST belgisi bilan yaratiladi, kursga kirish avtomatik berilmaydi.</i>'
    : '🟢 Jonli rejim') +
    (pending ? '\n\n⚠️ Shartnoma shabloni hali faol emas. Shartnoma yuborishdan oldin “✅ Shartnoma shablonini faollashtirish” ni bosing.' : '');
  var opts = { parse_mode: 'HTML', reply_markup: menuKeyboard(Boolean(pending)) };
  if (edit) { try { return await ctx.editMessageText(text, opts); } catch (e) {} }
  return ctx.reply(text, opts);
}

function wiz(ctx) { return wizards.get(String(ctx.from.id)); }
function setWiz(ctx, w) { w.at = Date.now(); wizards.set(String(ctx.from.id), w); }
function clearWiz(ctx) { wizards.delete(String(ctx.from.id)); }

function kb(rows) { return { reply_markup: { inline_keyboard: rows.concat([[{ text: '✖️ Bekor qilish', callback_data: 'ct:w:cancel' }]]) } }; }

async function eligibleVersions(s, templateId) {
  var t = await s.getTemplate(templateId);
  return t.versions.filter(function (v) {
    if (v.status === 'retired') return false;
    return s.cfg.isTest ? true : v.status === 'active';
  });
}

// ---------------- Wizard qadamlari ----------------
async function stepClient(ctx, w) {
  w.step = 'client';
  setWiz(ctx, w);
  return ctx.reply('1/7 · <b>Xaridorni tanlang</b>', Object.assign({ parse_mode: 'HTML' }, kb([
    [{ text: '👤 Mavjud Telegram foydalanuvchisi', callback_data: 'ct:w:client:tg' }],
    [{ text: '🔗 Yangi mijoz — Instagram', callback_data: 'ct:w:client:instagram' }],
    [{ text: '🔗 Yangi mijoz — boshqa kanal', callback_data: 'ct:w:client:other' }]
  ])));
}

async function stepCourse(ctx, w, s) {
  w.step = 'course';
  setWiz(ctx, w);
  var list = (await s.listTemplates()).filter(function (t) { return t.status === 'active'; });
  if (!list.length) { clearWiz(ctx); return ctx.reply('Shablon topilmadi. Avval admin panelda shartnoma shablonini yarating.'); }
  return ctx.reply('2/7 · <b>Kurs turini tanlang</b>', Object.assign({ parse_mode: 'HTML' }, kb(list.map(function (t) {
    return [{ text: t.title + (t.course_name ? ' · ' + t.course_name : ''), callback_data: 'ct:w:tpl:' + t.id }];
  }))));
}

async function stepPrice(ctx, w) {
  w.step = 'price';
  setWiz(ctx, w);
  return ctx.reply('3/7 · <b>Narx</b>', Object.assign({ parse_mode: 'HTML' }, kb([
    [{ text: 'Shablon narxi: ' + render.formatMoney(w.data.base_price), callback_data: 'ct:w:price:base' }],
    [{ text: '✏️ Boshqa narx kiritish', callback_data: 'ct:w:price:custom' }]
  ])));
}

async function stepDiscount(ctx, w) {
  w.step = 'discount';
  setWiz(ctx, w);
  return ctx.reply('4/7 · <b>Chegirma</b>', Object.assign({ parse_mode: 'HTML' }, kb([
    [0, 5, 10].map(function (p) { return { text: p + '%', callback_data: 'ct:w:disc:' + p }; }),
    [15, 20, 30].map(function (p) { return { text: p + '%', callback_data: 'ct:w:disc:' + p }; }),
    [{ text: '✏️ Boshqa foiz', callback_data: 'ct:w:disc:custom' }]
  ])));
}

async function stepPayment(ctx, w) {
  w.step = 'payment';
  setWiz(ctx, w);
  var rows = [];
  if (w.data.payment_types.indexOf('full') !== -1) rows.push([{ text: '💳 To‘liq to‘lov', callback_data: 'ct:w:pay:full' }]);
  if (w.data.payment_types.indexOf('installment') !== -1) rows.push([{ text: '🗓 Bo‘lib to‘lash', callback_data: 'ct:w:pay:installment' }]);
  return ctx.reply('5/7 · <b>To‘lov turi</b>', Object.assign({ parse_mode: 'HTML' }, kb(rows)));
}

async function stepVersion(ctx, w, s) {
  var vs = await eligibleVersions(s, w.data.template_id);
  if (!vs.length) { clearWiz(ctx); return ctx.reply(s.cfg.isTest ? 'Bu shablonda versiya yo‘q.' : 'Bu shablonda FAOL versiya yo‘q. Avval versiyani yurist tekshiruvidan o‘tkazib, faollashtiring.'); }
  if (vs.length === 1) { w.data.version_id = vs[0].id; w.data.version_label = vs[0].version_label + ' (' + (s.VERSION_LABELS[vs[0].status] || vs[0].status) + ')'; return stepConfirm(ctx, w, s); }
  w.step = 'version';
  setWiz(ctx, w);
  return ctx.reply('6/7 · <b>Shartnoma versiyasi</b>', Object.assign({ parse_mode: 'HTML' }, kb(vs.map(function (v) {
    return [{ text: 'v' + v.version_label + ' · ' + (s.VERSION_LABELS[v.status] || v.status), callback_data: 'ct:w:ver:' + v.id }];
  }))));
}

async function stepConfirm(ctx, w, s) {
  w.step = 'confirm';
  setWiz(ctx, w);
  var pr = render.computePricing({ price: w.data.base_price, discount_percent: 0 }, { price: w.data.price, discount_percent: w.data.discount_percent, payment_type: w.data.payment_type });
  var text = '7/7 · <b>Tekshiring</b>\n\n' +
    '👤 Xaridor: ' + (w.data.user ? esc([w.data.user.first_name, w.data.user.last_name].filter(Boolean).join(' ')) + (w.data.user.username ? ' (@' + esc(w.data.user.username) + ')' : '') + ' · ID ' + esc(w.data.user.telegram_id) : 'Yangi mijoz (' + esc(w.data.channel) + ')') + '\n' +
    '🎓 Kurs: ' + esc(w.data.template_title) + '\n' +
    '💰 Narx: ' + render.formatMoney(pr.price) + '\n' +
    '🏷 Chegirma: ' + pr.discount_percent + '%\n' +
    '✅ Yakuniy: <b>' + render.formatMoney(pr.final_price) + '</b>\n' +
    '💳 To‘lov: ' + (pr.payment_type === 'installment' ? 'Bo‘lib to‘lash' + (w.data.installment_plan ? '\n🗓 ' + esc(w.data.installment_plan) : '') : 'To‘liq') + '\n' +
    '📑 Versiya: v' + esc(w.data.version_label) +
    (s.cfg.isTest ? '\n\n🧪 Test rejimi: shartnoma TEST sifatida yaratiladi.' : '');
  return ctx.reply(text, Object.assign({ parse_mode: 'HTML' }, kb([[{ text: '✅ Shartnomani yaratish', callback_data: 'ct:w:create' }]])));
}

async function finishCreate(ctx, w, s, admin) {
  var res = await s.createContract({
    version_id: w.data.version_id, telegram_id: w.data.user ? w.data.user.telegram_id : null, channel: w.data.channel,
    price: w.data.price, discount_percent: w.data.discount_percent, payment_type: w.data.payment_type, installment_plan: w.data.installment_plan
  }, admin);
  clearWiz(ctx);
  createdLinks.set(String(res.contract.id), { link: res.link, at: Date.now() });
  var rows = [];
  if (res.telegram_user) rows.push([{ text: '📨 Bot orqali mijozga yuborish', callback_data: 'ct:sendbot:' + res.contract.id }]);
  rows.push([{ text: '📄 Shartnomalar menyusi', callback_data: 'ct:menu' }]);
  await ctx.reply(
    '✅ <b>Shartnoma yaratildi</b>' + (res.contract.is_test ? ' 🧪 TEST' : '') + '\n№ <code>' + esc(res.contract.contract_number) + '</code> · v' + esc(res.contract.version_label) + '\n\n' +
    '🔗 Shaxsiy havola (faqat shu xabarda ko‘rinadi, ' + esc(render.formatDate(res.contract.token_expires_at)) + ' gacha amal qiladi):\n' + esc(res.link) +
    (res.warning ? '\n\n⚠️ ' + esc(res.warning) : '') +
    '\n\nQuyidagi xabarni mijozga o‘zingiz yuborishingiz (forward / nusxalash — Instagram uchun ham) yoki bot orqali yuborishingiz mumkin.',
    { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: rows } });
  return ctx.reply(res.message_text, { disable_web_page_preview: true });
}

// ---------------- Ro'yxatlar ----------------
async function showList(ctx, s, filter, title) {
  var r = await s.listContracts({ filter: filter, limit: 10 });
  if (!r.items.length) return ctx.reply(title + '\n\n📭 Hozircha yozuv yo‘q.', { reply_markup: { inline_keyboard: [[{ text: '← Menyu', callback_data: 'ct:menu' }]] } });
  var lines = r.items.map(function (x) {
    var name = [x.last_name, x.first_name].filter(Boolean).join(' ') || '— ma’lumot kiritilmagan —';
    return (x.is_test ? '🧪 ' : '') + '<code>' + esc(x.contract_number) + '</code>\n' + esc(name) + (x.phone ? ' · ' + esc(x.phone) : '') +
      '\n' + esc(x.status_label) + ' · ' + esc(x.payment_label) + ' · kirish: ' + esc(x.access_label) + (x.open_objections ? ' · 📝 e’tiroz' : '');
  });
  return ctx.reply(title + ' (oxirgi ' + r.items.length + ' / jami ' + r.total + ')\n\n' + lines.join('\n\n'),
    { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '← Menyu', callback_data: 'ct:menu' }]] } });
}

function register(bot) {
  // 1) Mijoz: /start c_<kod> — shartnomani Telegram kabinetga ulash (bot.start dan OLDIN)
  bot.use(async function (ctx, next) {
    var text = ctx.message && typeof ctx.message.text === 'string' ? ctx.message.text : '';
    var m = /^\/start\s+c_([A-Za-z0-9_-]{20,40})\s*$/.exec(text);
    if (!m || !ctx.chat || ctx.chat.type !== 'private') return next();
    var s = contracts.getService();
    if (!s) return next();
    try {
      var r = await s.linkTelegramByCode(m[1], ctx.from);
      var u = appUrl('my-contracts');
      await ctx.reply('✅ Shartnoma № ' + r.contract_number + ' Telegram kabinetingizga ulandi.\n\nUni Mini App → Profil → “Mening shartnomalarim” bo‘limida istalgan vaqtda ko‘rishingiz va PDF yuklab olishingiz mumkin.',
        u ? { reply_markup: { inline_keyboard: [[{ text: '📄 Mening shartnomalarim', web_app: { url: u } }]] } } : undefined);
    } catch (e) {
      await ctx.reply('❌ ' + (e.expose ? e.message : 'Shartnomani ulab bo‘lmadi. Keyinroq qayta urinib ko‘ring.'));
    }
  });

  // 1b) Mijoz botga to'lov chekini (rasm yoki fayl) yuboradi
  bot.on(['photo', 'document'], async function (ctx, next) {
    if (!ctx.chat || ctx.chat.type !== 'private' || !ctx.from) return next();
    var s = contracts.getService();
    if (!s) return next();
    var isAdmin = await s.isAdminTelegram(ctx.from.id).catch(function () { return null; });
    if (isAdmin) return next(); // admin uchun mavjud handlerlar (video file_id va h.k.)
    var c = await customerOpenContract(ctx.from.id).catch(function () { return null; });
    if (!c) return next();
    var m = ctx.message;
    var f = m.photo ? m.photo[m.photo.length - 1] : m.document;
    if (!f || !f.file_id) return next();
    if (f.file_size && f.file_size > 10 * 1024 * 1024) return ctx.reply('Fayl juda katta (10 MB dan oshmasin). Chekning skrinshotini yuboring.');
    pendingUploads.set(String(ctx.from.id), { file_id: f.file_id, file_name: (m.document && m.document.file_name) || ('chek-' + Date.now() + '.jpg'), contract_id: c.id, contract_number: c.contract_number, at: Date.now() });
    return ctx.reply('Bu fayl № ' + c.contract_number + ' shartnoma bo‘yicha to‘lov chekimi?', { reply_markup: { inline_keyboard: [
      [{ text: '✅ Ha, chek sifatida yuborish', callback_data: 'cu:rcu:yes' }],
      [{ text: 'Yo‘q', callback_data: 'cu:rcu:no' }]
    ] } });
  });

  bot.action(/^cu:rcu:(yes|no)$/, async function (ctx) {
    try { await ctx.answerCbQuery(); } catch (e) {}
    var key = String(ctx.from.id);
    var p = pendingUploads.get(key);
    pendingUploads.delete(key);
    if (ctx.match[1] === 'no') return ctx.reply('Yaxshi, fayl chek sifatida yuborilmadi.');
    var s = contracts.getService();
    if (!s || !p || Date.now() - p.at > WIZ_TTL_MS) return ctx.reply('Vaqt o‘tib ketdi. Chekni qaytadan yuboring.');
    try {
      var link = await ctx.telegram.getFileLink(p.file_id);
      var r = await fetch(String(link), { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('download ' + r.status);
      var buf = Buffer.from(await r.arrayBuffer());
      await s.saveFile({ contract_id: p.contract_id, kind: 'payment_receipt', source: 'bot', bytes: buf, file_name: p.file_name,
        uploader: { type: 'customer', id: Number(ctx.from.id), name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') } });
      return ctx.reply('✅ Chek qabul qilindi (shartnoma № ' + p.contract_number + '). Admin tekshirgach sizga xabar beramiz.');
    } catch (e) {
      return ctx.reply('❌ ' + (e.expose ? e.message : 'Chekni saqlab bo‘lmadi. Mini App → Profil → Mening shartnomalarim orqali yuklab ko‘ring.'));
    }
  });

  // 2) Admin menyusi
  async function menuCommand(ctx, next) {
    var st = contracts.getStatus();
    var isMainAdmin = Boolean(ctx.from && st.adminTelegramId && String(ctx.from.id) === st.adminTelegramId);
    // Modul o'chiq bo'lsa bosh admin jim qolmasin — sababini ko'rsin (boshqalar uchun buyruq odatdagidek o'tadi)
    if (!st.enabled && st.disabledReason && isMainAdmin) {
      return ctx.reply('ℹ️ Shartnoma moduli o‘chiq.\n' + st.disabledReason +
        '\n\nYoqish uchun Railway → Variables: CONTRACTS_ENABLED=true (va CONTRACTS_MODE=test), keyin qayta deploy.');
    }
    if (st.enabled && !st.ready && isMainAdmin) {
      return ctx.reply(st.error
        ? '⚠️ Shartnoma moduli ishga tushmadi:\n' + st.error.slice(0, 600) + '\n\nRailway deploy logini tekshiring.'
        : '⏳ Shartnoma moduli tayyorlanmoqda. Bir daqiqadan keyin /shartnoma ni qayta yozing.');
    }
    var a = await adminOf(ctx).catch(function () { return null; });
    if (!a) return next();
    clearWiz(ctx);
    return showMenu(ctx, false);
  }
  bot.command('shartnoma', menuCommand);
  bot.command('shartnomalar', menuCommand);
  bot.command('contracts', menuCommand);

  bot.action(/^ct:(.+)$/, async function (ctx) {
    var a = await adminOf(ctx).catch(function () { return null; });
    if (!a) { try { await ctx.answerCbQuery('Shartnoma moduli mavjud emas yoki siz admin emassiz.', { show_alert: true }); } catch (e) {} return; }
    var s = a.service, admin = a.admin;
    var cmd = ctx.match[1];
    try { await ctx.answerCbQuery(); } catch (e) {}
    try {
      if (cmd === 'menu') { clearWiz(ctx); return showMenu(ctx, true); }
      if (cmd === 'act:start') {
        if (!s.isSuper(admin)) return ctx.reply('Shablonni faqat bosh admin faollashtiradi.');
        if (!(await inactiveIntproVersion(s))) return ctx.reply('✅ Shablon allaqachon faol.', { reply_markup: menuKeyboard(false) });
        setWiz(ctx, { step: 'seller_name', data: {} });
        return ctx.reply('1/2 · <b>Sotuvchi (Ijrochi) nomi</b>\nShartnomada shunday yoziladi. Masalan:\n<i>YaTT Aliyev Vali Valiyevich</i>', Object.assign({ parse_mode: 'HTML' }, kb([])));
      }
      if (cmd === 'act:confirm') {
        var aw = wiz(ctx);
        if (!aw || aw.step !== 'act_confirm') return ctx.reply('Jarayon eskirgan. Qaytadan boshlang: /shartnoma');
        clearWiz(ctx);
        var act = await activateIntpro(s, admin, aw.data);
        if (act.already) return ctx.reply('✅ Shablon allaqachon faol.', { reply_markup: menuKeyboard(false) });
        return ctx.reply('✅ Shartnoma shabloni (v' + esc(act.version_label) + ') faollashtirildi. Endi o‘quvchilarga shartnoma yuborishingiz mumkin.',
          { reply_markup: menuKeyboard(false) });
      }
      if (cmd === 'new' || cmd === 'send') return stepClient(ctx, { data: { mode: cmd } });
      if (cmd === 'list') return showList(ctx, s, 'all', '📋 <b>Shartnomalar</b>');
      if (cmd === 'buyers') return showList(ctx, s, 'active', '👥 <b>Xaridorlar (tasdiqlangan shartnomalar)</b>');
      if (cmd === 'pending') {
        var pw = await s.pendingWork();
        if (!pw.receipts.length && !pw.refund_requests.length) return ctx.reply('✅ Tekshiruvni kutayotgan chek va qaytarish so‘rovi yo‘q.');
        for (var i = 0; i < pw.receipts.length && i < 10; i++) {
          var pf = pw.receipts[i];
          var fb = await s.getFileBytes(pf.id);
          var cr = (await poolGetter().query('SELECT c.*, v.terms AS version_terms FROM contracts c JOIN contract_versions v ON v.id = c.version_id WHERE c.id = $1', [pf.contract_id])).rows[0];
          await notifyReceipt(ctx.telegram, ctx.chat.id, Object.assign({}, pf, { file_name: fb.file_name, mime: fb.mime }), cr, fb.bytes);
        }
        if (pw.refund_requests.length) {
          await ctx.reply('↩️ <b>Pulni qaytarish so‘rovlari</b>\n\n' + pw.refund_requests.map(function (r) {
            return '<code>' + esc(r.contract_number) + '</code> · ' + esc([r.last_name, r.first_name].filter(Boolean).join(' ')) + ' · ' + esc(r.phone || '') + '\n' + esc(r.reason);
          }).join('\n\n') + '\n\nQaytarish va kirishni yopish: admin panel → Shartnomalar → shartnoma sahifasi.', { parse_mode: 'HTML' });
        }
        return;
      }
      if (cmd.indexOf('rc:ok:') === 0) {
        var res = await s.confirmReceipt(Number(cmd.slice(6)), {}, admin);
        var rows = [];
        if (res.payment_status === 'paid') rows.push([{ text: '🎓 Kursga kirish huquqini berish', callback_data: 'ct:grant:' + res.contract_id }]);
        return ctx.reply('✅ To‘lov tasdiqlandi: ' + render.formatMoney(res.amount) + '\nShartnoma № ' + res.contract_number + ' · holat: ' +
          (s.PAYMENT_LABELS[res.payment_status] || res.payment_status) + ' (' + render.formatMoney(res.paid_amount) + ' / ' + render.formatMoney(res.final_price) + ')' +
          (res.telegram_id ? '\nMijozga xabar yuborildi.' : '\nMijoz Telegram’ga ulanmagan — xabar yuborilmadi.'), rows.length ? { reply_markup: { inline_keyboard: rows } } : undefined);
      }
      if (cmd.indexOf('rc:no:') === 0) {
        setWiz(ctx, { step: 'reject_note', data: { file_id: Number(cmd.slice(6)) } });
        return ctx.reply('Chekni rad etish sababini yozing (mijozga yuboriladi):', kb([]));
      }
      if (cmd.indexOf('grant:') === 0) {
        if (!s.isSuper(admin)) return ctx.reply('Kursga kirishni faqat super admin beradi.');
        var g = await s.grantAccess(Number(cmd.slice(6)), admin, contracts.getDeps().grantCourseAccess);
        if (g.dry_run) return ctx.reply('🧪 ' + g.message);
        return ctx.reply('🎓 Kursga kirish berildi: ' + render.formatDate(g.access_from) + ' — ' + render.formatDate(g.access_until) + '.\nO‘quvchiga xabar yuborildi; darslar, savol-javob va shartnoma Mini App’da ochiq.');
      }
      if (cmd.indexOf('sendbot:') === 0) {
        var cid = cmd.slice(8);
        var saved = createdLinks.get(cid);
        if (!saved) return ctx.reply('Havola xotiradan o‘chgan (20 daqiqa o‘tdi). Admin paneldan “Havolani qayta yaratish” orqali yangi havola oling.');
        var full = await s.getContractAdmin(cid);
        if (!full.contract.telegram_id) return ctx.reply('Bu shartnoma Telegram foydalanuvchisiga bog‘lanmagan.');
        try {
          await ctx.telegram.sendMessage(full.contract.telegram_id,
            'Assalomu alaykum! INTPRO kursiga ro‘yxatdan o‘tishdan oldin elektron shartnomamiz bilan tanishib chiqishingizni so‘raymiz.\n\n' +
            'Quyidagi tugma orqali shartnomani o‘qib, shartlarga rozilik bildirishingiz mumkin.\n\n' +
            'Shartnomani tasdiqlaganingizdan so‘ng, admin to‘lov va ro‘yxatdan o‘tish jarayonini yakunlaydi.',
            { reply_markup: { inline_keyboard: [[{ text: '📄 SHARTNOMANI KO‘RISH', url: saved.link }]] } });
        } catch (e) {
          return ctx.reply('❌ Xabar yuborilmadi: mijoz botni ishga tushirmagan bo‘lishi mumkin. Yuqoridagi matnni o‘zingiz yuboring.');
        }
        await s.audit(null, { actor: { type: 'admin', id: Number(ctx.from.id), name: admin.first_name }, contract_id: Number(cid), action: 'link_sent_via_bot', details: {} });
        return ctx.reply('✅ Shartnoma havolasi mijozga bot orqali yuborildi.');
      }

      var w = wiz(ctx);
      if (cmd === 'w:cancel') { clearWiz(ctx); return ctx.reply('Bekor qilindi.', { reply_markup: menuKeyboard() }); }
      if (!w) return ctx.reply('Jarayon eskirgan. Qaytadan boshlang: /shartnoma');

      if (cmd.indexOf('w:client:') === 0) {
        var kind = cmd.slice(9);
        if (kind === 'tg') { w.step = 'client_tg'; setWiz(ctx, w); return ctx.reply('Mijozning Telegram ID raqami yoki @username ni yozing.\n(Mijoz avval botda /start bosgan yoki Mini App’ni ochgan bo‘lishi kerak.)', kb([])); }
        w.data.channel = kind === 'instagram' ? 'instagram' : 'other';
        w.data.user = null;
        return stepCourse(ctx, w, s);
      }
      if (cmd.indexOf('w:tpl:') === 0) {
        var tid = Number(cmd.slice(6));
        var vs = await eligibleVersions(s, tid);
        if (!vs.length) return ctx.reply(s.cfg.isTest ? 'Bu shablonda versiya yo‘q.' : 'Bu shablonda FAOL versiya yo‘q. Avval versiyani faollashtiring.');
        var v = await s.getVersion(vs[0].id);
        w.data.template_id = tid;
        w.data.template_title = v.version.template_title;
        w.data.base_price = Number(v.version.terms.price) || 0;
        w.data.payment_types = Array.isArray(v.version.terms.payment_types) && v.version.terms.payment_types.length ? v.version.terms.payment_types : ['full'];
        return stepPrice(ctx, w);
      }
      if (cmd === 'w:price:base') { w.data.price = w.data.base_price; return stepDiscount(ctx, w); }
      if (cmd === 'w:price:custom') { w.step = 'price_text'; setWiz(ctx, w); return ctx.reply('Narxni so‘mda yozing (masalan: 1200000):', kb([])); }
      if (cmd.indexOf('w:disc:') === 0) {
        var d = cmd.slice(7);
        if (d === 'custom') { w.step = 'disc_text'; setWiz(ctx, w); return ctx.reply('Chegirma foizini yozing (0–100):', kb([])); }
        w.data.discount_percent = Number(d) || 0;
        return stepPayment(ctx, w);
      }
      if (cmd.indexOf('w:pay:') === 0) {
        w.data.payment_type = cmd.slice(6) === 'installment' ? 'installment' : 'full';
        if (w.data.payment_type === 'installment') {
          w.step = 'plan_text'; setWiz(ctx, w);
          return ctx.reply('Bo‘lib to‘lash jadvalini yozing (masalan: “1-to‘lov 750 000 so‘m hozir, 2-to‘lov 750 000 so‘m 30 kundan keyin”) yoki o‘tkazib yuboring:',
            kb([[{ text: '⏭ O‘tkazib yuborish', callback_data: 'ct:w:plan:skip' }]]));
        }
        return stepVersion(ctx, w, s);
      }
      if (cmd === 'w:plan:skip') { w.data.installment_plan = ''; return stepVersion(ctx, w, s); }
      if (cmd.indexOf('w:ver:') === 0) {
        var vid = Number(cmd.slice(6));
        var vv = await s.getVersion(vid);
        w.data.version_id = vid;
        w.data.version_label = vv.version.version_label + ' (' + (s.VERSION_LABELS[vv.version.status] || vv.version.status) + ')';
        return stepConfirm(ctx, w, s);
      }
      if (cmd === 'w:create') return finishCreate(ctx, w, s, admin);
    } catch (e) {
      console.error('CONTRACTS BOT ERROR:', e.message);
      return ctx.reply('❌ ' + (e.expose ? e.message : 'Xatolik yuz berdi. Qayta urinib ko‘ring.'));
    }
  });

  // 3) Wizard matn kiritish (bot.on('text') fallback'dan OLDIN)
  bot.on('text', async function (ctx, next) {
    if (!ctx.from || !ctx.chat || ctx.chat.type !== 'private') return next();
    var w = wizards.get(String(ctx.from.id));
    if (!w || ['client_tg', 'price_text', 'disc_text', 'plan_text', 'reject_note', 'seller_name', 'seller_details'].indexOf(w.step) === -1) return next();
    if (String(ctx.message.text).startsWith('/')) return next();
    var a = await adminOf(ctx).catch(function () { return null; });
    if (!a) return next();
    var s = a.service;
    var t = String(ctx.message.text).trim();
    try {
      if (w.step === 'seller_name') {
        if (t.length < 3 || t.length > 200) return ctx.reply('Nom 3–200 belgi bo‘lsin. Masalan: YaTT Aliyev Vali Valiyevich');
        w.data.name = t;
        w.step = 'seller_details';
        setWiz(ctx, w);
        return ctx.reply('2/2 · <b>Sotuvchi rekvizitlari</b>\nSTIR (bo‘lsa), manzil, telefon. Masalan:\n<i>STIR 123456789, Toshkent sh., tel. +998 90 123 45 67</i>', Object.assign({ parse_mode: 'HTML' }, kb([])));
      }
      if (w.step === 'seller_details') {
        if (t.length < 5 || t.length > 1000) return ctx.reply('Rekvizitlar 5–1000 belgi bo‘lsin.');
        w.data.details = t;
        w.step = 'act_confirm';
        setWiz(ctx, w);
        var iv = await inactiveIntproVersion(s);
        var tm = iv ? ((await s.getVersion(iv.id)).version.terms || {}) : {};
        return ctx.reply('<b>Tekshiring</b>\n\n🏢 Ijrochi: ' + esc(w.data.name) + '\n📇 Rekvizitlar: ' + esc(w.data.details) +
          '\n\n💰 Narx: ' + render.formatMoney(Number(tm.price) || 0) + ' · qaytarish ' + esc(tm.refund_window_days || '—') + ' kun ichida' +
          '\n\nFaollashtirilgach shablon matni o‘zgarmaydi (o‘zgartirish uchun admin panelda yangi versiya yaratiladi).',
          Object.assign({ parse_mode: 'HTML' }, kb([[{ text: '✅ Faollashtirish', callback_data: 'ct:act:confirm' }]])));
      }
      if (w.step === 'client_tg') {
        var user = null;
        if (/^\d{4,15}$/.test(t)) user = await s.findUserByTelegram(null, t);
        else {
          var un = t.replace(/^@/, '').toLowerCase();
          if (/^[a-z0-9_]{3,40}$/.test(un)) user = await findByUsername(un);
        }
        if (!user) return ctx.reply('Topilmadi. Mijoz avval botda /start bosishi yoki Mini App’ni ochishi kerak. Boshqa ID yozing yoki “Yangi mijoz” sifatida davom eting.',
          kb([[{ text: '🔗 Yangi mijoz sifatida davom etish', callback_data: 'ct:w:client:other' }]]));
        w.data.user = { telegram_id: String(user.telegram_id), first_name: user.first_name, last_name: user.last_name, username: user.username };
        w.data.channel = 'telegram';
        return stepCourse(ctx, w, s);
      }
      if (w.step === 'price_text') {
        var n = Number(t.replace(/[\s,.]/g, ''));
        if (!isFinite(n) || n <= 0 || n > 1e11) return ctx.reply('Narx noto‘g‘ri. Faqat raqam yozing, masalan: 1200000');
        w.data.price = n;
        return stepDiscount(ctx, w);
      }
      if (w.step === 'disc_text') {
        var p = Number(t.replace('%', '').replace(',', '.'));
        if (!isFinite(p) || p < 0 || p > 100) return ctx.reply('Chegirma 0 dan 100 gacha bo‘lsin.');
        w.data.discount_percent = p;
        return stepPayment(ctx, w);
      }
      if (w.step === 'reject_note') {
        clearWiz(ctx);
        await s.rejectReceipt(w.data.file_id, t, a.admin);
        return ctx.reply('❌ Chek rad etildi. Mijozga sabab yuborildi.');
      }
      if (w.step === 'plan_text') {
        w.data.installment_plan = t.slice(0, 1000);
        return stepVersion(ctx, w, s);
      }
    } catch (e) {
      return ctx.reply('❌ ' + (e.expose ? e.message : 'Xatolik yuz berdi.'));
    }
    return next();
  });
}

// @username bo'yicha qidiruv (bot.js dagi pool orqali)
var poolGetter = null;
async function findByUsername(un) {
  if (!poolGetter) return null;
  var pool = poolGetter();
  if (!pool) return null;
  var r = await pool.query('SELECT id, telegram_id, first_name, last_name, username FROM users WHERE lower(username) = $1 LIMIT 1', [un]);
  return r.rows[0] || null;
}

module.exports = {
  register: function (bot, getPool) { poolGetter = getPool || null; return register(bot); },
  notifyReceipt: notifyReceipt,
  // testlar uchun
  activateIntpro: activateIntpro,
  inactiveIntproVersion: inactiveIntproVersion
};
