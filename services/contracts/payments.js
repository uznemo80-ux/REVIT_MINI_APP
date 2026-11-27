'use strict';
// ======================================================
// To'lov cheklari, to'lovni tasdiqlash, pulni qaytarish va kirishni bekor qilish
// service.js ichidan chaqiriladi: require('./payments')(internals)
// Chek fayllari bazada (BYTEA) saqlanadi; faqat imzolangan 5 daqiqalik havola orqali beriladi.
// ======================================================
var cu = require('./crypto');
var render = require('./render');

var MAX_FILE = 10 * 1024 * 1024;

// Fayl turini kengaytma yoki mijoz aytgan MIME bo'yicha emas, birinchi baytlari bo'yicha aniqlaymiz
function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.slice(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  var brand = buf.slice(4, 12).toString('latin1');
  if (/^ftyp(heic|heix|hevc|mif1|msf1)/.test(brand)) return 'image/heic';
  return null;
}
var EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'application/pdf': '.pdf', 'image/webp': '.webp', 'image/heic': '.heic' };

function safeName(name, mime) {
  var n = String(name || '').replace(/[^\p{L}\p{N}._ -]/gu, '').trim().slice(0, 120);
  if (!n) n = 'chek';
  if (!/\.[a-z0-9]{2,5}$/i.test(n)) n += EXT[mime] || '';
  return n;
}

