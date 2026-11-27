'use strict';
// ======================================================
// Shartnoma moduli — biznes mantiq (HTTP route'lar va Telegram bot shu yerdan foydalanadi)
// Barcha SQL parametrlangan ($1, $2). Xom tokenlar hech qachon saqlanmaydi va loglanmaydi.
// ======================================================
var cu = require('./crypto');
var render = require('./render');
var pdf = require('./pdf');
var otp = require('./otp');
var validate = require('./validate');

function ServiceError(status, message, extra) {
  var e = new Error(message);
  e.status = status;
  e.expose = true;
  if (extra) e.extra = extra;
  return e;
}

var STATUS_LABELS = {
  created: 'Yuborilgan', viewed: 'Ko‘rilgan', objected: 'E’tiroz bildirilgan', accepted: 'Tasdiqlangan',
  rejected: 'Rad etilgan', cancelled: 'Bekor qilingan', expired: 'Muddati o‘tgan'
};
var PAYMENT_LABELS = { unpaid: 'To‘lanmagan', partial: 'Qisman to‘langan', paid: 'To‘langan', refunded: 'Qaytarilgan' };
var ACCESS_LABELS = { none: 'Berilmagan', granted: 'Berilgan', revoked: 'Bekor qilingan' };
var VERSION_LABELS = { draft: 'Qoralama (Draft)', legal_review: 'Yurist tekshiruvida', approved: 'Tasdiqlangan', active: 'Faol', retired: 'Eskirgan' };

// Mijozga ko'rinadigan tarix hodisalari
var CUSTOMER_EVENTS = {
  contract_created: 'Shartnoma tayyorlandi va yuborildi',
  contract_viewed: 'Shartnoma havolasi ochildi',
  participant_saved: 'Shaxsiy ma’lumotlar kiritildi',
  otp_verified: 'Telefon raqami tasdiqlandi',
  contract_accepted: 'Shartnoma elektron shaklda tasdiqlandi',
  objection_created: 'E’tiroz yoki taklif yuborildi',
  objection_replied: 'Admin e’tirozga javob berdi',
  payment_recorded: 'To‘lov qayd etildi',
  installment_agreed: 'Bo‘lib to‘lash shartlari kelishildi',
  access_granted: 'Kursga kirish huquqi berildi',
  contract_cancelled: 'Shartnoma bekor qilindi',
  telegram_linked: 'Shartnoma Telegram kabinetiga ulandi',
  receipt_uploaded: 'To‘lov cheki yuborildi',
  payment_confirmed: 'To‘lov tasdiqlandi',
  receipt_rejected: 'To‘lov cheki rad etildi',
  refund_requested: 'Pulni qaytarish so‘raldi',
  refund_request_rejected: 'Pulni qaytarish so‘roviga javob berildi',
  refund_receipt_uploaded: 'Pul qaytarilgani haqidagi chek yuklandi',
  refund_completed: 'Pul qaytarildi va shartnoma bekor qilindi',
  access_revoked: 'Kursga kirish bekor qilindi'
};

