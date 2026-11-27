'use strict';
// ======================================================
// Shartnoma PDF (pdfkit + DejaVu Sans — o'zbek lotin ʻ ʼ va kirill harflari uchun)
// Tasdiqlangan shartnoma PDF'i BIR MARTA yaratiladi va baytlari bazada saqlanadi.
// ======================================================
var path = require('path');
var PDFDocument = require('pdfkit');
var render = require('./render');

var FONT_DIR = path.join(path.dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
var FONT_REGULAR = path.join(FONT_DIR, 'DejaVuSans.ttf');
var FONT_BOLD = path.join(FONT_DIR, 'DejaVuSans-Bold.ttf');

var INK = '#111111';
var MUTED = '#555555';
var LINE = '#bbbbbb';

/**
 * @param {object} doc        render.renderDocument(...).doc
 * @param {object} opts
 *   contentHash   — snapshot hash (SHA-256)
 *   acceptance    — { accepted_at, otp_verified, phone_verify_method, phone_verified_at, ip } yoki null (preview)
 *   watermark     — masalan 'TEST — HAQIQIY SHARTNOMA EMAS' yoki 'NAMUNA — QORALAMA'
 * @returns {Promise<Buffer>}
 */
function generatePdf(doc, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    var acc = opts.acceptance || null;
    var created = acc && acc.accepted_at ? new Date(acc.accepted_at) : new Date();
    var pdf = new PDFDocument({
      size: 'A4',
      margins: { top: 56, bottom: 64, left: 56, right: 56 },
      bufferPages: true,
      info: {
        Title: (doc.title || 'Shartnoma') + ' № ' + doc.contract_number,
        Author: doc.seller_name || 'YOSHUZBEKK',
        Subject: doc.course_title || '',
        Creator: 'INTPRO elektron shartnoma tizimi',
        Producer: 'INTPRO',
        CreationDate: created,
        ModDate: created
      }
    });
    var chunks = [];
    pdf.on('data', function (c) { chunks.push(c); });
    pdf.on('end', function () { resolve(Buffer.concat(chunks)); });
    pdf.on('error', reject);

    try {
      pdf.registerFont('R', FONT_REGULAR);
      pdf.registerFont('B', FONT_BOLD);
      var W = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;

      // ---------- Sarlavha ----------
      pdf.fillColor(INK).font('B').fontSize(15).text(String(doc.title || 'Shartnoma').toUpperCase(), { align: 'center' });
      pdf.moveDown(0.3);
      pdf.font('R').fontSize(10.5).fillColor(MUTED)
        .text('Shartnoma № ' + doc.contract_number + '   ·   Versiya ' + doc.version_label, { align: 'center' });
      pdf.moveDown(0.8);
      var dateLine = acc && acc.accepted_at ? render.formatDate(acc.accepted_at) : '[sana tasdiqlashda qo‘yiladi]';
      var y = pdf.y;
      pdf.fillColor(INK).fontSize(10.5).text(doc.city || '', pdf.page.margins.left, y, { width: W / 2 });
      pdf.text(dateLine, pdf.page.margins.left + W / 2, y, { width: W / 2, align: 'right' });
      pdf.x = pdf.page.margins.left;
      pdf.moveDown(1);

      // ---------- Asosiy shartlar qutisi ----------
      var p = doc.pricing || {};
      var rows = [
        ['Kurs', doc.course_title || '-']
      ];
      if (doc.full_price && doc.full_price > p.price) rows.push(['To‘liq narx (chegirmasiz)', render.formatMoney(doc.full_price)]);
      rows = rows.concat([
        ['Kurs narxi', render.formatMoney(p.price)],
        ['Chegirma', p.discount_total ? ((p.discount_percent ? p.discount_percent + '% · ' : '') + render.formatMoney(p.discount_total)) : 'yo‘q'],
        ['Yakuniy summa', render.formatMoney(p.final_price)],
        ['To‘lov turi', p.payment_type === 'installment' ? 'Bo‘lib to‘lash' : 'To‘liq to‘lov'],
        ['Kirish muddati', doc.access_period_days ? doc.access_period_days + ' kun' : '-']
      ]);
      if (doc.buyer) {
        rows.push(['Xaridor', [doc.buyer.last_name, doc.buyer.first_name].join(' ')]);
        rows.push(['Tug‘ilgan sana', render.formatDate(doc.buyer.birth_date)]);
        rows.push(['Telefon', doc.buyer.phone || '-']);
      }
      drawKeyValueBox(pdf, rows, W);
      pdf.moveDown(1);

      // ---------- Bandlar ----------
      (doc.clauses || []).forEach(function (c) {
        ensureSpace(pdf, 60);
        pdf.font('B').fontSize(11).fillColor(INK).text(c.n + '. ' + c.title, { width: W });
        pdf.moveDown(0.25);
        pdf.font('R').fontSize(10).fillColor(INK).text(c.body, { width: W, align: 'justify', lineGap: 1.5 });
        pdf.moveDown(0.7);
      });

      // ---------- Elektron tasdiqlash ma'lumotlari ----------
      ensureSpace(pdf, 230);
      pdf.moveDown(0.5);
      pdf.font('B').fontSize(11.5).fillColor(INK).text('ELEKTRON TASDIQLASH MA’LUMOTLARI', { width: W });
      pdf.moveDown(0.4);
      var accRows;
      if (acc && acc.accepted_at) {
        var phoneLine;
        if (acc.otp_verified) {
          phoneLine = (acc.phone_verify_method === 'test' ? 'Test rejimidagi kod bilan tasdiqlangan' : 'SMS kod orqali tasdiqlangan') +
            (acc.phone_verified_at ? ' · ' + render.formatDateTime(acc.phone_verified_at) : '');
        } else {
          phoneLine = 'Telefon raqami SMS orqali tasdiqlanmagan';
        }
        accRows = [
          ['Holat', 'Elektron shaklda tasdiqlangan'],
          ['Rozilik vaqti', render.formatDateTime(acc.accepted_at)],
          ['Rozilik belgilari', '✓ Shartnomani to‘liq o‘qib chiqdim   ✓ Shartnoma shartlariga roziman'],
          ['Telefon', phoneLine],
          ['Shartnoma versiyasi', doc.version_label],
          ['IP-manzil', acc.ip || '-'],
          ['Matn hashi (SHA-256)', opts.contentHash || '-']
        ];
      } else {
        accRows = [['Holat', 'Hali tasdiqlanmagan (oldindan ko‘rish)'], ['Matn hashi (SHA-256)', opts.contentHash || '-']];
      }
      drawKeyValueBox(pdf, accRows, W);
      pdf.moveDown(0.6);
      pdf.font('R').fontSize(8.5).fillColor(MUTED).text(
        'Ushbu hujjat xaridor tomonidan elektron sahifada oddiy elektron rozilik bildirish orqali tasdiqlangan. ' +
        'U elektron raqamli imzo (ERI) bilan imzolanmagan va ERI bilan imzolangan hujjatga tenglashtirilmaydi. ' +
        'Hujjat matni tasdiqlangan paytdagi holatida o‘zgarmas nusxa sifatida saqlanadi; yuqoridagi hash orqali uning yaxlitligini tekshirish mumkin.',
        { width: W, align: 'justify' }
      );

      // ---------- Har bir sahifa: pastki qator va suv belgisi ----------
      var range = pdf.bufferedPageRange();
      for (var i = range.start; i < range.start + range.count; i++) {
        pdf.switchToPage(i);
        var bottom = pdf.page.margins.bottom;
        pdf.page.margins.bottom = 0;
        pdf.font('R').fontSize(8).fillColor(MUTED).text(
          'Shartnoma № ' + doc.contract_number + ' · v' + doc.version_label + (acc ? ' · Elektron shaklda tasdiqlangan' : '') + '   —   ' + (i + 1) + '/' + range.count,
          pdf.page.margins.left, pdf.page.height - 40, { width: W, align: 'center', lineBreak: false }
        );
        if (opts.watermark) drawWatermark(pdf, opts.watermark);
        pdf.page.margins.bottom = bottom;
      }
      pdf.end();
    } catch (e) {
      reject(e);
    }
  });
}