module.exports = function createPayments(I) {
  var pool = I.pool, cfg = I.cfg, tx = I.tx, audit = I.audit, ServiceError = I.ServiceError;

  function refundWindow(c, terms) {
    var days = Number((terms || {}).refund_window_days) || 0;
    var start = c.access_granted_at || c.accepted_at || null;
    if (!start || !days) return { days: days, start: start, until: null, open: false };
    var until = new Date(new Date(start).getTime() + days * 24 * 3600 * 1000);
    return { days: days, start: start, until: until, open: Date.now() <= until.getTime(), basis: c.access_granted_at ? 'access' : 'accepted' };
  }

  async function contractRow(db, id, lock) {
    var r = await (db || pool).query(
      `SELECT c.*, v.terms AS version_terms FROM contracts c JOIN contract_versions v ON v.id = c.version_id WHERE c.id = $1` + (lock ? ' FOR UPDATE OF c' : ''), [Number(id)]);
    return r.rows[0] || null;
  }

  // ---------------- Chek yuklash ----------------
  async function saveFile(input) {
    var buf = input.bytes;
    if (!Buffer.isBuffer(buf) || !buf.length) throw ServiceError(400, 'Fayl topilmadi. Chekning rasmi yoki PDF faylini tanlang.');
    if (buf.length > MAX_FILE) throw ServiceError(413, 'Fayl juda katta (10 MB dan oshmasin).');
    var mime = sniffMime(buf);
    if (!mime) throw ServiceError(415, 'Faqat rasm (JPG, PNG, WEBP, HEIC) yoki PDF fayl yuklash mumkin.');
    var kind = input.kind === 'refund_receipt' ? 'refund_receipt' : 'payment_receipt';
    var declared = input.declared_amount === undefined || input.declared_amount === null || input.declared_amount === ''
      ? null : Math.round(Number(String(input.declared_amount).replace(/\s/g, '')));
    if (declared !== null && (!isFinite(declared) || declared <= 0 || declared > 1e11)) throw ServiceError(400, 'To‘lov summasi noto‘g‘ri.');

    var saved = await tx(async function (db) {
      var c = await contractRow(db, input.contract_id, true);
      if (!c) throw ServiceError(404, 'Shartnoma topilmadi');
      if (kind === 'payment_receipt') {
        if (c.status !== 'accepted') throw ServiceError(409, c.status === 'cancelled' ? 'Shartnoma bekor qilingan.' : 'Avval shartnomani tasdiqlang, keyin to‘lov chekini yuboring.');
        var pend = (await db.query("SELECT count(*)::int AS n FROM contract_files WHERE contract_id = $1 AND status = 'pending'", [c.id])).rows[0].n;
        if (pend >= 5) throw ServiceError(429, 'Tekshiruvda 5 ta chek bor. Admin ko‘rib chiqishini kuting.');
      } else if (input.uploader.type !== 'admin') {
        throw ServiceError(403, 'Qaytarish chekini faqat admin yuklaydi.');
      }
      var status = kind === 'refund_receipt' ? 'attached' : 'pending';
      var r = await db.query(
        `INSERT INTO contract_files (contract_id, kind, status, uploaded_by_type, uploaded_by_id, uploaded_by_name, source, file_name, mime, size, sha256, bytes, declared_amount, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING id, contract_id, kind, status, uploaded_by_type, uploaded_by_name, source, file_name, mime, size, sha256, declared_amount, note, created_at`,
        [c.id, kind, status, input.uploader.type, input.uploader.id || null, input.uploader.name || null, input.source || 'web',
          safeName(input.file_name, mime), mime, buf.length, cu.sha256(buf), buf, declared, input.note ? String(input.note).slice(0, 1000) : null]);
      await audit(db, { actor: input.uploader, contract_id: c.id, action: kind === 'refund_receipt' ? 'refund_receipt_uploaded' : 'receipt_uploaded',
        details: { file_id: r.rows[0].id, size: buf.length, mime: mime, declared_amount: declared, source: input.source || 'web' } });
      return { file: r.rows[0], contract: c };
    });
    if (kind === 'payment_receipt' && I.onReceipt) {
      Promise.resolve(I.onReceipt(saved.file, saved.contract, buf)).catch(function (e) { console.warn('CONTRACT receipt notify:', e.message); });
    }
    return saved.file;
  }

  async function listFiles(contractId) {
    var r = await pool.query(
      `SELECT id, kind, status, uploaded_by_type, uploaded_by_name, source, file_name, mime, size, declared_amount, note,
              reviewed_by_name, reviewed_at, review_note, created_at,
              (SELECT p.amount FROM contract_payments p WHERE p.receipt_file_id = f.id LIMIT 1) AS payment_amount
       FROM contract_files f WHERE contract_id = $1 ORDER BY id`, [Number(contractId)]);
    return r.rows;
  }

  function fileLink(fileId, disposition) {
    return '/api/contract-files/receipt?t=' + encodeURIComponent(cu.sign(cfg.secret, { p: 'rcpt', fid: Number(fileId), d: disposition === 'attachment' ? 'attachment' : 'inline' }, 300));
  }

  async function fileForContract(fileId, contractId) {
    var r = await pool.query('SELECT id FROM contract_files WHERE id = $1 AND contract_id = $2', [Number(fileId), Number(contractId)]);
    if (!r.rows.length) throw ServiceError(404, 'Fayl topilmadi');
    return r.rows[0].id;
  }

  async function getFileBytes(fileId) {
    var r = await pool.query('SELECT id, file_name, mime, bytes, sha256 FROM contract_files WHERE id = $1', [Number(fileId)]);
    if (!r.rows.length) throw ServiceError(404, 'Fayl topilmadi');
    return r.rows[0];
  }

  // ---------------- To'lovni tasdiqlash / rad etish ----------------
  async function confirmReceipt(fileId, input, admin) {
    input = input || {};
    var res = await tx(async function (db) {
      var f = (await db.query('SELECT * FROM contract_files WHERE id = $1 FOR UPDATE', [Number(fileId)])).rows[0];
      if (!f) throw ServiceError(404, 'Chek topilmadi');
      if (f.kind !== 'payment_receipt') throw ServiceError(400, 'Bu to‘lov cheki emas');
      if (f.status !== 'pending') throw ServiceError(409, 'Bu chek allaqachon ko‘rib chiqilgan (' + f.status + ')');
      var c = await contractRow(db, f.contract_id, true);
      if (c.status !== 'accepted') throw ServiceError(409, 'Shartnoma tasdiqlangan holatda emas');
      var pr = render.computePricing(c.version_terms, c.individual_terms);
      var remaining = Math.max(0, pr.final_price - Number(c.paid_amount || 0));
      var amount = input.amount !== undefined && input.amount !== null && input.amount !== ''
        ? Math.round(Number(String(input.amount).replace(/\s/g, ''))) : (Number(f.declared_amount) || remaining);
      if (!isFinite(amount) || amount <= 0) throw ServiceError(400, 'To‘lov summasini kiriting (qolgan qarz: ' + render.formatMoney(remaining) + ').');
      var p = await db.query(
        `INSERT INTO contract_payments (contract_id, kind, amount, method, paid_at, note, recorded_by, recorded_by_name, receipt_file_id)
         VALUES ($1, 'payment', $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [c.id, amount, input.method ? String(input.method).slice(0, 40) : 'karta', f.created_at, 'Chek #' + f.id + (input.note ? ' · ' + String(input.note).slice(0, 500) : ''),
          I.adminActor(admin).id, I.adminActor(admin).name, f.id]);
      await db.query("UPDATE contract_files SET status = 'confirmed', reviewed_by = $2, reviewed_by_name = $3, reviewed_at = NOW(), review_note = $4 WHERE id = $1",
        [f.id, I.adminActor(admin).id, I.adminActor(admin).name, input.note ? String(input.note).slice(0, 1000) : null]);
      var st = await I.recomputePayment(db, c.id);
      await audit(db, { actor: I.adminActor(admin), contract_id: c.id, action: 'payment_confirmed',
        details: { file_id: f.id, payment_id: p.rows[0].id, amount: amount, payment_status: st.payment_status } });
      return { contract_id: c.id, contract_number: c.contract_number, telegram_id: c.telegram_id, amount: amount, payment_status: st.payment_status, paid_amount: st.paid_amount, final_price: st.final_price };
    });
    if (res.telegram_id && I.sendTelegram) {
      I.sendTelegram(res.telegram_id, '✅ To‘lovingiz tasdiqlandi: ' + render.formatMoney(res.amount) + '\nShartnoma № ' + res.contract_number +
        (res.payment_status === 'paid' ? '\n\nKursga kirish admin tomonidan ochiladi — sizga xabar keladi.' : '\nQolgan summa: ' + render.formatMoney(Math.max(0, res.final_price - res.paid_amount)))).catch(function () {});
    }
    return res;
  }

  async function rejectReceipt(fileId, note, admin) {
    note = String(note || '').trim();
    if (note.length < 3) throw ServiceError(400, 'Rad etish sababini yozing (mijozga ko‘rinadi).');
    var res = await tx(async function (db) {
      var f = (await db.query('SELECT f.*, c.telegram_id, c.contract_number FROM contract_files f JOIN contracts c ON c.id = f.contract_id WHERE f.id = $1 FOR UPDATE OF f', [Number(fileId)])).rows[0];
      if (!f) throw ServiceError(404, 'Chek topilmadi');
      if (f.status !== 'pending') throw ServiceError(409, 'Bu chek allaqachon ko‘rib chiqilgan');
      await db.query("UPDATE contract_files SET status = 'rejected', reviewed_by = $2, reviewed_by_name = $3, reviewed_at = NOW(), review_note = $4 WHERE id = $1",
        [f.id, I.adminActor(admin).id, I.adminActor(admin).name, note.slice(0, 1000)]);
      await audit(db, { actor: I.adminActor(admin), contract_id: f.contract_id, action: 'receipt_rejected', details: { file_id: f.id } });
      return f;
    });
    if (res.telegram_id && I.sendTelegram) {
      I.sendTelegram(res.telegram_id, '❌ To‘lov cheki qabul qilinmadi (shartnoma № ' + res.contract_number + ').\nSabab: ' + note.slice(0, 500) + '\n\nTo‘g‘ri chekni qayta yuboring.').catch(function () {});
    }
    return { ok: true, contract_id: res.contract_id };
  }

  // ---------------- Pulni qaytarish ----------------
  async function requestRefund(contractId, reason, via, actor) {
    reason = String(reason || '').trim();
    if (reason.length < 3) throw ServiceError(400, 'Sababini qisqacha yozing.', { fields: { reason: 'Kamida 3 belgi yozing.' } });
    var out = await tx(async function (db) {
      var c = await contractRow(db, contractId, true);
      if (!c) throw ServiceError(404, 'Shartnoma topilmadi');
      if (c.status !== 'accepted') throw ServiceError(409, c.status === 'cancelled' ? 'Shartnoma allaqachon bekor qilingan.' : 'Shartnoma tasdiqlanmagan.');
      if (Number(c.paid_amount) <= 0) throw ServiceError(409, 'Bu shartnoma bo‘yicha tasdiqlangan to‘lov yo‘q.');
      var w = refundWindow(c, c.version_terms);
      if (!w.open) throw ServiceError(409, 'Pulni qaytarish muddati (' + w.days + ' kun) tugagan.');
      var open = await db.query("SELECT 1 FROM contract_refund_requests WHERE contract_id = $1 AND status = 'open'", [c.id]);
      if (open.rows.length) throw ServiceError(409, 'So‘rovingiz allaqachon yuborilgan. Admin javobini kuting.');
      var r = await db.query('INSERT INTO contract_refund_requests (contract_id, reason, requested_via) VALUES ($1,$2,$3) RETURNING id, created_at', [c.id, reason.slice(0, 2000), via]);
      await audit(db, { actor: actor || { type: 'customer' }, contract_id: c.id, action: 'refund_requested', details: { request_id: r.rows[0].id, via: via } });
      return { id: r.rows[0].id, contract_number: c.contract_number, is_test: c.is_test, window_until: w.until };
    });
    if (I.notifyAdmin) {
      I.notifyAdmin((out.is_test ? '🧪 TEST · ' : '') + '↩️ Pulni qaytarish so‘rovi: shartnoma № ' + out.contract_number +
        '\nSabab: ' + reason.slice(0, 300) + '\n\nAdmin panel → Shartnomalar → shartnoma sahifasida “Pulni qaytarish va kirishni bekor qilish”.').catch(function () {});
    }
    return out;
  }

  async function rejectRefundRequest(requestId, note, admin) {
    note = String(note || '').trim();
    if (note.length < 3) throw ServiceError(400, 'Javob matnini yozing (mijozga ko‘rinadi).');
    var r = await tx(async function (db) {
      var q = (await db.query("SELECT r.*, c.telegram_id, c.contract_number FROM contract_refund_requests r JOIN contracts c ON c.id = r.contract_id WHERE r.id = $1 FOR UPDATE OF r", [Number(requestId)])).rows[0];
      if (!q) throw ServiceError(404, 'So‘rov topilmadi');
      if (q.status !== 'open') throw ServiceError(409, 'So‘rov allaqachon ko‘rib chiqilgan');
      await db.query("UPDATE contract_refund_requests SET status = 'rejected', resolved_by = $2, resolved_by_name = $3, resolved_at = NOW(), resolution_note = $4 WHERE id = $1",
        [q.id, I.adminActor(admin).id, I.adminActor(admin).name, note.slice(0, 2000)]);
      await audit(db, { actor: I.adminActor(admin), contract_id: q.contract_id, action: 'refund_request_rejected', details: { request_id: q.id } });
      return q;
    });
    if (r.telegram_id && I.sendTelegram) I.sendTelegram(r.telegram_id, 'Shartnoma № ' + r.contract_number + ' bo‘yicha pulni qaytarish so‘rovingizga javob:\n\n' + note.slice(0, 1500)).catch(function () {});
    return { ok: true };
  }

  /**
   * Pulni qaytarish + kursga kirishni bekor qilish + shartnomani bekor qilish (bitta amal).
   * revokeFn(userId) — server.js dagi mavjud kirish tizimini yopadi.
   */
  async function refundAndRevoke(contractId, input, admin, revokeFn) {
    I.requireSuper(admin, 'Pulni qaytarish');
    input = input || {};
    var reason = String(input.reason || '').trim();
    if (reason.length < 3) throw ServiceError(400, 'Qaytarish sababini yozing.');
    var res = await tx(async function (db) {
      var c = await contractRow(db, contractId, true);
      if (!c) throw ServiceError(404, 'Shartnoma topilmadi');
      if (c.status !== 'accepted') throw ServiceError(409, 'Faqat tasdiqlangan (faol) shartnoma bo‘yicha qaytarish mumkin.');
      var paid = Number(c.paid_amount) || 0;
      var amount = input.amount !== undefined && input.amount !== null && input.amount !== '' ? Math.round(Number(String(input.amount).replace(/\s/g, ''))) : paid;
      if (!isFinite(amount) || amount < 0 || amount > paid) throw ServiceError(400, 'Qaytariladigan summa 0 dan ' + render.formatMoney(paid) + ' gacha bo‘lsin.');
      var fileId = input.receipt_file_id ? Number(input.receipt_file_id) : null;
      if (fileId) {
        var f = (await db.query("SELECT id FROM contract_files WHERE id = $1 AND contract_id = $2 AND kind = 'refund_receipt'", [fileId, c.id])).rows[0];
        if (!f) throw ServiceError(400, 'Qaytarish cheki topilmadi. Avval chekni yuklang.');
      }
      var w = refundWindow(c, c.version_terms);
      if (amount > 0) {
        await db.query(
          `INSERT INTO contract_payments (contract_id, kind, amount, method, note, recorded_by, recorded_by_name, receipt_file_id)
           VALUES ($1, 'refund', $2, $3, $4, $5, $6, $7)`,
          [c.id, amount, input.method ? String(input.method).slice(0, 40) : 'karta', reason.slice(0, 500), I.adminActor(admin).id, I.adminActor(admin).name, fileId]);
      }
      await I.recomputePayment(db, c.id);
      var revoked = c.access_status === 'granted' && c.user_id && !c.is_test;
      var dryRun = c.access_status === 'granted' && c.user_id && c.is_test && !cfg.testAllowGrant;
      await db.query(
        `UPDATE contracts SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = $2, cancel_reason = $3, refunded_at = CASE WHEN $4 THEN NOW() ELSE refunded_at END,
                access_status = CASE WHEN access_status = 'granted' THEN 'revoked' ELSE access_status END,
                access_revoked_at = CASE WHEN access_status = 'granted' THEN NOW() ELSE access_revoked_at END
         WHERE id = $1`,
        [c.id, I.adminActor(admin).id, 'Pul qaytarildi: ' + reason.slice(0, 500), amount > 0]);
      await db.query("UPDATE contract_refund_requests SET status = 'approved', resolved_by = $2, resolved_by_name = $3, resolved_at = NOW(), resolution_note = $4 WHERE contract_id = $1 AND status = 'open'",
        [c.id, I.adminActor(admin).id, I.adminActor(admin).name, 'Pul qaytarildi']);
      await audit(db, { actor: I.adminActor(admin), contract_id: c.id, action: 'refund_completed',
        details: { amount: amount, receipt_file_id: fileId, within_window: w.open, window_days: w.days, access_was: c.access_status } });
      return { c: c, amount: amount, within_window: w.open, needs_revoke: c.access_status === 'granted' && c.user_id && (!c.is_test || cfg.testAllowGrant), dry_run: dryRun };
    });
    var accessRevoked = false;
    if (res.needs_revoke && typeof revokeFn === 'function') {
      await revokeFn(res.c.user_id);
      accessRevoked = true;
      await audit(null, { actor: I.adminActor(admin), contract_id: res.c.id, action: 'access_revoked', details: { reason: 'refund' } });
    }
    if (res.c.telegram_id && I.sendTelegram) {
      I.sendTelegram(res.c.telegram_id, '↩️ Shartnoma № ' + res.c.contract_number + ' bo‘yicha ' + render.formatMoney(res.amount) + ' qaytarildi va shartnoma bekor qilindi.' +
        '\nQaytarish cheki va shartnoma tarixi: Mini App → Profil → Mening shartnomalarim.').catch(function () {});
    }
    return { ok: true, amount: res.amount, within_window: res.within_window, access_revoked: accessRevoked, dry_run: res.dry_run };
  }

  async function listRefundRequests(contractId) {
    var r = await pool.query('SELECT id, reason, status, requested_via, resolved_by_name, resolved_at, resolution_note, created_at FROM contract_refund_requests WHERE contract_id = $1 ORDER BY id', [Number(contractId)]);
    return r.rows;
  }

  // Admin uchun: ko'rib chiqilishi kerak bo'lgan cheklar va qaytarish so'rovlari
  async function pendingWork() {
    var files = await pool.query(
      `SELECT f.id, f.contract_id, f.status, f.mime, f.size, f.declared_amount, f.source, f.uploaded_by_type, f.created_at,
              c.contract_number, c.is_test, c.paid_amount, c.individual_terms, v.terms AS version_terms, p.first_name, p.last_name, p.phone
       FROM contract_files f JOIN contracts c ON c.id = f.contract_id JOIN contract_versions v ON v.id = c.version_id
       LEFT JOIN contract_participants p ON p.contract_id = c.id AND p.role = 'buyer'
       WHERE f.status = 'pending' ORDER BY f.id`);
    var refunds = await pool.query(
      `SELECT r.id, r.contract_id, r.reason, r.requested_via, r.created_at, c.contract_number, c.is_test, c.paid_amount, p.first_name, p.last_name, p.phone
       FROM contract_refund_requests r JOIN contracts c ON c.id = r.contract_id
       LEFT JOIN contract_participants p ON p.contract_id = c.id AND p.role = 'buyer'
       WHERE r.status = 'open' ORDER BY r.id`);
    return {
      receipts: files.rows.map(function (f) {
        var pr = render.computePricing(f.version_terms, f.individual_terms);
        delete f.version_terms; delete f.individual_terms;
        f.final_price = pr.final_price;
        return f;
      }),
      refund_requests: refunds.rows
    };
  }

  // Faol to'lov kartalari — mavjud "To'lov va qo'llab-quvvatlash kartalari" (support_cards) jadvalidan
  async function paymentCards() {
    try {
      var r = await pool.query('SELECT id, card_type, card_number, cardholder_name FROM support_cards WHERE is_active = true ORDER BY id ASC');
      return r.rows;
    } catch (e) { return []; }
  }

  return {
    sniffMime: sniffMime, refundWindow: refundWindow, saveFile: saveFile, listFiles: listFiles, fileLink: fileLink,
    fileForContract: fileForContract, getFileBytes: getFileBytes, confirmReceipt: confirmReceipt, rejectReceipt: rejectReceipt,
    requestRefund: requestRefund, rejectRefundRequest: rejectRefundRequest, refundAndRevoke: refundAndRevoke,
    listRefundRequests: listRefundRequests, pendingWork: pendingWork, paymentCards: paymentCards
  };
};
