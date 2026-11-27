/* INTPRO — Elektron shartnoma sahifasi (mijoz). Telegram SDK'siz, istalgan mobil brauzerda ishlaydi.
   Token URL fragmentida (#...) saqlanadi: u serverga, loglarga va Referer sarlavhasiga tushmaydi. */
(function () {
  'use strict';

  var app = document.getElementById('ct-app');
  var stepsEl = document.getElementById('ct-steps');
  var sheet = document.getElementById('ct-sheet');

  var S = { token: null, session: null, summary: null, privacy: '', doc: null, hash: null, errors: {}, busy: false, otp: null, lastFocus: null };

  // ---------- yordamchilar ----------
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function money(n) { return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' so‘m'; }
  function fmtDate(iso) { if (!iso) return ''; var p = String(iso).slice(0, 10).split('-'); return p.length === 3 ? p[2] + '.' + p[1] + '.' + p[0] : ''; }
  function fmtDateTime(v) {
    var d = new Date(v); if (isNaN(d.getTime())) return '';
    try { return d.toLocaleString('uz-UZ', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }); }
    catch (e) { return d.toISOString().slice(0, 16).replace('T', ' '); }
  }
  function storeKey() { return 'ct:' + (S.token || '').slice(0, 12); }
  function saveSession(s) { S.session = s; try { sessionStorage.setItem(storeKey(), s); } catch (e) {} }
  function loadSession() { try { return sessionStorage.getItem(storeKey()); } catch (e) { return null; } }

  function api(path, body, timeoutMs) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeoutMs || 25000);
    var payload = Object.assign({ token: S.token, session: S.session }, body || {});
    return fetch('/api/contract-public/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      credentials: 'omit', signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        clearTimeout(timer);
        if (!r.ok || j.ok === false) { var e = new Error(j.error || 'Nimadir noto‘g‘ri ketdi. Qayta urinib ko‘ring.'); e.status = r.status; e.data = j; throw e; }
        return j;
      });
    }, function (err) {
      clearTimeout(timer);
      var e = new Error(err && err.name === 'AbortError' ? 'Server javob bermadi. Internet aloqasini tekshirib, qayta urinib ko‘ring.' : 'Internet aloqasi yo‘q. Qayta urinib ko‘ring.');
      e.status = 0; throw e;
    });
  }

  function steps(n) {
    var html = '';
    for (var i = 1; i <= 3; i++) html += '<i class="' + (i <= n ? 'on' : '') + '" title="' + ['Ma’lumotlar', 'Shartnoma', 'Tasdiqlash'][i - 1] + '"></i>';
    stepsEl.innerHTML = html;
    stepsEl.setAttribute('aria-label', 'Bosqich ' + n + ' / 3');
  }

  function testBanner() {
    return S.summary && S.summary.is_test ? '<div class="ct-test">🧪 TEST REJIMI — bu sinov shartnomasi. Haqiqiy shartnoma emas, to‘lov qilmang.</div>' : '';
  }

  function setBusy(btn, on, label) {
    S.busy = on;
    if (!btn) return;
    if (on) { btn.dataset.label = btn.textContent; btn.textContent = label || 'Yuborilmoqda…'; btn.disabled = true; }
    else { btn.textContent = btn.dataset.label || btn.textContent; btn.disabled = false; }
  }

  function summaryCard() {
    var s = S.summary, p = s.pricing || {};
    return '<div class="ct-card"><dl class="ct-kv">' +
      '<dt>Kurs</dt><dd>' + esc(s.course_title) + '</dd>' +
      '<dt>Shartnoma №</dt><dd>' + esc(s.contract_number) + '</dd>' +
      '<dt>Kurs narxi</dt><dd>' + money(p.price) + '</dd>' +
      (p.discount_total ? '<dt>Chegirma</dt><dd>' + (p.discount_percent ? esc(p.discount_percent) + '% · ' : '') + money(p.discount_total) + '</dd>' : '') +
      '<dt>Yakuniy summa</dt><dd class="big">' + money(p.final_price) + '</dd>' +
      '<dt>To‘lov turi</dt><dd>' + (p.payment_type === 'installment' ? 'Bo‘lib to‘lash' : 'To‘liq to‘lov') + '</dd>' +
      (s.access_period_days ? '<dt>Kirish muddati</dt><dd>' + esc(s.access_period_days) + ' kun</dd>' : '') +
      '<dt>Versiya</dt><dd>' + esc(s.version_label) + '</dd>' +
      '</dl></div>';
  }

  function fatal(msg) {
    steps(0);
    app.innerHTML = '<h1>Shartnomani ochib bo‘lmadi</h1><div class="ct-card"><p>' + esc(msg) + '</p>' +
      '<p class="ct-note">Agar bu xato deb hisoblasangiz, sizga havola yuborgan admin bilan bog‘laning.</p></div>';
  }

  function errBox(msg) { return msg ? '<div class="ct-err" role="alert">' + esc(msg) + '</div>' : ''; }

  // ---------- 1-qadam: shaxsiy ma'lumotlar ----------
  function viewForm() {
    S.busy = false; // yangi ekran — oldingi so'rov tugagan
    steps(1);
    var p = (S.summary.participant && !S.summary.participant.masked_phone) ? S.summary.participant : {};
    var e = S.errors || {};
    var phoneLocal = p.phone ? p.phone.replace(/^\+998/, '').replace(/(\d{2})(\d{3})(\d{2})(\d{2})/, '$1 $2 $3 $4') : '';
    app.innerHTML = testBanner() +
      '<h1>Elektron shartnoma</h1><p class="ct-sub">Shartnoma bilan tanishishdan oldin ma’lumotlaringizni kiriting. Faqat shartnoma uchun zarur ma’lumotlar so‘raladi.</p>' +
      summaryCard() +
      (S.summary.participant && S.summary.participant.masked_phone ? '<div class="ct-card ct-note">Bu havola orqali ma’lumotlar avval kiritilgan (' + esc(S.summary.participant.masked_phone) + '). Davom etish uchun ularni qayta kiriting.</div>' : '') +
      '<form id="f" class="ct-card" novalidate>' +
      '<h2>1. Shaxsiy ma’lumotlar</h2>' +
      field('first_name', 'Ism', '<input class="ct-input" id="first_name" name="first_name" autocomplete="given-name" maxlength="60" value="' + esc(p.first_name) + '">', e.first_name) +
      field('last_name', 'Familiya', '<input class="ct-input" id="last_name" name="last_name" autocomplete="family-name" maxlength="60" value="' + esc(p.last_name) + '">', e.last_name) +
      field('birth_date', 'Tug‘ilgan sana <span class="hint">(kun.oy.yil)</span>', '<input class="ct-input" id="birth_date" name="birth_date" inputmode="numeric" autocomplete="bday" placeholder="12.04.1995" maxlength="10" value="' + esc(fmtDate(p.birth_date)) + '">', e.birth_date) +
      field('phone', 'Telefon raqami', '<div class="ct-phone"><span>+998</span><input class="ct-input" id="phone" name="phone" type="tel" inputmode="numeric" autocomplete="tel-national" placeholder="90 123 45 67" maxlength="12" value="' + esc(phoneLocal) + '"></div>', e.phone) +
      field('email', 'Elektron pochta <span class="hint">(ixtiyoriy)</span>', '<input class="ct-input" id="email" name="email" type="email" inputmode="email" autocomplete="email" maxlength="120" value="' + esc(p.email) + '">', e.email) +
      '<label class="ct-check"><input type="checkbox" id="privacy_consent"' + (S.privacyAccepted ? ' checked' : '') + '><span>Shaxsga doir ma’lumotlarimni shartnoma tuzish va ijro etish maqsadida qayta ishlashga roziman. <button type="button" class="ct-inline-link" id="open-privacy">Maxfiylik siyosati</button></span></label>' +
      errBox(e.privacy_consent) + errBox(e._form) +
      '<button class="ct-btn" type="submit" id="submit">Davom etish</button>' +
      '</form>';
    var bd = document.getElementById('birth_date');
    bd.addEventListener('input', function () {
      var d = bd.value.replace(/\D/g, '').slice(0, 8);
      bd.value = d.length > 4 ? d.slice(0, 2) + '.' + d.slice(2, 4) + '.' + d.slice(4) : d.length > 2 ? d.slice(0, 2) + '.' + d.slice(2) : d;
    });
    var ph = document.getElementById('phone');
    ph.addEventListener('input', function () {
      var d = ph.value.replace(/\D/g, '');
      if (d.indexOf('998') === 0 && d.length > 9) d = d.slice(3);
      d = d.slice(0, 9);
      ph.value = [d.slice(0, 2), d.slice(2, 5), d.slice(5, 7), d.slice(7, 9)].filter(Boolean).join(' ');
    });
    document.getElementById('open-privacy').addEventListener('click', function () { openSheet('Maxfiylik siyosati', '<div class="ct-pre">' + esc(S.privacy) + '</div>'); });
    document.getElementById('f').addEventListener('submit', submitForm);
    if (S.draft) {
      ['first_name', 'last_name', 'birth_date', 'phone', 'email'].forEach(function (k) {
        if (S.draft[k] !== undefined) document.getElementById(k).value = S.draft[k];
      });
    }
    var firstErr = app.querySelector('[aria-invalid="true"]');
    if (firstErr) firstErr.focus();
  }

  function field(id, label, control, err) {
    if (err) control = control.replace('class="ct-input"', 'class="ct-input" aria-invalid="true" aria-describedby="' + id + '-err"');
    return '<div class="ct-field"><label for="' + id + '">' + label + '</label>' + control + (err ? '<div class="ct-err" id="' + id + '-err">' + esc(err) + '</div>' : '') + '</div>';
  }

  function submitForm(ev) {
    ev.preventDefault();
    if (S.busy) return;
    var btn = document.getElementById('submit');
    var v = function (id) { return document.getElementById(id).value.trim(); };
    var bdRaw = v('birth_date');
    var m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(bdRaw);
    var data = {
      first_name: v('first_name'), last_name: v('last_name'),
      birth_date: m ? m[3] + '-' + m[2] + '-' + m[1] : bdRaw,
      phone: '+998' + v('phone').replace(/\D/g, ''),
      email: v('email'),
      privacy_consent: document.getElementById('privacy_consent').checked
    };
    S.privacyAccepted = data.privacy_consent;
    S.draft = { first_name: v('first_name'), last_name: v('last_name'), birth_date: bdRaw, phone: v('phone'), email: v('email') };
    var errs = {};
    if (!data.first_name) errs.first_name = 'Ismingizni kiriting.';
    if (!data.last_name) errs.last_name = 'Familiyangizni kiriting.';
    if (!bdRaw) errs.birth_date = 'Tug‘ilgan sanangizni kiriting.';
    else if (!m) errs.birth_date = 'Sanani kun.oy.yil ko‘rinishida kiriting, masalan 12.04.1995';
    if (v('phone').replace(/\D/g, '').length !== 9) errs.phone = 'Telefon raqami noto‘g‘ri kiritildi. Masalan: 90 123 45 67';
    if (!data.privacy_consent) errs.privacy_consent = 'Davom etish uchun shaxsiy ma’lumotlarni qayta ishlashga rozilik bering.';
    if (Object.keys(errs).length) { S.errors = errs; return viewForm(); }
    setBusy(btn, true, 'Saqlanmoqda…');
    api('participant', data).then(function (r) {
      S.errors = {};
      saveSession(r.session);
      S.summary = r.contract;
      if (S.summary.otp.required && !S.summary.participant.phone_verified) return sendOtp('accept');
      return loadDocument();
    }).catch(function (e) {
      setBusy(btn, false);
      S.errors = (e.data && e.data.fields) || { _form: e.message };
      viewForm();
    });
  }

  // ---------- Telefon tasdiqlash ----------
  function sendOtp(purpose, btn) {
    if (btn) setBusy(btn, true, 'Yuborilmoqda…');
    return api('otp/send', { purpose: purpose }).then(function (r) {
      S.otp = { purpose: purpose, masked: r.masked_phone, test_code: r.test_code || null, sentAt: Date.now(), error: null };
      viewOtp();
    }).catch(function (e) {
      if (btn) setBusy(btn, false);
      S.otp = Object.assign({ purpose: purpose, sentAt: 0 }, S.otp || {}, { error: e.message });
      viewOtp();
    });
  }

  function viewOtp() {
    S.busy = false; // yangi ekran — oldingi so'rov tugagan
    steps(S.otp.purpose === 'view' ? 3 : 1);
    var o = S.otp;
    app.innerHTML = testBanner() +
      '<h1>Telefon raqamini tasdiqlang</h1>' +
      '<p class="ct-sub">' + (o.masked ? esc(o.masked) + ' raqamiga 6 xonali kod yuborildi. Kod 5 daqiqa amal qiladi.' : 'Kod yuborilmadi.') + '</p>' +
      (o.test_code ? '<div class="ct-test">TEST rejimi: SMS yuborilmaydi. Kod: <b>' + esc(o.test_code) + '</b></div>' : '') +
      '<form id="of" class="ct-card" novalidate>' +
      field('code', 'Tasdiqlash kodi', '<input class="ct-input ct-otp" id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="\\d{6}">', o.error) +
      '<button class="ct-btn" type="submit" id="vbtn">Tasdiqlash</button>' +
      '<button class="ct-btn ghost" type="button" id="resend">Kodni qayta yuborish</button>' +
      (o.purpose === 'accept' ? '<button class="ct-btn link" type="button" id="back">← Ma’lumotlarni o‘zgartirish</button>' : '') +
      '</form>';
    var code = document.getElementById('code');
    code.focus();
    code.addEventListener('input', function () { code.value = code.value.replace(/\D/g, '').slice(0, 6); });
    var resend = document.getElementById('resend');
    function tick() {
      var left = 60 - Math.floor((Date.now() - (o.sentAt || 0)) / 1000);
      if (left > 0 && document.body.contains(resend)) { resend.disabled = true; resend.textContent = 'Kodni qayta yuborish (' + left + ' s)'; setTimeout(tick, 1000); }
      else if (document.body.contains(resend)) { resend.disabled = false; resend.textContent = 'Kodni qayta yuborish'; }
    }
    tick();
    resend.addEventListener('click', function () { sendOtp(o.purpose, resend); });
    var back = document.getElementById('back');
    if (back) back.addEventListener('click', function () { S.errors = {}; viewForm(); });
    document.getElementById('of').addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (S.busy) return;
      var btn = document.getElementById('vbtn');
      if (code.value.length !== 6) { o.error = 'Kod 6 ta raqamdan iborat.'; return viewOtp(); }
      setBusy(btn, true, 'Tekshirilmoqda…');
      api('otp/verify', { code: code.value }).then(function (r) {
        saveSession(r.session);
        S.summary = r.contract;
        S.otp = null;
        return loadDocument();
      }).catch(function (e) {
        setBusy(btn, false);
        o.error = (e.data && e.data.fields && e.data.fields.code) || e.message;
        viewOtp();
      });
    });
  }

  // ---------- 2-qadam: shartnoma matni ----------
  function loadDocument() {
    app.innerHTML = '<div class="ct-loading"><span class="ct-spin" aria-hidden="true"></span>Shartnoma yuklanmoqda…</div>';
    return api('document').then(function (r) {
      S.doc = r.doc; S.hash = r.hash;
      if (r.accepted) { S.acceptedInfo = { accepted_at: r.accepted_at, pdf_sha256: r.pdf_sha256 }; return viewDone(); }
      viewDocument();
    }).catch(handleSessionError);
  }

  function docHtml(doc) {
    return '<div class="ct-doc-head"><div class="t">' + esc(doc.title) + '</div><div class="n">№ ' + esc(doc.contract_number) + ' · Versiya ' + esc(doc.version_label) + (doc.city ? ' · ' + esc(doc.city) : '') + '</div></div>' +
      '<ul class="ct-toc" aria-label="Mundarija">' + doc.clauses.map(function (c) { return '<li><a href="#cl-' + c.n + '" data-cl="' + c.n + '">' + c.n + '. ' + esc(c.title) + '</a></li>'; }).join('') + '</ul>' +
      '<div class="ct-card">' + doc.clauses.map(function (c) {
        return '<section class="ct-clause" id="cl-' + c.n + '"><h3>' + c.n + '. ' + esc(c.title) + '</h3><p>' + esc(c.body) + '</p></section>';
      }).join('') + '</div>';
  }

  function bindToc() {
    // Fragment o'zgarmasligi uchun (unda token turadi) — silliq scroll JS orqali
    Array.prototype.forEach.call(app.querySelectorAll('.ct-toc a'), function (a) {
      a.addEventListener('click', function (ev) {
        ev.preventDefault();
        var t = document.getElementById('cl-' + a.getAttribute('data-cl'));
        if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  function viewDocument() {
    S.busy = false; // yangi ekran — oldingi so'rov tugagan
    steps(2);
    var objected = S.summary.status === 'objected';
    app.innerHTML = testBanner() +
      '<h1>Shartnoma bilan tanishing</h1><p class="ct-sub">Barcha bandlarni diqqat bilan o‘qing. Mundarija orqali kerakli bandga o‘tishingiz mumkin.</p>' +
      (objected ? '<div class="ct-card ct-note">📝 E’tirozingiz adminga yuborilgan. Javobni kuting yoki shartlar sizga mos bo‘lsa, quyida tasdiqlashingiz mumkin.</div>' : '') +
      summaryCard() +
      '<div class="ct-row ct-mb"><button class="ct-btn ghost" type="button" id="pdfv">PDF ko‘rinishi</button><button class="ct-btn ghost" type="button" id="objb">E’tiroz / taklif</button></div>' +
      docHtml(S.doc) +
      '<div class="ct-card ct-accept" id="acc">' +
      '<h2>Elektron rozilik</h2>' +
      '<label class="ct-check"><input type="checkbox" id="c1"><span>Shartnomani to‘liq o‘qib chiqdim.</span></label>' +
      '<label class="ct-check"><input type="checkbox" id="c2"><span>Shartnoma shartlariga roziman.</span></label>' +
      '<p class="ct-note">Tasdiqlash tugmasini bosish oddiy elektron rozilik hisoblanadi va elektron raqamli imzo (ERI) emas. Tasdiqlangan matn o‘zgarmas nusxa sifatida saqlanadi va sizga PDF ko‘rinishida beriladi.</p>' +
      '<div id="accErr"></div>' +
      '<button class="ct-btn" type="button" id="accept" disabled>SHARTNOMANI TASDIQLASH</button>' +
      '<button class="ct-btn link" type="button" id="obj2">Shartnoma bo‘yicha e’tirozim yoki taklifim bor</button>' +
      '<div class="ct-hash ct-mt">Matn hashi: ' + esc(S.hash) + '</div>' +
      '</div>';
    bindToc();
    var c1 = document.getElementById('c1'), c2 = document.getElementById('c2'), btn = document.getElementById('accept');
    function upd() { btn.disabled = !(c1.checked && c2.checked) || S.busy; }
    c1.addEventListener('change', upd); c2.addEventListener('change', upd);
    btn.addEventListener('click', function () {
      if (!(c1.checked && c2.checked) || S.busy) return;
      setBusy(btn, true, 'Tasdiqlanmoqda…');
      api('accept', { read_confirmed: true, agree_confirmed: true, content_hash: S.hash }, 45000).then(function (r) {
        S.acceptedInfo = r;
        S.summary.status = 'accepted';
        return api('document').then(function (d) { S.doc = d.doc; S.hash = d.hash; viewDone(true); });
      }).catch(function (e) {
        setBusy(btn, false); upd();
        if (e.data && e.data.reload) { alert(e.message); return loadDocument(); }
        if (e.status === 401 || e.status === 403) return handleSessionError(e);
        document.getElementById('accErr').innerHTML = errBox(e.message);
      });
    });
    document.getElementById('objb').addEventListener('click', openObjection);
    document.getElementById('obj2').addEventListener('click', openObjection);
    document.getElementById('pdfv').addEventListener('click', function () { openFile('preview-pdf-link', {}, this); });
    trackProgress();
  }

  function trackProgress() {
    var bar = document.querySelector('.ct-progress');
    if (!bar) { bar = document.createElement('div'); bar.className = 'ct-progress'; document.body.appendChild(bar); }
    function on() {
      var h = document.documentElement.scrollHeight - window.innerHeight;
      bar.style.width = (h > 0 ? Math.min(100, (window.scrollY / h) * 100) : 100) + '%';
    }
    window.addEventListener('scroll', on, { passive: true });
    on();
  }

  function openFile(path, body, btn) {
    if (S.busy) return;
    setBusy(btn, true, 'Tayyorlanmoqda…');
    api(path, body).then(function (r) {
      setBusy(btn, false);
      window.location.href = r.url; // imzolangan, 5 daqiqalik havola
    }).catch(function (e) { setBusy(btn, false); alert(e.message); });
  }

  // ---------- E'tiroz ----------
  function openObjection() {
    openSheet('E’tiroz yoki taklif',
      '<p class="ct-note">Qaysi band yoki shart sizga mos emasligini yozing. Admin ko‘rib chiqadi va zarur bo‘lsa yangi shartnoma taklif qiladi. E’tiroz yuborilgani shartnoma tasdiqlangan degani emas.</p>' +
      '<div class="ct-field"><label for="otext">Matn</label><textarea class="ct-input" id="otext" maxlength="4000"></textarea></div><div id="oerr"></div>' +
      '<button class="ct-btn" type="button" id="osend">Yuborish</button>');
    var t = document.getElementById('otext');
    t.focus();
    document.getElementById('osend').addEventListener('click', function () {
      var btn = this;
      if (S.busy) return;
      if (t.value.trim().length < 3) { document.getElementById('oerr').innerHTML = errBox('Kamida 3 belgi yozing.'); return; }
      setBusy(btn, true);
      api('objection', { text: t.value.trim() }).then(function () {
        setBusy(btn, false);
        S.summary.status = 'objected';
        closeSheet();
        openSheet('Yuborildi', '<p>✅ E’tirozingiz adminga yuborildi. Javob Telegram yoki siz bilan bog‘langan kanal orqali keladi.</p><button class="ct-btn" type="button" id="okb">Yaxshi</button>');
        document.getElementById('okb').addEventListener('click', function () { closeSheet(); viewDocument(); });
      }).catch(function (e) { setBusy(btn, false); document.getElementById('oerr').innerHTML = errBox(e.message); });
    });
  }

  // ---------- 3-qadam: tasdiqlangan ----------
  function viewDone(fresh) {
    S.busy = false; // yangi ekran — oldingi so'rov tugagan
    steps(3);
    var s = S.summary, a = S.acceptedInfo || {};
    app.innerHTML = testBanner() +
      '<div class="ct-card ct-success"><div class="mark" aria-hidden="true">✓</div>' +
      '<h1>' + (fresh ? 'Shartnoma tasdiqlandi' : 'Shartnoma tasdiqlangan') + '</h1>' +
      '<p class="ct-sub ct-tight">№ ' + esc(s.contract_number) + ' · ' + esc(fmtDateTime(a.accepted_at || s.accepted_at)) + '</p>' +
      (s.status === 'cancelled' ? '<span class="ct-badge warn">Bekor qilingan</span></div>' : '<span class="ct-badge ok">Elektron shaklda tasdiqlangan</span></div>') +
      '<div id="paywrap"><div class="ct-loading"><span class="ct-spin" aria-hidden="true"></span>To‘lov ma’lumotlari yuklanmoqda…</div></div>' +
      '<div class="ct-card"><p class="ct-first">Kursga kirish to‘lov cheki tekshirilib, tasdiqlangandan so‘ng admin tomonidan beriladi.</p>' +
      '<div class="ct-row"><button class="ct-btn" type="button" id="pv">PDF ko‘rish</button><button class="ct-btn ghost" type="button" id="pd">PDF yuklab olish</button></div>' +
      (s.telegram_link_available ? '<button class="ct-btn ghost" type="button" id="tg">Telegram’dagi shaxsiy kabinetga ulash</button><p class="ct-note">Ulangach, shartnomangiz INTPRO Mini App → Profil → “Mening shartnomalarim” bo‘limida doim turadi.</p>' : '') +
      (s.linked_to_telegram ? '<p class="ct-note">✅ Shartnoma Telegram kabinetingizga ulangan.</p>' : '') +
      '<button class="ct-btn link" type="button" id="showdoc">Shartnoma matnini ko‘rish</button></div>' +
      '<div id="docwrap" hidden></div>' +
      (a.pdf_sha256 ? '<p class="ct-hash">PDF SHA-256: ' + esc(a.pdf_sha256) + '</p>' : '');
    document.getElementById('pv').addEventListener('click', function () { openFile('pdf-link', { disposition: 'inline' }, this); });
    document.getElementById('pd').addEventListener('click', function () { openFile('pdf-link', { disposition: 'attachment' }, this); });
    var tg = document.getElementById('tg');
    if (tg) tg.addEventListener('click', function () { openFile('telegram-link', {}, tg); });
    document.getElementById('showdoc').addEventListener('click', function () {
      var w = document.getElementById('docwrap');
      w.hidden = !w.hidden;
      if (!w.hidden && S.doc) { w.innerHTML = docHtml(S.doc); bindToc(); }
      this.textContent = w.hidden ? 'Shartnoma matnini ko‘rish' : 'Matnni yashirish';
    });
    window.scrollTo(0, 0);
    loadPayment();
  }

  // ---------- To'lov: kartalar, chek yuklash, cheklar, pulni qaytarish ----------
  function loadPayment() {
    var wrap = document.getElementById('paywrap');
    if (!wrap) return;
    api('payment').then(function (P) { S.payment = P; renderPayment(); })
      .catch(function (e) { wrap.innerHTML = '<div class="ct-card ct-note">' + esc(e.message) + '</div>'; });
  }

  function renderPayment() {
    var wrap = document.getElementById('paywrap');
    var P = S.payment;
    if (!wrap || !P) return;
    var st = { pending: 'tekshirilmoqda', confirmed: 'tasdiqlangan', rejected: 'rad etilgan', attached: 'qaytarish cheki' };
    var html = '<div class="ct-card"><h2>To‘lov</h2><dl class="ct-kv">' +
      '<dt>Holat</dt><dd>' + esc(P.payment_label) + '</dd>' +
      '<dt>To‘langan</dt><dd>' + money(P.paid_amount) + ' / ' + money(P.final_price) + '</dd>' +
      '<dt>Kursga kirish</dt><dd>' + esc(P.access.label) + (P.access.from ? '<br>' + esc(fmtDate(String(P.access.from).slice(0, 10))) + ' — ' + esc(P.access.until ? fmtDate(String(P.access.until).slice(0, 10)) : '…') : '') + '</dd>' +
      '</dl>';
    if (P.can_upload) {
      html += '<p class="ct-mt">To‘lash kerak: <b>' + money(P.remaining) + '</b>. Quyidagi kartalardan biriga o‘tkazing va to‘lov chekini (rasm yoki PDF) yuklang.</p>' +
        (P.cards || []).map(function (k, i) {
          return '<div class="ct-cardnum"><div><b>' + esc(k.card_type) + '</b> <span>' + esc(k.card_number) + '</span><small>' + esc(k.cardholder_name) + '</small></div>' +
            '<button class="ct-btn ghost ct-small" type="button" data-copy="' + i + '">Nusxa</button></div>';
        }).join('') +
        '<label class="ct-btn ct-mt" for="rcp">' + (S.uploading ? 'Yuklanmoqda…' : '🧾 To‘lov chekini yuklash') + '</label>' +
        '<input id="rcp" type="file" accept="image/*,application/pdf" hidden' + (S.uploading ? ' disabled' : '') + '>' +
        '<div id="rcperr"></div>';
    }
    html += '</div>';
    if (P.files.length) {
      html += '<div class="ct-card"><h2>Cheklar</h2>' + P.files.map(function (f) {
        return '<div class="ct-file"><div><b>' + (f.kind === 'refund_receipt' ? '↩️ Qaytarish cheki' : '🧾 To‘lov cheki') + '</b> · ' + esc(st[f.status] || f.status) +
          '<div class="ct-note">' + esc(fmtDateTime(f.created_at)) + ' · ' + esc(f.uploaded_by) + (f.payment_amount ? ' · ' + money(Math.abs(f.payment_amount)) : '') +
          (f.status === 'rejected' && f.review_note ? '<br>Sabab: ' + esc(f.review_note) : '') + '</div></div>' +
          '<button class="ct-btn ghost ct-small" type="button" data-file="' + f.id + '">Ko‘rish</button></div>';
      }).join('') + '</div>';
    }
    if (P.refund_requests.length) {
      html += '<div class="ct-card"><h2>Pulni qaytarish</h2>' + P.refund_requests.map(function (r) {
        return '<div class="ct-file"><div><b>' + esc({ open: 'So‘rov yuborilgan', approved: 'Pul qaytarildi', rejected: 'Rad etildi' }[r.status] || r.status) + '</b>' +
          '<div class="ct-note">' + esc(fmtDateTime(r.created_at)) + ' · ' + esc(r.reason) + (r.resolution_note ? '<br>Javob: ' + esc(r.resolution_note) : '') + '</div></div></div>';
      }).join('') + '</div>';
    }
    if (P.refund && P.refund.open) {
      html += '<button class="ct-btn link" type="button" id="rfnd">Darslar mos kelmadi — pulni qaytarishni so‘rash (' + esc(P.refund.days) + ' kun ichida)</button>';
    }
    wrap.innerHTML = html;
    Array.prototype.forEach.call(wrap.querySelectorAll('[data-copy]'), function (b) {
      b.addEventListener('click', function () {
        var num = String(P.cards[Number(b.getAttribute('data-copy'))].card_number).replace(/\s/g, '');
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(num).then(function () { b.textContent = '✓'; }, function () { alert(num); });
        else alert(num);
      });
    });
    Array.prototype.forEach.call(wrap.querySelectorAll('[data-file]'), function (b) {
      b.addEventListener('click', function () { openFile('file-link', { file_id: Number(b.getAttribute('data-file')), disposition: 'inline' }, b); });
    });
    var inp = document.getElementById('rcp');
    if (inp) inp.addEventListener('change', function () { uploadReceipt(inp.files && inp.files[0]); });
    var rf = document.getElementById('rfnd');
    if (rf) rf.addEventListener('click', openRefund);
  }

  function uploadReceipt(file) {
    if (!file || S.uploading) return;
    var err = document.getElementById('rcperr');
    if (file.size > 10 * 1024 * 1024) { if (err) err.innerHTML = errBox('Fayl juda katta (10 MB dan oshmasin).'); return; }
    S.uploading = true; renderPayment();
    fetch('/api/contract-public/receipt', {
      method: 'POST', body: file, credentials: 'omit',
      headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Contract-Token': S.token, 'X-Contract-Session': S.session || '', 'X-File-Name': encodeURIComponent(file.name || 'chek') }
    }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok || j.ok === false) throw new Error(j.error || 'Chekni yuklab bo‘lmadi.'); }); })
      .then(function () { S.uploading = false; return api('payment'); })
      .then(function (P) { S.payment = P; renderPayment(); var w = document.getElementById('paywrap'); if (w) w.insertAdjacentHTML('afterbegin', '<div class="ct-card ct-note">✅ Chek yuborildi. Admin tekshirgach to‘lov tasdiqlanadi.</div>'); })
      .catch(function (e) { S.uploading = false; renderPayment(); var x = document.getElementById('rcperr'); if (x) x.innerHTML = errBox(e.message); });
  }

  function openRefund() {
    var P = S.payment;
    openSheet('Pulni qaytarishni so‘rash',
      '<p class="ct-note">Shartnoma bo‘yicha ' + esc(P.refund.days) + ' kun ichida darslar mos kelmasa, to‘lov bir martada qaytariladi va kursga kirish bekor qilinadi. Bu muddatda darslarni yuklab olgan yoki tarqatgan bo‘lsangiz, to‘lov qaytarilmaydi.</p>' +
      '<div class="ct-field"><label for="rftext">Sabab</label><textarea class="ct-input" id="rftext" maxlength="2000"></textarea></div><div id="rferr"></div>' +
      '<button class="ct-btn" type="button" id="rfsend">Yuborish</button>');
    document.getElementById('rfsend').addEventListener('click', function () {
      var btn = this;
      if (S.busy) return;
      setBusy(btn, true);
      api('refund-request', { reason: document.getElementById('rftext').value.trim() }).then(function () {
        setBusy(btn, false); closeSheet(); return api('payment');
      }).then(function (P2) { if (P2) { S.payment = P2; renderPayment(); } })
        .catch(function (e) { setBusy(btn, false); var x = document.getElementById('rferr'); if (x) x.innerHTML = errBox(e.message); });
    });
  }

  function viewVerifyForView() {
    S.busy = false; // yangi ekran — oldingi so'rov tugagan
    steps(3);
    var s = S.summary;
    app.innerHTML = testBanner() +
      '<h1>Shartnoma tasdiqlangan</h1><p class="ct-sub">№ ' + esc(s.contract_number) + '. Shartnomani ko‘rish va yuklab olish uchun telefon raqamingizni tasdiqlang' +
      (s.participant && s.participant.masked_phone ? ' (' + esc(s.participant.masked_phone) + ')' : '') + '.</p>' +
      '<div class="ct-card"><button class="ct-btn" type="button" id="sv">Kod yuborish</button></div>';
    document.getElementById('sv').addEventListener('click', function () { sendOtp('view', this); });
  }

  function handleSessionError(e) {
    if (e && (e.status === 401 || e.status === 403)) {
      S.session = null;
      try { sessionStorage.removeItem(storeKey()); } catch (x) {}
      return start();
    }
    if (e && e.status === 410) return fatal(e.message);
    fatal(e && e.message ? e.message : 'Nimadir noto‘g‘ri ketdi. Sahifani yangilang.');
  }

  // ---------- Sheet ----------
  function openSheet(title, html) {
    S.lastFocus = document.activeElement;
    sheet.innerHTML = '<div class="ct-sheet-box"><div class="ct-sheet-head"><h2 id="ct-sheet-title">' + esc(title) + '</h2><button type="button" class="ct-x" aria-label="Yopish" id="ct-x">✕</button></div>' + html + '</div>';
    sheet.hidden = false;
    document.body.style.overflow = 'hidden';
    document.getElementById('ct-x').addEventListener('click', closeSheet);
  }
  function closeSheet() {
    sheet.hidden = true; sheet.innerHTML = ''; document.body.style.overflow = '';
    if (S.lastFocus && S.lastFocus.focus) try { S.lastFocus.focus(); } catch (e) {}
  }
  sheet.addEventListener('click', function (ev) { if (ev.target === sheet) closeSheet(); });
  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && !sheet.hidden) closeSheet(); });

  // ---------- Boshlash ----------
  function readToken() {
    var h = (location.hash || '').replace(/^#/, '');
    if (/^[A-Za-z0-9_-]{40,64}$/.test(h)) return h;
    var m = /^\/contract\/([A-Za-z0-9_-]{40,64})\/?$/.exec(location.pathname);
    if (m) {
      // Eski format: tokenni manzil satridan fragmentga ko'chiramiz
      try { history.replaceState(null, '', '/contract#' + m[1]); } catch (e) {}
      return m[1];
    }
    return null;
  }

  function start() {
    app.innerHTML = '<div class="ct-loading"><span class="ct-spin" aria-hidden="true"></span>Yuklanmoqda…</div>';
    api('load', {}).then(function (r) {
      S.summary = r.contract; S.privacy = r.privacy_policy || '';
      var s = S.summary;
      if (!s.session_valid) { S.session = null; try { sessionStorage.removeItem(storeKey()); } catch (e) {} }
      if (s.accepted_at) {
        if ((s.session_valid && s.session_phone_verified) || s.otp.provider === 'none') return loadDocument();
        return viewVerifyForView();
      }
      if (s.session_valid && s.participant && !s.participant.masked_phone) {
        if (s.otp.required && !s.participant.phone_verified) return sendOtp('accept');
        return loadDocument();
      }
      viewForm();
    }).catch(function (e) { fatal(e.message); });
  }

  S.token = readToken();
  if (!S.token) return fatal('Havola noto‘g‘ri. Sizga yuborilgan havolani to‘liq nusxalab oching.');
  S.session = loadSession();
  start();
})();
