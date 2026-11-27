'use strict';
/**
 * Lokal test PostgreSQL (faqat ishlab chiquvchi kompyuterida).
 *   cd tools/testdb && npm install && node start.js
 * Natija: postgres://postgres:test@127.0.0.1:54329/intpro_test
 * Production yoki Railway bilan aloqasi yo'q. Ctrl+C — to'xtatadi va ma'lumotlarni o'chiradi.
 */
var path = require('path');
var mod = require('embedded-postgres');
var EmbeddedPostgres = mod.default || mod;

var PORT = Number(process.env.TESTDB_PORT || 54329);
var pg = new EmbeddedPostgres({
  databaseDir: path.join(__dirname, '.data'),
  user: 'postgres',
  password: 'test',
  port: PORT,
  persistent: false,
  // Railway bilan bir xil: UTF8 (Windows default WIN1251 o'zbekcha ʻ ʼ harflarini saqlay olmaydi)
  initdbFlags: ['--encoding=UTF8', '--locale=C']
});

(async function () {
  // Oldingi ishga tushirish to'satdan to'xtatilgan bo'lsa (Ctrl+C'siz), eski vaqtinchalik ma'lumotlar qoladi
  require('fs').rmSync(path.join(__dirname, '.data'), { recursive: true, force: true });
  await pg.initialise();
  await pg.start();
  try { await pg.createDatabase('intpro_test'); } catch (e) { /* allaqachon bor */ }
  console.log('TESTDB_READY postgres://postgres:test@127.0.0.1:' + PORT + '/intpro_test');
})().catch(function (e) { console.error('TESTDB_ERROR', e); process.exit(1); });

async function stop() { try { await pg.stop(); } catch (e) {} process.exit(0); }
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
