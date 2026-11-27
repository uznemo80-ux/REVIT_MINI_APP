'use strict';
// ======================================================
// Shartnoma matnini yig'ish: versiya bandlari + shartlar + individual shartlar + xaridor
// Natija — o'zgarmas snapshot (JSON + oddiy matn + hash).
// ======================================================
var cryptoUtil = require('./crypto');

var TZ = 'Asia/Tashkent';

function formatMoney(n) {
  var v = Math.round(Number(n) || 0);
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' so‘m';
}

function pad(n) { return String(n).padStart(2, '0'); }

// 'YYYY-MM-DD' yoki Date -> 'DD.MM.YYYY'
function formatDate(d) {
  if (!d) return '';
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) {
    var p = d.slice(0, 10).split('-');
    return p[2] + '.' + p[1] + '.' + p[0];
  }
  var dt = d instanceof Date ? d : new Date(d);
  if (isNaN(dt.getTime())) return '';
  var parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(dt);
  var o = {}; parts.forEach(function (x) { o[x.type] = x.value; });
  return o.day + '.' + o.month + '.' + o.year;
}

function formatDateTime(d) {
  var dt = d instanceof Date ? d : new Date(d);
  if (isNaN(dt.getTime())) return '';
  var parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(dt);
  var o = {}; parts.forEach(function (x) { o[x.type] = x.value; });
  return o.day + '.' + o.month + '.' + o.year + ' ' + o.hour + ':' + o.minute + ':' + o.second + ' (Toshkent vaqti)';
}

