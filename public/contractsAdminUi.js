/* ======================================================
   INTPRO — SHARTNOMALAR (admin bo'limi)
   ======================================================
   Alohida modul (public/contractsAdminUi.js), equipmentAdminUi namunasida.
   app.js bilan bog'lanish:
     adminNavigate('contracts')       → contractsAdminUi.load()
     renderAdminPanel()               → contractsAdminUi.render(adminNavPath)
   Ichki ko'rinishlar adminNavPath orqali: ['contracts', 'ct_list', 'ct_detail'] —
   shuning uchun Telegram "Orqaga" tugmasi va adminGoBack() haqiqiy tarix bo'yicha ishlaydi.
   Backend: /api/admin/contracts/* (services/contracts/index.js)
   ====================================================== */
(function () {
  'use strict';

  var A = '/api/admin/contracts';
  function call(p, b) { return window.api(A + p, b || {}); }
  function esc(v) { return window.escapeHtml ? window.escapeHtml(v) : String(v == null ? '' : v); }
  function toast(m) { if (window.showToast) window.showToast(m); }
  function buzz(s) { if (window.haptic) window.haptic(s || 'light'); }
  function money(n) { return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' so‘m'; }
  function dt(v) {
    if (!v) return '—';
    var d = new Date(v); if (isNaN(d.getTime())) return '—';
    try { return d.toLocaleString('uz-UZ', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }); }
    catch (e) { return d.toISOString().slice(0, 16).replace('T', ' '); }
  }
  function dOnly(iso) { if (!iso) return '—'; var p = String(iso).slice(0, 10).split('-'); return p.length === 3 ? p[2] + '.' + p[1] + '.' + p[0] : '—'; }

  var S = {
    cfg: null, stats: null, loading: false, error: null,
    list: { filter: 'all', search: '', page: 1, items: [], total: 0, pages: 0, loading: false },
    detail: null, detailId: null,
    templates: [], template: null, version: null, draft: null, dirty: false,
    objections: [], objFilter: 'open',
    audit: [], chain: null,
    created: null, newForm: null,
    busy: {}
  };
  var searchTimer = null;

  function go(path) {
    // app.js dagi `let adminNavPath` — umumiy global leksik muhitda
    try { adminNavPath = path; } catch (e) {}
    window.renderAdminPanel();
    window.scrollTo(0, 0);
  }
  function rerender() { window.renderAdminPanel(); }
  function path() { try { return adminNavPath; } catch (e) { return ['contracts']; } }

  function guard(key, fn) {
    if (S.busy[key]) return Promise.resolve();
    S.busy[key] = true; rerender();
    return Promise.resolve().then(fn).catch(function (e) {
      window.showAlert ? window.showAlert(e.message || 'Nimadir noto‘g‘ri ketdi. Qayta urinib ko‘ring.') : alert(e.message);
    }).then(function () { S.busy[key] = false; rerender(); });
  }
  function busyAttr(key) { return S.busy[key] ? ' disabled aria-busy="true"' : ''; }

  function openUrl(url) {
    var abs = /^https?:/.test(url) ? url : location.origin + url;
    var t = window.Telegram && window.Telegram.WebApp;
    if (t && t.openLink && t.initData) { try { t.openLink(abs); return; } catch (e) {} }
    window.open(abs, '_blank', 'noopener');
  }
  function copy(text) {
    var done = function () { toast('Nusxalandi ✓'); buzz('light'); };
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text).then(done, fallback);
    fallback();
    function fallback() {
      var ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { window.showAlert('Nusxalab bo‘lmadi, matnni qo‘lda belgilang.'); }
      document.body.removeChild(ta);
    }
  }

  // ======================================================
  // YUKLASH
  // ======================================================
  async function load() {
    S.loading = true; S.error = null;
    try {
      var conf = await call('/config');
      S.cfg = conf;
      if (conf.ready === false) { S.error = 'Shartnoma moduli ishga tushmadi: ' + conf.error; return; }
      var r = await Promise.all([call('/stats'), call('/pending').catch(function () { return null; })]);
      S.stats = r[0].stats; S.pending = r[1];
    } catch (e) {
      S.error = /404|topilmadi|Cannot POST/i.test(e.message) ? 'Shartnoma moduli serverda yoqilmagan (CONTRACTS_ENABLED=false).' : e.message;
    } finally { S.loading = false; }
  }

  async function loadList(reset) {
    if (reset) { S.list.page = 1; S.list.items = []; }
    S.list.loading = true; rerender();
    try {
      var r = await call('/list', { filter: S.list.filter, search: S.list.search, page: S.list.page, limit: 30 });
      S.list.items = reset || S.list.page === 1 ? r.items : S.list.items.concat(r.items);
      S.list.total = r.total; S.list.pages = r.pages;
    } catch (e) { S.list.error = e.message; }
    S.list.loading = false; rerender();
  }

  async function openDetail(id, from) {
    S.detailId = id; S.detail = null;
    go((from || ['contracts', 'ct_list']).concat(['ct_detail']));
    try { S.detail = await call('/' + id); } catch (e) { S.detail = { error: e.message }; }
    rerender();
  }
  async function refreshDetail() { if (S.detailId) { S.detail = await call('/' + S.detailId); S.stats = (await call('/stats')).stats; } }

  // ======================================================
  // UMUMIY BO'LAKLAR
  // ======================================================
  function modeBanner() {
    if (!S.cfg) return '';
    if (S.cfg.mode === 'test' && S.cfg.test_allow_grant) {
      return '<div class="cta-banner test">🧪 <b>TEST REJIMI (staging).</b> Shartnomalar TEST belgisi bilan yaratiladi, lekin sinov uchun “Kursga kirish berish” haqiqatan kirish ochadi. Production’da bu sozlama (CONTRACT_TEST_ALLOW_GRANT) yoqilmaydi.</div>';
    }
    return S.cfg.mode === 'test'
      ? '<div class="cta-banner test">🧪 <b>TEST REJIMI.</b> Barcha shartnomalar TEST belgisi bilan yaratiladi, PDF’da “TEST” suv belgisi bor, kursga kirish <b>berilmaydi</b>. Sotuvni yoqish uchun alohida ruxsat kerak.</div>'
      : '<div class="cta-banner live">🟢 Jonli rejim. Kursga kirish faqat “Kursga kirish huquqini berish” tugmasi orqali beriladi.</div>';
  }
  function badge(kind, text) { return '<span class="cta-badge ' + kind + '">' + esc(text) + '</span>'; }
  var STATUS_KIND = { created: 'muted', viewed: 'muted', objected: 'warn', accepted: 'ok', rejected: 'err', cancelled: 'err', expired: 'muted' };
  var PAY_KIND = { unpaid: 'warn', partial: 'warn', paid: 'ok', refunded: 'err' };
  var VER_KIND = { draft: 'muted', legal_review: 'warn', approved: 'info', active: 'ok', retired: 'muted' };
  var VER_LABEL = { draft: 'Qoralama (Draft)', legal_review: 'Yurist tekshiruvida', approved: 'Tasdiqlangan', active: 'Faol', retired: 'Eskirgan' };
  function empty(t) { return '<div class="cta-empty">📄 ' + esc(t || 'Hozircha bu bo‘limda ma’lumot mavjud emas.') + '</div>'; }
  function loadingBox(t) { return '<div class="cta-empty"><span class="cta-spin"></span> ' + esc(t || 'Yuklanmoqda…') + '</div>'; }

  // ======================================================
  // BOSH SAHIFA
  // ======================================================
  function renderHome() {
    if (S.loading && !S.stats) return loadingBox();
    if (S.error) return '<div class="cta-wrap"><div class="cta-banner err">' + esc(S.error) + '</div><button class="cta-btn" onclick="contractsAdminUi.reload()">Qayta urinish</button></div>';
    var s = S.stats || {};
    var tiles = [
      ['active', 'Faol', s.active], ['pending', 'Kutilayotgan', s.pending], ['rejected', 'Rad etilgan', s.rejected],
      ['cancelled', 'Bekor qilingan', s.cancelled], ['paid', 'To‘lov qilganlar', s.paid], ['debtors', 'Qarzdorlar', s.debtors]
    ];
    return '<div class="cta-wrap">' + modeBanner() +
      '<div class="cta-head"><div><div class="cta-title">📄 Shartnomalar</div><div class="cta-sub">Elektron shartnoma, xaridorlar bazasi va versiyalar</div></div></div>' +
      '<div class="cta-tiles">' + tiles.map(function (t) {
        return '<button type="button" class="cta-tile" onclick="contractsAdminUi.openList(\'' + t[0] + '\')"><span class="n">' + (t[2] || 0) + '</span><span class="k">' + esc(t[1]) + '</span></button>';
      }).join('') + '</div>' +
      '<div class="cta-actions">' +
      '<button type="button" class="cta-btn primary" onclick="contractsAdminUi.openNew()">➕ Yangi shartnoma yaratish va yuborish</button>' +
      (function () {
        var n = S.pending ? S.pending.receipts.length + S.pending.refund_requests.length : 0;
        return '<button type="button" class="cta-row' + (n ? ' attention' : '') + '" onclick="contractsAdminUi.openPending()"><span>🧾 Tekshiruvdagi cheklar va qaytarish so‘rovlari</span><b>' + n + '</b></button>';
      })() +
      '<button type="button" class="cta-row" onclick="contractsAdminUi.openList(\'all\')"><span>👥 Xaridorlar va shartnomalar bazasi</span><b>' + (s.total || 0) + '</b></button>' +
      '<button type="button" class="cta-row" onclick="contractsAdminUi.openTemplates()"><span>✏️ Shablonlar va versiyalar</span><b>›</b></button>' +
      '<button type="button" class="cta-row' + (s.open_objections ? ' attention' : '') + '" onclick="contractsAdminUi.openObjections()"><span>📝 E’tiroz va takliflar</span><b>' + (s.open_objections || 0) + '</b></button>' +
      '<button type="button" class="cta-row" onclick="contractsAdminUi.openAudit()"><span>🛡 Audit jurnali</span><b>›</b></button>' +
      '</div>' +
      (S.cfg ? '<div class="cta-note">OTP: <b>' + esc(S.cfg.otp_provider) + '</b> · Havola muddati: ' + esc(S.cfg.link_ttl_days) + ' kun · Manzil: ' + esc(S.cfg.public_base_url || '(APP_URL)') + (S.cfg.is_super ? '' : ' · Siz oddiy adminsiz: faollashtirish, yurist belgisi va kursga kirish berish super admin uchun.') + '</div>' : '') +
      '</div>';
  }

  // ======================================================
  // RO'YXAT (XARIDORLAR BAZASI)
  // ======================================================
  var FILTERS = [['all', 'Hammasi'], ['active', 'Faol'], ['pending', 'Kutilayotgan'], ['rejected', 'Rad etilgan'], ['cancelled', 'Bekor qilingan'], ['paid', 'To‘lov qilganlar'], ['debtors', 'Qarzdorlar']];

  function renderList() {
    var L = S.list;
    var rows = L.items.map(function (x) {
      var name = [x.last_name, x.first_name].filter(Boolean).join(' ') || '— kiritilmagan —';
      return '<tr tabindex="0" onclick="contractsAdminUi.openDetail(' + x.id + ')" onkeydown="if(event.key===\'Enter\')contractsAdminUi.openDetail(' + x.id + ')">' +
        '<td data-l="ID">' + x.id + '</td>' +
        '<td data-l="Shartnoma">' + (x.is_test ? '🧪 ' : '') + '<b>' + esc(x.contract_number) + '</b>' + (x.open_objections ? ' ' + badge('warn', 'e’tiroz') : '') + '</td>' +
        '<td data-l="Ism-familiya">' + esc(name) + '</td>' +
        '<td data-l="Tug‘ilgan sana">' + esc(dOnly(x.birth_date)) + '</td>' +
        '<td data-l="Telefon">' + esc(x.phone || '—') + '</td>' +
        '<td data-l="Kurs">' + esc(x.course_title || '—') + '</td>' +
        '<td data-l="Versiya">v' + esc(x.version_label) + '</td>' +
        '<td data-l="Tasdiqlangan">' + esc(x.accepted_at ? dt(x.accepted_at) : '—') + '</td>' +
        '<td data-l="Holat">' + badge(STATUS_KIND[x.status] || 'muted', x.status_label) + '</td>' +
        '<td data-l="To‘lov">' + badge(PAY_KIND[x.payment_status] || 'muted', x.payment_label) + '</td>' +
        '<td data-l="Kirish">' + badge(x.access_status === 'granted' ? 'ok' : 'muted', x.access_label) + '</td>' +
        '</tr>';
    }).join('');
    return '<div class="cta-wrap">' + modeBanner() +
      '<div class="cta-head"><div><div class="cta-title">Xaridorlar bazasi</div><div class="cta-sub">' + L.total + ' ta yozuv</div></div>' +
      '<button type="button" class="cta-btn"' + busyAttr('export') + ' onclick="contractsAdminUi.exportXlsx()">' + (S.busy.export ? 'Tayyorlanmoqda…' : '⬇️ Excel (XLSX)') + '</button></div>' +
      '<div class="cta-chips" role="tablist">' + FILTERS.map(function (f) {
        return '<button type="button" role="tab" aria-selected="' + (L.filter === f[0]) + '" class="cta-chip' + (L.filter === f[0] ? ' on' : '') + '" onclick="contractsAdminUi.setFilter(\'' + f[0] + '\')">' + esc(f[1]) + '</button>';
      }).join('') + '</div>' +
      '<input class="cta-input" type="search" placeholder="Qidiruv: ism-familiya, telefon yoki shartnoma raqami" value="' + esc(L.search) + '" oninput="contractsAdminUi.onSearch(this.value)" autocomplete="off" aria-label="Qidiruv">' +
      (L.items.length ? '<div class="cta-table-wrap"><table class="cta-table"><thead><tr><th>ID</th><th>Shartnoma</th><th>Ism-familiya</th><th>Tug‘ilgan sana</th><th>Telefon</th><th>Kurs</th><th>Versiya</th><th>Tasdiqlangan</th><th>Holat</th><th>To‘lov</th><th>Kirish</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
        : (L.loading ? loadingBox() : empty('Bu filtr bo‘yicha shartnoma topilmadi.'))) +
      (L.page < L.pages ? '<button type="button" class="cta-btn wide" ' + (L.loading ? 'disabled' : '') + ' onclick="contractsAdminUi.more()">' + (L.loading ? 'Yuklanmoqda…' : 'Yana ko‘rsatish') + '</button>' : '') +
      '</div>';
  }

  // ======================================================
  // SHARTNOMA TAFSILOTI
  // ======================================================
  function renderDetail() {
    var D = S.detail;
    if (!D) return loadingBox('Shartnoma yuklanmoqda…');
    if (D.error) return '<div class="cta-wrap"><div class="cta-banner err">' + esc(D.error) + '</div></div>';
    var c = D.contract, p = D.participant, pr = c.pricing || {};
    var linkState = { active: 'faol', revoked: 'bekor qilingan', expired: 'muddati o‘tgan' }[c.link_state] || c.link_state;
    var checks = D.access_checks.map(function (k) { return '<li class="' + (k.ok ? 'ok' : 'no') + '">' + (k.ok ? '✅' : '⛔') + ' ' + esc(k.label) + '</li>'; }).join('');
    var pays = D.payments.length ? D.payments.map(function (x) {
      return '<li><b>' + (x.kind === 'refund' ? '−' : '') + money(Math.abs(x.amount)) + '</b> · ' + esc({ payment: 'to‘lov', refund: 'qaytarish', adjustment: 'tuzatish' }[x.kind]) +
        (x.method ? ' · ' + esc(x.method) : '') + ' · ' + esc(dt(x.paid_at)) + (x.note ? '<br><span class="cta-muted">' + esc(x.note) + '</span>' : '') + '</li>';
    }).join('') : '<li class="cta-muted">To‘lov qayd etilmagan</li>';
    var objs = D.objections.length ? D.objections.map(function (o) {
      return '<div class="cta-obj"><div>' + badge(o.status === 'open' ? 'warn' : 'muted', { open: 'Ochiq', answered: 'Javob berilgan', resolved: 'Hal qilingan' }[o.status]) + ' <span class="cta-muted">' + esc(dt(o.created_at)) + '</span></div><p>' + esc(o.text) + '</p>' +
        (o.admin_reply ? '<p class="cta-reply">↳ ' + esc(o.admin_reply) + '</p>' : '') + '</div>';
    }).join('') : '';
    var log = D.audit.map(function (a) { return '<li><span class="cta-muted">' + esc(dt(a.created_at)) + '</span> · ' + esc(a.action) + (a.actor_name ? ' · ' + esc(a.actor_name) : '') + '</li>'; }).join('');
    var accepted = c.status === 'accepted';
    var isSuper = S.cfg && S.cfg.is_super;
    return '<div class="cta-wrap">' + modeBanner() +
      '<div class="cta-head"><div><div class="cta-title">' + (c.is_test ? '🧪 ' : '') + esc(c.contract_number) + '</div><div class="cta-sub">' + esc(c.course_title || '') + ' · v' + esc(c.version_label) + '</div></div>' +
      '<div>' + badge(STATUS_KIND[c.status] || 'muted', c.status_label) + '</div></div>' +
      (c.cancel_reason ? '<div class="cta-banner err">Bekor qilingan: ' + esc(c.cancel_reason) + '</div>' : '') +
      '<div class="cta-grid">' +
      '<section class="cta-card"><h3>Xaridor</h3>' + (p ? '<dl class="cta-kv">' +
        '<dt>Ism-familiya</dt><dd>' + esc(p.last_name + ' ' + p.first_name) + '</dd>' +
        '<dt>Tug‘ilgan sana</dt><dd>' + esc(dOnly(p.birth_date)) + '</dd>' +
        '<dt>Telefon</dt><dd>' + esc(p.phone) + ' ' + (p.phone_verified_at ? badge('ok', 'tasdiqlangan') : badge('warn', 'tasdiqlanmagan')) + '</dd>' +
        (p.email ? '<dt>E-pochta</dt><dd>' + esc(p.email) + '</dd>' : '') +
        '<dt>Telegram</dt><dd>' + (c.user_id ? esc((c.username ? '@' + c.username + ' · ' : '') + 'ID ' + c.telegram_id) : '<span class="cta-muted">bog‘lanmagan</span>') + '</dd>' +
        '</dl>' : '<p class="cta-muted">Xaridor hali ma’lumot kiritmagan.</p>') +
        (!c.user_id ? '<button type="button" class="cta-btn sm" onclick="contractsAdminUi.linkUser()">Telegram akkauntga bog‘lash</button>' : '') +
      '</section>' +
      '<section class="cta-card"><h3>Shartlar</h3><dl class="cta-kv">' +
        '<dt>Narx</dt><dd>' + money(pr.price) + '</dd>' +
        '<dt>Chegirma</dt><dd>' + (pr.discount_total ? pr.discount_percent + '% · ' + money(pr.discount_total) : 'yo‘q') + '</dd>' +
        '<dt>Yakuniy</dt><dd><b>' + money(pr.final_price) + '</b></dd>' +
        '<dt>To‘lov turi</dt><dd>' + (pr.payment_type === 'installment' ? 'Bo‘lib to‘lash' : 'To‘liq') + '</dd>' +
        (c.individual_terms && c.individual_terms.installment_plan ? '<dt>Jadval</dt><dd>' + esc(c.individual_terms.installment_plan) + '</dd>' : '') +
        '<dt>Kanal</dt><dd>' + esc(c.channel) + '</dd>' +
        '<dt>Havola</dt><dd>' + esc(linkState) + (c.status !== 'accepted' ? ' · ' + esc(dOnly(c.token_expires_at)) + ' gacha' : '') + '</dd>' +
        '<dt>Yaratgan</dt><dd>' + esc(c.created_by_name || '—') + ' · ' + esc(dt(c.created_at)) + '</dd>' +
      '</dl>' +
      (c.status !== 'cancelled' ? '<div class="cta-btns"><button type="button" class="cta-btn sm"' + busyAttr('relink') + ' onclick="contractsAdminUi.regenerate()">🔗 Havolani qayta yaratish</button>' +
        (c.link_state === 'active' ? '<button type="button" class="cta-btn sm ghost" onclick="contractsAdminUi.revoke()">Havolani bekor qilish</button>' : '') + '</div>' : '') +
      '</section>' +
      '<section class="cta-card"><h3>Elektron tasdiqlash</h3>' + (accepted && D.acceptance ? '<dl class="cta-kv">' +
        '<dt>Tasdiqlangan</dt><dd>' + esc(dt(c.accepted_at)) + '</dd>' +
        '<dt>OTP</dt><dd>' + (D.acceptance.otp_verified ? 'tasdiqlangan' : 'yo‘q') + '</dd>' +
        '<dt>IP</dt><dd>' + esc(D.acceptance.ip || '—') + '</dd>' +
        '<dt>Matn hashi</dt><dd class="cta-hash">' + esc(c.snapshot_hash) + '</dd>' +
        '<dt>PDF SHA-256</dt><dd class="cta-hash">' + esc(c.pdf_sha256) + '</dd></dl>' +
        '<div class="cta-btns"><button type="button" class="cta-btn sm"' + busyAttr('pdf') + ' onclick="contractsAdminUi.pdf(\'inline\')">PDF ko‘rish</button><button type="button" class="cta-btn sm ghost"' + busyAttr('pdf') + ' onclick="contractsAdminUi.pdf(\'attachment\')">PDF yuklab olish</button></div>'
        : '<p class="cta-muted">Hali tasdiqlanmagan. Rozilik berilmaguncha shartnoma tuzilgan hisoblanmaydi va kursga kirish berilmaydi.</p>') +
      '</section>' +
      '<section class="cta-card"><h3>To‘lov · ' + badge(PAY_KIND[c.payment_status] || 'muted', c.payment_label) + '</h3><p class="cta-muted">To‘langan: ' + money(c.paid_amount) + ' / ' + money(pr.final_price) + '</p><ul class="cta-list">' + pays + '</ul>' +
        '<div class="cta-btns"><button type="button" class="cta-btn sm" onclick="contractsAdminUi.addPayment()">➕ To‘lovni qayd etish</button>' +
        (pr.payment_type === 'installment' ? '<label class="cta-check"><input type="checkbox"' + (c.installment_agreed ? ' checked' : '') + ' onchange="contractsAdminUi.setInstallment(this.checked)"> Bo‘lib to‘lash shartlari kelishildi</label>' : '') + '</div>' +
      '</section>' +
      renderReceipts(D) +
      '<section class="cta-card wide"><h3>Kursga kirish · ' + badge(c.access_status === 'granted' ? 'ok' : 'muted', c.access_label) + '</h3>' +
        (c.access_granted_at ? '<p class="cta-muted">Berilgan: ' + esc(dt(c.access_granted_at)) + (c.access_until ? ' · amal qiladi: ' + esc(dOnly(c.access_until)) + ' gacha' : '') + (c.access_granted_by_name ? ' · ' + esc(c.access_granted_by_name) : '') + (c.access_revoked_at ? ' · bekor qilingan: ' + esc(dt(c.access_revoked_at)) : '') + '</p>' : '') +
        (c.access_status === 'granted' ? '<p>✅ O‘quvchi darslarni ko‘ra oladi va savol bera oladi.</p>' :
          '<ul class="cta-checks">' + checks + '</ul>' +
          '<button type="button" class="cta-btn primary"' + (S.busy.grant || !isSuper ? ' disabled' : '') + ' onclick="contractsAdminUi.grant()">' + (S.busy.grant ? 'Tekshirilmoqda…' : 'KURSGA KIRISH HUQUQINI BERISH') + '</button>' +
          (!isSuper ? '<p class="cta-muted">Faqat super admin kirish bera oladi.</p>' : '')) +
        (S.cfg && S.cfg.mode === 'test' && !S.cfg.test_allow_grant ? '<p class="cta-muted">Test rejimida bu tugma faqat tekshiruvlarni bajaradi — kirish berilmaydi (staging uchun CONTRACT_TEST_ALLOW_GRANT=true).</p>' : '') +
      '</section>' +
      renderRefund(D) +
      (objs ? '<section class="cta-card wide"><h3>E’tirozlar</h3>' + objs + '</section>' : '') +
      '<section class="cta-card wide"><h3>Tarix (audit)</h3><ul class="cta-list small">' + log + '</ul></section>' +
      '</div>' +
      (c.status !== 'cancelled' ? '<button type="button" class="cta-btn danger wide" onclick="contractsAdminUi.cancel()">Shartnomani bekor qilish</button>' : '') +
      '</div>';
  }

  // ======================================================
  // TO'LOV CHEKLARI VA PULNI QAYTARISH
  // ======================================================
  var FILE_STATUS = { pending: ['warn', 'Tekshirilmoqda'], confirmed: ['ok', 'Tasdiqlangan'], rejected: ['err', 'Rad etilgan'], attached: ['info', 'Qaytarish cheki'] };

  function fileRow(f, withActions) {
    var st = FILE_STATUS[f.status] || ['muted', f.status];
    return '<li><div class="cta-file"><div><b>' + (f.kind === 'refund_receipt' ? '↩️ Qaytarish cheki' : '🧾 To‘lov cheki') + ' #' + f.id + '</b> ' + badge(st[0], st[1]) +
      '<br><span class="cta-muted">' + esc(dt(f.created_at)) + ' · ' + esc(f.uploaded_by_type === 'admin' ? 'admin' : 'mijoz') + ' (' + esc(f.source) + ')' +
      (f.declared_amount ? ' · mijoz ko‘rsatgan: ' + money(f.declared_amount) : '') + (f.payment_amount ? ' · qayd etilgan: ' + money(Math.abs(f.payment_amount)) : '') +
      (f.reviewed_by_name ? ' · ' + esc(f.reviewed_by_name) + ' ' + esc(dt(f.reviewed_at)) : '') + (f.review_note ? '<br>' + esc(f.review_note) : '') + '</span></div>' +
      '<div class="cta-btns"><button type="button" class="cta-btn sm ghost" onclick="contractsAdminUi.viewFile(' + f.id + ')">Ko‘rish</button>' +
      (withActions && f.status === 'pending' ? '<button type="button" class="cta-btn sm primary" onclick="contractsAdminUi.confirmFile(' + f.id + ')">✅ Tasdiqlash</button><button type="button" class="cta-btn sm ghost" onclick="contractsAdminUi.rejectFile(' + f.id + ')">Rad etish</button>' : '') +
      '</div></div></li>';
  }

  function renderReceipts(D) {
    var c = D.contract;
    var files = (D.files || []);
    return '<section class="cta-card wide"><h3>To‘lov cheklari</h3>' +
      (files.length ? '<ul class="cta-list">' + files.map(function (f) { return fileRow(f, true); }).join('') + '</ul>' : '<p class="cta-muted">Chek yuborilmagan. Mijoz chekni shartnoma sahifasi, Mini App yoki bot orqali yuboradi; Instagram’dan kelgan chekni o‘zingiz yuklashingiz mumkin.</p>') +
      (c.status === 'accepted' ? '<div class="cta-btns"><label class="cta-btn sm" for="cta-up-pay">⬆️ To‘lov chekini yuklash</label><input id="cta-up-pay" type="file" accept="image/*,application/pdf" hidden onchange="contractsAdminUi.uploadFile(this, \'payment_receipt\')"></div>' : '') +
      '<p class="cta-muted">Karta raqamlari: Admin → Sozlamalar → “To‘lov va qo‘llab-quvvatlash kartalari” (faol kartalar mijozga ko‘rsatiladi).</p>' +
      '</section>';
  }

  function renderRefund(D) {
    var c = D.contract, w = D.refund_window || {};
    var isSuper = S.cfg && S.cfg.is_super;
    var reqs = (D.refund_requests || []).map(function (r) {
      return '<li>' + badge(r.status === 'open' ? 'warn' : (r.status === 'approved' ? 'ok' : 'muted'), { open: 'Ochiq', approved: 'Qaytarildi', rejected: 'Rad etildi' }[r.status]) +
        ' <span class="cta-muted">' + esc(dt(r.created_at)) + ' · ' + esc(r.requested_via) + '</span><br>' + esc(r.reason) +
        (r.resolution_note ? '<br><span class="cta-muted">↳ ' + esc(r.resolution_note) + ' (' + esc(r.resolved_by_name || '') + ')</span>' : '') +
        (r.status === 'open' ? '<div class="cta-btns"><button type="button" class="cta-btn sm ghost" onclick="contractsAdminUi.rejectRefund(' + r.id + ')">Rad etish (javob bilan)</button></div>' : '') + '</li>';
    }).join('');
    var refundFiles = (D.files || []).filter(function (f) { return f.kind === 'refund_receipt' && !f.payment_amount; });
    var canRefund = c.status === 'accepted' && Number(c.paid_amount) > 0;
    return '<section class="cta-card wide"><h3>Pulni qaytarish</h3>' +
      (w.until ? '<p class="cta-muted">Qaytarish muddati: ' + esc(w.days) + ' kun, ' + esc(dt(w.until)) + ' gacha — ' + (w.open ? '<b>muddat ichida</b>' : '<b>muddat tugagan</b>') + ' (' + (w.basis === 'access' ? 'kirish berilgan kundan' : 'tasdiqlangan kundan') + ')</p>' : '<p class="cta-muted">To‘lov va kirish hali yo‘q.</p>') +
      (reqs ? '<ul class="cta-list">' + reqs + '</ul>' : '') +
      (c.refunded_at ? '<p>↩️ Pul qaytarilgan: ' + esc(dt(c.refunded_at)) + '</p>' : '') +
      (canRefund ? '<div class="cta-btns"><label class="cta-btn sm" for="cta-up-ref">⬆️ Qaytarish chekini yuklash</label><input id="cta-up-ref" type="file" accept="image/*,application/pdf" hidden onchange="contractsAdminUi.uploadFile(this, \'refund_receipt\')">' +
        '<button type="button" class="cta-btn sm danger"' + (isSuper ? '' : ' disabled') + ' onclick="contractsAdminUi.refund()">Pulni qaytarish va kirishni bekor qilish</button></div>' +
        (refundFiles.length ? '<p class="cta-muted">Yuklangan qaytarish cheki: #' + refundFiles.map(function (f) { return f.id; }).join(', #') + ' — qaytarishda biriktiriladi.</p>' : '') +
        (!isSuper ? '<p class="cta-muted">Pulni qaytarish faqat super admin uchun.</p>' : '') : '') +
      '</section>';
  }

  async function openPending() {
    go(['contracts', 'ct_pending']);
    S.pending = null; rerender();
    try { S.pending = await call('/pending'); } catch (e) { S.pending = { receipts: [], refund_requests: [], error: e.message }; }
    rerender();
  }

  function renderPending() {
    var P = S.pending;
    if (!P) return loadingBox();
    return '<div class="cta-wrap">' + modeBanner() + '<div class="cta-title">Tekshiruvdagi cheklar va qaytarish so‘rovlari</div>' +
      (P.error ? '<div class="cta-banner err">' + esc(P.error) + '</div>' : '') +
      '<section class="cta-card"><h3>To‘lov cheklari (' + P.receipts.length + ')</h3>' + (P.receipts.length ? '<ul class="cta-list">' + P.receipts.map(function (f) {
        return '<li><div class="cta-file"><div><b>' + (f.is_test ? '🧪 ' : '') + esc(f.contract_number) + '</b> · ' + esc([f.last_name, f.first_name].filter(Boolean).join(' ')) + ' · ' + esc(f.phone || '') +
          '<br><span class="cta-muted">Chek #' + f.id + ' · ' + esc(dt(f.created_at)) + ' · ' + esc(f.source) + ' · to‘lanishi kerak: ' + money(Math.max(0, f.final_price - Number(f.paid_amount || 0))) +
          (f.declared_amount ? ' · mijoz ko‘rsatgan: ' + money(f.declared_amount) : '') + '</span></div>' +
          '<div class="cta-btns"><button type="button" class="cta-btn sm ghost" onclick="contractsAdminUi.viewFile(' + f.id + ')">Ko‘rish</button>' +
          '<button type="button" class="cta-btn sm primary" onclick="contractsAdminUi.confirmFile(' + f.id + ')">✅ Tasdiqlash</button>' +
          '<button type="button" class="cta-btn sm ghost" onclick="contractsAdminUi.rejectFile(' + f.id + ')">Rad etish</button>' +
          '<button type="button" class="cta-btn sm ghost" onclick="contractsAdminUi.openDetail(' + f.contract_id + ', [\'contracts\', \'ct_pending\'])">Shartnoma</button></div></div></li>';
      }).join('') + '</ul>' : empty('Tekshiruvni kutayotgan chek yo‘q.')) + '</section>' +
      '<section class="cta-card"><h3>Pulni qaytarish so‘rovlari (' + P.refund_requests.length + ')</h3>' + (P.refund_requests.length ? '<ul class="cta-list">' + P.refund_requests.map(function (r) {
        return '<li><b>' + (r.is_test ? '🧪 ' : '') + esc(r.contract_number) + '</b> · ' + esc([r.last_name, r.first_name].filter(Boolean).join(' ')) + ' · ' + esc(r.phone || '') +
          '<br><span class="cta-muted">' + esc(dt(r.created_at)) + ' · to‘langan: ' + money(r.paid_amount) + '</span><br>' + esc(r.reason) +
          '<div class="cta-btns"><button type="button" class="cta-btn sm" onclick="contractsAdminUi.openDetail(' + r.contract_id + ', [\'contracts\', \'ct_pending\'])">Shartnomani ochish</button></div></li>';
      }).join('') + '</ul>' : empty('Ochiq so‘rov yo‘q.')) + '</section></div>';
  }

  async function afterFileAction() {
    if (path()[path().length - 1] === 'ct_pending') { S.pending = await call('/pending'); }
    else if (S.detailId) await refreshDetail();
    rerender();
  }

  // ======================================================
  // YANGI SHARTNOMA
  // ======================================================
  async function openNew() {
    S.created = null;
    S.newForm = { templates: null, versions: [], template_id: null, version_id: null, client: 'new', channel: 'instagram', user: null, users: [], price: '', discount_percent: 0, payment_type: 'full', installment_plan: '', terms: null };
    go(['contracts', 'ct_new']);
    try {
      var t = await call('/templates');
      S.newForm.templates = t.templates.filter(function (x) { return x.status === 'active'; });
      if (S.newForm.templates.length) await pickTemplate(S.newForm.templates[0].id, true);
    } catch (e) { S.newForm.error = e.message; }
    rerender();
  }

  async function pickTemplate(id, silent) {
    var F = S.newForm;
    F.template_id = Number(id);
    var t = await call('/templates/' + id);
    var test = S.cfg && S.cfg.mode === 'test';
    F.versions = t.versions.filter(function (v) { return v.status !== 'retired' && (test || v.status === 'active'); });
    F.version_id = F.versions.length ? (F.versions.find(function (v) { return v.status === 'active'; }) || F.versions[0]).id : null;
    if (F.version_id) await pickVersion(F.version_id, true);
    if (!silent) rerender();
  }
  async function pickVersion(id, silent) {
    var F = S.newForm;
    F.version_id = Number(id);
    var v = await call('/versions/' + id);
    F.terms = v.version.terms;
    F.price = F.terms.price || 0;
    F.discount_percent = F.terms.discount_percent || 0;
    var types = F.terms.payment_types || ['full'];
    if (types.indexOf(F.payment_type) === -1) F.payment_type = types[0];
    if (!silent) rerender();
  }

  function renderNew() {
    var F = S.newForm;
    if (!F || F.templates === null) return loadingBox();
    if (S.created) return renderCreated();
    if (F.error) return '<div class="cta-wrap"><div class="cta-banner err">' + esc(F.error) + '</div></div>';
    if (!F.templates.length) return '<div class="cta-wrap">' + empty('Faol shablon yo‘q. Avval “Shablonlar va versiyalar” bo‘limida shablon yarating.') + '</div>';
    var test = S.cfg && S.cfg.mode === 'test';
    var types = (F.terms && F.terms.payment_types) || ['full'];
    var ver = F.versions.find(function (v) { return v.id === F.version_id; });
    var final = Math.max(0, Math.round(Number(F.price || 0) * (1 - Number(F.discount_percent || 0) / 100)));
    return '<div class="cta-wrap">' + modeBanner() +
      '<div class="cta-title">Yangi shartnoma</div>' +
      '<div class="cta-card">' +
      '<label class="cta-label">1. Xaridor</label>' +
      '<div class="cta-chips">' +
        ['new', 'telegram'].map(function (k) { return '<button type="button" class="cta-chip' + (F.client === k ? ' on' : '') + '" onclick="contractsAdminUi.setClient(\'' + k + '\')">' + (k === 'new' ? '🔗 Yangi mijoz (shaxsiy havola)' : '👤 Mavjud Telegram foydalanuvchisi') + '</button>'; }).join('') +
      '</div>' +
      (F.client === 'telegram'
        ? (F.user
          ? '<div class="cta-picked">👤 ' + esc([F.user.first_name, F.user.last_name].filter(Boolean).join(' ')) + (F.user.username ? ' · @' + esc(F.user.username) : '') + ' · ID ' + esc(F.user.telegram_id) + ' <button type="button" class="cta-btn sm ghost" onclick="contractsAdminUi.clearUser()">O‘zgartirish</button></div>'
          : '<input class="cta-input" type="search" placeholder="Ism, @username, Telegram ID yoki telefon" oninput="contractsAdminUi.searchUsers(this.value)" autocomplete="off">' +
            '<div class="cta-users">' + (F.users || []).map(function (u, i) {
              return '<button type="button" class="cta-row" onclick="contractsAdminUi.pickUser(' + i + ')"><span>' + esc([u.first_name, u.last_name].filter(Boolean).join(' ') || '—') + (u.username ? ' · @' + esc(u.username) : '') + '</span><b>' + esc(u.telegram_id) + '</b></button>';
            }).join('') + '</div>')
        : '<label class="cta-label">Mijoz qayerdan keldi?</label><div class="cta-chips">' + [['instagram', 'Instagram'], ['other', 'Boshqa']].map(function (c) {
            return '<button type="button" class="cta-chip' + (F.channel === c[0] ? ' on' : '') + '" onclick="contractsAdminUi.setChannel(\'' + c[0] + '\')">' + c[1] + '</button>';
          }).join('') + '</div><p class="cta-muted">Mijozning Telegram akkaunti bor deb taxmin qilinmaydi — havola istalgan brauzerda ochiladi.</p>') +
      '<label class="cta-label" for="ct-tpl">2. Kurs turi</label>' +
      '<select id="ct-tpl" class="cta-input" onchange="contractsAdminUi.pickTemplate(this.value)">' + F.templates.map(function (t) { return '<option value="' + t.id + '"' + (t.id === F.template_id ? ' selected' : '') + '>' + esc(t.title) + (t.course_name ? ' — ' + esc(t.course_name) : '') + '</option>'; }).join('') + '</select>' +
      '<div class="cta-two"><div><label class="cta-label" for="ct-price">3. Narx (so‘m)</label><input id="ct-price" class="cta-input" inputmode="numeric" value="' + esc(F.price) + '" oninput="contractsAdminUi.setField(\'price\', this.value)"></div>' +
      '<div><label class="cta-label" for="ct-disc">4. Chegirma (%)</label><input id="ct-disc" class="cta-input" inputmode="decimal" value="' + esc(F.discount_percent) + '" oninput="contractsAdminUi.setField(\'discount_percent\', this.value)"></div></div>' +
      '<p class="cta-muted" id="ct-final">Yakuniy summa: <b>' + money(final) + '</b></p>' +
      '<label class="cta-label">5. To‘lov turi</label><div class="cta-chips">' + types.map(function (k) {
        return '<button type="button" class="cta-chip' + (F.payment_type === k ? ' on' : '') + '" onclick="contractsAdminUi.setField(\'payment_type\', \'' + k + '\', true)">' + (k === 'installment' ? 'Bo‘lib to‘lash' : 'To‘liq') + '</button>';
      }).join('') + '</div>' +
      (F.payment_type === 'installment' ? '<label class="cta-label" for="ct-plan">Bo‘lib to‘lash jadvali</label><textarea id="ct-plan" class="cta-input" rows="3" placeholder="Masalan: 1-to‘lov 750 000 so‘m hozir, 2-to‘lov 750 000 so‘m 30 kundan keyin" oninput="contractsAdminUi.setField(\'installment_plan\', this.value)">' + esc(F.installment_plan) + '</textarea>' : '') +
      '<label class="cta-label" for="ct-ver">6. Shartnoma versiyasi</label>' +
      (F.versions.length ? '<select id="ct-ver" class="cta-input" onchange="contractsAdminUi.pickVersion(this.value)">' + F.versions.map(function (v) {
        return '<option value="' + v.id + '"' + (v.id === F.version_id ? ' selected' : '') + '>v' + esc(v.version_label) + ' — ' + esc(VER_LABEL[v.status] || v.status) + '</option>';
      }).join('') + '</select>' : '<div class="cta-banner err">Bu shablonda ' + (test ? 'versiya' : 'FAOL versiya') + ' yo‘q.</div>') +
      (ver && ver.status !== 'active' ? '<div class="cta-banner test">⚠️ v' + esc(ver.version_label) + ' faol emas (' + esc(VER_LABEL[ver.status]) + '). Undan faqat TEST shartnoma yaratiladi.</div>' : '') +
      '<button type="button" class="cta-btn primary wide"' + (S.busy.create || !F.version_id || (F.client === 'telegram' && !F.user) ? ' disabled' : '') + ' onclick="contractsAdminUi.create()">' + (S.busy.create ? 'Yaratilmoqda…' : '7. Individual shartnoma yaratish') + '</button>' +
      '</div></div>';
  }

  function renderCreated() {
    var R = S.created;
    return '<div class="cta-wrap">' + modeBanner() +
      '<div class="cta-card"><div class="cta-title">✅ Shartnoma yaratildi' + (R.contract.is_test ? ' · 🧪 TEST' : '') + '</div>' +
      '<p class="cta-sub">№ ' + esc(R.contract.contract_number) + ' · v' + esc(R.contract.version_label) + ' · havola ' + esc(dOnly(R.contract.token_expires_at)) + ' gacha amal qiladi</p>' +
      (R.warning ? '<div class="cta-banner test">' + esc(R.warning) + '</div>' : '') +
      '<label class="cta-label">8. Shaxsiy havola</label><div class="cta-linkbox"><code>' + esc(R.link) + '</code></div>' +
      '<div class="cta-banner info">Havola xavfsizlik uchun faqat hozir ko‘rsatiladi va bazada saqlanmaydi. Yo‘qolsa — shartnoma sahifasida “Havolani qayta yaratish”.</div>' +
      '<div class="cta-btns"><button type="button" class="cta-btn" onclick="contractsAdminUi.copyLink()">🔗 Havolani nusxalash</button>' +
      '<button type="button" class="cta-btn" onclick="contractsAdminUi.copyMessage()">💬 Xabar matnini nusxalash (Instagram/Telegram)</button>' +
      (R.telegram_user ? '<button type="button" class="cta-btn primary"' + busyAttr('sendbot') + ' onclick="contractsAdminUi.sendBot()">' + (S.busy.sendbot ? 'Yuborilmoqda…' : '📨 Bot orqali mijozga yuborish') + '</button>' : '') +
      '</div>' +
      '<label class="cta-label">Mijozga yuboriladigan xabar</label><pre class="cta-pre">' + esc(R.message_text) + '</pre>' +
      '<div class="cta-btns"><button type="button" class="cta-btn ghost" onclick="contractsAdminUi.openDetail(' + R.contract.id + ', [\'contracts\'])">Shartnoma sahifasi</button><button type="button" class="cta-btn ghost" onclick="contractsAdminUi.openNew()">Yana bitta yaratish</button></div>' +
      '</div></div>';
  }

  // ======================================================
  // SHABLONLAR VA VERSIYALAR
  // ======================================================
  async function openTemplates() {
    go(['contracts', 'ct_templates']);
    S.templates = null; rerender();
    try {
      var t = await call('/templates');
      S.templates = await Promise.all(t.templates.map(async function (x) { var d = await call('/templates/' + x.id); return Object.assign(x, { versions: d.versions }); }));
    } catch (e) { S.templates = []; S.error = e.message; }
    rerender();
  }

  function renderTemplates() {
    if (S.templates === null) return loadingBox();
    return '<div class="cta-wrap">' + modeBanner() +
      '<div class="cta-head"><div><div class="cta-title">Shablonlar va versiyalar</div><div class="cta-sub">Matn kodda emas, bazada. Har o‘zgarish — yangi versiya; tasdiqlangan shartnomalar o‘zgarmaydi.</div></div>' +
      '<button type="button" class="cta-btn" onclick="contractsAdminUi.newTemplate()">➕ Yangi shablon</button></div>' +
      (S.templates.length ? S.templates.map(function (t) {
        return '<div class="cta-card"><h3>' + esc(t.title) + ' <span class="cta-muted">· ' + esc(t.code) + (t.course_name ? ' · ' + esc(t.course_name) : '') + '</span></h3>' +
          '<div class="cta-vers">' + t.versions.map(function (v) {
            return '<button type="button" class="cta-row" onclick="contractsAdminUi.openVersion(' + v.id + ')"><span><b>v' + esc(v.version_label) + '</b> ' + badge(VER_KIND[v.status], VER_LABEL[v.status]) +
              '<br><span class="cta-muted">' + esc(dt(v.created_at)) + ' · ' + esc(v.created_by_name || '—') + (v.parent_label ? ' · v' + esc(v.parent_label) + ' dan' : '') + (v.activated_at ? ' · faollashgan ' + esc(dt(v.activated_at)) : '') + '</span></span><b>' + (v.contracts_count || 0) + ' ta</b></button>';
          }).join('') + '</div></div>';
      }).join('') : empty()) + '</div>';
  }

  async function openVersion(id) {
    if (S.dirty && !confirm('Saqlanmagan o‘zgarishlar bor. Chiqib ketasizmi?')) return;
    go(['contracts', 'ct_templates', 'ct_version']);
    S.version = null; S.draft = null; S.dirty = false; S.preview = null; rerender();
    try {
      S.version = await call('/versions/' + id);
      var v = S.version.version;
      S.draft = { title: v.title, clauses: JSON.parse(JSON.stringify(v.clauses)), terms: JSON.parse(JSON.stringify(v.terms)), change_note: v.change_note || '', updated_at: v.updated_at };
    } catch (e) { S.version = { error: e.message }; }
    rerender();
  }

  var TERM_FIELDS = [
    ['course_title', 'Kurs nomi', 'text'], ['full_price', 'Kursning to‘liq narxi, chegirmasiz (so‘m)', 'num'], ['price', 'Shartnoma bo‘yicha kurs narxi (so‘m)', 'num'],
    ['price_note', 'Narx izohi (masalan: darslar yozilish davridagi maxsus narx)', 'area'], ['discount_percent', 'Chegirma miqdori (%)', 'num'],
    ['payment_method', 'To‘lov usuli (karta, chek, tasdiqlash tartibi)', 'area'],
    ['course_duration', 'Kursning davomiyligi', 'text'], ['access_period_days', 'Kursga kirish muddati (kun)', 'num'],
    ['lesson_schedule', 'Darslar joylashtirish tartibi', 'area'], ['payment_types', 'To‘lov turi', 'types'],
    ['installment_terms', 'Bo‘lib to‘lash shartlari', 'area'], ['refund_withheld_percent', 'Pulni qaytarishda ushlab qolinadigan foiz (%)', 'num'],
    ['refund_window_days', 'Qaytarish uchun murojaat muddati (kun)', 'num'], ['seller_name', 'Ijrochi nomi', 'text'],
    ['seller_details', 'Ijrochi rekvizitlari', 'area'], ['city', 'Shahar', 'text'], ['support_contact', 'Aloqa (murojaat uchun)', 'text'],
    ['privacy_policy', 'Maxfiylik siyosati matni', 'area']
  ];

  function renderVersion() {
    var V = S.version;
    if (!V) return loadingBox();
    if (V.error) return '<div class="cta-wrap"><div class="cta-banner err">' + esc(V.error) + '</div></div>';
    var v = V.version, D = S.draft, editable = v.status === 'draft';
    var isSuper = S.cfg && S.cfg.is_super;
    var reviewed = {}; V.reviews.forEach(function (r) { reviewed[r.clause_key] = r; });
    var diff = V.diff;
    var diffHtml = diff && (diff.added.length || diff.removed.length || diff.changed.length || diff.moved.length || diff.terms.length)
      ? '<section class="cta-card"><h3>O‘zgarishlar (v' + esc(V.parent_label) + ' → v' + esc(v.version_label) + ')</h3><ul class="cta-list">' +
        diff.added.map(function (x) { return '<li>➕ Qo‘shilgan band: <b>' + esc(x.title) + '</b></li>'; }).join('') +
        diff.removed.map(function (x) { return '<li>➖ O‘chirilgan band: <b>' + esc(x.title) + '</b></li>'; }).join('') +
        diff.changed.map(function (x) { return '<li>✏️ O‘zgargan band: <b>' + esc(x.title) + '</b></li>'; }).join('') +
        diff.moved.map(function (x) { return '<li>↕️ Tartib: ' + esc(x.key) + ' ' + x.from + ' → ' + x.to + '</li>'; }).join('') +
        diff.terms.map(function (x) { return '<li>⚙️ Shart <b>' + esc(x.key) + '</b>: ' + esc(JSON.stringify(x.before)) + ' → ' + esc(JSON.stringify(x.after)) + '</li>'; }).join('') +
        '</ul></section>' : '';
    var actions = [];
    if (editable) {
      actions.push('<button type="button" class="cta-btn primary"' + busyAttr('save') + ' onclick="contractsAdminUi.saveDraft()">' + (S.busy.save ? 'Saqlanmoqda…' : (S.dirty ? '💾 Saqlash *' : '💾 Saqlangan')) + '</button>');
      actions.push('<button type="button" class="cta-btn"' + busyAttr('submit') + ' onclick="contractsAdminUi.submitReview()">Yurist tekshiruviga yuborish</button>');
    }
    if (v.status === 'legal_review' && isSuper) {
      actions.push('<button type="button" class="cta-btn primary"' + (V.pending_legal.length ? ' disabled' : '') + busyAttr('approve') + ' onclick="contractsAdminUi.approve()">Tasdiqlash</button>');
      actions.push('<button type="button" class="cta-btn ghost" onclick="contractsAdminUi.withdraw()">Qayta tahrirlash (yangi qoralama)</button>');
    }
    if (v.status === 'approved' && isSuper) actions.push('<button type="button" class="cta-btn primary"' + busyAttr('activate') + ' onclick="contractsAdminUi.activate()">Faol holatga o‘tkazish</button>');
    if (v.status !== 'draft') {
      actions.push('<button type="button" class="cta-btn" onclick="contractsAdminUi.newVersion(\'minor\')">Yangi versiya (v' + v.major + '.' + (v.minor + 1) + '+)</button>');
      actions.push('<button type="button" class="cta-btn ghost" onclick="contractsAdminUi.newVersion(\'major\')">Katta versiya (v' + (v.major + 1) + '.0)</button>');
    }
    actions.push('<button type="button" class="cta-btn ghost" onclick="contractsAdminUi.preview()">👁 Oldindan ko‘rish</button>');
    actions.push('<button type="button" class="cta-btn ghost"' + busyAttr('ppdf') + ' onclick="contractsAdminUi.previewPdf()">PDF ko‘rinishi</button>');

    var terms = TERM_FIELDS.map(function (f) {
      var val = D.terms[f[0]];
      var dis = editable ? '' : ' disabled';
      var ctl;
      if (f[2] === 'area') ctl = '<textarea class="cta-input" rows="3"' + dis + ' oninput="contractsAdminUi.setTerm(\'' + f[0] + '\', this.value)">' + esc(val == null ? '' : val) + '</textarea>';
      else if (f[2] === 'types') {
        var arr = Array.isArray(val) ? val : ['full'];
        ctl = '<div class="cta-chips">' + [['full', 'To‘liq'], ['installment', 'Bo‘lib to‘lash']].map(function (t) {
          return '<label class="cta-check"><input type="checkbox"' + dis + (arr.indexOf(t[0]) !== -1 ? ' checked' : '') + ' onchange="contractsAdminUi.toggleType(\'' + t[0] + '\', this.checked)"> ' + t[1] + '</label>';
        }).join('') + '</div>';
      } else ctl = '<input class="cta-input"' + (f[2] === 'num' ? ' inputmode="decimal"' : '') + dis + ' value="' + esc(val == null ? '' : val) + '" oninput="contractsAdminUi.setTerm(\'' + f[0] + '\', this.value, ' + (f[2] === 'num') + ')">';
      return '<div class="cta-field"><label class="cta-label">' + esc(f[1]) + ' <code>{{' + f[0] + '}}</code></label>' + ctl + '</div>';
    }).join('');

    var clauses = D.clauses.map(function (c, i) {
      var rv = reviewed[c.key];
      var legal = c.requires_legal_review
        ? (rv ? badge('ok', '⚖️ Yurist tekshirdi: ' + (rv.reviewer_name || '') + ' · ' + dt(rv.reviewed_at)) : badge('warn', '⚖️ Yurist tekshiruvi kerak'))
        : '';
      var head = '<div class="cta-cl-head"><b>' + (i + 1) + '.</b> ' + legal +
        (editable ? '<span class="cta-cl-tools">' +
          '<button type="button" aria-label="Yuqoriga" onclick="contractsAdminUi.move(' + i + ', -1)"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
          '<button type="button" aria-label="Pastga" onclick="contractsAdminUi.move(' + i + ', 1)"' + (i === D.clauses.length - 1 ? ' disabled' : '') + '>↓</button>' +
          '<button type="button" aria-label="Bandni o‘chirish" onclick="contractsAdminUi.removeClause(' + i + ')">🗑</button></span>' : '') + '</div>';
      if (!editable) {
        return '<div class="cta-clause">' + head + '<div class="cta-cl-title">' + esc(c.title) + '</div><div class="cta-cl-body">' + esc(c.body) + '</div>' +
          (c.requires_legal_review && !rv && v.status === 'legal_review' && isSuper ? '<button type="button" class="cta-btn sm" onclick="contractsAdminUi.review(\'' + esc(c.key) + '\')">⚖️ Yurist tekshirdi deb belgilash</button>' : '') + '</div>';
      }
      return '<div class="cta-clause">' + head +
        '<input class="cta-input" value="' + esc(c.title) + '" aria-label="Band sarlavhasi" oninput="contractsAdminUi.setClause(' + i + ', \'title\', this.value)">' +
        '<textarea class="cta-input" rows="5" aria-label="Band matni" oninput="contractsAdminUi.setClause(' + i + ', \'body\', this.value)">' + esc(c.body) + '</textarea>' +
        '<label class="cta-check"><input type="checkbox"' + (c.requires_legal_review ? ' checked' : '') + ' onchange="contractsAdminUi.setClause(' + i + ', \'requires_legal_review\', this.checked)"> Yuridik tekshiruv talab qilinadi (qaytarish, jarima, mualliflik, shaxsiy ma’lumotlar)</label>' +
        '</div>';
    }).join('');

    return '<div class="cta-wrap">' + modeBanner() +
      '<div class="cta-head"><div><div class="cta-title">' + esc(v.template_title) + ' · v' + esc(v.version_label) + '</div><div class="cta-sub">' + badge(VER_KIND[v.status], VER_LABEL[v.status]) +
      ' · yaratilgan ' + esc(dt(v.created_at)) + ' · ' + esc(v.created_by_name || '—') + (v.activated_at ? ' · faollashgan ' + esc(dt(v.activated_at)) : '') + (v.content_hash ? '<br><span class="cta-hash">hash ' + esc(v.content_hash) + '</span>' : '') + '</div></div></div>' +
      (!editable ? '<div class="cta-banner info">🔒 Bu versiya muzlatilgan (' + esc(VER_LABEL[v.status]) + '). Matnni o‘zgartirish uchun “Yangi versiya” yarating — eski shartnomalar o‘zgarmaydi.</div>' : '') +
      (V.pending_legal.length && v.status !== 'draft' ? '<div class="cta-banner test">⚖️ Yurist tekshiruvi kutilayotgan bandlar: ' + V.pending_legal.map(function (p) { return esc(p.title); }).join(', ') + '. Ular tekshirilmaguncha versiyani faollashtirib bo‘lmaydi.</div>' : '') +
      '<div class="cta-btns sticky">' + actions.join('') + '</div>' +
      diffHtml +
      (S.preview ? '<section class="cta-card"><h3>Oldindan ko‘rish (namuna ma’lumotlar)</h3>' + (S.preview.missing.length ? '<div class="cta-banner err">Qiymati yo‘q o‘zgaruvchilar: ' + esc(S.preview.missing.join(', ')) + '</div>' : '') +
        S.preview.doc.clauses.map(function (c) { return '<div class="cta-clause"><div class="cta-cl-title">' + c.n + '. ' + esc(c.title) + '</div><div class="cta-cl-body">' + esc(c.body) + '</div></div>'; }).join('') +
        '<button type="button" class="cta-btn ghost sm" onclick="contractsAdminUi.closePreview()">Yopish</button></section>' : '') +
      '<section class="cta-card"><h3>Sarlavha</h3><input class="cta-input" value="' + esc(D.title) + '"' + (editable ? '' : ' disabled') + ' oninput="contractsAdminUi.setDraft(\'title\', this.value)">' +
        (editable ? '<label class="cta-label">O‘zgarish izohi</label><input class="cta-input" value="' + esc(D.change_note) + '" placeholder="Masalan: qaytarish foizi 15% ga o‘zgartirildi" oninput="contractsAdminUi.setDraft(\'change_note\', this.value)">' : (v.change_note ? '<p class="cta-muted">' + esc(v.change_note) + '</p>' : '')) +
      '</section>' +
      '<section class="cta-card"><h3>Shartnoma shartlari (o‘zgaruvchilar)</h3><p class="cta-muted">Matnda <code>{{nom}}</code> ko‘rinishida ishlatiladi. Xaridor ma’lumotlari: <code>{{buyer_full_name}}</code>, <code>{{buyer_birth_date}}</code>, <code>{{buyer_phone}}</code>; narx: <code>{{price_formatted}}</code>, <code>{{final_price_formatted}}</code>, <code>{{payment_type_label}}</code>, <code>{{installment_block}}</code>.</p><div class="cta-terms">' + terms + '</div></section>' +
      '<section class="cta-card"><h3>Bandlar (' + D.clauses.length + ')</h3>' + clauses +
        (editable ? '<button type="button" class="cta-btn wide" onclick="contractsAdminUi.addClause()">➕ Yangi band qo‘shish</button>' : '') + '</section>' +
      '</div>';
  }

  // ======================================================
  // E'TIROZLAR
  // ======================================================
  async function openObjections() {
    go(['contracts', 'ct_objections']);
    S.objections = null; rerender();
    try { S.objections = (await call('/objections', { status: S.objFilter === 'all' ? null : S.objFilter })).objections; } catch (e) { S.objections = []; }
    rerender();
  }
  function renderObjections() {
    if (S.objections === null) return loadingBox();
    return '<div class="cta-wrap">' + modeBanner() + '<div class="cta-title">E’tiroz va takliflar</div>' +
      '<div class="cta-chips">' + [['open', 'Ochiq'], ['answered', 'Javob berilgan'], ['resolved', 'Hal qilingan'], ['all', 'Hammasi']].map(function (f) {
        return '<button type="button" class="cta-chip' + (S.objFilter === f[0] ? ' on' : '') + '" onclick="contractsAdminUi.objFilter(\'' + f[0] + '\')">' + f[1] + '</button>';
      }).join('') + '</div>' +
      (S.objections.length ? S.objections.map(function (o) {
        return '<div class="cta-card"><div class="cta-head"><div><b>' + (o.is_test ? '🧪 ' : '') + esc(o.contract_number) + '</b> · ' + esc([o.last_name, o.first_name].filter(Boolean).join(' ') || '—') + (o.phone ? ' · ' + esc(o.phone) : '') +
          '<br><span class="cta-muted">' + esc(dt(o.created_at)) + '</span></div>' + badge(o.status === 'open' ? 'warn' : 'muted', { open: 'Ochiq', answered: 'Javob berilgan', resolved: 'Hal qilingan' }[o.status]) + '</div>' +
          '<p class="cta-obj-text">' + esc(o.text) + '</p>' + (o.admin_reply ? '<p class="cta-reply">↳ ' + esc(o.admin_reply) + ' <span class="cta-muted">(' + esc(o.replied_by_name || '') + ')</span></p>' : '') +
          '<div class="cta-btns"><button type="button" class="cta-btn sm" onclick="contractsAdminUi.reply(' + o.id + ')">Javob yozish</button>' +
          (!o.replacement_contract_id && o.contract_status !== 'accepted' ? '<button type="button" class="cta-btn sm" onclick="contractsAdminUi.replace(' + o.id + ')">Yangi shartnoma taklif qilish</button>' : '') +
          '<button type="button" class="cta-btn sm ghost" onclick="contractsAdminUi.openDetail(' + o.contract_id + ', [\'contracts\', \'ct_objections\'])">Shartnoma</button></div></div>';
      }).join('') : empty('E’tirozlar yo‘q.')) + '</div>';
  }

  // ======================================================
  // AUDIT
  // ======================================================
  async function openAudit() {
    go(['contracts', 'ct_audit']);
    S.audit = null; S.chain = null; rerender();
    try { S.audit = (await call('/audit', { limit: 200 })).logs; } catch (e) { S.audit = []; }
    rerender();
  }
  function renderAudit() {
    if (S.audit === null) return loadingBox();
    return '<div class="cta-wrap"><div class="cta-head"><div><div class="cta-title">Audit jurnali</div><div class="cta-sub">Faqat qo‘shiladi: yozuvlarni o‘zgartirish va o‘chirish DB darajasida taqiqlangan.</div></div>' +
      '<button type="button" class="cta-btn"' + busyAttr('chain') + ' onclick="contractsAdminUi.verifyChain()">' + (S.busy.chain ? 'Tekshirilmoqda…' : '🛡 Zanjirni tekshirish') + '</button></div>' +
      (S.chain ? (S.chain.ok ? '<div class="cta-banner live">✅ Audit zanjiri butun (' + S.chain.checked + ' yozuv).</div>' : '<div class="cta-banner err">⛔ Zanjir buzilgan: #' + S.chain.broken_at + ' — ' + esc(S.chain.reason) + '</div>') : '') +
      (S.audit.length ? '<div class="cta-table-wrap"><table class="cta-table"><thead><tr><th>Vaqt</th><th>Kim</th><th>Amal</th><th>Shartnoma / versiya</th></tr></thead><tbody>' + S.audit.map(function (a) {
        return '<tr><td data-l="Vaqt">' + esc(dt(a.created_at)) + '</td><td data-l="Kim">' + esc(a.actor_type) + (a.actor_name ? ' · ' + esc(a.actor_name) : '') + '</td><td data-l="Amal"><b>' + esc(a.action) + '</b></td><td data-l="Obyekt">' + esc(a.contract_number || (a.version_label ? 'v' + a.version_label : '—')) + '</td></tr>';
      }).join('') + '</tbody></table></div>' : empty()) + '</div>';
  }

  // ======================================================
  // RENDER
  // ======================================================
  function render() {
    var p = path();
    var last = p[p.length - 1];
    var html;
    if (last === 'ct_detail') html = renderDetail();
    else if (last === 'ct_list') html = renderList();
    else if (last === 'ct_new') html = renderNew();
    else if (last === 'ct_templates') html = renderTemplates();
    else if (last === 'ct_version') html = renderVersion();
    else if (last === 'ct_objections') html = renderObjections();
    else if (last === 'ct_audit') html = renderAudit();
    else if (last === 'ct_pending') html = renderPending();
    else html = renderHome();
    return '<div class="contracts-admin-scope">' + html + '</div>';
  }

  // ======================================================
  // AMALLAR
  // ======================================================
  function form(title, body, label, fn) { window.showFormModal(title, body, label, fn); }
  function val(id) { var el = document.getElementById(id); return el ? el.value : ''; }

  // Admin bosh menyusidagi qator — faqat server tomonda modul yoqilgan bo'lsa (CONTRACTS_ENABLED=true)
  function menuItem() {
    if (S.enabled !== true) return [];
    if (S.cfg && S.cfg.ready === false) {
      return [{ to: 'contracts', icon: '📄', title: 'Shartnomalar', desc: 'Modul ishga tushmadi — sababini ko‘rish uchun bosing', badge: '!', attention: true }];
    }
    var s = S.stats || {};
    return [{ to: 'contracts', icon: '📄', title: 'Shartnomalar', desc: s.open_objections ? s.open_objections + ' ta e’tiroz kutmoqda' : 'Elektron shartnoma, xaridorlar, versiyalar',
      badge: S.cfg && S.cfg.mode === 'test' ? 'TEST' : (s.active || ''), attention: Boolean(s.open_objections) }];
  }
  function probe() {
    var tries = 0;
    var t = setInterval(function () {
      tries++;
      var st = null; try { st = state; } catch (e) {}
      if (st && st.is_admin) {
        clearInterval(t);
        call('/config').then(function (conf) {
          S.cfg = conf;
          if (conf.ready === false) return { cfg: conf, stats: null };
          return call('/stats').then(function (st) { return { cfg: conf, stats: st.stats }; });
        }).then(function (r) {
          S.enabled = true; S.stats = r.stats;
          var onRoot = false; try { onRoot = currentView && currentView.isAdminPanel && adminNavPath.length === 1 && adminNavPath[0] === 'root'; } catch (e) {}
          if (onRoot) rerender();
        }).catch(function () { S.enabled = false; });
      } else if (tries > 120) clearInterval(t);
    }, 500);
  }

  window.contractsAdminUi = {
    load: load,
    render: render,
    menuItem: menuItem,
    reload: function () { load().then(rerender); },
    openList: function (f) { S.list.filter = f || 'all'; go(['contracts', 'ct_list']); loadList(true); },
    setFilter: function (f) { S.list.filter = f; buzz(); loadList(true); },
    onSearch: function (v) { S.list.search = v; clearTimeout(searchTimer); searchTimer = setTimeout(function () { loadList(true); }, 350); },
    more: function () { S.list.page++; loadList(false); },
    exportXlsx: function () {
      return guard('export', async function () {
        var r = await call('/export-link', { filter: S.list.filter, search: S.list.search });
        openUrl(r.url);
        toast('Excel fayl tayyorlandi');
      });
    },
    openDetail: openDetail,
    regenerate: function () {
      window.showConfirm('Havolani qayta yaratish', 'Eski havola darhol ishlamay qoladi. Yangi havolani mijozga qayta yuborishingiz kerak bo‘ladi.', 'Yaratish', async function () {
        var r = await call('/' + S.detailId + '/regenerate-link');
        S.created = null;
        await refreshDetail();
        rerender();
        form('Yangi havola', '<div class="cta-linkbox"><code>' + esc(r.link) + '</code></div><p class="cta-muted">Faqat hozir ko‘rsatiladi.</p>', 'Nusxalash', async function () { copy(r.message_text); });
      });
    },
    revoke: function () {
      window.showConfirm('Havolani bekor qilish', 'Mijoz bu havola orqali shartnomani ocha olmaydi. Davom etasizmi?', 'Bekor qilish', async function () {
        await call('/' + S.detailId + '/revoke-link'); await refreshDetail(); rerender(); toast('Havola bekor qilindi');
      });
    },
    cancel: function () {
      form('Shartnomani bekor qilish', '<label class="cta-label" for="ct-cr">Sabab</label><textarea id="ct-cr" class="cta-input" rows="3"></textarea><p class="cta-muted">Bekor qilingan shartnomani qayta tiklab bo‘lmaydi. Tasdiqlangan matn va PDF tarixda saqlanib qoladi.</p>', 'Bekor qilish', async function () {
        var r = await call('/' + S.detailId + '/cancel', { reason: val('ct-cr') });
        await refreshDetail(); rerender();
        toast(r.access_still_granted ? 'Bekor qilindi. Diqqat: kursga kirish hali ochiq — uni “Foydalanuvchilar” bo‘limida yoping.' : 'Shartnoma bekor qilindi');
      });
    },
    addPayment: function () {
      var isSuper = S.cfg && S.cfg.is_super;
      form('To‘lovni qayd etish',
        '<label class="cta-label" for="ct-pk">Turi</label><select id="ct-pk" class="cta-input"><option value="payment">To‘lov</option>' + (isSuper ? '<option value="refund">Qaytarish</option><option value="adjustment">Tuzatish (±)</option>' : '') + '</select>' +
        '<label class="cta-label" for="ct-pa">Summa (so‘m)</label><input id="ct-pa" class="cta-input" inputmode="numeric">' +
        '<label class="cta-label" for="ct-pm">Usul</label><input id="ct-pm" class="cta-input" placeholder="Click, Payme, karta, naqd…">' +
        '<label class="cta-label" for="ct-pn">Izoh</label><input id="ct-pn" class="cta-input">' +
        '<p class="cta-muted">To‘lov yozuvlarini o‘chirib bo‘lmaydi — xato bo‘lsa “Tuzatish” yozuvini qo‘shing.</p>', 'Saqlash', async function () {
          var r = await call('/' + S.detailId + '/payment', { kind: val('ct-pk'), amount: val('ct-pa'), method: val('ct-pm'), note: val('ct-pn') });
          await refreshDetail(); rerender(); toast('To‘lov holati: ' + r.payment_status);
        });
    },
    setInstallment: function (on) { guard('inst', async function () { await call('/' + S.detailId + '/installment', { agreed: on }); await refreshDetail(); }); },
    linkUser: function () {
      form('Telegram akkauntga bog‘lash', '<label class="cta-label" for="ct-tg">Telegram ID</label><input id="ct-tg" class="cta-input" inputmode="numeric"><p class="cta-muted">Foydalanuvchi avval Mini App’ni ochgan bo‘lishi kerak. Mijozning o‘zi ham shartnoma sahifasidagi “Telegram’dagi kabinetga ulash” tugmasi orqali ulay oladi.</p>', 'Bog‘lash', async function () {
        await call('/' + S.detailId + '/link-user', { telegram_id: val('ct-tg') }); await refreshDetail(); rerender(); toast('Bog‘landi');
      });
    },
    grant: function () {
      window.showConfirm('Kursga kirish huquqini berish', S.cfg && S.cfg.mode === 'test' && !S.cfg.test_allow_grant ? 'Test rejimi: faqat tekshiruvlar bajariladi, kirish berilmaydi.' : 'Shartnoma, to‘lov va bo‘lib to‘lash shartlari tekshiriladi. Hammasi to‘g‘ri bo‘lsa, o‘quvchiga 1 yillik kirish beriladi.', 'Davom etish', async function () {
        S.busy.grant = true; rerender();
        try {
          var r = await call('/' + S.detailId + '/grant-access');
          window.showAlert(r.message || ('✅ Kirish berildi' + (r.access_until ? ': ' + dt(r.access_until) + ' gacha' : '')));
        } finally { S.busy.grant = false; await refreshDetail().catch(function () {}); rerender(); }
      });
    },
    pdf: function (disp) { return guard('pdf', async function () { var r = await call('/' + S.detailId + '/pdf-link', { disposition: disp }); openUrl(r.url); }); },

    openPending: openPending,
    viewFile: function (fid) { return guard('file', async function () { var r = await call('/files/' + fid + '/link', { disposition: 'inline' }); openUrl(r.url); }); },
    confirmFile: function (fid) {
      form('To‘lovni tasdiqlash', '<p class="cta-muted">Chekni ko‘rib, pul kartaga tushganiga ishonch hosil qiling. Summa bo‘sh qolsa — mijoz ko‘rsatgan summa yoki qolgan qarz yoziladi.</p>' +
        '<label class="cta-label" for="cf-a">Qabul qilingan summa (so‘m)</label><input id="cf-a" class="cta-input" inputmode="numeric" placeholder="masalan 1200000">' +
        '<label class="cta-label" for="cf-m">Usul</label><input id="cf-m" class="cta-input" value="karta">', 'Tasdiqlash', async function () {
          var r = await call('/files/' + fid + '/confirm', { amount: val('cf-a'), method: val('cf-m') });
          toast('To‘lov tasdiqlandi: ' + money(r.amount) + (r.payment_status === 'paid' ? ' · to‘liq to‘langan' : ''));
          await afterFileAction();
        });
    },
    rejectFile: function (fid) {
      form('Chekni rad etish', '<label class="cta-label" for="rj-n">Sabab (mijozga yuboriladi)</label><textarea id="rj-n" class="cta-input" rows="3" placeholder="Masalan: summa noto‘g‘ri yoki chek o‘qilmaydi"></textarea>', 'Rad etish', async function () {
        await call('/files/' + fid + '/reject', { note: val('rj-n') });
        toast('Chek rad etildi');
        await afterFileAction();
      });
    },
    uploadFile: function (input, kind) {
      var file = input.files && input.files[0];
      if (!file) return;
      if (file.size > 10 * 1024 * 1024) return window.showAlert('Fayl juda katta (10 MB dan oshmasin).');
      return guard('upload', async function () {
        var init = ''; try { init = initData; } catch (e) {}
        var r = await fetch(A + '/' + S.detailId + '/files?kind=' + kind, { method: 'POST', body: file,
          headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Telegram-Init-Data': init, 'X-File-Name': encodeURIComponent(file.name || 'chek') } });
        var j = await r.json().catch(function () { return {}; });
        if (!r.ok || j.ok === false) throw new Error(j.error || 'Yuklab bo‘lmadi');
        toast(kind === 'refund_receipt' ? 'Qaytarish cheki yuklandi' : 'Chek yuklandi — endi uni tasdiqlang');
        await refreshDetail();
      });
    },
    refund: function () {
      var D = S.detail, c = D.contract, w = D.refund_window || {};
      var rf = (D.files || []).filter(function (f) { return f.kind === 'refund_receipt' && !f.payment_amount; });
      form('Pulni qaytarish va kirishni bekor qilish',
        (w.until && !w.open ? '<div class="cta-banner err">Diqqat: ' + esc(w.days) + ' kunlik qaytarish muddati ' + esc(dt(w.until)) + ' da tugagan.</div>' : '') +
        '<p class="cta-muted">Bitta amalda: qaytarish to‘lovi qayd etiladi, kursga kirish yopiladi (progress o‘chirilmaydi), shartnoma bekor qilinadi, mijozga xabar boradi. Qaytarib bo‘lmaydi.</p>' +
        '<label class="cta-label" for="rf-a">Qaytariladigan summa (so‘m)</label><input id="rf-a" class="cta-input" inputmode="numeric" value="' + esc(c.paid_amount) + '">' +
        '<label class="cta-label" for="rf-r">Sabab</label><textarea id="rf-r" class="cta-input" rows="3" placeholder="Masalan: 3 kun ichida darslar mos kelmadi"></textarea>' +
        '<label class="cta-label" for="rf-f">Qaytarish cheki</label><select id="rf-f" class="cta-input"><option value="">— chek biriktirilmaydi —</option>' +
        rf.map(function (f) { return '<option value="' + f.id + '" selected>Chek #' + f.id + ' (' + esc(dt(f.created_at)) + ')</option>'; }).join('') + '</select>' +
        (rf.length ? '' : '<p class="cta-muted">Avval “Qaytarish chekini yuklash” tugmasi bilan chekni yuklang — u mijozga ham ko‘rinadi.</p>'),
        'Qaytarish', async function () {
          var r = await call('/' + S.detailId + '/refund', { amount: val('rf-a'), reason: val('rf-r'), receipt_file_id: val('rf-f') || null });
          window.showAlert('↩️ ' + money(r.amount) + ' qaytarildi. ' + (r.access_revoked ? 'Kursga kirish yopildi.' : (r.dry_run ? 'Test rejimi: kirish berilmagan edi.' : 'Kursga kirish berilmagan edi.')) + ' Shartnoma bekor qilindi.');
          await refreshDetail(); rerender();
        });
    },
    rejectRefund: function (rid) {
      form('Qaytarish so‘rovini rad etish', '<label class="cta-label" for="rr-n">Javob (mijozga yuboriladi)</label><textarea id="rr-n" class="cta-input" rows="3"></textarea>', 'Yuborish', async function () {
        await call('/refund-requests/' + rid + '/reject', { note: val('rr-n') });
        await afterFileAction();
      });
    },

    openNew: openNew,
    setClient: function (k) { S.newForm.client = k; if (k === 'new') S.newForm.user = null; rerender(); },
    setChannel: function (c) { S.newForm.channel = c; rerender(); },
    pickTemplate: function (id) { pickTemplate(id).catch(function (e) { window.showAlert(e.message); }); },
    pickVersion: function (id) { pickVersion(id).catch(function (e) { window.showAlert(e.message); }); },
    setField: function (k, v, re) {
      S.newForm[k] = v;
      if (re) return rerender();
      var f = document.getElementById('ct-final');
      if (f) f.innerHTML = 'Yakuniy summa: <b>' + money(Math.max(0, Math.round(Number(String(S.newForm.price).replace(/\s/g, '') || 0) * (1 - Number(S.newForm.discount_percent || 0) / 100)))) + '</b>';
    },
    searchUsers: function (q) {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(async function () {
        try { S.newForm.users = (await call('/users/search', { q: q })).users; } catch (e) { S.newForm.users = []; }
        var box = document.querySelector('.cta-users');
        if (box) box.innerHTML = S.newForm.users.map(function (u, i) {
          return '<button type="button" class="cta-row" onclick="contractsAdminUi.pickUser(' + i + ')"><span>' + esc([u.first_name, u.last_name].filter(Boolean).join(' ') || '—') + (u.username ? ' · @' + esc(u.username) : '') + '</span><b>' + esc(u.telegram_id) + '</b></button>';
        }).join('') || (q.length >= 2 ? '<div class="cta-muted">Topilmadi</div>' : '');
      }, 300);
    },
    pickUser: function (i) { S.newForm.user = S.newForm.users[i]; S.newForm.channel = 'telegram'; rerender(); },
    clearUser: function () { S.newForm.user = null; rerender(); },
    create: function () {
      var F = S.newForm;
      return guard('create', async function () {
        S.created = await call('/create', {
          version_id: F.version_id, channel: F.client === 'telegram' ? 'telegram' : F.channel,
          telegram_id: F.client === 'telegram' && F.user ? F.user.telegram_id : null,
          price: String(F.price).replace(/\s/g, ''), discount_percent: F.discount_percent, payment_type: F.payment_type, installment_plan: F.installment_plan
        });
        S.stats = (await call('/stats')).stats;
        buzz('medium');
      });
    },
    copyLink: function () { copy(S.created.link); },
    copyMessage: function () { copy(S.created.message_text); },
    sendBot: function () {
      return guard('sendbot', async function () { await call('/' + S.created.contract.id + '/send-telegram', { link: S.created.link }); toast('Mijozga bot orqali yuborildi ✓'); });
    },

    openTemplates: openTemplates,
    newTemplate: function () {
      form('Yangi shablon', '<label class="cta-label" for="nt-c">Kod (lotin harflari)</label><input id="nt-c" class="cta-input" placeholder="REVIT0"><label class="cta-label" for="nt-t">Nomi</label><input id="nt-t" class="cta-input"><p class="cta-muted">Yangi shablon INTPRO loyihasi bandlari bilan v1.0 qoralama sifatida yaratiladi.</p>', 'Yaratish', async function () {
        var r = await call('/templates/create', { code: val('nt-c'), title: val('nt-t') });
        openVersion(r.version_id);
      });
    },
    openVersion: openVersion,
    setDraft: function (k, v) { S.draft[k] = v; S.dirty = true; },
    setTerm: function (k, v, num) { S.draft.terms[k] = num ? (v === '' ? '' : Number(String(v).replace(/\s/g, '').replace(',', '.'))) : v; S.dirty = true; },
    toggleType: function (t, on) {
      var arr = Array.isArray(S.draft.terms.payment_types) ? S.draft.terms.payment_types.slice() : [];
      if (on && arr.indexOf(t) === -1) arr.push(t);
      if (!on) arr = arr.filter(function (x) { return x !== t; });
      S.draft.terms.payment_types = arr; S.dirty = true;
    },
    setClause: function (i, k, v) { S.draft.clauses[i][k] = v; S.dirty = true; if (k === 'requires_legal_review') rerender(); },
    move: function (i, d) {
      var c = S.draft.clauses, j = i + d;
      if (j < 0 || j >= c.length) return;
      var t = c[i]; c[i] = c[j]; c[j] = t; S.dirty = true; rerender();
    },
    removeClause: function (i) {
      window.showConfirm('Bandni o‘chirish', '“' + S.draft.clauses[i].title + '” bandi bu qoralamadan o‘chiriladi (saqlanganda).', 'O‘chirish', async function () {
        S.draft.clauses.splice(i, 1); S.dirty = true; rerender();
      });
    },
    addClause: function () {
      S.draft.clauses.push({ key: 'band_' + Date.now().toString(36), title: 'Yangi band', body: 'Band matni…', requires_legal_review: false });
      S.dirty = true; rerender();
      setTimeout(function () { var all = document.querySelectorAll('.cta-clause'); if (all.length) all[all.length - 1].scrollIntoView({ behavior: 'smooth' }); }, 50);
    },
    saveDraft: function () {
      return guard('save', async function () {
        var r = await call('/versions/' + S.version.version.id + '/save', { title: S.draft.title, clauses: S.draft.clauses, terms: S.draft.terms, change_note: S.draft.change_note, expected_updated_at: S.draft.updated_at });
        S.dirty = false; S.draft.updated_at = r.updated_at;
        var fresh = await call('/versions/' + S.version.version.id);
        S.version = fresh; S.draft.updated_at = fresh.version.updated_at;
        toast('Saqlandi ✓');
      });
    },
    submitReview: function () {
      if (S.dirty) return window.showAlert('Avval o‘zgarishlarni saqlang.');
      window.showConfirm('Yurist tekshiruviga yuborish', 'Versiya muzlatiladi va endi tahrirlanmaydi. O‘zgartirish kerak bo‘lsa, yangi versiya yaratiladi.', 'Yuborish', async function () {
        await call('/versions/' + S.version.version.id + '/submit'); await openVersion(S.version.version.id);
      });
    },
    review: function (key) {
      form('Yurist tekshiruvi', '<label class="cta-label" for="rv-n">Yurist (F.I.Sh.)</label><input id="rv-n" class="cta-input"><label class="cta-label" for="rv-t">Izoh</label><textarea id="rv-t" class="cta-input" rows="3"></textarea><p class="cta-muted">Bu belgi faqat band haqiqatan yurist tomonidan ko‘rib chiqilgan bo‘lsa qo‘yiladi. Belgi audit jurnaliga yoziladi va o‘chirilmaydi.</p>', 'Belgilash', async function () {
        await call('/versions/' + S.version.version.id + '/review-clause', { clause_key: key, reviewer: val('rv-n'), note: val('rv-t') });
        S.version = await call('/versions/' + S.version.version.id); rerender();
      });
    },
    approve: function () { return guard('approve', async function () { await call('/versions/' + S.version.version.id + '/approve'); S.version = await call('/versions/' + S.version.version.id); }); },
    activate: function () {
      window.showConfirm('Faol holatga o‘tkazish', 'Yangi shartnomalar shu versiyadan yaratiladi. Oldingi faol versiya “Eskirgan” bo‘ladi, lekin u bilan tuzilgan shartnomalar o‘zgarmaydi.', 'Faollashtirish', async function () {
        await call('/versions/' + S.version.version.id + '/activate'); S.version = await call('/versions/' + S.version.version.id); rerender();
      });
    },
    withdraw: function () {
      window.showConfirm('Qayta tahrirlash', 'Bu versiya eskirgan deb belgilanadi va uning nusxasidan yangi qoralama yaratiladi.', 'Davom etish', async function () {
        var r = await call('/versions/' + S.version.version.id + '/withdraw'); await openVersion(r.version_id);
      });
    },
    newVersion: function (bump) {
      return guard('newver', async function () { var r = await call('/versions/' + S.version.version.id + '/new-version', { bump: bump }); toast('v' + r.version_label + ' qoralamasi yaratildi'); await openVersion(r.version_id); });
    },
    preview: function () {
      return guard('prev', async function () {
        if (S.dirty) throw new Error('Oldindan ko‘rish saqlangan matn bo‘yicha. Avval saqlang.');
        S.preview = await call('/versions/' + S.version.version.id + '/preview', { with_buyer: true });
      });
    },
    closePreview: function () { S.preview = null; rerender(); },
    previewPdf: function () { return guard('ppdf', async function () { var r = await call('/versions/' + S.version.version.id + '/preview-pdf-link'); openUrl(r.url); }); },

    openObjections: openObjections,
    objFilter: function (f) { S.objFilter = f; openObjections(); },
    reply: function (id) {
      form('E’tirozga javob', '<textarea id="ob-r" class="cta-input" rows="4"></textarea>' +
        '<label class="cta-check"><input type="checkbox" id="ob-res"> Hal qilindi deb belgilash</label>' +
        '<label class="cta-check"><input type="checkbox" id="ob-close"> Shartnomani yopish (rad etilgan)</label>' +
        '<label class="cta-check"><input type="checkbox" id="ob-n" checked> Mijozga Telegram orqali yuborish (agar bog‘langan bo‘lsa)</label>', 'Yuborish', async function () {
          await call('/objections/' + id + '/reply', { reply: val('ob-r'), status: document.getElementById('ob-res').checked ? 'resolved' : 'answered', close_contract: document.getElementById('ob-close').checked, notify_customer: document.getElementById('ob-n').checked });
          openObjections();
        });
    },
    replace: function (id) {
      form('Yangi shartnoma taklif qilish', '<p class="cta-muted">Eski shartnoma bekor qilinadi, xaridor ma’lumotlari yangisiga ko‘chiriladi. Narx/chegirmani o‘zgartirish mumkin; band matnini o‘zgartirish uchun avval yangi versiya yarating.</p>' +
        '<label class="cta-label" for="rp-p">Narx (bo‘sh — shablondagi)</label><input id="rp-p" class="cta-input" inputmode="numeric"><label class="cta-label" for="rp-d">Chegirma (%)</label><input id="rp-d" class="cta-input" inputmode="decimal">' +
        '<label class="cta-label" for="rp-v">Versiya ID (bo‘sh — faol versiya)</label><input id="rp-v" class="cta-input" inputmode="numeric">', 'Yaratish', async function () {
          var vid = val('rp-v');
          if (!vid) {
            var tl = await call('/templates');
            var act = tl.templates.map(function (t) { return t.active_version; }).filter(Boolean)[0];
            if (!act) throw new Error('Faol versiya yo‘q — versiya ID kiriting.');
            vid = act.id;
          }
          S.created = await call('/objections/' + id + '/replace', { version_id: Number(vid), price: val('rp-p') || undefined, discount_percent: val('rp-d') || undefined });
          go(['contracts', 'ct_new']);
        });
    },
    openAudit: openAudit,
    verifyChain: function () { return guard('chain', async function () { S.chain = await call('/audit/verify'); }); },

    // Telegram bot menyusidagi "Shablonni tahrirlash" tugmasi: APP_URL#admin-contracts
    handleDeepLink: function () {
      if (location.hash !== '#admin-contracts') return;
      var tries = 0;
      var t = setInterval(function () {
        tries++;
        var st = null; try { st = state; } catch (e) {}
        if (st && st.is_admin && typeof window.openAdminPanel === 'function' && document.querySelector('.screen')) {
          clearInterval(t);
          try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
          window.openAdminPanel().then(function () { window.adminNavigate('contracts', 'ct_templates'); setTimeout(openTemplates, 300); });
        } else if (tries > 40) clearInterval(t);
      }, 500);
    }
  };

  // Saqlanmagan o'zgarishlar ogohlantirishi
  window.addEventListener('beforeunload', function (e) { if (S.dirty) { e.preventDefault(); e.returnValue = ''; } });
  window.contractsAdminUi.handleDeepLink();
  probe();
})();
