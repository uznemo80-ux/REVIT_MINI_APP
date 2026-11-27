/* ======================================================
   INTPRO — "MENING SHARTNOMALARIM" (o'quvchi profili)
   ======================================================
   Alohida modul (public/contractsUi.js). app.js dagi renderProfile() ichida
   contractsUi.profileRow() chaqiriladi. Modul serverda o'chiq bo'lsa (CONTRACTS_ENABLED=false)
   hech narsa ko'rsatilmaydi. Mavjud app.js uslubi (page, card, info-row, btn) ishlatiladi.
   Backend: POST /api/contracts/my, /api/contracts/my/:id, /api/contracts/my/:id/pdf-link
   ====================================================== */
(function () {
  'use strict';

  function esc(v) { return window.escapeHtml ? window.escapeHtml(v) : String(v == null ? '' : v); }
  function money(n) { return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' so‘m'; }
  function dt(v) {
    if (!v) return '—';
    var d = new Date(v); if (isNaN(d.getTime())) return '—';
    try { return d.toLocaleString('uz-UZ', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }); }
    catch (e) { return d.toISOString().slice(0, 10); }
  }
  function dOnly(iso) { if (!iso) return '—'; var p = String(iso).slice(0, 10).split('-'); return p.length === 3 ? p[2] + '.' + p[1] + '.' + p[0] : '—'; }

  var S = { enabled: undefined, probing: false, list: null, detail: null, showDoc: false, showHistory: false, busy: false };

  function setView(html, onBack, type) {
    try {
      currentView = { html: '<div class="contracts-my-scope">' + html + '</div>', type: type || 'my_contracts', onBack: onBack };
    } catch (e) { return; }
    window.render();
    window.scrollTo(0, 0);
  }

  function probe() {
    if (S.probing || S.enabled !== undefined) return;
    S.probing = true;
    window.api('/api/contracts/my', {}).then(function (r) {
      S.enabled = true; S.list = r.contracts || [];
    }).catch(function () { S.enabled = false; }).then(function () {
      S.probing = false;
      S.probedAt = Date.now();
      var onProfile = false; try { onProfile = activeTab === 'profile' && !currentView; } catch (e) {}
      if (S.enabled && onProfile) window.render();
    });
  }

  function profileRow() {
    if (S.enabled === undefined) { probe(); return ''; }
    if (!S.enabled) return '';
    var n = (S.list || []).length;
    // Bo'lim faqat o'quvchiga shartnoma berilgandan keyin ko'rinadi.
    // Ilova ochiq turganda shartnoma berilsa ham ko'rinsin: Profil ochilganda (ko'pi bilan daqiqada bir) qayta tekshiramiz.
    if (!n) {
      if (!S.probing && Date.now() - (S.probedAt || 0) > 60000) { S.enabled = undefined; probe(); }
      return '';
    }
    return '<div class="profile-action-row" onclick="contractsUi.openList()" role="button" tabindex="0" onkeydown="if(event.key===\'Enter\')contractsUi.openList()">' +
      '<div class="profile-action-left"><div class="profile-action-icon"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><path d="M9 15l2 2 4-4"></path></svg></div>' +
      '<span class="profile-action-label">Mening shartnomalarim</span></div>' +
      (n ? '<span class="cmy-count">' + n + '</span>' : '') +
      '<div class="profile-action-chevron"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg></div></div>';
  }

  function head(title, backLabel, backFn) {
    return '<button type="button" class="cmy-back" onclick="' + backFn + '">← ' + esc(backLabel) + '</button><div class="page-title">' + esc(title) + '</div>';
  }

  function statusTag(c) {
    var kind = c.status === 'accepted' ? 'ok' : (c.status === 'cancelled' || c.status === 'rejected' ? 'err' : 'warn');
    return '<span class="cmy-tag ' + kind + '">' + esc(c.status_label) + '</span>';
  }

  function listHtml() {
    var items = S.list || [];
    return '<div class="page">' + head('Mening shartnomalarim', 'Profil', 'closeDetail()') +
      (items.length ? items.map(function (c) {
        return '<button type="button" class="cmy-card" onclick="contractsUi.openDetail(' + c.id + ')">' +
          '<div class="cmy-row"><b>' + (c.is_test ? '🧪 ' : '') + esc(c.contract_number) + '</b>' + statusTag(c) + '</div>' +
          '<div class="cmy-sub">' + esc(c.course_title || '') + '</div>' +
          '<div class="cmy-sub">' + (c.accepted_at ? 'Tasdiqlangan: ' + esc(dt(c.accepted_at)) : 'Hali tasdiqlanmagan') + ' · v' + esc(c.version_label) + ' · ' + esc(c.payment_label) + '</div>' +
          (c.access_until && c.access_status === 'granted' ? '<div class="cmy-sub">🎓 Kirish: ' + esc(dOnly(c.access_granted_at)) + ' — ' + esc(dOnly(c.access_until)) + '</div>' : '') +
          '</button>';
      }).join('') : '<div class="empty-box">📄 Hozircha shartnomalaringiz yo‘q.<br><span style="font-size:13px">Shartnoma tasdiqlangach va Telegram akkauntingizga ulangach shu yerda ko‘rinadi.</span></div>') +
      '</div>';
  }

  function openList() {
    if (window.haptic) window.haptic('light');
    setView('<div class="page"><div class="lesson-loading"><div class="spinner"></div><div>Yuklanmoqda…</div></div></div>', function () { window.closeDetail(); });
    window.api('/api/contracts/my', {}).then(function (r) {
      S.list = r.contracts || [];
      setView(listHtml(), function () { window.closeDetail(); });
    }).catch(function (e) {
      setView('<div class="page">' + head('Mening shartnomalarim', 'Profil', 'closeDetail()') + '<div class="empty-box">Nimadir noto‘g‘ri ketdi. Qayta urinib ko‘ring.<br><button class="btn" style="margin-top:12px" onclick="contractsUi.openList()">Qayta urinish</button></div></div>', function () { window.closeDetail(); });
    });
  }

  function fileStatus(f) {
    if (f.kind === 'refund_receipt') return '<span class="cmy-tag">qaytarish cheki</span>';
    var m = { pending: ['warn', 'tekshirilmoqda'], confirmed: ['ok', 'tasdiqlangan'], rejected: ['err', 'rad etilgan'] }[f.status] || ['', f.status];
    return '<span class="cmy-tag ' + m[0] + '">' + esc(m[1]) + '</span>';
  }

  function paymentHtml(P) {
    if (!P) return '';
    var cards = (P.cards || []).map(function (k, i) {
      return '<div class="cmy-cardnum"><div><b>' + esc(k.card_type) + '</b><span>' + esc(k.card_number) + '</span><small>' + esc(k.cardholder_name) + '</small></div>' +
        '<button type="button" class="cmy-copy" onclick="contractsUi.copyCard(' + i + ')" aria-label="Karta raqamini nusxalash">Nusxa</button></div>';
    }).join('');
    var files = (P.files || []).map(function (f) {
      return '<div class="cmy-file"><div><b>' + (f.kind === 'refund_receipt' ? '↩️ Qaytarish cheki' : '🧾 To‘lov cheki') + '</b> ' + fileStatus(f) +
        '<div class="cmy-sub">' + esc(dt(f.created_at)) + ' · ' + esc(f.uploaded_by) + (f.payment_amount ? ' · ' + money(Math.abs(f.payment_amount)) : (f.declared_amount ? ' · ' + money(f.declared_amount) : '')) +
        (f.reviewed_at ? '<br>Ko‘rib chiqdi: ' + esc(f.reviewed_by_name || 'admin') + ' · ' + esc(dt(f.reviewed_at)) : '') +
        (f.status === 'rejected' && f.review_note ? '<br>Sabab: ' + esc(f.review_note) : '') + '</div></div>' +
        '<button type="button" class="cmy-copy" onclick="contractsUi.openFile(' + f.id + ')">Ko‘rish</button></div>';
    }).join('');
    var refunds = (P.refund_requests || []).map(function (r) {
      var st = { open: 'kutilmoqda', approved: 'qaytarildi', rejected: 'rad etildi' }[r.status] || r.status;
      return '<div class="cmy-file"><div><b>↩️ Qaytarish so‘rovi</b> <span class="cmy-tag">' + esc(st) + '</span><div class="cmy-sub">' + esc(dt(r.created_at)) + ' · ' + esc(r.reason) +
        (r.resolution_note ? '<br>Javob: ' + esc(r.resolution_note) : '') + '</div></div></div>';
    }).join('');
    var a = P.access || {};
    return '<div class="profile-section-title">To‘lov va kirish</div>' +
      '<div class="info-card">' +
      '<div class="info-row"><span class="info-label">To‘lov holati</span><span class="info-val">' + esc(P.payment_label) + '</span></div>' +
      '<div class="info-row"><span class="info-label">To‘langan</span><span class="info-val">' + money(P.paid_amount) + ' / ' + money(P.final_price) + '</span></div>' +
      '<div class="info-row"><span class="info-label">Kursga kirish</span><span class="info-val">' + esc(a.label || '—') + '</span></div>' +
      (a.from ? '<div class="info-row"><span class="info-label">Kirish muddati</span><span class="info-val">' + esc(dOnly(a.from)) + ' — ' + esc(a.until ? dOnly(a.until) : '…') + '</span></div>' : '') +
      '</div>' +
      (P.can_upload ? '<div class="card cmy-pay"><div class="cmy-pay-title">To‘lov qilish: ' + money(P.remaining) + '</div>' +
        (cards ? '<div class="cmy-sub">Quyidagi kartalardan biriga o‘tkazing, so‘ng to‘lov chekini (rasm yoki PDF) yuklang:</div>' + cards : '<div class="cmy-sub">Karta raqamlarini admin beradi.</div>') +
        '<label class="btn" for="cmy-file-input">' + (S.uploading ? 'Yuklanmoqda…' : '🧾 To‘lov chekini yuklash') + '</label>' +
        '<input id="cmy-file-input" type="file" accept="image/*,application/pdf" hidden onchange="contractsUi.upload(this)"' + (S.uploading ? ' disabled' : '') + '>' +
        '<div class="cmy-sub">Chekni botga rasm qilib yuborsangiz ham bo‘ladi. Admin tekshirgach sizga xabar keladi.</div></div>' : '') +
      (files ? '<div class="card">' + files + '</div>' : '') +
      (refunds ? '<div class="card">' + refunds + '</div>' : '') +
      (P.refund && P.refund.open ? '<button type="button" class="btn secondary" onclick="contractsUi.refund()">↩️ Pulni qaytarishni so‘rash</button>' +
        '<div class="cmy-sub cmy-center">Darslar mos kelmasa, ' + esc(P.refund.days) + ' kun ichida (' + esc(dt(P.refund.until)) + ' gacha) pulni qaytarishni so‘rash mumkin. Shu davrda darslarni yuklab olish yoki tarqatish taqiqlanadi.</div>' : '');
  }

  function detailHtml() {
    var D = S.detail, c = D.contract;
    if (!c) return '<div class="page">' + head('Shartnoma', 'Shartnomalarim', 'contractsUi.openList()') + '<div class="empty-box">Shartnoma topilmadi.</div></div>';
    var doc = D.doc;
    return '<div class="page">' + head('Shartnoma № ' + c.contract_number, 'Shartnomalarim', 'contractsUi.openList()') +
      (c.is_test ? '<div class="cmy-test">🧪 TEST shartnoma — haqiqiy shartnoma emas.</div>' : '') +
      (c.cancel_reason ? '<div class="cmy-test">Shartnoma bekor qilingan: ' + esc(c.cancel_reason) + ' (' + esc(dt(c.cancelled_at)) + ')</div>' : '') +
      '<div class="info-card">' +
      row('Shartnoma raqami', c.contract_number) + row('Kurs', c.course_title) +
      '<div class="info-row"><span class="info-label">Shartnoma holati</span><span class="info-val">' + statusTag(c) + '</span></div>' +
      row('Tasdiqlangan sana', c.accepted_at ? dt(c.accepted_at) : '—') + row('Shartnoma versiyasi', 'v' + c.version_label) +
      row('Ism-familiya', c.full_name || '—') + row('Tug‘ilgan sanasi', dOnly(c.birth_date)) + row('Telefon raqami', c.phone || '—') +
      row('Summa', money(c.final_price)) +
      '</div>' +
      paymentHtml(D.payment) +
      (doc ? '<button type="button" class="btn" onclick="contractsUi.toggleDoc()">' + (S.showDoc ? 'MATNNI YASHIRISH' : 'SHARTNOMANI TO‘LIQ KO‘RISH') + '</button>' : '') +
      (doc ? '<button type="button" class="btn secondary"' + (S.busy ? ' disabled' : '') + ' onclick="contractsUi.pdf()">' + (S.busy ? 'Tayyorlanmoqda…' : 'PDF YUKLAB OLISH') + '</button>' : '<div class="empty-box">Shartnoma hali tasdiqlanmagan — PDF tasdiqlangandan keyin paydo bo‘ladi.</div>') +
      '<button type="button" class="btn secondary" onclick="contractsUi.toggleHistory()">' + (S.showHistory ? 'TARIXNI YASHIRISH' : 'SHARTNOMA TARIXI') + '</button>' +
      (S.showHistory ? '<div class="card cmy-history">' + (D.history.length ? D.history.map(function (h) { return '<div class="cmy-h"><span>' + esc(dt(h.at)) + (h.by ? ' · ' + esc(h.by) : '') + '</span>' + esc(h.label) + '</div>'; }).join('') : 'Tarix bo‘sh') + '</div>' : '') +
      (S.showDoc && doc ? '<div class="card cmy-doc"><div class="cmy-doc-title">' + esc(doc.title) + '</div><div class="cmy-sub" style="text-align:center">№ ' + esc(doc.contract_number) + ' · v' + esc(doc.version_label) + '</div>' +
        doc.clauses.map(function (cl) { return '<div class="cmy-cl"><b>' + cl.n + '. ' + esc(cl.title) + '</b><p>' + esc(cl.body) + '</p></div>'; }).join('') +
        '<div class="cmy-sub">Elektron shaklda tasdiqlangan · ' + esc(dt(c.accepted_at)) + '<br>Matn hashi: <span class="cmy-hash">' + esc(D.snapshot_hash || '') + '</span></div></div>' : '') +
      '</div>';
    function row(k, v) { return '<div class="info-row"><span class="info-label">' + esc(k) + '</span><span class="info-val">' + esc(v == null ? '—' : v) + '</span></div>'; }
  }

  function openDetail(id) {
    if (window.haptic) window.haptic('light');
    S.showDoc = false; S.showHistory = false;
    setView('<div class="page"><div class="lesson-loading"><div class="spinner"></div><div>Shartnoma yuklanmoqda…</div></div></div>', openList, 'my_contract');
    window.api('/api/contracts/my/' + Number(id), {}).then(function (r) {
      S.detail = r;
      setView(detailHtml(), openList, 'my_contract');
    }).catch(function (e) {
      setView('<div class="page">' + head('Shartnoma', 'Shartnomalarim', 'contractsUi.openList()') + '<div class="empty-box">' + esc(e.message || 'Shartnoma topilmadi') + '</div></div>', openList, 'my_contract');
    });
  }

  function redraw() { setView(detailHtml(), openList, 'my_contract'); }

  window.contractsUi = {
    profileRow: profileRow,
    openList: openList,
    openDetail: openDetail,
    toggleDoc: function () { S.showDoc = !S.showDoc; redraw(); },
    copyCard: function (i) {
      var k = S.detail && S.detail.payment && S.detail.payment.cards[i];
      if (!k) return;
      var num = String(k.card_number).replace(/\s/g, '');
      var done = function () { window.showToast('Karta raqami nusxalandi'); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(num).then(done, function () { window.showAlert(num); });
      else window.showAlert(num);
    },
    upload: function (input) {
      var file = input.files && input.files[0];
      if (!file || S.uploading || !S.detail) return;
      if (file.size > 10 * 1024 * 1024) return window.showAlert('Fayl juda katta (10 MB dan oshmasin).');
      S.uploading = true; redraw();
      var id = S.detail.contract.id;
      var init = ''; try { init = initData; } catch (e) {}
      fetch('/api/contracts/my/' + id + '/receipt', {
        method: 'POST', body: file,
        headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Telegram-Init-Data': init, 'X-File-Name': encodeURIComponent(file.name || 'chek') }
      }).then(function (r) { return r.json().then(function (j) { if (!r.ok || j.ok === false) throw new Error(j.error || 'Yuklab bo‘lmadi'); return j; }); })
        .then(function () { window.showToast('Chek yuborildi. Admin tekshiradi.'); return window.api('/api/contracts/my/' + id, {}); })
        .then(function (r) { S.detail = r; })
        .catch(function (e) { window.showAlert(e.message || 'Chekni yuklab bo‘lmadi. Qayta urinib ko‘ring.'); })
        .then(function () { S.uploading = false; redraw(); });
    },
    openFile: function (fid) {
      window.api('/api/contracts/my/' + S.detail.contract.id + '/file-link', { file_id: fid, disposition: 'inline' }).then(function (r) {
        var abs = location.origin + r.url;
        var t = window.Telegram && window.Telegram.WebApp;
        if (t && t.openLink && t.initData) t.openLink(abs); else window.open(abs, '_blank', 'noopener');
      }).catch(function (e) { window.showAlert(e.message); });
    },
    refund: function () {
      var P = S.detail.payment;
      window.showFormModal('Pulni qaytarishni so‘rash',
        '<p style="font-size:13px;line-height:1.5">Shartnoma bo‘yicha ' + esc(P.refund.days) + ' kun ichida darslar mos kelmasa, to‘lov bir martada qaytariladi va kursga kirish bekor qilinadi. Bu muddatda darslarni yuklab olgan yoki tarqatgan bo‘lsangiz, to‘lov qaytarilmaydi.</p>' +
        '<textarea id="cmy-refund-reason" class="apple-input" rows="4" placeholder="Sababini qisqacha yozing" style="width:100%"></textarea>',
        'Yuborish', async function () {
          var reason = (document.getElementById('cmy-refund-reason') || {}).value || '';
          await window.api('/api/contracts/my/' + S.detail.contract.id + '/refund-request', { reason: reason });
          window.showToast('So‘rov adminga yuborildi');
          S.detail = await window.api('/api/contracts/my/' + S.detail.contract.id, {});
          redraw();
        });
    },
    toggleHistory: function () { S.showHistory = !S.showHistory; redraw(); },
    pdf: function () {
      if (S.busy || !S.detail || !S.detail.contract) return;
      S.busy = true; redraw();
      window.api('/api/contracts/my/' + S.detail.contract.id + '/pdf-link', { disposition: 'attachment' }).then(function (r) {
        var abs = location.origin + r.url;
        var t = window.Telegram && window.Telegram.WebApp;
        // Telegram webview blob yuklashni qo'llamaydi — tashqi brauzerda ochamiz (havola 5 daqiqa amal qiladi)
        if (t && t.openLink && t.initData) t.openLink(abs); else window.open(abs, '_blank', 'noopener');
      }).catch(function (e) { window.showAlert(e.message || 'PDF yuklab bo‘lmadi'); })
        .then(function () { S.busy = false; redraw(); });
    }
  };

  // Bot xabaridagi "Mening shartnomalarim" tugmasi: APP_URL#my-contracts
  if (location.hash === '#my-contracts') {
    var tries = 0;
    var t = setInterval(function () {
      tries++;
      var ready = false; try { ready = Boolean(state && state.telegram_id) && document.querySelector('.screen'); } catch (e) {}
      if (ready) {
        clearInterval(t);
        try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
        if (typeof window.setTab === 'function') window.setTab('profile');
        openList();
      } else if (tries > 40) clearInterval(t);
    }, 500);
  }
})();