function dateOnlyIso(d) {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

// Narx hisobi: individual shartlar versiya shartlaridan ustun
function computePricing(terms, individual) {
  terms = terms || {}; individual = individual || {};
  var price = Number(individual.price != null && individual.price !== '' ? individual.price : terms.price) || 0;
  var pct = Number(individual.discount_percent != null && individual.discount_percent !== '' ? individual.discount_percent : terms.discount_percent) || 0;
  pct = Math.max(0, Math.min(100, pct));
  var amount = Number(individual.discount_amount || 0) || 0;
  var discount = Math.round(price * pct / 100) + Math.max(0, amount);
  var finalPrice = Math.max(0, price - discount);
  var paymentType = individual.payment_type === 'installment' ? 'installment' : 'full';
  return { price: price, discount_percent: pct, discount_amount: amount, discount_total: discount, final_price: finalPrice, payment_type: paymentType };
}

function buildVariables(version, contract, participant) {
  var terms = Object.assign({}, version.terms || {});
  var ind = (contract && contract.individual_terms) || {};
  var pr = computePricing(terms, ind);
  var vars = Object.assign({}, terms);
  if (ind.course_title) vars.course_title = ind.course_title;
  vars.price_formatted = formatMoney(pr.price);
  var fullPrice = Number(terms.full_price) || 0;
  vars.full_price_formatted = formatMoney(fullPrice > 0 ? fullPrice : pr.price);
  if (vars.price_note === undefined) vars.price_note = '';
  if (vars.payment_method === undefined) vars.payment_method = '';
  var withheld = Number(terms.refund_withheld_percent) || 0;
  vars.refund_amount_text = withheld > 0
    ? 'to‘langan summadan ' + withheld + '% ushlab qolinib, qolgan qismi'
    : 'to‘langan summa to‘liq';
  vars.discount_formatted = pr.discount_total > 0
    ? (pr.discount_percent ? pr.discount_percent + '% ' : '') + '(' + formatMoney(pr.discount_total) + ')'
    : 'yo‘q';
  vars.final_price = pr.final_price;
  vars.final_price_formatted = formatMoney(pr.final_price);
  vars.payment_type_label = pr.payment_type === 'installment' ? 'Bo‘lib to‘lash' : 'To‘liq to‘lov (bir martada)';
  var plan = String(ind.installment_plan || '').trim();
  vars.installment_block = pr.payment_type === 'installment'
    ? 'Bo‘lib to‘lash shartlari: ' + (terms.installment_terms || '') + (plan ? '\nTo‘lov jadvali: ' + plan : '')
    : '';
  vars.contract_number = (contract && contract.contract_number) || '[shartnoma raqami]';
  vars.contract_date = formatDate((contract && contract.accepted_at) || new Date());
  if (participant) {
    vars.buyer_full_name = [participant.last_name, participant.first_name].filter(Boolean).join(' ');
    vars.buyer_birth_date = formatDate(dateOnlyIso(participant.birth_date));
    vars.buyer_phone = participant.phone || '';
    vars.buyer_email = participant.email || '';
  } else {
    vars.buyer_full_name = '[Xaridor F.I.Sh.]';
    vars.buyer_birth_date = '[tug‘ilgan sana]';
    vars.buyer_phone = '[telefon]';
    vars.buyer_email = '';
  }
  return { vars: vars, pricing: pr };
}

var VAR_RE = /\{\{\s*([a-z0-9_]+)\s*\}\}/gi;

function fill(text, vars, missing) {
  // Ikki marta: shartlar ichida ham o'zgaruvchi bo'lishi mumkin (masalan privacy_policy)
  var out = String(text || '');
  for (var pass = 0; pass < 2; pass++) {
    out = out.replace(VAR_RE, function (m, k) {
      if (vars[k] === '') return '';
      if (vars[k] === undefined || vars[k] === null) {
        if (missing) missing[k] = true;
        return '[' + k + ']';
      }
      return String(vars[k]);
    });
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function listVariables(clauses) {
  var set = {};
  (clauses || []).forEach(function (c) {
    String((c.title || '') + ' ' + (c.body || '')).replace(VAR_RE, function (m, k) { set[k] = true; return m; });
  });
  return Object.keys(set).sort();
}

// Asosiy funksiya: ko'rsatiladigan (va tasdiqlanadigan) hujjat
function renderDocument(version, contract, participant) {
  var built = buildVariables(version, contract, participant);
  var missing = {};
  var clauses = (Array.isArray(version.clauses) ? version.clauses : []).map(function (c, i) {
    return {
      n: i + 1,
      key: c.key,
      title: fill(c.title, built.vars, missing),
      body: fill(c.body, built.vars, missing)
    };
  });
  var doc = {
    title: version.title,
    template_code: version.template_code || null,
    version_id: version.id || null,
    version_label: version.version_label,
    contract_number: built.vars.contract_number,
    city: built.vars.city || '',
    course_title: built.vars.course_title || '',
    pricing: built.pricing,
    full_price: Number((version.terms || {}).full_price) || null,
    access_period_days: Number(built.vars.access_period_days) || null,
    buyer: participant ? {
      first_name: participant.first_name, last_name: participant.last_name,
      birth_date: dateOnlyIso(participant.birth_date), phone: participant.phone, email: participant.email || null
    } : null,
    seller_name: built.vars.seller_name || '',
    clauses: clauses,
    is_test: Boolean(contract && contract.is_test)
  };
  var contentHash = cryptoUtil.sha256(cryptoUtil.stableStringify(doc));
  return { doc: doc, hash: contentHash, missing: Object.keys(missing) };
}

function documentToText(doc) {
  var lines = [];
  lines.push(String(doc.title || '').toUpperCase());
  lines.push('Shartnoma № ' + doc.contract_number + ' · Versiya ' + doc.version_label);
  if (doc.city) lines.push(doc.city);
  lines.push('');
  doc.clauses.forEach(function (c) {
    lines.push(c.n + '. ' + c.title);
    lines.push(c.body);
    lines.push('');
  });
  return lines.join('\n').trim();
}

function privacyPolicyText(version) {
  var vars = Object.assign({}, version.terms || {});
  return fill(vars.privacy_policy || 'Maxfiylik siyosati matni hali kiritilmagan.', vars, null);
}

// Versiya tarkibining hashi (draftdan chiqishda muzlatiladi)
function versionContentHash(v) {
  return cryptoUtil.sha256(cryptoUtil.stableStringify({ title: v.title, clauses: v.clauses || [], terms: v.terms || {} }));
}

// Ikki versiya orasidagi farq: qo'shilgan / o'chirilgan / o'zgargan bandlar va shartlar
function diffVersions(oldV, newV) {
  var oldC = {}, newC = {};
  ((oldV && oldV.clauses) || []).forEach(function (c, i) { oldC[c.key] = { c: c, i: i }; });
  ((newV && newV.clauses) || []).forEach(function (c, i) { newC[c.key] = { c: c, i: i }; });
  var added = [], removed = [], changed = [], moved = [];
  Object.keys(newC).forEach(function (k) {
    if (!oldC[k]) { added.push({ key: k, title: newC[k].c.title }); return; }
    var a = oldC[k].c, b = newC[k].c;
    if (a.title !== b.title || a.body !== b.body || Boolean(a.requires_legal_review) !== Boolean(b.requires_legal_review)) {
      changed.push({ key: k, title: b.title, before: { title: a.title, body: a.body }, after: { title: b.title, body: b.body } });
    }
    if (oldC[k].i !== newC[k].i) moved.push({ key: k, from: oldC[k].i + 1, to: newC[k].i + 1 });
  });
  Object.keys(oldC).forEach(function (k) { if (!newC[k]) removed.push({ key: k, title: oldC[k].c.title }); });
  var terms = [];
  var ot = (oldV && oldV.terms) || {}, nt = (newV && newV.terms) || {};
  var keys = {}; Object.keys(ot).concat(Object.keys(nt)).forEach(function (k) { keys[k] = true; });
  Object.keys(keys).sort().forEach(function (k) {
    if (cryptoUtil.stableStringify(ot[k]) !== cryptoUtil.stableStringify(nt[k])) terms.push({ key: k, before: ot[k] === undefined ? null : ot[k], after: nt[k] === undefined ? null : nt[k] });
  });
  if (oldV && newV && oldV.title !== newV.title) terms.unshift({ key: '__title', before: oldV.title, after: newV.title });
  return { added: added, removed: removed, changed: changed, moved: moved, terms: terms };
}

module.exports = {
  renderDocument: renderDocument, documentToText: documentToText, computePricing: computePricing,
  formatMoney: formatMoney, formatDate: formatDate, formatDateTime: formatDateTime, privacyPolicyText: privacyPolicyText,
  versionContentHash: versionContentHash, diffVersions: diffVersions, listVariables: listVariables, dateOnlyIso: dateOnlyIso
};
