'use strict';
// ======================================================
// Shartnoma moduli migratsiyalari (services/contracts/migrations/*.sql)
// Asosiy migrations/ papkasidan ALOHIDA: CONTRACTS_ENABLED=false bo'lsa production bazaga
// bitta ham jadval qo'shilmaydi. Kalit: app_migrations.key = 'contracts:<fayl>'.
// ======================================================
var fs = require('fs');
var path = require('path');

var LOCK_KEY = 84211700; // pg_advisory_lock — bir nechta instansiya bir vaqtda qo'llamasin

async function waitForCoreTables(pool) {
  for (var i = 0; i < 60; i++) {
    var r = await pool.query("SELECT to_regclass('public.users') AS u, to_regclass('public.courses') AS c")
      .catch(function () { return { rows: [{}] }; });
    if (r.rows[0] && r.rows[0].u && r.rows[0].c) return true;
    await new Promise(function (res) { setTimeout(res, 1000); });
  }
  throw new Error('users/courses jadvallari tayyor emas');
}

// Yangi bazada server.js ning runSqlMigrations() ham bir vaqtda "CREATE TABLE IF NOT EXISTS app_migrations"
// bajaradi — PostgreSQL'da bu poyga (23505 pg_type_typname_nsp_index) beradi. Shuning uchun qayta urinamiz.
async function runContractMigrations(pool) {
  var lastErr = null;
  for (var attempt = 1; attempt <= 6; attempt++) {
    try { return await runOnce(pool); } catch (e) {
      lastErr = e;
      console.warn('  [WARN] Shartnoma migratsiyasi urinish ' + attempt + ' muvaffaqiyatsiz: ' + e.message);
      await new Promise(function (r) { setTimeout(r, 1500 * attempt); });
    }
  }
  throw lastErr;
}

async function runOnce(pool) {
  var dir = path.join(__dirname, 'migrations');
  var files = fs.readdirSync(dir).filter(function (f) { return /^\d+_.+\.sql$/.test(f); }).sort();
  await waitForCoreTables(pool);
  await pool.query('CREATE TABLE IF NOT EXISTS app_migrations (key TEXT PRIMARY KEY, done_at TIMESTAMPTZ DEFAULT NOW())');
  var client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    for (var i = 0; i < files.length; i++) {
      var key = 'contracts:' + files[i];
      var done = await client.query('SELECT 1 FROM app_migrations WHERE key = $1', [key]);
      if (done.rows.length) continue;
      try {
        await client.query(fs.readFileSync(path.join(dir, files[i]), 'utf8'));
        await client.query('INSERT INTO app_migrations (key) VALUES ($1) ON CONFLICT DO NOTHING', [key]);
        console.log('  [OK] Shartnoma migratsiyasi qo\'llandi: ' + files[i]);
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (rb) {}
        throw new Error('Shartnoma migratsiyasi ' + files[i] + ': ' + e.message);
      }
    }
  } finally {
    try { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]); } catch (e) {}
    client.release();
  }
}

module.exports = { runContractMigrations: runContractMigrations };