module.exports = function createService(deps) {
  var pool = deps.pool;
  var cfg = deps.cfg;
  var notifyAdmin = deps.notifyAdmin || function () { return Promise.resolve(); };
  var sendTelegram = deps.sendTelegram || null;

  // ----------------------------------------------------
  // Umumiy yordamchilar
  // ----------------------------------------------------
  async function tx(fn) {
    var client = await pool.connect();
    try {
      await client.query('BEGIN');
      var out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (rb) {}
      if (e && e.code === 'P0001' && /CONTRACT_IMMUTABLE/.test(e.message)) {
        throw ServiceError(409, e.message.replace(/^CONTRACT_IMMUTABLE:\s*/, ''));
      }
      throw e;
    } finally {
      client.release();
    }
  }

  async function audit(db, a) {
    var actor = a.actor || { type: 'system' };
    await (db || pool).query(
      `INSERT INTO contract_audit_logs (actor_type, actor_id, actor_name, contract_id, version_id, action, details, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [actor.type, actor.id || null, actor.name || null, a.contract_id || null, a.version_id || null, a.action,
        JSON.stringify(a.details || {}), a.ip ? String(a.ip).slice(0, 64) : null]
    );
  }

  // To'lov cheklari, tasdiqlash va qaytarish (payments.js) — umumiy yordamchilar bilan
  var payments = require('./payments')({
    pool: pool, cfg: cfg, ServiceError: ServiceError,
    tx: function (fn) { return tx(fn); }, audit: function (db, a) { return audit(db, a); },
    adminActor: function (a) { return adminActor(a); }, requireSuper: function (a, w) { return requireSuper(a, w); },
    recomputePayment: function (db, id) { return recomputePayment(db, id); },
    notifyAdmin: function (t) { return Promise.resolve(notifyAdmin(t)); },
    sendTelegram: sendTelegram ? function (id, t, x) { return Promise.resolve(sendTelegram(id, t, x)); } : null,
    onReceipt: deps.onReceipt || null
  });

  function adminActor(admin) {
    return { type: 'admin', id: admin && admin.telegram_id ? Number(admin.telegram_id) : null, name: (admin && admin.first_name) || 'admin', role: admin && admin.role };
  }

  function isSuper(admin) {
    return Boolean(admin) && (String(admin.role) === 'super_admin' || (cfg.adminTelegramId && String(admin.telegram_id) === cfg.adminTelegramId));
  }

  function requireSuper(admin, what) {
    if (!isSuper(admin)) throw ServiceError(403, (what || 'Bu amal') + ' faqat super admin uchun.');
  }

  function linkFor(token) {
    // Token URL fragmentida (#): serverga ham, Railway HTTP loglariga ham yetib bormaydi
    return (cfg.publicBaseUrl || '') + '/contract#' + token;
  }

  function customerMessage(link) {
    return 'Assalomu alaykum! INTPRO kursiga ro‘yxatdan o‘tishdan oldin elektron shartnomamiz bilan tanishib chiqishingizni so‘raymiz.\n\n' +
      'Quyidagi havola orqali shartnomani o‘qib, shartlarga rozilik bildirishingiz mumkin:\n' + link + '\n\n' +
      'Shartnomani tasdiqlaganingizdan so‘ng, admin to‘lov va ro‘yxatdan o‘tish jarayonini yakunlaydi.';
  }

  async function getVersionRow(db, id) {
    var r = await (db || pool).query(
      `SELECT v.*, t.code AS template_code, t.title AS template_title, t.course_id AS template_course_id
       FROM contract_versions v JOIN contract_templates t ON t.id = v.template_id WHERE v.id = $1`, [Number(id)]);
    return r.rows[0] || null;
  }

  async function getReviews(db, versionId) {
    var r = await (db || pool).query('SELECT clause_key, reviewer_name, note, reviewed_at FROM contract_clause_reviews WHERE version_id = $1 ORDER BY id', [versionId]);
    return r.rows;
  }

  function pendingLegal(version, reviews) {
    var done = {};
    (reviews || []).forEach(function (r) { done[r.clause_key] = true; });
    return (version.clauses || []).filter(function (c) { return c.requires_legal_review && !done[c.key]; })
      .map(function (c) { return { key: c.key, title: c.title, legal_category: c.legal_category }; });
  }

  // ====================================================
  // SHABLON VA VERSIYALAR
  // ====================================================
  async function listTemplates() {
    var t = await pool.query(
      `SELECT t.*, c.title AS course_name,
              (SELECT row_to_json(x) FROM (SELECT id, version_label, status FROM contract_versions WHERE template_id = t.id AND status = 'active') x) AS active_version,
              (SELECT count(*)::int FROM contract_versions WHERE template_id = t.id) AS versions_count,
              (SELECT count(*)::int FROM contracts WHERE template_id = t.id) AS contracts_count
       FROM contract_templates t LEFT JOIN courses c ON c.id = t.course_id
       ORDER BY t.status, t.id`);
    return t.rows;
  }

  async function getTemplate(id) {
    var t = await pool.query('SELECT t.*, c.title AS course_name FROM contract_templates t LEFT JOIN courses c ON c.id = t.course_id WHERE t.id = $1', [Number(id)]);
    if (!t.rows.length) throw ServiceError(404, 'Shablon topilmadi');
    var v = await pool.query(
      `SELECT v.id, v.version_label, v.major, v.minor, v.status, v.title, v.parent_version_id, v.change_note, v.change_summary,
              v.created_by_name, v.created_at, v.submitted_at, v.approved_at, v.activated_at, v.retired_at, v.content_hash,
              (SELECT version_label FROM contract_versions p WHERE p.id = v.parent_version_id) AS parent_label,
              (SELECT count(*)::int FROM contracts WHERE version_id = v.id) AS contracts_count
       FROM contract_versions v WHERE v.template_id = $1 ORDER BY v.major DESC, v.minor DESC`, [Number(id)]);
    return { template: t.rows[0], versions: v.rows };
  }

  async function createTemplate(input, admin) {
    var code = String(input.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    var title = String(input.title || '').trim();
    if (!code || code.length < 2) throw ServiceError(400, 'Shablon kodi kamida 2 belgi (A-Z, 0-9)');
    if (!title) throw ServiceError(400, 'Shablon nomini kiriting');
    var seed = require('./seedTemplate');
    return tx(async function (db) {
      var dup = await db.query('SELECT 1 FROM contract_templates WHERE code = $1', [code]);
      if (dup.rows.length) throw ServiceError(409, 'Bu kod bilan shablon allaqachon bor');
      var t = await db.query('INSERT INTO contract_templates (code, title, description, course_id, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *',
        [code, title, input.description || null, input.course_id ? Number(input.course_id) : null, adminActor(admin).id]);
      var v = await db.query(
        `INSERT INTO contract_versions (template_id, major, minor, version_label, status, title, clauses, terms, change_note, created_by, created_by_name)
         VALUES ($1, 1, 0, '1.0', 'draft', $2, $3, $4, 'Yangi shablon', $5, $6) RETURNING id`,
        [t.rows[0].id, title, JSON.stringify(seed.DEFAULT_CLAUSES), JSON.stringify(seed.DEFAULT_TERMS), adminActor(admin).id, adminActor(admin).name]);
      await audit(db, { actor: adminActor(admin), version_id: v.rows[0].id, action: 'template_created', details: { code: code } });
      return { template: t.rows[0], version_id: v.rows[0].id };
    });
  }

  async function getVersion(id) {
    var v = await getVersionRow(null, id);
    if (!v) throw ServiceError(404, 'Versiya topilmadi');
    var reviews = await getReviews(null, v.id);
    var parent = v.parent_version_id ? await getVersionRow(null, v.parent_version_id) : null;
    return {
      version: v,
      reviews: reviews,
      pending_legal: pendingLegal(v, reviews),
      diff: parent ? render.diffVersions(parent, v) : null,
      parent_label: parent ? parent.version_label : null,
      variables: render.listVariables(v.clauses)
    };
  }

  async function createVersionFrom(fromId, bump, admin) {
    return tx(async function (db) {
      var src = await getVersionRow(db, fromId);
      if (!src) throw ServiceError(404, 'Versiya topilmadi');
      var draft = await db.query("SELECT version_label FROM contract_versions WHERE template_id = $1 AND status = 'draft' LIMIT 1", [src.template_id]);
      if (draft.rows.length) throw ServiceError(409, 'Bu shablonda tugallanmagan qoralama bor (v' + draft.rows[0].version_label + '). Avval uni yakunlang yoki o‘chiring.');
      var mx = await db.query('SELECT max(major) AS ma FROM contract_versions WHERE template_id = $1', [src.template_id]);
      var major, minor;
      if (bump === 'major') {
        major = Number(mx.rows[0].ma) + 1; minor = 0;
      } else {
        major = Number(mx.rows[0].ma);
        var mn = await db.query('SELECT max(minor) AS mi FROM contract_versions WHERE template_id = $1 AND major = $2', [src.template_id, major]);
        minor = Number(mn.rows[0].mi) + 1;
      }
      var label = major + '.' + minor;
      var r = await db.query(
        `INSERT INTO contract_versions (template_id, major, minor, version_label, parent_version_id, status, title, clauses, terms, change_note, created_by, created_by_name)
         VALUES ($1,$2,$3,$4,$5,'draft',$6,$7,$8,$9,$10,$11) RETURNING id`,
        [src.template_id, major, minor, label, src.id, src.title, JSON.stringify(src.clauses), JSON.stringify(src.terms),
          null, adminActor(admin).id, adminActor(admin).name]);
      await audit(db, { actor: adminActor(admin), version_id: r.rows[0].id, action: 'version_created', details: { from: src.version_label, to: label } });
      return { version_id: r.rows[0].id, version_label: label };
    });
  }

  async function updateDraft(id, input, admin) {
    var cl = validate.clauses(input.clauses);
    if (!cl.ok) throw ServiceError(400, cl.error);
    var tm = validate.terms(input.terms || {});
    if (!tm.ok) throw ServiceError(400, tm.error);
    var title = String(input.title || '').trim();
    if (!title) throw ServiceError(400, 'Shartnoma sarlavhasini kiriting');
    return tx(async function (db) {
      var v = await getVersionRow(db, id);
      if (!v) throw ServiceError(404, 'Versiya topilmadi');
      if (v.status !== 'draft') throw ServiceError(409, 'Faqat qoralama (Draft) versiyani tahrirlash mumkin. O‘zgartirish uchun yangi versiya yarating.');
      if (input.expected_updated_at && new Date(input.expected_updated_at).getTime() !== new Date(v.updated_at).getTime()) {
        throw ServiceError(409, 'Bu versiya boshqa oynada o‘zgartirilgan. Sahifani yangilang.');
      }
      var parent = v.parent_version_id ? await getVersionRow(db, v.parent_version_id) : null;
      var next = { title: title, clauses: cl.value, terms: tm.value };
      var diff = parent ? render.diffVersions(parent, next) : render.diffVersions(v, next);
      var summary = parent ? {
        added: diff.added.map(function (x) { return x.key; }), removed: diff.removed.map(function (x) { return x.key; }),
        changed: diff.changed.map(function (x) { return x.key; }), moved: diff.moved.map(function (x) { return x.key; }),
        terms: diff.terms.map(function (x) { return x.key; })
      } : {};
      var r = await db.query(
        `UPDATE contract_versions SET title = $2, clauses = $3, terms = $4, change_note = $5, change_summary = $6 WHERE id = $1 RETURNING updated_at`,
        [v.id, title, JSON.stringify(cl.value), JSON.stringify(tm.value), input.change_note ? String(input.change_note).slice(0, 2000) : v.change_note, JSON.stringify(summary)]);
      var own = render.diffVersions(v, next);
      await audit(db, {
        actor: adminActor(admin), version_id: v.id, action: 'version_draft_saved',
        details: { added: own.added.map(function (x) { return x.key; }), removed: own.removed.map(function (x) { return x.key; }),
          changed: own.changed.map(function (x) { return x.key; }), moved: own.moved.length, terms: own.terms.map(function (x) { return x.key; }) }
      });
      return { ok: true, updated_at: r.rows[0].updated_at };
    });
  }

  async function deleteDraft(id, admin) {
    return tx(async function (db) {
      var v = await getVersionRow(db, id);
      if (!v) throw ServiceError(404, 'Versiya topilmadi');
      if (v.status !== 'draft') throw ServiceError(409, 'Faqat qoralamani o‘chirish mumkin');
      var used = await db.query('SELECT 1 FROM contracts WHERE version_id = $1 LIMIT 1', [v.id]);
      if (used.rows.length) throw ServiceError(409, 'Bu qoralamadan test shartnomalar yaratilgan — o‘chirib bo‘lmaydi');
      var logged = await db.query('SELECT 1 FROM contract_audit_logs WHERE version_id = $1 LIMIT 1', [v.id]);
      if (logged.rows.length) {
        // Audit yozuvlari versiyaga bog'langan (RESTRICT) — o'chirish o'rniga eskirgan deb belgilaymiz
        throw ServiceError(409, 'Bu qoralama tarixda qayd etilgan, uni o‘chirib bo‘lmaydi. Kerak bo‘lmasa, shunchaki tahrirlashda davom eting.');
      }
      await db.query('DELETE FROM contract_versions WHERE id = $1', [v.id]);
      return { ok: true };
    });
  }

  async function submitForReview(id, admin) {
    return tx(async function (db) {
      var v = await getVersionRow(db, id);
      if (!v) throw ServiceError(404, 'Versiya topilmadi');
      if (v.status !== 'draft') throw ServiceError(409, 'Versiya allaqachon qoralama emas');
      var cl = validate.clauses(v.clauses);
      if (!cl.ok) throw ServiceError(400, cl.error);
      var preview = render.renderDocument(v, null, null);
      var unknown = preview.missing.filter(function (k) { return k.indexOf('buyer_') !== 0; });
      if (unknown.length) throw ServiceError(400, 'Matnda qiymati berilmagan o‘zgaruvchilar bor: ' + unknown.join(', '));
      var hash = render.versionContentHash(v);
      await db.query("UPDATE contract_versions SET status = 'legal_review', content_hash = $2, submitted_at = NOW(), submitted_by = $3 WHERE id = $1",
        [v.id, hash, adminActor(admin).id]);
      await audit(db, { actor: adminActor(admin), version_id: v.id, action: 'version_submitted', details: { version: v.version_label, content_hash: hash } });
      return { ok: true, content_hash: hash };
    });
  }

  async function returnToDraft(id, admin) {
    requireSuper(admin, 'Versiyani qoralamaga qaytarish');
    return tx(async function (db) {
      var v = await getVersionRow(db, id);
      if (!v) throw ServiceError(404, 'Versiya topilmadi');
      if (v.status !== 'legal_review') throw ServiceError(409, 'Faqat yurist tekshiruvidagi versiyani qaytarish mumkin');
      var rv = await db.query('SELECT 1 FROM contract_clause_reviews WHERE version_id = $1 LIMIT 1', [v.id]);
      if (rv.rows.length) throw ServiceError(409, 'Bandlarga yurist belgisi qo‘yilgan — yangi versiya yarating');
      var used = await db.query('SELECT 1 FROM contracts WHERE version_id = $1 LIMIT 1', [v.id]);
      if (used.rows.length) throw ServiceError(409, 'Bu versiyadan shartnoma yaratilgan — yangi versiya yarating');
      // Trigger draftdan chiqqan versiyani muzlatadi; qaytarish uchun nusxa olamiz va eskisini eskirgan qilamiz
      await db.query("UPDATE contract_versions SET status = 'retired', retired_at = NOW() WHERE id = $1", [v.id]);
      await audit(db, { actor: adminActor(admin), version_id: v.id, action: 'version_withdrawn', details: { version: v.version_label } });
      return { ok: true };
    }).then(function () { return createVersionFrom(id, 'minor', admin); });
  }

  async function markClauseReviewed(id, clauseKey, note, admin) {
    requireSuper(admin, 'Yuridik tekshiruv belgisini qo‘yish');
    return tx(async function (db) {
      var v = await getVersionRow(db, id);
      if (!v) throw ServiceError(404, 'Versiya topilmadi');
      if (v.status !== 'legal_review') throw ServiceError(409, 'Yuridik belgi faqat “Yurist tekshiruvida” holatida qo‘yiladi');
      var clause = (v.clauses || []).find(function (c) { return c.key === clauseKey; });
      if (!clause) throw ServiceError(404, 'Band topilmadi');
      var reviewer = String(note && note.reviewer || '').trim() || adminActor(admin).name;
      await db.query(
        'INSERT INTO contract_clause_reviews (version_id, clause_key, reviewed_by, reviewer_name, note) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (version_id, clause_key) DO NOTHING',
        [v.id, clauseKey, adminActor(admin).id, reviewer.slice(0, 255), note && note.text ? String(note.text).slice(0, 2000) : null]);
      await audit(db, { actor: adminActor(admin), version_id: v.id, action: 'clause_legal_reviewed', details: { clause: clauseKey, reviewer: reviewer } });
      return { ok: true };
    });
  }

  async function approveVersion(id, admin) {
    requireSuper(admin, 'Versiyani tasdiqlash');
    return tx(async function (db) {
      var v = await getVersionRow(db, id);
      if (!v) throw ServiceError(404, 'Versiya topilmadi');
      if (v.status !== 'legal_review') throw ServiceError(409, 'Faqat yurist tekshiruvidagi versiyani tasdiqlash mumkin');
      var pending = pendingLegal(v, await getReviews(db, v.id));
      if (pending.length) {
        throw ServiceError(409, 'Yurist tekshiruvidan o‘tmagan bandlar bor: ' + pending.map(function (p) { return p.title; }).join('; '), { pending_legal: pending });
      }
      await db.query("UPDATE contract_versions SET status = 'approved', approved_at = NOW(), approved_by = $2 WHERE id = $1", [v.id, adminActor(admin).id]);
      await audit(db, { actor: adminActor(admin), version_id: v.id, action: 'version_approved', details: { version: v.version_label } });
      return { ok: true };
    });
  }

  async function activateVersion(id, admin) {
    requireSuper(admin, 'Versiyani faollashtirish');
    return tx(async function (db) {
      var v = await getVersionRow(db, id);
      if (!v) throw ServiceError(404, 'Versiya topilmadi');
      if (v.status !== 'approved') throw ServiceError(409, 'Faqat tasdiqlangan versiyani faollashtirish mumkin');
      var pending = pendingLegal(v, await getReviews(db, v.id));
      if (pending.length) throw ServiceError(409, 'Yurist tekshiruvidan o‘tmagan bandlar bor', { pending_legal: pending });
      var prev = await db.query("UPDATE contract_versions SET status = 'retired', retired_at = NOW() WHERE template_id = $1 AND status = 'active' RETURNING version_label", [v.template_id]);
      await db.query("UPDATE contract_versions SET status = 'active', activated_at = NOW(), activated_by = $2 WHERE id = $1", [v.id, adminActor(admin).id]);
      await audit(db, { actor: adminActor(admin), version_id: v.id, action: 'version_activated',
        details: { version: v.version_label, retired: prev.rows.map(function (r) { return r.version_label; }) } });
      return { ok: true };
    });
  }

  async function previewVersion(id, sample) {
    var v = await getVersionRow(null, id);
    if (!v) throw ServiceError(404, 'Versiya topilmadi');
    var fake = {
      contract_number: (cfg.numberPrefix || 'INTPRO') + '-NAMUNA',
      individual_terms: sample && sample.individual_terms ? sample.individual_terms : {},
      is_test: true
    };
    var participant = sample && sample.with_buyer ? { first_name: 'Ism', last_name: 'Familiya', birth_date: '1990-01-01', phone: '+998901234567' } : null;
    var r = render.renderDocument(v, fake, participant);
    return { doc: r.doc, hash: r.hash, missing: r.missing, status: v.status, privacy_policy: render.privacyPolicyText(v) };
  }

  async function previewVersionPdf(id) {
    var p = await previewVersion(id, { with_buyer: true });
    return pdf.generatePdf(p.doc, { contentHash: p.hash, watermark: 'NAMUNA — ' + (VERSION_LABELS[p.status] || p.status).toUpperCase() });
  }

  // ====================================================
  // INDIVIDUAL SHARTNOMALAR (ADMIN)
  // ====================================================
  async function nextNumber(db, isTest) {
    var n = await db.query("SELECT nextval('contract_number_seq') AS n");
    var year = new Date().getFullYear();
    return cfg.numberPrefix + '-' + (isTest ? 'TEST-' : '') + year + '-' + String(n.rows[0].n).padStart(6, '0');
  }

  async function findUserByTelegram(db, tgId) {
    if (!tgId) return null;
    var r = await (db || pool).query('SELECT id, telegram_id, first_name, last_name, username, phone FROM users WHERE telegram_id = $1', [String(tgId)]);
    return r.rows[0] || null;
  }

  async function createContract(input, admin) {
    input = input || {};
    var versionId = Number(input.version_id);
    if (!versionId) throw ServiceError(400, 'Shartnoma versiyasini tanlang');
    var channel = ['telegram', 'instagram', 'other'].indexOf(input.channel) !== -1 ? input.channel : 'other';
    var paymentType = input.payment_type === 'installment' ? 'installment' : 'full';
    var price = input.price === undefined || input.price === null || input.price === '' ? null : Number(String(input.price).replace(/\s/g, ''));
    if (price !== null && (!isFinite(price) || price < 0 || price > 1e11)) throw ServiceError(400, 'Narx noto‘g‘ri');
    var pct = input.discount_percent === undefined || input.discount_percent === '' || input.discount_percent === null ? null : Number(input.discount_percent);
    if (pct !== null && (!isFinite(pct) || pct < 0 || pct > 100)) throw ServiceError(400, 'Chegirma 0–100% oralig‘ida bo‘lsin');
    var tgId = input.telegram_id ? String(input.telegram_id).replace(/\D/g, '') : null;
    var installmentPlan = paymentType === 'installment' ? String(input.installment_plan || '').trim().slice(0, 2000) : '';

    return tx(async function (db) {
      var v = await getVersionRow(db, versionId);
      if (!v) throw ServiceError(404, 'Versiya topilmadi');
      var isTest;
      if (cfg.isTest) {
        isTest = true; // test rejimida HAR DOIM test shartnoma
        if (v.status === 'retired') throw ServiceError(409, 'Eskirgan versiyadan shartnoma yaratib bo‘lmaydi');
      } else {
        isTest = Boolean(input.is_test);
        if (!isTest && v.status !== 'active') throw ServiceError(409, 'Haqiqiy shartnoma faqat FAOL versiyadan yaratiladi. Draft/tekshiruvdagi versiyadan faqat test shartnoma mumkin.');
        if (v.status === 'retired') throw ServiceError(409, 'Eskirgan versiyadan shartnoma yaratib bo‘lmaydi');
      }
      var types = Array.isArray(v.terms.payment_types) ? v.terms.payment_types : ['full', 'installment'];
      if (types.indexOf(paymentType) === -1) throw ServiceError(400, 'Bu versiyada tanlangan to‘lov turi yo‘q');

      var user = tgId ? await findUserByTelegram(db, tgId) : (input.user_id ? (await db.query('SELECT id, telegram_id FROM users WHERE id = $1', [Number(input.user_id)])).rows[0] : null);
      if (input.user_id && !user) throw ServiceError(404, 'Foydalanuvchi topilmadi');
      if (user && !tgId) tgId = String(user.telegram_id);

      var individual = { payment_type: paymentType };
      if (price !== null) individual.price = price;
      if (pct !== null) individual.discount_percent = pct;
      if (installmentPlan) individual.installment_plan = installmentPlan;

      var number = await nextNumber(db, isTest);
      var token = cu.newToken(32);
      var courseTitle = (v.terms && v.terms.course_title) || v.template_title;
      var r = await db.query(
        `INSERT INTO contracts (contract_number, template_id, version_id, course_id, course_title, user_id, telegram_id, is_test, channel,
                                individual_terms, token_hash, token_expires_at, replaces_contract_id, created_by, created_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, NOW() + ($12 || ' days')::interval, $13, $14, $15) RETURNING id, contract_number, token_expires_at`,
        [number, v.template_id, v.id, v.template_course_id, courseTitle, user ? user.id : null, tgId, isTest, channel,
          JSON.stringify(individual), cu.sha256(token), String(cfg.linkTtlDays), input.replaces_contract_id || null,
          adminActor(admin).id, adminActor(admin).name]);
      var c = r.rows[0];
      if (input.prefill_participant) {
        var pp = input.prefill_participant;
        await db.query(
          `INSERT INTO contract_participants (contract_id, first_name, last_name, birth_date, phone, email, telegram_id, user_id, privacy_consent_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [c.id, pp.first_name, pp.last_name, pp.birth_date, pp.phone, pp.email || null, tgId, user ? user.id : null, pp.privacy_consent_at]);
      }
      await audit(db, {
        actor: adminActor(admin), contract_id: c.id, version_id: v.id, action: 'contract_created',
        details: { number: number, version: v.version_label, channel: channel, is_test: isTest, payment_type: paymentType,
          price: individual.price, discount_percent: individual.discount_percent, telegram_linked: Boolean(user) }
      });
      var link = linkFor(token);
      return {
        contract: { id: c.id, contract_number: c.contract_number, token_expires_at: c.token_expires_at, is_test: isTest, version_label: v.version_label },
        link: link,
        message_text: customerMessage(link),
        telegram_user: user ? { id: user.id, telegram_id: String(user.telegram_id) } : null,
        warning: v.status !== 'active' ? 'Versiya v' + v.version_label + ' faol emas (' + (VERSION_LABELS[v.status] || v.status) + '). Bu faqat TEST shartnoma.' : null
      };
    });
  }

  async function regenerateLink(id, admin) {
    var token = cu.newToken(32);
    return tx(async function (db) {
      var c = (await db.query('SELECT id, status, contract_number FROM contracts WHERE id = $1 FOR UPDATE', [Number(id)])).rows[0];
      if (!c) throw ServiceError(404, 'Shartnoma topilmadi');
      if (c.status === 'cancelled') throw ServiceError(409, 'Bekor qilingan shartnoma uchun havola yaratilmaydi');
      await db.query("UPDATE contracts SET token_hash = $2, token_revoked_at = NULL, token_expires_at = NOW() + ($3 || ' days')::interval, status = CASE WHEN status = 'expired' THEN 'created' ELSE status END WHERE id = $1",
        [c.id, cu.sha256(token), String(cfg.linkTtlDays)]);
      await audit(db, { actor: adminActor(admin), contract_id: c.id, action: 'link_regenerated', details: {} });
      var link = linkFor(token);
      return { link: link, message_text: customerMessage(link) };
    });
  }

  async function revokeLink(id, admin) {
    return tx(async function (db) {
      var r = await db.query('UPDATE contracts SET token_revoked_at = NOW() WHERE id = $1 AND token_revoked_at IS NULL RETURNING id', [Number(id)]);
      if (!r.rows.length) throw ServiceError(404, 'Shartnoma topilmadi yoki havola allaqachon bekor qilingan');
      await audit(db, { actor: adminActor(admin), contract_id: Number(id), action: 'link_revoked', details: {} });
      return { ok: true };
    });
  }

  async function cancelContract(id, reason, admin) {
    reason = String(reason || '').trim();
    if (reason.length < 3) throw ServiceError(400, 'Bekor qilish sababini yozing');
    return tx(async function (db) {
      var c = (await db.query('SELECT id, status, access_status FROM contracts WHERE id = $1 FOR UPDATE', [Number(id)])).rows[0];
      if (!c) throw ServiceError(404, 'Shartnoma topilmadi');
      if (c.status === 'cancelled') throw ServiceError(409, 'Shartnoma allaqachon bekor qilingan');
      if (c.status === 'accepted') requireSuper(admin, 'Tasdiqlangan shartnomani bekor qilish');
      await db.query("UPDATE contracts SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = $2, cancel_reason = $3, token_revoked_at = COALESCE(token_revoked_at, NOW()) WHERE id = $1",
        [c.id, adminActor(admin).id, reason.slice(0, 1000)]);
      await audit(db, { actor: adminActor(admin), contract_id: c.id, action: 'contract_cancelled', details: { reason: reason.slice(0, 300), previous_status: c.status, access_status: c.access_status } });
      return { ok: true, access_still_granted: c.access_status === 'granted' };
    });
  }

  // Filtrlar: TZ 8-bo'lim
  var FILTERS = {
    all: '',
    active: "c.status = 'accepted'",
    pending: "c.status IN ('created','viewed','objected')",
    rejected: "c.status IN ('rejected','objected')",
    cancelled: "c.status IN ('cancelled','expired')",
    paid: "c.payment_status = 'paid'",
    debtors: "c.status = 'accepted' AND c.payment_status IN ('unpaid','partial')"
  };

  async function listContracts(q) {
    q = q || {};
    var where = [];
    var params = [];
    var f = FILTERS[q.filter] !== undefined ? FILTERS[q.filter] : '';
    if (f) where.push(f);
    if (q.test === 'only') where.push('c.is_test = true');
    else if (q.test === 'exclude') where.push('c.is_test = false');
    var s = String(q.search || '').trim().slice(0, 100);
    if (s) {
      params.push('%' + s.toLowerCase() + '%');
      var i = params.length;
      var digits = s.replace(/\D/g, '');
      var phoneCond = '';
      if (digits.length >= 4) { params.push('%' + digits + '%'); phoneCond = " OR regexp_replace(p.phone, '\\D', '', 'g') LIKE $" + params.length; }
      where.push('(lower(c.contract_number) LIKE $' + i + " OR lower(p.first_name || ' ' || p.last_name) LIKE $" + i +
        " OR lower(p.last_name || ' ' || p.first_name) LIKE $" + i + phoneCond + ')');
    }
    var limit = Math.min(Math.max(parseInt(q.limit, 10) || 30, 1), q.forExport ? 10000 : 100);
    var page = Math.max(parseInt(q.page, 10) || 1, 1);
    var w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    var total = await pool.query('SELECT count(*)::int AS n FROM contracts c LEFT JOIN contract_participants p ON p.contract_id = c.id AND p.role = \'buyer\' ' + w, params);
    params.push(limit, (page - 1) * limit);
    var rows = await pool.query(
      `SELECT c.id, c.contract_number, c.status, c.is_test, c.channel, c.course_title, c.accepted_at, c.created_at, c.payment_status,
              c.paid_amount, c.access_status, c.installment_agreed, c.individual_terms, c.user_id, c.telegram_id, c.token_expires_at, c.token_revoked_at,
              v.version_label, v.terms AS version_terms,
              p.id AS participant_id, p.first_name, p.last_name, p.birth_date, p.phone, p.email, p.phone_verified_at,
              (SELECT count(*)::int FROM contract_objections o WHERE o.contract_id = c.id AND o.status = 'open') AS open_objections
       FROM contracts c
       JOIN contract_versions v ON v.id = c.version_id
       LEFT JOIN contract_participants p ON p.contract_id = c.id AND p.role = 'buyer'
       ${w}
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    var items = rows.rows.map(function (r) {
      var pr = render.computePricing(r.version_terms, r.individual_terms);
      delete r.version_terms;
      r.final_price = pr.final_price;
      r.payment_type = pr.payment_type;
      r.birth_date = render.dateOnlyIso(r.birth_date);
      r.status_label = STATUS_LABELS[r.status] || r.status;
      r.payment_label = PAYMENT_LABELS[r.payment_status] || r.payment_status;
      r.access_label = ACCESS_LABELS[r.access_status] || r.access_status;
      r.link_state = r.token_revoked_at ? 'revoked' : (r.token_expires_at && new Date(r.token_expires_at) < new Date() && r.status !== 'accepted' ? 'expired' : 'active');
      delete r.token_expires_at; delete r.token_revoked_at;
      return r;
    });
    return { items: items, total: total.rows[0].n, page: page, limit: limit, pages: Math.ceil(total.rows[0].n / limit) };
  }

  async function stats() {
    var r = await pool.query(
      `SELECT
         count(*) FILTER (WHERE status = 'accepted')::int AS active,
         count(*) FILTER (WHERE status IN ('created','viewed','objected'))::int AS pending,
         count(*) FILTER (WHERE status IN ('rejected','objected'))::int AS rejected,
         count(*) FILTER (WHERE status IN ('cancelled','expired'))::int AS cancelled,
         count(*) FILTER (WHERE payment_status = 'paid')::int AS paid,
         count(*) FILTER (WHERE status = 'accepted' AND payment_status IN ('unpaid','partial'))::int AS debtors,
         count(*)::int AS total,
         (SELECT count(*)::int FROM contract_objections WHERE status = 'open') AS open_objections
       FROM contracts`);
    return Object.assign({ mode: cfg.mode, otp_provider: cfg.otpProvider }, r.rows[0]);
  }

  function accessChecks(c, participant) {
    var pr = render.computePricing(c.version_terms || {}, c.individual_terms || {});
    var paymentOk = c.payment_status === 'paid' ||
      (pr.payment_type === 'installment' && c.installment_agreed && Number(c.paid_amount) > 0);
    var checks = [
      { key: 'accepted', ok: c.status === 'accepted', label: 'Shartnoma xaridor tomonidan tasdiqlangan' },
      { key: 'payment', ok: paymentOk, label: pr.payment_type === 'installment'
        ? 'Bo‘lib to‘lash kelishilgan va birinchi to‘lov qabul qilingan'
        : 'To‘lov to‘liq qabul qilingan (' + render.formatMoney(c.paid_amount) + ' / ' + render.formatMoney(pr.final_price) + ')' },
      { key: 'linked', ok: Boolean(c.user_id), label: 'Xaridor Telegram (Mini App) akkauntiga bog‘langan' },
      { key: 'not_granted', ok: c.access_status !== 'granted', label: c.access_status === 'granted' ? 'Kirish allaqachon berilgan' : 'Kirish hali berilmagan' }
    ];
    if (!cfg.isTest) checks.push({ key: 'not_test', ok: !c.is_test, label: 'Bu test shartnoma emas' });
    return checks;
  }

  async function loadContractFull(db, id) {
    var r = await (db || pool).query(
      `SELECT c.id, c.contract_number, c.template_id, c.version_id, c.course_id, c.course_title, c.user_id, c.telegram_id, c.status, c.is_test,
              c.channel, c.individual_terms, c.token_expires_at, c.token_revoked_at, c.first_viewed_at, c.accepted_at, c.snapshot_json,
              c.snapshot_hash, c.pdf_sha256, c.payment_status, c.paid_amount, c.installment_agreed, c.access_status, c.access_granted_at,
              c.access_until, c.access_granted_by_name, c.access_revoked_at, c.refunded_at,
              c.cancelled_at, c.cancel_reason, c.replaces_contract_id, c.created_by_name, c.created_at, c.updated_at,
              v.version_label, v.status AS version_status, v.terms AS version_terms, v.title AS version_title,
              u.username, u.first_name AS tg_first_name
       FROM contracts c JOIN contract_versions v ON v.id = c.version_id LEFT JOIN users u ON u.id = c.user_id
       WHERE c.id = $1`, [Number(id)]);
    return r.rows[0] || null;
  }

  async function getContractAdmin(id) {
    var c = await loadContractFull(null, id);
    if (!c) throw ServiceError(404, 'Shartnoma topilmadi');
    var p = (await pool.query("SELECT * FROM contract_participants WHERE contract_id = $1 AND role = 'buyer'", [c.id])).rows[0] || null;
    if (p) p.birth_date = render.dateOnlyIso(p.birth_date);
    var acc = (await pool.query('SELECT accepted_at, read_confirmed, agree_confirmed, otp_verified, snapshot_hash, pdf_sha256, ip, user_agent FROM contract_acceptances WHERE contract_id = $1', [c.id])).rows[0] || null;
    var pays = (await pool.query('SELECT id, kind, amount, method, paid_at, installment_no, note, recorded_by_name, created_at FROM contract_payments WHERE contract_id = $1 ORDER BY paid_at, id', [c.id])).rows;
    var obj = (await pool.query('SELECT * FROM contract_objections WHERE contract_id = $1 ORDER BY id DESC', [c.id])).rows;
    var log = (await pool.query('SELECT id, actor_type, actor_name, action, details, created_at FROM contract_audit_logs WHERE contract_id = $1 ORDER BY id', [c.id])).rows;
    var pr = render.computePricing(c.version_terms, c.individual_terms);
    var checks = accessChecks(c, p);
    var out = Object.assign({}, c, {
      pricing: pr,
      status_label: STATUS_LABELS[c.status], payment_label: PAYMENT_LABELS[c.payment_status], access_label: ACCESS_LABELS[c.access_status],
      link_state: c.token_revoked_at ? 'revoked' : (c.token_expires_at && new Date(c.token_expires_at) < new Date() && c.status !== 'accepted' ? 'expired' : 'active')
    });
    var refundWin = payments.refundWindow(c, c.version_terms);
    delete out.version_terms;
    return {
      contract: out, participant: p, acceptance: acc, payments: pays, objections: obj, audit: log,
      files: await payments.listFiles(c.id), refund_requests: await payments.listRefundRequests(c.id), refund_window: refundWin,
      access_checks: checks, can_grant: checks.every(function (x) { return x.ok; }), mode: cfg.mode, test_allow_grant: cfg.testAllowGrant
    };
  }

  async function recomputePayment(db, contractId) {
    var c = (await db.query('SELECT c.individual_terms, v.terms FROM contracts c JOIN contract_versions v ON v.id = c.version_id WHERE c.id = $1', [contractId])).rows[0];
    var sums = (await db.query(
      `SELECT COALESCE(SUM(CASE WHEN kind = 'refund' THEN -abs(amount) WHEN kind = 'payment' THEN abs(amount) ELSE amount END), 0)::bigint AS net,
              COALESCE(SUM(CASE WHEN kind = 'refund' THEN abs(amount) ELSE 0 END), 0)::bigint AS refunds
       FROM contract_payments WHERE contract_id = $1`, [contractId])).rows[0];
    var pr = render.computePricing(c.terms, c.individual_terms);
    var net = Number(sums.net), refunds = Number(sums.refunds);
    var status = 'unpaid';
    if (net >= pr.final_price && pr.final_price > 0) status = 'paid';
    else if (net > 0) status = 'partial';
    else if (refunds > 0) status = 'refunded';
    await db.query('UPDATE contracts SET paid_amount = $2, payment_status = $3 WHERE id = $1', [contractId, Math.max(0, net), status]);
    return { paid_amount: Math.max(0, net), payment_status: status, final_price: pr.final_price };
  }

  async function recordPayment(id, input, admin) {
    input = input || {};
    var kind = ['payment', 'refund', 'adjustment'].indexOf(input.kind) !== -1 ? input.kind : 'payment';
    var amount = Math.round(Number(String(input.amount || '').replace(/\s/g, '')));
    if (!isFinite(amount) || amount === 0 || Math.abs(amount) > 1e11) throw ServiceError(400, 'Summani to‘g‘ri kiriting');
    if (kind !== 'adjustment' && amount < 0) throw ServiceError(400, 'Summa musbat bo‘lishi kerak');
    var paidAt = input.paid_at ? new Date(input.paid_at) : new Date();
    if (isNaN(paidAt.getTime())) throw ServiceError(400, 'To‘lov sanasi noto‘g‘ri');
    if ((kind === 'refund' || kind === 'adjustment')) requireSuper(admin, 'Qaytarish/tuzatish yozuvi');
    return tx(async function (db) {
      var c = (await db.query('SELECT id, status FROM contracts WHERE id = $1 FOR UPDATE', [Number(id)])).rows[0];
      if (!c) throw ServiceError(404, 'Shartnoma topilmadi');
      await db.query(
        'INSERT INTO contract_payments (contract_id, kind, amount, method, paid_at, installment_no, note, recorded_by, recorded_by_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [c.id, kind, amount, input.method ? String(input.method).slice(0, 40) : null, paidAt, input.installment_no ? Number(input.installment_no) : null,
          input.note ? String(input.note).slice(0, 1000) : null, adminActor(admin).id, adminActor(admin).name]);
      var st = await recomputePayment(db, c.id);
      await audit(db, { actor: adminActor(admin), contract_id: c.id, action: 'payment_recorded', details: { kind: kind, amount: amount, method: input.method || null, status: st.payment_status } });
      return st;
    });
  }

  async function setInstallmentAgreed(id, agreed, admin) {
    return tx(async function (db) {
      var r = await db.query('UPDATE contracts SET installment_agreed = $2 WHERE id = $1 RETURNING id', [Number(id), Boolean(agreed)]);
      if (!r.rows.length) throw ServiceError(404, 'Shartnoma topilmadi');
      await audit(db, { actor: adminActor(admin), contract_id: Number(id), action: agreed ? 'installment_agreed' : 'installment_unagreed', details: {} });
      return { ok: true };
    });
  }

  async function linkUser(id, telegramId, admin) {
    var tg = String(telegramId || '').replace(/\D/g, '');
    if (!tg) throw ServiceError(400, 'Telegram ID kiriting');
    return tx(async function (db) {
      var u = await findUserByTelegram(db, tg);
      if (!u) throw ServiceError(404, 'Bu Telegram ID bilan foydalanuvchi Mini App’ga kirmagan. Avval u botda /start bosib, Mini App’ni ochishi kerak.');
      var r = await db.query('UPDATE contracts SET user_id = $2, telegram_id = $3 WHERE id = $1 RETURNING id', [Number(id), u.id, tg]);
      if (!r.rows.length) throw ServiceError(404, 'Shartnoma topilmadi');
      await db.query("UPDATE contract_participants SET user_id = $2, telegram_id = $3 WHERE contract_id = $1", [Number(id), u.id, tg]);
      await audit(db, { actor: adminActor(admin), contract_id: Number(id), action: 'telegram_linked', details: { by: 'admin' } });
      return { ok: true };
    });
  }

  /**
   * Kursga kirish berish — FAQAT admin tugmasi orqali, 3 ta tekshiruvdan keyin.
   * Test rejimida hech qachon users jadvaliga yozilmaydi (faqat tekshiruv natijasi qaytadi).
   */
  async function grantAccess(id, admin, grantFn) {
    requireSuper(admin, 'Kursga kirish huquqini berish');
    var full = await getContractAdmin(id);
    var failed = full.access_checks.filter(function (x) { return !x.ok; });
    if (failed.length) {
      await audit(null, { actor: adminActor(admin), contract_id: Number(id), action: 'access_grant_refused', details: { failed: failed.map(function (f) { return f.key; }) } });
      throw ServiceError(409, 'Kursga kirish berib bo‘lmaydi: ' + failed.map(function (f) { return f.label; }).join('; '), { access_checks: full.access_checks });
    }
    var realGrant = cfg.isTest ? cfg.testAllowGrant : !full.contract.is_test;
    if (!realGrant) {
      await audit(null, { actor: adminActor(admin), contract_id: Number(id), action: 'access_grant_dry_run', details: { mode: cfg.mode } });
      return { ok: true, dry_run: true, message: 'TEST REJIMI: barcha tekshiruvlar o‘tdi, lekin kursga kirish BERILMADI (users jadvali o‘zgarmadi).' };
    }
    if (typeof grantFn !== 'function') throw ServiceError(500, 'Kirish berish funksiyasi ulanmagan');
    var result = await grantFn(full.contract.user_id);
    await tx(async function (db) {
      await db.query("UPDATE contracts SET access_status = 'granted', access_granted_at = NOW(), access_granted_by = $2, access_granted_by_name = $3, access_until = $4, access_revoked_at = NULL WHERE id = $1",
        [Number(id), adminActor(admin).id, adminActor(admin).name, result && result.access_until ? new Date(result.access_until) : null]);
      await audit(db, { actor: adminActor(admin), contract_id: Number(id), action: 'access_granted', details: { access_until: result && result.access_until, test_grant: cfg.isTest } });
    });
    return { ok: true, dry_run: false, access_from: new Date(), access_until: result && result.access_until };
  }

  // E'tirozlar
  async function listObjections(status) {
    var st = ['open', 'answered', 'resolved'].indexOf(status) !== -1 ? status : null;
    var r = await pool.query(
      `SELECT o.*, c.contract_number, c.status AS contract_status, c.is_test, p.first_name, p.last_name, p.phone
       FROM contract_objections o JOIN contracts c ON c.id = o.contract_id
       LEFT JOIN contract_participants p ON p.contract_id = c.id AND p.role = 'buyer'
       ${st ? 'WHERE o.status = $1' : ''} ORDER BY (o.status = 'open') DESC, o.created_at DESC LIMIT 200`, st ? [st] : []);
    return r.rows;
  }

  async function replyObjection(id, input, admin) {
    var reply = String(input.reply || '').trim();
    var status = input.status === 'resolved' ? 'resolved' : 'answered';
    if (reply.length < 2) throw ServiceError(400, 'Javob matnini yozing');
    return tx(async function (db) {
      var o = (await db.query('SELECT * FROM contract_objections WHERE id = $1 FOR UPDATE', [Number(id)])).rows[0];
      if (!o) throw ServiceError(404, 'E’tiroz topilmadi');
      await db.query('UPDATE contract_objections SET admin_reply = $2, status = $3, replied_by = $4, replied_by_name = $5, replied_at = NOW() WHERE id = $1',
        [o.id, reply.slice(0, 4000), status, adminActor(admin).id, adminActor(admin).name]);
      if (input.close_contract) {
        await db.query("UPDATE contracts SET status = 'rejected' WHERE id = $1 AND status IN ('created','viewed','objected')", [o.contract_id]);
      }
      await audit(db, { actor: adminActor(admin), contract_id: o.contract_id, action: 'objection_replied', details: { objection_id: o.id, status: status, closed: Boolean(input.close_contract) } });
      return { ok: true, telegram_id: (await db.query('SELECT telegram_id FROM contracts WHERE id = $1', [o.contract_id])).rows[0].telegram_id };
    });
  }

  // E'tirozdan keyin yangi shartnoma taklif qilish (eski shartnoma bekor qilinadi, ma'lumotlar ko'chiriladi)
  async function proposeReplacement(objectionId, input, admin) {
    var o = (await pool.query('SELECT o.*, c.status AS contract_status, c.channel, c.telegram_id, c.user_id, c.individual_terms FROM contract_objections o JOIN contracts c ON c.id = o.contract_id WHERE o.id = $1', [Number(objectionId)])).rows[0];
    if (!o) throw ServiceError(404, 'E’tiroz topilmadi');
    if (o.replacement_contract_id) throw ServiceError(409, 'Bu e’tiroz bo‘yicha yangi shartnoma allaqachon taklif qilingan');
    if (o.contract_status === 'accepted') throw ServiceError(409, 'Shartnoma allaqachon tasdiqlangan');
    var p = (await pool.query("SELECT first_name, last_name, birth_date, phone, email, privacy_consent_at FROM contract_participants WHERE contract_id = $1", [o.contract_id])).rows[0];
    var res = await createContract(Object.assign({
      channel: o.channel, telegram_id: o.telegram_id, replaces_contract_id: o.contract_id,
      payment_type: (o.individual_terms || {}).payment_type
    }, input, { prefill_participant: p ? Object.assign({}, p, { birth_date: render.dateOnlyIso(p.birth_date) }) : null }), admin);
    await tx(async function (db) {
      await db.query("UPDATE contracts SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = $2, cancel_reason = $3, token_revoked_at = COALESCE(token_revoked_at, NOW()) WHERE id = $1 AND status <> 'accepted'",
        [o.contract_id, adminActor(admin).id, 'E’tiroz asosida yangi shartnoma bilan almashtirildi: ' + res.contract.contract_number]);
      await db.query("UPDATE contract_objections SET status = 'resolved', replacement_contract_id = $2, replied_at = COALESCE(replied_at, NOW()), replied_by_name = COALESCE(replied_by_name, $3) WHERE id = $1",
        [o.id, res.contract.id, adminActor(admin).name]);
      await audit(db, { actor: adminActor(admin), contract_id: o.contract_id, action: 'contract_replaced', details: { new_contract: res.contract.contract_number } });
    });
    return res;
  }

  async function auditLog(q) {
    q = q || {};
    var limit = Math.min(Math.max(parseInt(q.limit, 10) || 100, 1), 500);
    var r = await pool.query(
      `SELECT a.id, a.actor_type, a.actor_name, a.action, a.details, a.created_at, a.contract_id, a.version_id, c.contract_number, v.version_label
       FROM contract_audit_logs a LEFT JOIN contracts c ON c.id = a.contract_id LEFT JOIN contract_versions v ON v.id = a.version_id
       ORDER BY a.id DESC LIMIT $1`, [limit]);
    return r.rows;
  }

  // Hash zanjirini tekshirish: har bir yozuv qayta hisoblanadi
  async function verifyAuditChain() {
    var r = await pool.query(
      `SELECT id, row_hash, prev_hash, lag(row_hash) OVER (ORDER BY id) AS expected_prev,
              contract_audit_hash(prev_hash, id, actor_type, actor_id, contract_id, version_id, action, details, created_at) AS calc
       FROM contract_audit_logs ORDER BY id`);
    for (var i = 0; i < r.rows.length; i++) {
      var x = r.rows[i];
      if (x.calc !== x.row_hash) return { ok: false, broken_at: Number(x.id), reason: 'Yozuv mazmuni o‘zgartirilgan', checked: i };
      if ((x.expected_prev || null) !== (x.prev_hash || null)) return { ok: false, broken_at: Number(x.id), reason: 'Zanjir uzilgan (yozuv o‘chirilgan)', checked: i };
    }
    return { ok: true, checked: r.rows.length };
  }

  async function getPdfBytes(id) {
    var r = await pool.query('SELECT contract_number, pdf_bytes, pdf_sha256 FROM contracts WHERE id = $1', [Number(id)]);
    var c = r.rows[0];
    if (!c || !c.pdf_bytes) throw ServiceError(404, 'PDF hali yaratilmagan (shartnoma tasdiqlanmagan)');
    return { bytes: c.pdf_bytes, sha256: c.pdf_sha256, filename: c.contract_number + '.pdf' };
  }

  // ====================================================
  // MIJOZ (havola orqali) — Telegram shart emas
  // ====================================================
  async function resolveToken(token, ip) {
    if (!cu.isTokenShape(token)) throw ServiceError(404, 'Havola noto‘g‘ri yoki eskirgan.');
    var r = await pool.query(
      `SELECT c.*, v.version_label, v.title AS version_title, v.terms AS version_terms, v.clauses AS version_clauses, v.status AS version_status, v.id AS v_id
       FROM contracts c JOIN contract_versions v ON v.id = c.version_id WHERE c.token_hash = $1`, [cu.sha256(token)]);
    var c = r.rows[0];
    if (!c) throw ServiceError(404, 'Havola noto‘g‘ri yoki eskirgan.');
    // Tasdiqlangan, keyin bekor qilingan (masalan, pul qaytarilgan) shartnoma tarix va cheklar uchun ochiq qoladi
    var archived = c.status === 'cancelled' && c.accepted_at;
    if (c.token_revoked_at && !archived) throw ServiceError(410, 'Bu havola bekor qilingan. Yangi havola uchun admin bilan bog‘laning.');
    if (c.status === 'cancelled' && !archived) throw ServiceError(410, 'Bu shartnoma bekor qilingan.');
    if (c.status === 'rejected') throw ServiceError(410, 'Bu shartnoma yopilgan. Yangi taklif uchun admin bilan bog‘laning.');
    // Tasdiqlangan shartnomani xaridor muddatsiz ko'ra oladi (OTP bilan); tasdiqlanmagani muddati bilan
    if (!c.accepted_at && c.token_expires_at && new Date(c.token_expires_at) < new Date()) {
      if (c.status !== 'expired') {
        await pool.query("UPDATE contracts SET status = 'expired' WHERE id = $1 AND status IN ('created','viewed','objected')", [c.id]);
        await audit(null, { actor: { type: 'system' }, contract_id: c.id, action: 'contract_expired', details: {} });
      }
      throw ServiceError(410, 'Havola muddati tugagan. Yangi havola uchun admin bilan bog‘laning.');
    }
    if (c.status === 'expired') throw ServiceError(410, 'Havola muddati tugagan. Yangi havola uchun admin bilan bog‘laning.');
    if (!c.first_viewed_at) {
      await pool.query("UPDATE contracts SET first_viewed_at = NOW(), status = CASE WHEN status = 'created' THEN 'viewed' ELSE status END WHERE id = $1", [c.id]);
      await audit(null, { actor: { type: 'customer' }, contract_id: c.id, action: 'contract_viewed', details: {}, ip: ip });
      c.first_viewed_at = new Date();
      if (c.status === 'created') c.status = 'viewed';
    }
    return c;
  }

  function versionOf(c) {
    return { id: c.v_id || c.version_id, version_label: c.version_label, title: c.version_title, terms: c.version_terms, clauses: c.version_clauses };
  }

  async function participantOf(contractId) {
    var p = (await pool.query("SELECT * FROM contract_participants WHERE contract_id = $1 AND role = 'buyer'", [contractId])).rows[0] || null;
    if (p) p.birth_date = render.dateOnlyIso(p.birth_date);
    return p;
  }

  function issueSession(c, p) {
    return cu.sign(cfg.secret, { p: 'cs', cid: c.id, pid: p ? p.id : null, pv: Boolean(p && p.phone_verified_at), th: c.token_hash.slice(0, 16) }, 2 * 3600);
  }

  function readSession(c, session) {
    var s = cu.verify(cfg.secret, session, 'cs');
    if (!s || s.cid !== c.id || s.th !== c.token_hash.slice(0, 16)) return null;
    return s;
  }

  function publicSummary(c, p, session) {
    var pr = render.computePricing(c.version_terms, c.individual_terms);
    var s = session ? readSession(c, session) : null;
    var owner = Boolean(s && p && s.pid === p.id);
    return {
      contract_number: c.contract_number,
      status: c.status,
      status_label: STATUS_LABELS[c.status],
      is_test: c.is_test,
      mode: cfg.mode,
      course_title: c.course_title,
      version_label: c.version_label,
      pricing: pr,
      payment_types: c.version_terms.payment_types || ['full'],
      access_period_days: c.version_terms.access_period_days || null,
      accepted_at: c.accepted_at,
      otp: { required: cfg.otpRequired, provider: cfg.otpProvider },
      participant: p ? (owner ? {
        first_name: p.first_name, last_name: p.last_name, birth_date: p.birth_date, phone: p.phone, email: p.email,
        phone_verified: Boolean(p.phone_verified_at)
      } : { masked_phone: validate.maskPhone(p.phone), exists: true }) : null,
      session_valid: Boolean(s),
      session_phone_verified: Boolean(s && s.pv),
      telegram_link_available: Boolean(cfg.botUsername) && !c.user_id,
      linked_to_telegram: Boolean(c.user_id)
    };
  }

  async function publicLoad(token, session, ip) {
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    return { contract: publicSummary(c, p, session), privacy_policy: render.privacyPolicyText(versionOf(c)) };
  }

  async function publicSaveParticipant(token, input, ip) {
    var c = await resolveToken(token, ip);
    if (c.accepted_at) throw ServiceError(409, 'Shartnoma allaqachon tasdiqlangan.');
    var v = validate.participant(input);
    if (!v.ok) throw ServiceError(400, 'Ma’lumotlarni to‘g‘ri to‘ldiring.', { fields: v.errors });
    var p = await tx(async function (db) {
      var cur = (await db.query("SELECT * FROM contract_participants WHERE contract_id = $1 AND role = 'buyer' FOR UPDATE", [c.id])).rows[0];
      var row;
      if (cur) {
        var phoneChanged = cur.phone !== v.value.phone;
        row = (await db.query(
          `UPDATE contract_participants SET first_name = $2, last_name = $3, birth_date = $4, phone = $5, email = $6, privacy_consent_at = NOW(),
                  phone_verified_at = CASE WHEN $7 THEN NULL ELSE phone_verified_at END,
                  phone_verify_method = CASE WHEN $7 THEN NULL ELSE phone_verify_method END
           WHERE id = $1 RETURNING *`,
          [cur.id, v.value.first_name, v.value.last_name, v.value.birth_date, v.value.phone, v.value.email, phoneChanged])).rows[0];
      } else {
        row = (await db.query(
          `INSERT INTO contract_participants (contract_id, first_name, last_name, birth_date, phone, email, telegram_id, user_id, privacy_consent_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8, NOW()) RETURNING *`,
          [c.id, v.value.first_name, v.value.last_name, v.value.birth_date, v.value.phone, v.value.email, c.telegram_id, c.user_id])).rows[0];
      }
      await audit(db, { actor: { type: 'customer', id: row.id, name: 'buyer' }, contract_id: c.id, action: 'participant_saved', details: { updated: Boolean(cur) }, ip: ip });
      return row;
    });
    p.birth_date = render.dateOnlyIso(p.birth_date);
    return { session: issueSession(c, p), contract: publicSummary(c, p, issueSession(c, p)) };
  }

  async function publicSendOtp(token, session, purpose, ip) {
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    if (!p) throw ServiceError(400, 'Avval shaxsiy ma’lumotlarni kiriting.');
    purpose = purpose === 'view' ? 'view' : 'accept';
    if (purpose === 'accept') {
      var s = readSession(c, session);
      if (!s || s.pid !== p.id) throw ServiceError(401, 'Sessiya tugagan. Ma’lumotlaringizni qayta tasdiqlang.');
      if (c.accepted_at) throw ServiceError(409, 'Shartnoma allaqachon tasdiqlangan.');
    } else if (!c.accepted_at) {
      throw ServiceError(400, 'Shartnoma hali tasdiqlanmagan.');
    }
    if (cfg.otpProvider === 'none') throw ServiceError(400, 'Telefon tasdiqlash yoqilmagan.');
    var recent = (await pool.query(
      `SELECT count(*) FILTER (WHERE created_at > NOW() - interval '1 hour')::int AS hour_n,
              max(created_at) AS last_at FROM contract_otp_codes WHERE contract_id = $1`, [c.id])).rows[0];
    if (recent.last_at && Date.now() - new Date(recent.last_at).getTime() < 60000) throw ServiceError(429, 'Kodni qayta so‘rash uchun 1 daqiqa kuting.');
    if (recent.hour_n >= 5) throw ServiceError(429, 'Juda ko‘p urinish. 1 soatdan keyin qayta urinib ko‘ring.');
    var code = cu.newOtpCode();
    var sent = await otp.deliver(cfg, p.phone, code).catch(function (e) {
      console.error('CONTRACT OTP deliver error (contract ' + c.id + '):', e.message);
      throw ServiceError(502, 'SMS yuborib bo‘lmadi. Birozdan keyin qayta urinib ko‘ring.');
    });
    await pool.query("UPDATE contract_otp_codes SET consumed_at = NOW() WHERE contract_id = $1 AND consumed_at IS NULL", [c.id]);
    await pool.query("INSERT INTO contract_otp_codes (contract_id, phone, purpose, code_hash, expires_at) VALUES ($1,$2,$3,$4, NOW() + interval '5 minutes')",
      [c.id, p.phone, purpose, cu.otpHash(cfg.secret, c.id, code)]);
    await audit(null, { actor: { type: 'customer', id: p.id }, contract_id: c.id, action: 'otp_sent', details: { purpose: purpose, provider: cfg.otpProvider }, ip: ip });
    var out = { ok: true, masked_phone: validate.maskPhone(p.phone), expires_in: 300 };
    if (sent.test_code) out.test_code = sent.test_code; // faqat test rejimi
    return out;
  }

  async function publicVerifyOtp(token, code, ip) {
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    if (!p) throw ServiceError(400, 'Avval shaxsiy ma’lumotlarni kiriting.');
    code = String(code || '').replace(/\D/g, '');
    if (code.length !== 6) throw ServiceError(400, 'Kod 6 ta raqamdan iborat.', { fields: { code: 'Kod 6 ta raqamdan iborat.' } });
    var row = (await pool.query(
      "SELECT * FROM contract_otp_codes WHERE contract_id = $1 AND consumed_at IS NULL ORDER BY id DESC LIMIT 1", [c.id])).rows[0];
    if (!row || new Date(row.expires_at) < new Date()) throw ServiceError(400, 'Kod muddati tugagan. Yangi kod so‘rang.', { fields: { code: 'Kod muddati tugagan.' } });
    if (row.attempts >= 5) throw ServiceError(429, 'Urinishlar soni tugadi. Yangi kod so‘rang.');
    if (row.phone !== p.phone) throw ServiceError(400, 'Telefon raqami o‘zgargan. Yangi kod so‘rang.');
    if (!cu.safeEqual(row.code_hash, cu.otpHash(cfg.secret, c.id, code))) {
      await pool.query('UPDATE contract_otp_codes SET attempts = attempts + 1 WHERE id = $1', [row.id]);
      throw ServiceError(400, 'Kod noto‘g‘ri.', { fields: { code: 'Kod noto‘g‘ri. Qolgan urinishlar: ' + Math.max(0, 4 - row.attempts) } });
    }
    await pool.query('UPDATE contract_otp_codes SET consumed_at = NOW() WHERE id = $1', [row.id]);
    if (!c.accepted_at) {
      await pool.query("UPDATE contract_participants SET phone_verified_at = NOW(), phone_verify_method = $2 WHERE id = $1", [p.id, cfg.otpProvider]);
      p.phone_verified_at = new Date();
      await audit(null, { actor: { type: 'customer', id: p.id }, contract_id: c.id, action: 'otp_verified', details: { purpose: row.purpose }, ip: ip });
    } else {
      await audit(null, { actor: { type: 'customer', id: p.id }, contract_id: c.id, action: 'otp_view_verified', details: {}, ip: ip });
      p.phone_verified_at = p.phone_verified_at || new Date();
    }
    var session = cu.sign(cfg.secret, { p: 'cs', cid: c.id, pid: p.id, pv: true, th: c.token_hash.slice(0, 16) }, 2 * 3600);
    return { session: session, contract: publicSummary(c, p, session) };
  }

  function requireViewSession(c, p, session) {
    // OTP o'chiq (faqat test rejimida mumkin): tasdiqlangan shartnoma havola egasiga ochiq
    if (c.accepted_at && cfg.otpProvider === 'none' && p) return { pid: p.id, pv: false };
    var s = readSession(c, session);
    if (!s || !p || s.pid !== p.id) throw ServiceError(401, 'Sessiya tugagan. Ma’lumotlaringizni qayta tasdiqlang.');
    if (c.accepted_at && cfg.otpProvider !== 'none' && !s.pv) throw ServiceError(401, 'Shartnomani ko‘rish uchun telefon raqamingizni tasdiqlang.');
    return s;
  }

  async function publicDocument(token, session, ip) {
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    if (!p) throw ServiceError(400, 'Avval shaxsiy ma’lumotlarni kiriting.');
    requireViewSession(c, p, session);
    if (c.accepted_at) {
      return { doc: c.snapshot_json, hash: c.snapshot_hash, accepted: true, accepted_at: c.accepted_at, pdf_sha256: c.pdf_sha256 };
    }
    var r = render.renderDocument(versionOf(c), c, p);
    return { doc: r.doc, hash: r.hash, accepted: false };
  }

  async function publicAccept(token, session, input, ip, ua) {
    input = input || {};
    if (input.read_confirmed !== true || input.agree_confirmed !== true) {
      throw ServiceError(400, 'Ikkala belgini ham qo‘ying: shartnomani o‘qib chiqdim va shartlarga roziman.');
    }
    var c0 = await resolveToken(token, ip);
    var result = await tx(async function (db) {
      var c = (await db.query(
        `SELECT c.*, v.version_label, v.title AS version_title, v.terms AS version_terms, v.clauses AS version_clauses, v.status AS version_status, v.id AS v_id
         FROM contracts c JOIN contract_versions v ON v.id = c.version_id WHERE c.id = $1 FOR UPDATE OF c`, [c0.id])).rows[0];
      if (c.status === 'accepted') throw ServiceError(409, 'Shartnoma allaqachon tasdiqlangan.');
      if (['created', 'viewed', 'objected'].indexOf(c.status) === -1) throw ServiceError(409, 'Bu shartnomani tasdiqlab bo‘lmaydi.');
      if (c.version_status === 'retired' && !c.is_test) throw ServiceError(409, 'Shartnoma versiyasi eskirgan. Admin yangi havola yuboradi.');
      var p = (await db.query("SELECT * FROM contract_participants WHERE contract_id = $1 AND role = 'buyer' FOR UPDATE", [c.id])).rows[0];
      if (!p) throw ServiceError(400, 'Avval shaxsiy ma’lumotlarni kiriting.');
      p.birth_date = render.dateOnlyIso(p.birth_date);
      var s = readSession(c, session);
      if (!s || s.pid !== p.id) throw ServiceError(401, 'Sessiya tugagan. Ma’lumotlaringizni qayta tasdiqlang.');
      if (cfg.otpRequired && !p.phone_verified_at) throw ServiceError(403, 'Avval telefon raqamingizni SMS kod bilan tasdiqlang.');

      var now = new Date();
      var shown = render.renderDocument(versionOf(c), c, p);
      if (!input.content_hash || input.content_hash !== shown.hash) {
        throw ServiceError(409, 'Shartnoma matni yangilangan. Iltimos, sahifani yangilab, matnni qayta o‘qing.', { reload: true });
      }
      // Tasdiqlangan holat: raqam va sana bilan yakuniy snapshot
      var finalContract = Object.assign({}, c, { accepted_at: now });
      var fin = render.renderDocument(versionOf(c), finalContract, p);
      fin.doc.accepted_at = now.toISOString();
      fin.doc.content_hash_shown = shown.hash;
      var snapshotHash = cu.sha256(cu.stableStringify(fin.doc));
      var acceptance = {
        accepted_at: now, otp_verified: Boolean(p.phone_verified_at), phone_verify_method: p.phone_verify_method,
        phone_verified_at: p.phone_verified_at, ip: ip ? String(ip).slice(0, 64) : null
      };
      var bytes = await pdf.generatePdf(fin.doc, {
        contentHash: snapshotHash, acceptance: acceptance,
        watermark: c.is_test ? 'TEST — HAQIQIY SHARTNOMA EMAS' : null
      });
      var pdfHash = cu.sha256(bytes);
      await db.query(
        `UPDATE contracts SET status = 'accepted', accepted_at = $2, snapshot_json = $3, snapshot_text = $4, snapshot_hash = $5,
                pdf_bytes = $6, pdf_sha256 = $7 WHERE id = $1`,
        [c.id, now, JSON.stringify(fin.doc), render.documentToText(fin.doc), snapshotHash, bytes, pdfHash]);
      await db.query(
        `INSERT INTO contract_acceptances (contract_id, participant_id, version_id, accepted_at, read_confirmed, agree_confirmed, otp_verified, snapshot_hash, pdf_sha256, ip, user_agent)
         VALUES ($1,$2,$3,$4,true,true,$5,$6,$7,$8,$9)`,
        [c.id, p.id, c.version_id, now, acceptance.otp_verified, snapshotHash, pdfHash, acceptance.ip, ua ? String(ua).slice(0, 400) : null]);
      await audit(db, {
        actor: { type: 'customer', id: p.id, name: p.last_name + ' ' + p.first_name }, contract_id: c.id, version_id: c.version_id,
        action: 'contract_accepted', details: { version: c.version_label, snapshot_hash: snapshotHash, pdf_sha256: pdfHash, otp_verified: acceptance.otp_verified }, ip: ip
      });
      return { contract_number: c.contract_number, is_test: c.is_test, accepted_at: now, pdf_sha256: pdfHash, snapshot_hash: snapshotHash };
    });
    notifyAdmin((result.is_test ? '🧪 TEST · ' : '') + '✅ Shartnoma tasdiqlandi: ' + result.contract_number +
      '\nAdmin panel → Shartnomalar bo‘limida to‘lovni tekshiring. Kursga kirish avtomatik BERILMAYDI.').catch(function () {});
    return result;
  }

  async function publicObjection(token, session, text, ip) {
    var c = await resolveToken(token, ip);
    text = String(text || '').trim();
    if (text.length < 3) throw ServiceError(400, 'E’tiroz yoki taklifingizni yozing.', { fields: { text: 'Kamida 3 belgi yozing.' } });
    if (text.length > 4000) throw ServiceError(400, 'Matn juda uzun (4000 belgigacha).', { fields: { text: '4000 belgidan oshmasin.' } });
    if (c.accepted_at) throw ServiceError(409, 'Shartnoma tasdiqlangan. Savollar bo‘lsa admin bilan bog‘laning.');
    var open = (await pool.query("SELECT count(*)::int AS n FROM contract_objections WHERE contract_id = $1 AND created_at > NOW() - interval '1 day'", [c.id])).rows[0].n;
    if (open >= 5) throw ServiceError(429, 'Bugun juda ko‘p murojaat yuborildi. Admin javobini kuting.');
    var r = await tx(async function (db) {
      var o = await db.query('INSERT INTO contract_objections (contract_id, text) VALUES ($1,$2) RETURNING id', [c.id, text]);
      await db.query("UPDATE contracts SET status = 'objected' WHERE id = $1 AND status IN ('created','viewed')", [c.id]);
      await audit(db, { actor: { type: 'customer' }, contract_id: c.id, action: 'objection_created', details: { objection_id: o.rows[0].id, length: text.length }, ip: ip });
      return o.rows[0];
    });
    notifyAdmin((c.is_test ? '🧪 TEST · ' : '') + '📝 Shartnoma bo‘yicha yangi e’tiroz: ' + c.contract_number +
      '\nAdmin panel → Shartnomalar → E’tirozlar bo‘limida ko‘ring.').catch(function () {});
    return { ok: true, objection_id: r.id };
  }

  function pdfDownloadUrl(contractId, disposition) {
    var t = cu.sign(cfg.secret, { p: 'pdf', cid: contractId, d: disposition === 'inline' ? 'inline' : 'attachment' }, 300);
    return '/api/contract-files/pdf?t=' + encodeURIComponent(t);
  }

  async function publicPdfLink(token, session, disposition, ip) {
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    requireViewSession(c, p, session);
    if (!c.accepted_at) throw ServiceError(400, 'PDF shartnoma tasdiqlangandan keyin yaratiladi.');
    await audit(null, { actor: { type: 'customer', id: p.id }, contract_id: c.id, action: 'pdf_link_issued', details: { by: 'customer' }, ip: ip });
    return { url: pdfDownloadUrl(c.id, disposition) };
  }

  // Tasdiqlashdan OLDIN: joriy matnning PDF ko'rinishi ("TASDIQLANMAGAN NUSXA" belgisi bilan)
  async function publicPreviewPdfLink(token, session, ip) {
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    requireViewSession(c, p, session);
    if (c.accepted_at) return publicPdfLink(token, session, 'inline', ip);
    return { url: '/api/contract-files/customer-preview?t=' + encodeURIComponent(cu.sign(cfg.secret, { p: 'cpv', cid: c.id, pid: p.id }, 300)) };
  }

  async function customerPreviewPdf(contractId, participantId) {
    var r = await pool.query(
      `SELECT c.*, v.version_label, v.title AS version_title, v.terms AS version_terms, v.clauses AS version_clauses, v.id AS v_id
       FROM contracts c JOIN contract_versions v ON v.id = c.version_id WHERE c.id = $1`, [Number(contractId)]);
    var c = r.rows[0];
    if (!c || c.status === 'cancelled') throw ServiceError(404, 'Shartnoma topilmadi');
    var p = await participantOf(c.id);
    if (!p || p.id !== participantId) throw ServiceError(404, 'Shartnoma topilmadi');
    var d = render.renderDocument(versionOf(c), c, p);
    return pdf.generatePdf(d.doc, { contentHash: d.hash, watermark: 'TASDIQLANMAGAN NUSXA' + (c.is_test ? ' · TEST' : '') });
  }

  async function publicTelegramLink(token, session, ip) {
    if (!cfg.botUsername) throw ServiceError(400, 'Telegram bot sozlanmagan.');
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    requireViewSession(c, p, session);
    if (!c.accepted_at) throw ServiceError(400, 'Avval shartnomani tasdiqlang.');
    if (c.user_id) throw ServiceError(409, 'Shartnoma allaqachon Telegram kabinetga ulangan.');
    var code = cu.newToken(16);
    await pool.query("UPDATE contracts SET link_code_hash = $2, link_code_expires_at = NOW() + interval '1 day' WHERE id = $1", [c.id, cu.sha256(code)]);
    await audit(null, { actor: { type: 'customer', id: p.id }, contract_id: c.id, action: 'telegram_link_code_issued', details: {}, ip: ip });
    return { url: 'https://t.me/' + cfg.botUsername + '?start=c_' + code };
  }

  // Bot: /start c_<kod>
  async function linkTelegramByCode(code, tgUser) {
    if (!/^[A-Za-z0-9_-]{20,40}$/.test(String(code || ''))) throw ServiceError(400, 'Havola noto‘g‘ri.');
    return tx(async function (db) {
      var c = (await db.query('SELECT id, contract_number, user_id, link_code_expires_at FROM contracts WHERE link_code_hash = $1 FOR UPDATE', [cu.sha256(code)])).rows[0];
      if (!c) throw ServiceError(404, 'Havola noto‘g‘ri yoki allaqachon ishlatilgan.');
      if (new Date(c.link_code_expires_at) < new Date()) throw ServiceError(410, 'Havola muddati tugagan. Shartnoma sahifasidan yangi havola oling.');
      var u = (await db.query(
        `INSERT INTO users (telegram_id, first_name, last_name, username) VALUES ($1, $2, $3, $4)
         ON CONFLICT (telegram_id) DO UPDATE SET username = EXCLUDED.username RETURNING id`,
        [tgUser.id, tgUser.first_name || '', tgUser.last_name || null, tgUser.username || null])).rows[0];
      await db.query('UPDATE contracts SET user_id = $2, telegram_id = $3, link_code_hash = NULL, link_code_expires_at = NULL WHERE id = $1', [c.id, u.id, String(tgUser.id)]);
      await db.query('UPDATE contract_participants SET user_id = $2, telegram_id = $3 WHERE contract_id = $1', [c.id, u.id, String(tgUser.id)]);
      await audit(db, { actor: { type: 'customer', id: Number(tgUser.id) }, contract_id: c.id, action: 'telegram_linked', details: { by: 'link_code' } });
      return { contract_number: c.contract_number };
    });
  }

  // ====================================================
  // O'QUVCHI (Mini App) — faqat o'z shartnomalari
  // ====================================================
  async function myContracts(user) {
    var r = await pool.query(
      `SELECT c.id, c.contract_number, c.course_title, c.status, c.is_test, c.accepted_at, c.payment_status, c.access_status,
              c.paid_amount, c.access_granted_at, c.access_until, c.access_revoked_at, c.refunded_at, c.cancelled_at, c.cancel_reason, c.created_at,
              c.individual_terms, v.version_label, v.terms AS version_terms, p.first_name, p.last_name, p.birth_date, p.phone
       FROM contracts c JOIN contract_versions v ON v.id = c.version_id
       LEFT JOIN contract_participants p ON p.contract_id = c.id AND p.role = 'buyer'
       WHERE c.user_id = $1 AND (c.status <> 'cancelled' OR c.accepted_at IS NOT NULL)
       ORDER BY c.created_at DESC`, [user.id]);
    return r.rows.map(function (x) {
      var pr = render.computePricing(x.version_terms, x.individual_terms);
      return {
        id: x.id, contract_number: x.contract_number, course_title: x.course_title, status: x.status, status_label: STATUS_LABELS[x.status],
        is_test: x.is_test, accepted_at: x.accepted_at, version_label: x.version_label,
        payment_status: x.payment_status, payment_label: PAYMENT_LABELS[x.payment_status], access_label: ACCESS_LABELS[x.access_status],
        final_price: pr.final_price, payment_type: pr.payment_type, paid_amount: Number(x.paid_amount) || 0,
        full_name: [x.last_name, x.first_name].filter(Boolean).join(' '), birth_date: render.dateOnlyIso(x.birth_date), phone: x.phone,
        created_at: x.created_at, access_status: x.access_status, access_granted_at: x.access_granted_at, access_until: x.access_until,
        access_revoked_at: x.access_revoked_at, refunded_at: x.refunded_at, cancelled_at: x.cancelled_at, cancel_reason: x.cancel_reason,
        refund_window: payments.refundWindow(x, x.version_terms)
      };
    });
  }

  function customerHistory(rows) {
    return rows.filter(function (h) { return CUSTOMER_EVENTS[h.action]; }).map(function (h) {
      var d = h.details || {};
      var label = CUSTOMER_EVENTS[h.action];
      if ((h.action === 'payment_recorded' || h.action === 'payment_confirmed' || h.action === 'refund_completed') && d.amount) label += ': ' + render.formatMoney(Math.abs(d.amount));
      if (h.action === 'access_granted' && d.access_until) label += ' (' + render.formatDate(h.created_at) + ' — ' + render.formatDate(d.access_until) + ')';
      return { label: label, at: h.created_at, by: h.actor_type === 'admin' ? ('Admin: ' + (h.actor_name || '')) : (h.actor_type === 'customer' ? 'Siz' : 'Tizim') };
    });
  }

  // O'quvchi va mijoz sahifasi uchun to'lov ma'lumotlari: kartalar, cheklar, qaytarish
  async function paymentInfo(contractId) {
    var c = (await pool.query(
      `SELECT c.id, c.status, c.accepted_at, c.paid_amount, c.payment_status, c.access_status, c.access_granted_at, c.access_until, c.refunded_at,
              c.individual_terms, v.terms AS version_terms
       FROM contracts c JOIN contract_versions v ON v.id = c.version_id WHERE c.id = $1`, [Number(contractId)])).rows[0];
    var pr = render.computePricing(c.version_terms, c.individual_terms);
    var files = (await payments.listFiles(c.id)).map(function (f) {
      return { id: f.id, kind: f.kind, status: f.status, file_name: f.file_name, mime: f.mime, size: f.size, created_at: f.created_at,
        uploaded_by: f.uploaded_by_type === 'admin' ? 'Admin' : 'Siz', declared_amount: f.declared_amount, payment_amount: f.payment_amount,
        reviewed_at: f.reviewed_at, reviewed_by_name: f.reviewed_by_name, review_note: f.review_note };
    });
    var refunds = (await payments.listRefundRequests(c.id)).map(function (r) {
      return { id: r.id, status: r.status, reason: r.reason, created_at: r.created_at, resolved_at: r.resolved_at, resolution_note: r.resolution_note };
    });
    var win = payments.refundWindow(c, c.version_terms);
    return {
      cards: c.accepted_at && c.status === 'accepted' && c.payment_status !== 'paid' ? await payments.paymentCards() : [],
      final_price: pr.final_price, paid_amount: Number(c.paid_amount) || 0, remaining: Math.max(0, pr.final_price - (Number(c.paid_amount) || 0)),
      payment_status: c.payment_status, payment_label: PAYMENT_LABELS[c.payment_status],
      can_upload: Boolean(c.accepted_at) && c.status === 'accepted' && c.payment_status !== 'paid',
      files: files, refund_requests: refunds,
      refund: { days: win.days, until: win.until, open: win.open && c.status === 'accepted' && Number(c.paid_amount) > 0 && !refunds.some(function (r) { return r.status === 'open'; }) },
      access: { status: c.access_status, label: ACCESS_LABELS[c.access_status], from: c.access_granted_at, until: c.access_until }
    };
  }

  async function myContract(user, id) {
    var c = (await pool.query('SELECT id, user_id, status, accepted_at, snapshot_json, snapshot_hash, pdf_sha256 FROM contracts WHERE id = $1', [Number(id)])).rows[0];
    // Boshqa xaridorning shartnomasi mavjudligini ham oshkor qilmaymiz
    if (!c || !user || c.user_id !== user.id) throw ServiceError(404, 'Shartnoma topilmadi');
    var list = await myContracts(user);
    var summary = list.find(function (x) { return x.id === c.id; }) || null;
    var history = customerHistory((await pool.query(
      'SELECT action, actor_type, actor_name, created_at, details FROM contract_audit_logs WHERE contract_id = $1 ORDER BY id', [c.id])).rows);
    return { contract: summary, doc: c.accepted_at ? c.snapshot_json : null, snapshot_hash: c.snapshot_hash, pdf_sha256: c.pdf_sha256,
      history: history, payment: await paymentInfo(c.id) };
  }

  async function ownContract(user, id) {
    var c = (await pool.query('SELECT id, user_id, telegram_id FROM contracts WHERE id = $1', [Number(id)])).rows[0];
    if (!c || !user || c.user_id !== user.id) throw ServiceError(404, 'Shartnoma topilmadi');
    return c;
  }

  async function myUploadReceipt(user, id, file) {
    var c = await ownContract(user, id);
    return { file: await payments.saveFile(Object.assign({}, file, { contract_id: c.id, kind: 'payment_receipt', source: 'miniapp',
      uploader: { type: 'customer', id: Number(user.telegram_id), name: [user.first_name, user.last_name].filter(Boolean).join(' ') } })) };
  }
  async function myFileLink(user, id, fileId, disposition) {
    var c = await ownContract(user, id);
    await payments.fileForContract(fileId, c.id);
    return { url: payments.fileLink(fileId, disposition) };
  }
  async function myRefundRequest(user, id, reason) {
    var c = await ownContract(user, id);
    return payments.requestRefund(c.id, reason, 'miniapp', { type: 'customer', id: Number(user.telegram_id) });
  }

  // ---- Mijoz sahifasi (havola + sessiya) ----
  async function publicPayment(token, session, ip) {
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    requireViewSession(c, p, session);
    if (!c.accepted_at) throw ServiceError(400, 'Avval shartnomani tasdiqlang.');
    return paymentInfo(c.id);
  }
  async function publicUploadReceipt(token, session, file, ip) {
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    requireViewSession(c, p, session);
    return { file: await payments.saveFile(Object.assign({}, file, { contract_id: c.id, kind: 'payment_receipt', source: 'web',
      uploader: { type: 'customer', id: p.id, name: p.last_name + ' ' + p.first_name } })) };
  }
  async function publicFileLink(token, session, fileId, disposition, ip) {
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    requireViewSession(c, p, session);
    await payments.fileForContract(fileId, c.id);
    return { url: payments.fileLink(fileId, disposition) };
  }
  async function publicRefundRequest(token, session, reason, ip) {
    var c = await resolveToken(token, ip);
    var p = await participantOf(c.id);
    requireViewSession(c, p, session);
    return payments.requestRefund(c.id, reason, 'web', { type: 'customer', id: p.id });
  }

  // ---- Admin ----
  async function adminUploadFile(id, kind, file, admin) {
    var f = await payments.saveFile(Object.assign({}, file, { contract_id: Number(id), kind: kind, source: 'admin', uploader: adminActor(admin) }));
    return { file: f };
  }
  async function adminFileLink(fileId, admin, disposition) {
    var f = (await pool.query('SELECT id, contract_id FROM contract_files WHERE id = $1', [Number(fileId)])).rows[0];
    if (!f) throw ServiceError(404, 'Fayl topilmadi');
    await audit(null, { actor: adminActor(admin), contract_id: f.contract_id, action: 'receipt_viewed', details: { file_id: f.id } });
    return { url: payments.fileLink(f.id, disposition) };
  }

  async function myPdfLink(user, id, disposition) {
    var c = (await pool.query('SELECT id, user_id, accepted_at FROM contracts WHERE id = $1', [Number(id)])).rows[0];
    if (!c || !user || c.user_id !== user.id) throw ServiceError(404, 'Shartnoma topilmadi');
    if (!c.accepted_at) throw ServiceError(400, 'Shartnoma hali tasdiqlanmagan');
    await audit(null, { actor: { type: 'customer', id: Number(user.telegram_id) }, contract_id: c.id, action: 'pdf_link_issued', details: { by: 'miniapp' } });
    return { url: pdfDownloadUrl(c.id, disposition) };
  }

  function adminPdfLink(id, admin, disposition) {
    return audit(null, { actor: adminActor(admin), contract_id: Number(id), action: 'pdf_link_issued', details: { by: 'admin' } })
      .then(function () { return { url: pdfDownloadUrl(Number(id), disposition) }; });
  }

  function exportLink(filters, admin) {
    var t = cu.sign(cfg.secret, { p: 'xlsx', f: { filter: filters.filter || 'all', search: String(filters.search || '').slice(0, 100), test: filters.test || '' }, a: adminActor(admin).id }, 300);
    return { url: '/api/contract-files/export.xlsx?t=' + encodeURIComponent(t) };
  }

  async function isAdminTelegram(tgId) {
    if (!tgId) return null;
    if (cfg.adminTelegramId && String(tgId) === cfg.adminTelegramId) return { telegram_id: String(tgId), role: 'super_admin', first_name: 'Super admin' };
    var r = await pool.query('SELECT telegram_id, role, first_name FROM admins WHERE telegram_id = $1', [String(tgId)]).catch(function () { return { rows: [] }; });
    return r.rows[0] ? Object.assign({}, r.rows[0], { telegram_id: String(r.rows[0].telegram_id) }) : null;
  }

  return {
    payments: payments,
    confirmReceipt: payments.confirmReceipt, rejectReceipt: payments.rejectReceipt, refundAndRevoke: payments.refundAndRevoke,
    rejectRefundRequest: payments.rejectRefundRequest, pendingWork: payments.pendingWork, getFileBytes: payments.getFileBytes,
    saveFile: payments.saveFile, paymentInfo: paymentInfo,
    myUploadReceipt: myUploadReceipt, myFileLink: myFileLink, myRefundRequest: myRefundRequest,
    publicPayment: publicPayment, publicUploadReceipt: publicUploadReceipt, publicFileLink: publicFileLink, publicRefundRequest: publicRefundRequest,
    adminUploadFile: adminUploadFile, adminFileLink: adminFileLink,
    ServiceError: ServiceError, cfg: cfg, STATUS_LABELS: STATUS_LABELS, PAYMENT_LABELS: PAYMENT_LABELS, ACCESS_LABELS: ACCESS_LABELS, VERSION_LABELS: VERSION_LABELS,
    audit: audit, isSuper: isSuper,
    listTemplates: listTemplates, getTemplate: getTemplate, createTemplate: createTemplate, getVersion: getVersion,
    createVersionFrom: createVersionFrom, updateDraft: updateDraft, deleteDraft: deleteDraft, submitForReview: submitForReview,
    returnToDraft: returnToDraft, markClauseReviewed: markClauseReviewed, approveVersion: approveVersion, activateVersion: activateVersion,
    previewVersion: previewVersion, previewVersionPdf: previewVersionPdf,
    createContract: createContract, regenerateLink: regenerateLink, revokeLink: revokeLink, cancelContract: cancelContract,
    listContracts: listContracts, stats: stats, getContractAdmin: getContractAdmin, recordPayment: recordPayment,
    setInstallmentAgreed: setInstallmentAgreed, linkUser: linkUser, grantAccess: grantAccess,
    listObjections: listObjections, replyObjection: replyObjection, proposeReplacement: proposeReplacement,
    auditLog: auditLog, verifyAuditChain: verifyAuditChain, getPdfBytes: getPdfBytes, adminPdfLink: adminPdfLink, exportLink: exportLink,
    publicLoad: publicLoad, publicSaveParticipant: publicSaveParticipant, publicSendOtp: publicSendOtp, publicVerifyOtp: publicVerifyOtp,
    publicDocument: publicDocument, publicAccept: publicAccept, publicObjection: publicObjection, publicPdfLink: publicPdfLink,
    publicTelegramLink: publicTelegramLink, linkTelegramByCode: linkTelegramByCode,
    publicPreviewPdfLink: publicPreviewPdfLink, customerPreviewPdf: customerPreviewPdf,
    myContracts: myContracts, myContract: myContract, myPdfLink: myPdfLink, isAdminTelegram: isAdminTelegram, findUserByTelegram: findUserByTelegram
  };
};