function ensureSpace(pdf, h) {
  if (pdf.y + h > pdf.page.height - pdf.page.margins.bottom) pdf.addPage();
}

function drawKeyValueBox(pdf, rows, W) {
  var left = pdf.page.margins.left;
  var keyW = 140;
  var padX = 8, padY = 5;
  rows.forEach(function (r, idx) {
    pdf.font('R').fontSize(9.5);
    var h = Math.max(pdf.heightOfString(String(r[1]), { width: W - keyW - padX * 2 }), pdf.heightOfString(String(r[0]), { width: keyW - padX })) + padY * 2;
    ensureSpace(pdf, h);
    var top = pdf.y;
    if (idx % 2 === 0) pdf.save().rect(left, top, W, h).fill('#f3f3f3').restore();
    pdf.fillColor(MUTED).font('R').text(String(r[0]), left + padX, top + padY, { width: keyW - padX });
    pdf.fillColor(INK).font('B').text(String(r[1]), left + keyW, top + padY, { width: W - keyW - padX });
    pdf.y = top + h;
    pdf.x = left;
  });
  pdf.save().moveTo(left, pdf.y).lineTo(left + W, pdf.y).strokeColor(LINE).lineWidth(0.5).stroke().restore();
}

function drawWatermark(pdf, text) {
  pdf.save();
  pdf.rotate(-35, { origin: [pdf.page.width / 2, pdf.page.height / 2] });
  pdf.font('B').fontSize(28).fillColor('#c62828').fillOpacity(0.13)
    .text(text, -pdf.page.width * 0.25, pdf.page.height / 2 - 16, { width: pdf.page.width * 1.5, align: 'center', lineBreak: false });
  pdf.restore();
  pdf.fillOpacity(1);
}

module.exports = { generatePdf: generatePdf };
