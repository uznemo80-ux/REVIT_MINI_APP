'use strict';
// Xaridorlar bazasini Excel (XLSX) ko'rinishida eksport qilish
var ExcelJS = require('exceljs');
var render = require('./render');

var COLUMNS = [
  { header: 'ID', key: 'id', width: 8 },
  { header: 'Shartnoma raqami', key: 'contract_number', width: 26 },
  { header: 'Ism-familiya', key: 'full_name', width: 28 },
  { header: 'Tug‘ilgan sana', key: 'birth_date', width: 14 },
  { header: 'Telefon raqami', key: 'phone', width: 17 },
  { header: 'Kurs nomi', key: 'course_title', width: 40 },
  { header: 'Shartnoma versiyasi', key: 'version_label', width: 12 },
  { header: 'Tasdiqlangan sana', key: 'accepted_at', width: 20 },
  { header: 'To‘lov holati', key: 'payment_label', width: 16 },
  { header: 'Kursga kirish holati', key: 'access_label', width: 16 },
  { header: 'Shartnoma holati', key: 'status_label', width: 18 },
  { header: 'Yakuniy summa (so‘m)', key: 'final_price', width: 16 },
  { header: 'To‘langan (so‘m)', key: 'paid_amount', width: 16 },
  { header: 'To‘lov turi', key: 'payment_type', width: 14 },
  { header: 'Test', key: 'is_test', width: 7 }
];

async function buildWorkbook(items, meta) {
  var wb = new ExcelJS.Workbook();
  wb.creator = 'INTPRO shartnoma tizimi';
  wb.created = new Date();
  var ws = wb.addWorksheet('Xaridorlar', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = COLUMNS;
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } };
  items.forEach(function (r) {
    ws.addRow({
      id: r.id,
      contract_number: r.contract_number,
      full_name: [r.last_name, r.first_name].filter(Boolean).join(' '),
      birth_date: r.birth_date ? render.formatDate(r.birth_date) : '',
      phone: r.phone || '',
      course_title: r.course_title || '',
      version_label: r.version_label,
      accepted_at: r.accepted_at ? render.formatDateTime(r.accepted_at).replace(' (Toshkent vaqti)', '') : '',
      payment_label: r.payment_label,
      access_label: r.access_label,
      status_label: r.status_label,
      final_price: Number(r.final_price) || 0,
      paid_amount: Number(r.paid_amount) || 0,
      payment_type: r.payment_type === 'installment' ? 'Bo‘lib to‘lash' : 'To‘liq',
      is_test: r.is_test ? 'ha' : ''
    });
  });
  ['final_price', 'paid_amount'].forEach(function (k) { ws.getColumn(k).numFmt = '#,##0'; });
  ws.autoFilter = { from: 'A1', to: { row: 1, column: COLUMNS.length } };
  var info = wb.addWorksheet('Ma’lumot');
  info.addRow(['Eksport vaqti', render.formatDateTime(new Date())]);
  info.addRow(['Filtr', meta && meta.filter || 'all']);
  info.addRow(['Qidiruv', meta && meta.search || '']);
  info.addRow(['Yozuvlar soni', items.length]);
  info.addRow(['Ogohlantirish', 'Faylda shaxsiy ma’lumotlar bor. Uni tarqatmang va ish tugagach o‘chiring.']);
  info.getColumn(1).width = 18; info.getColumn(2).width = 70;
  return wb.xlsx.writeBuffer();
}

module.exports = { buildWorkbook: buildWorkbook };
