require('dotenv').config();

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var express = require('express');
var cors = require('cors');
var pgModule = require('pg');
var Pool = pgModule.Pool;

var verifyModule = require('./verifyTelegram');
var verifyInitData = verifyModule.verifyInitData;
var botModule = require('./bot');
var notifyAdmin = botModule.notifyAdmin;
var learningModule = require('./learningData');
var initLearningTables = learningModule.initLearningTables;
var materialsModule = require('./materialsData');
var initMaterialsTables = materialsModule.initMaterialsTables;
var normativesModule = require('./normativesData');
var urlValidator = require('./urlValidator');
var statsOverview = require('./statsOverview');
var geoCountry = require('./geoCountry');
var initNormativesTables = normativesModule.initNormativesTables;
var getNormativesList = normativesModule.getNormativesList;
var getNormativeDetail = normativesModule.getNormativeDetail;
var getPracticalCasesList = normativesModule.getPracticalCasesList;
var getPracticalCaseDetail = normativesModule.getPracticalCaseDetail;
var getNormativesStats = normativesModule.getNormativesStats;
var getNormativeTopicsList = normativesModule.getNormativeTopicsList;
var getNormativeTopicDetail = normativesModule.getNormativeTopicDetail;
var getNormativeTopicCategories = normativesModule.getNormativeTopicCategories;
var processModule = require('./processData');
var initProcessDatabase = processModule.initProcessDatabase;
var getProcessCategories = processModule.getProcessCategories;
var getProcessCategory = processModule.getProcessCategory;
var getProcessItems = processModule.getProcessItems;
var getProcessItemDetail = processModule.getProcessItemDetail;
var saveProcessCategory = processModule.saveProcessCategory;
var deleteProcessCategory = processModule.deleteProcessCategory;
var saveProcessItem = processModule.saveProcessItem;
var deleteProcessItem = processModule.deleteProcessItem;
var designProcessModule = require('./designProcessData');
var rabochkaProcessModule = require('./rabochkaProcessData');

var videoSourceService = require('./services/videoSourceService');
var signVideoToken = videoSourceService.signVideoToken;
var verifyVideoToken = videoSourceService.verifyVideoToken;
var parseTelegramVideoSource = videoSourceService.parseTelegramVideoSource;
var resolveLessonVideoSource = videoSourceService.resolveLessonVideoSource;

var telegramStreamService = require('./services/telegramStreamService');
var resolveTelegramFileId = telegramStreamService.resolveTelegramFileId;
var getTelegramFileStreamUrl = telegramStreamService.getTelegramFileStreamUrl;
var proxyStreamRange = telegramStreamService.proxyStreamRange;

var analyticsService = require('./services/analyticsService');

var app = express();

// ======================================================
// CONFIG
// ======================================================

var PORT = process.env.PORT || 3000;

var ADMIN_TELEGRAM_ID = String(
  process.env.ADMIN_TELEGRAM_ID || '8043641301'
).trim();

console.log('ADMIN TELEGRAM ID: ' + ADMIN_TELEGRAM_ID);

// ======================================================
// MIDDLEWARE
// ======================================================

// 5-TALAB: Xavfsizlik sarlavhalari (Security Headers)
app.use(function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Telegram WebApp iframe ichida to'g'ri ishlashi uchun frame-ancestors Telegram domenlariga ruxsat beradi
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https:; " +
    "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org telegram:; " +
    "img-src 'self' data: blob: https:; " +
    "media-src 'self' blob: https:; " +
    "connect-src 'self' blob: https:;"
  );
  next();
});

// 4-TALAB: Gzip siqish (Compression - yuklanish tezligini 4-5 barobar oshiradi)
var zlib = require('zlib');
try {
  var compression = require('compression');
  app.use(compression());
} catch (e) {
  // Built-in zlib fallback siqish mexanizmi (agar compression npm paketi o'rnatilmagan bo'lsa)
  app.use(function builtInCompression(req, res, next) {
    var enc = req.headers['accept-encoding'] || '';
    if (!enc.includes('gzip')) return next();

    res.on('pipe', function (src) {
      var ct = res.getHeader('Content-Type') || '';
      if (/text|javascript|json|css|svg|xml/i.test(ct)) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.removeHeader('Content-Length');
        var gz = zlib.createGzip();
        src.unpipe(res);
        src.pipe(gz).pipe(res);
      }
    });

    var origSend = res.send;
    res.send = function (body) {
      if (res.headersSent) return origSend.call(this, body);
      var ct = res.getHeader('Content-Type') || '';
      if ((/text|javascript|json|css|svg|xml/i.test(ct) || typeof body === 'string') && body) {
        var buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
        if (buf.length >= 1024) {
          zlib.gzip(buf, function (err, gzipped) {
            if (err) return origSend.call(res, body);
            res.removeHeader('Content-Length');
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            return origSend.call(res, gzipped);
          });
          return;
        }
      }
      return origSend.call(this, body);
    };

    next();
  });
}

// 5-TALAB: So'rovlar chegarasi (Rate Limiter)
var rateLimitMap = new Map();
var RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 daqiqa
var MAX_REQUESTS_PER_WINDOW = 180; // Umumiy API uchun minutiga 180 ta so'rov
var MAX_AUTH_REQUESTS = 40; // Auth/admin uchun minutiga 40 ta

setInterval(function () {
  var now = Date.now();
  for (var entry of rateLimitMap.entries()) {
    var key = entry[0];
    var record = entry[1];
    if (now - record.resetTime > RATE_LIMIT_WINDOW_MS) {
      rateLimitMap.delete(key);
    }
  }
}, 5 * 60 * 1000);

app.use(function rateLimiter(req, res, next) {
  // Statik fayllar (css, js, rasmlar) uchun rate limit qo'llanilmaydi
  if (req.method === 'GET' && !req.path.startsWith('/api')) {
    return next();
  }

  var forwarded = req.headers['x-forwarded-for'];
  var clientIp = (forwarded ? forwarded.split(',')[0].trim() : null) || req.socket.remoteAddress || 'unknown';
  var isAuthOrAdmin = req.path.includes('/auth') || req.path.includes('/admin') || req.path.includes('/login');
  var limit = isAuthOrAdmin ? MAX_AUTH_REQUESTS : MAX_REQUESTS_PER_WINDOW;
  var key = clientIp + ':' + (isAuthOrAdmin ? 'auth' : 'api');

  var now = Date.now();
  var record = rateLimitMap.get(key);

  if (!record || now > record.resetTime) {
    record = { count: 1, resetTime: now + RATE_LIMIT_WINDOW_MS };
    rateLimitMap.set(key, record);
  } else {
    record.count++;
  }

  res.setHeader('X-RateLimit-Limit', limit);
  res.setHeader('X-RateLimit-Remaining', Math.max(0, limit - record.count));
  res.setHeader('X-RateLimit-Reset', Math.ceil(record.resetTime / 1000));

  if (record.count > limit) {
    var retryAfterSec = Math.ceil((record.resetTime - now) / 1000);
    res.setHeader('Retry-After', retryAfterSec);
    return res.status(429).json({
      ok: false,
      error: "Juda ko'p so'rov yuborildi. Iltimos, birozdan keyin qayta urinib ko'ring.",
      retry_after: retryAfterSec
    });
  }

  next();
});

app.use(cors());

app.use(express.json({ limit: '10mb' }));

// ======================================================
// KUTUBXONA: PRO KITOBLAR HIMOYASI (server tomonda)
// Kursga a'zo bo'lmagan foydalanuvchiga PRO kitobning fayl havolalari (pdf_url, content_url,
// drive_file_id ...) hech bir /api/library/* javobida yuborilmaydi; o'rniga locked: true qo'yiladi.
// Admin va faol obunachi uchun javob o'zgarmaydi.
// ======================================================
var PRO_SECRET_FIELDS = ['pdf_url', 'content_url', 'drive_file_id', 'drive_file_name', 'drive_source_id', 'storage_id'];

function isProLibraryItem(o) {
  if (!o || typeof o !== 'object') return false;
  if (String(o.access_type || '').toLowerCase() === 'pro') return true;
  var cd = o.content_data;
  if (cd && typeof cd === 'string') { try { cd = JSON.parse(cd); } catch (e) { cd = null; } }
  return Boolean(cd && typeof cd === 'object' && String(cd.access_type || '').toLowerCase() === 'pro');
}

function payloadHasProItem(v, depth) {
  if (!v || typeof v !== 'object' || depth > 6) return false;
  if (Array.isArray(v)) return v.some(function (x) { return payloadHasProItem(x, depth + 1); });
  if (isProLibraryItem(v)) return true;
  return Object.keys(v).some(function (k) { return payloadHasProItem(v[k], depth + 1); });
}

function redactProItems(v, depth) {
  if (!v || typeof v !== 'object' || depth > 6) return;
  if (Array.isArray(v)) { v.forEach(function (x) { redactProItems(x, depth + 1); }); return; }
  if (isProLibraryItem(v)) {
    PRO_SECRET_FIELDS.forEach(function (f) { if (f in v) v[f] = null; });
    v.locked = true;
  }
  Object.keys(v).forEach(function (k) { redactProItems(v[k], depth + 1); });
}

async function userCanSeeProContent(user) {
  if (!user) return false;
  if (await isAdminUserObject(user)) return true;
  return hasAccess(user);
}

app.use('/api/library', function proLibraryGuard(req, res, next) {
  var originalJson = res.json.bind(res);
  res.json = function (body) {
    if (!payloadHasProItem(body, 0)) return originalJson(body);
    var initDataRaw = (req.body && req.body.initData) || req.query.initData || req.headers['x-telegram-init-data'];
    getOrCreateUser(initDataRaw)
      .then(function (u) { return userCanSeeProContent(u); })
      .catch(function () { return false; })
      .then(function (canSee) {
        if (!canSee) redactProItems(body, 0);
        originalJson(body);
      });
    return res;
  };
  next();
});

// ======================================================
// I18N: 5 tilli tizim (uz, ru, en, tr, ar) — orqaga mos qatlam
// ======================================================
var fs = require('fs');
var path = require('path');
var I18N_LANGS = ['uz', 'ru', 'en', 'tr', 'ar'];
var I18N_NAMESPACES = ['common', 'navigation', 'lessons', 'library', 'profile', 'settings', 'errors', 'pages'];
var I18N_LOCALES_DIR = path.join(__dirname, 'public', 'locales');
var i18nCache = {};

function normLang(l) {
  l = String(l || '').toLowerCase().slice(0, 2);
  return I18N_LANGS.indexOf(l) !== -1 ? l : 'uz';
}

function readLocale(lang) {
  var out = {};
  I18N_NAMESPACES.forEach(function (ns) {
    try {
      var raw = fs.readFileSync(path.join(I18N_LOCALES_DIR, lang, ns + '.json'), 'utf8');
      var obj = JSON.parse(raw);
      Object.keys(obj).forEach(function (k) { out[ns + '.' + k] = obj[k]; });
    } catch (e) {}
  });
  return out;
}

// Tanlangan til -> en -> ru zanjiri bilan yig'ilgan lug'at (uz manba matni o'zgarmaydi)
function buildI18nPayload(lang) {
  if (i18nCache[lang]) return i18nCache[lang];
  var uz = readLocale('uz');
  var chain = lang === 'uz' ? [] : [lang].concat(['en', 'ru'].filter(function (x) { return x !== lang; }));
  var locs = chain.map(readLocale);
  var dict = {}, pairs = [];
  Object.keys(uz).forEach(function (k) {
    var val = null;
    for (var i = 0; i < locs.length; i++) { if (locs[i][k]) { val = locs[i][k]; break; } }
    if (val) { dict[k] = val; pairs.push([uz[k], val]); }
  });
  var payload = { ok: true, lang: lang, dir: lang === 'ar' ? 'rtl' : 'ltr', dict: dict, pairs: pairs, uz: uz, version: 1 };
  i18nCache[lang] = payload;
  return payload;
}

app.get('/api/i18n/:lang', function (req, res) {
  var lang = normLang(req.params.lang);
  res.set('Cache-Control', 'public, max-age=300');
  return res.json(buildI18nPayload(lang));
});

// Kontent (dars, modul, kitob, material...) tarjimasi: qatorlardagi `i18n` JSONB maydonini tilga qarab qo'llaydi
function localizeBody(body, lang, depth) {
  if (!body || typeof body !== 'object' || depth > 9) return body;
  if (Array.isArray(body)) { for (var i = 0; i < body.length; i++) body[i] = localizeBody(body[i], lang, depth + 1); return body; }
  if (Object.prototype.hasOwnProperty.call(body, 'i18n') && body.i18n && typeof body.i18n === 'object' && !Array.isArray(body.i18n)) {
    var tr = body.i18n;
    if (lang !== 'uz') {
      var order = [lang].concat(['en', 'ru'].filter(function (x) { return x !== lang; }));
      var fields = {};
      order.slice().reverse().forEach(function (lg) {
        var o = tr[lg];
        if (o && typeof o === 'object') Object.keys(o).forEach(function (f) { if (typeof o[f] === 'string' && o[f].trim()) fields[f] = o[f]; });
      });
      Object.keys(fields).forEach(function (f) { body[f] = fields[f]; });
    }
    delete body.i18n;
  }
  var keys = Object.keys(body);
  for (var j = 0; j < keys.length; j++) {
    var v = body[keys[j]];
    if (v && typeof v === 'object') body[keys[j]] = localizeBody(v, lang, depth + 1);
  }
  return body;
}

app.use('/api', function (req, res, next) {
  if (req.path.indexOf('/admin') === 0 || req.path.indexOf('/i18n') === 0) return next();
  var lang = normLang(req.headers['x-app-lang'] || (req.body && req.body.lang));
  var orig = res.json.bind(res);
  res.json = function (body) {
    try { body = localizeBody(body, lang, 0); } catch (e) { console.warn('i18n localize:', e.message); }
    return orig(body);
  };
  return next();
});


app.use(express.static('public', {
  etag: false,
  lastModified: false,
  setHeaders: function (res) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  }
}));

// ======================================================
// DATABASE
// ======================================================

var pool = new Pool({
  connectionString: process.env.DATABASE_URL
});

pool.on('error', function (error) {
  console.error('DATABASE POOL ERROR:', error);
});

analyticsService.init(pool);

// Xavfsiz avto-migratsiya (agar jadvallar yoki ustunlar yo'q bo'lsa avtomatik yaratiladi)
const MODULE2_TEST_SEED = [
  { q: "Revit-da ishchi loyiha faylining asosiy formati qaysi?", options: ["RTE", "RVT", "RFA", "RFT"], correct: 1 },
  { q: "Yangi loyiha boshlash uchun ishlatiladigan, birliklar va standartlar sozlangan shablon fayli formati qaysi?", options: ["RFA", "RFT", "RTE", "RVT"], correct: 2 },
  { q: "Tashqaridan loyihaga yuklanadigan komponentlar (eshik, deraza, mebel) qaysi fayl formatida bo'ladi?", options: ["RFA", "RVT", "RTE", "RFT"], correct: 0 },
  { q: "Vitraj (Curtain Wall) elementi Revit-da qaysi bazaviy kategoriya asosida chiziladi?", options: ["Okno (Deraza)", "Ograzhdeniye (To'siq)", "Karkas nesushchiy", "Stena (Devor)"], correct: 3 },
  { q: "Vitraj paneliga standart eshik o'rnatish uchun qanday ketma-ketlik bajariladi?", options: ["Eshik komandasini tanlab, vitraj oynasiga keltirib bosiladi", "Vitraj panelini tanlab, unpin qilinadi va maxsus vitraj eshik family-si tanlanadi", "Vitraj balandligini kamida 4 metrga oshirish kerak", "Vitraj paneli o'chirib tashlanib, o'rniga oddiy devor chiziladi"], correct: 1 },
  { q: "Loyihadagi mavjud (obmer), buziladigan (demontaj) va yangi quriladigan (montaj) elementlarni ajratish uchun Revit-da qaysi funksiya ishlatiladi?", options: ["Worksets", "Design Options", "View Range", "Phasing (Stadiya)"], correct: 3 },
  { q: "Phasing sozlamalariga ko'ra demontaj rejasida (Plan demontaj) buziladigan devor va elementlar odatda qaysi rangda ko'rsatiladi?", options: ["Qizil", "Yashil", "Ko'k", "Sariq"], correct: 0 },
  { q: "Plan etaj ko'rinishida qavat rejasini hosil qilish uchun kesim tekisligi (Cut plane) poldan odatda qancha balandlikda o'tkaziladi?", options: ["500 mm", "2500 mm", "1200 mm", "3000 mm"], correct: 2 },
  { q: "Plan patalog (Reflected Ceiling Plan) ko'rinishining Plan etajdan asosiy farqi nimada?", options: ["Kesim tekisligidan pastga emas, tepaga qaraladi", "Kesim tekisligi poldan 0 mm balandlikda o'tkaziladi", "Faqat 3D ko'rinishda ishlaydi", "Elementlar qizil rangda ko'rsatiladi"], correct: 0 },
  { q: "2-qavat rejasini yaratishda 1-qavat vididan shunchaki Copy detalizatsiya olish nima uchun noto'g'ri hisoblanadi?", options: ["Fayl hajmi 10 baravar oshib ketadi", "Revit dasturi kutilmaganda yopilib ketadi", "Barcha devorlar avtomatik ravishda o'chib ketadi", "Yangi vid 1-qavat balandligi (Level 1) bilan bog'liq bo'lib qoladi va Sekushchiy diapazon xato ishlaydi"], correct: 3 },
  { q: "Revit-da barcha vidlar, spesifikatsiyalar, listlar va family-lar mundarijasi joylashgan oyna qanday nomlanadi?", options: ["Svoystva (Properties)", "Ribbon", "Dispetcher proyekt (Project Browser)", "Navigatsiya paneli"], correct: 2 },
  { q: "Tanlangan elementning balandligi, materiali, o'lchamlari kabi xususiyatlarini ko'rish va o'zgartirish uchun qaysi oyna ishlatiladi?", options: ["Svoystva (Properties)", "Dispetcher proyekt (Project Browser)", "Phasing menyusi", "View Range oyna"], correct: 0 },
  { q: "AutoCAD faylini (DWG) Revit-ga \"Svyaz SAPR\" (Link CAD) orqali olib kirishning \"Import SAPR\"dan asosiy afzalligi nimada?", options: ["3D modelni avtomatik ravishda yaratib beradi", "DWG fayli AutoCAD-da o'zgarganda Revit-dagi chizma ham avtomatik yangilanadi", "Fayl hajmini 0 MB ga tushiradi", "Devorlarni avtomatik ravishda bo'yab beradi"], correct: 1 },
  { q: "Nima uchun interyer loyihalarida devorlar uchun oddiy GKL o'rniga namlikka chidamli GKLV gipsokarton ishlatish tavsiya etiladi?", options: ["GKLV faqat qizil rangda bo'ladi", "GKLV devor og'irligini 5 baravar kamaytiradi", "Boyash va gruntovka jarayonida qog'oz qatlamida to'lqin (valna) hosil bo'lishining oldini oladi", "GKLV narxi oddiy GKLdan 10 baravar arzon"], correct: 2 },
  { q: "Revit-da yuqori versiyada (masalan, Revit 2025) saqlangan loyiha faylini pastki versiyada (masalan, Revit 2023) ochish mumkinmi?", options: ["Ha, Save As menyusidan versiyani pasaytirib saqlash kerak", "Ha, faqat AutoCAD orqali o'tkazilsa ochiladi", "Yo'q, Revit-da versiyani pasaytirib saqlash imkoniyati yo'q va pastki versiya yuqori versiyani ocholmaydi", "Ha, fayl kengaytmasini .DWG ga o'zgartirilsa ochiladi"], correct: 2 },
  { q: "Bir nechta vidlarda grafik sozlamalarni (mashtab, detalizatsiya, filtrlar) bir xil holatda saqlash va markazlashgan holda boshqarish uchun qaysi vositadan foydalaniladi?", options: ["Filter (Filtr)", "View Range", "Phasing", "Shablon vid (View Template)"], correct: 3 },
  { q: "Elementlarga muayyan mantiqiy qoida (masalan, Kommentariy k tiporazmeru = GKLV) bo'yicha alohida grafik va rang berish uchun qaysi vosita ishlatiladi?", options: ["Filter (Filtr)", "Worksets", "Design Options", "Material Editor"], correct: 0 },
  { q: "Devol, Pol, Potolok, Krysha kabi loyihaning ichida mavjud bo'lib, tashqaridan RFA fayli sifatida yuklab bo'lmaydigan family-lar qanday nomlanadi?", options: ["Loadable Families (Yuklanadigan)", "System Families (Tizimli)", "In-Place Families (Kontekstdagi)", "Annotation Families"], correct: 1 },
  { q: "Eshik, deraza va mebel kabi tashqaridan loyihaga RFA formatida yuklanadigan parametrik modellar qanday nomlanadi?", options: ["System Families", "In-Place Families", "Loadable Families (Yuklanadigan)", "Internal Templates"], correct: 2 },
  { q: "Bevosita loyiha ichida (Model in Place) yaratiladigan family-larning asosiy kamchiligi nimada?", options: ["Ularni spesifikatsiyaga qo'shib bo'lmaydi", "Ular faqat 2D ko'rinishda ko'rinadi", "Ularning rangini o'zgartirib bo'lmaydi", "Boshqa loyihalarga RFA sifatida o'tkazib bo'lmaydi va ko'p ishlatilsa loyihani og'irlashtiradi"], correct: 3 },
  { q: "Devor chizishda \"Tsep\" (Chain) funksiyasi o'chirib qo'yilsa nima sodir bo'ladi?", options: ["Har bir devor segmenti chizilgach, komanda to'xtaydi va keyingi segment avtomatik ulanmaydi", "Devorlar umuman chizilmaydi", "Devorlar shaffof bo'lib qoladi", "Devor balandligi 0 ga tushib qoladi"], correct: 0 },
  { q: "Loyihani saqlashda har safar qo'shimcha zaxira fayllari (0001, 0002) ko'payib ketmasligi uchun saqlash parametrlarida nima sozlanadi?", options: ["Fayl nomi o'zgartiriladi", "Maksimum bakkaplar (Maximum backups) soni 1 ga tushiriladi", "Revit dasturi qayta o'rnatiladi", "AutoCAD marshruti o'chiriladi"], correct: 1 },
  { q: "Arxitektura va interyer loyihalarida 0.000 sathi (marka) sifatida qaysi pol darajasi qabul qilinadi?", options: ["Poydevor tubi", "Chernovoy pol (beton/monolit plita)", "Chistovoy pol (yakuniy toza tayyor pol sathi)", "Ko'cha asfaltdagi sathi"], correct: 2 },
  { q: "Chernovoy pol (monolit plita) odatda Chistovoy poldan qancha masofa pastda joylashadi?", options: ["10-20 mm", "300-400 mm", "1000 mm", "80-100 mm (8-10 sm)"], correct: 3 },
  { q: "Revit-ning standart ruscha kutubxonasi (Russian Libraries) kompyuterda qaysi papkada joylashadi?", options: ["C:\\Program Files\\Autodesk\\Revit", "C:\\ProgramData\\Autodesk\\RVT 2024\\Libraries\\Russian", "C:\\Windows\\System32", "C:\\Users\\Public\\Desktop"], correct: 1 },
  { q: "Listda (Sheet) proyekt parametrlariga bog'langan va avtomatik o'zgaradigan matn bloki nima deb ataladi?", options: ["Tekst (Text)", "Shtamp", "Metka (Label)", "Annotatsiya"], correct: 2 },
  { q: "Devor chizishda Space (Probel) tugmasi bosilsa nima sodir bo'ladi?", options: ["Devor o'chib ketadi", "Devor balandligi ikki baravar ortadi", "Devor vitrajga aylanadi", "Devorning joylashish yo'nalishi va tarafi (privyazkasi) qarama-qarshisiga o'zgaradi"], correct: 3 },
  { q: "Devor balandligini qavat balandligiga (Level) bog'lab chizishning asosiy afzalligi nimada?", options: ["Qavat balandligi o'zgarganda devorlar balandligi ham avtomatik moslashib o'zgaradi", "Devor avtomatik bo'yaladi", "Devor materiali o'zgarmaydi", "Devor faqat 3D-da ko'rinadi"], correct: 0 },
  { q: "Revit-da AutoCAD-dagidek \"Sloy\" (Layer) tushunchasi o'rniga elementlar ko'rinishi va grafikasi nima orqali boshqariladi?", options: ["Faqat ranglar palitrasi orqali", "Vidlar va Kategoriyalar (Visibility/Graphics) orqali", "Faqat teksturalar orqali", "Faqat bloklar orqali"], correct: 1 },
  { q: "Model elementlari (devor, eshik, mebel) va Anotatsion elementlar (tekst, o'lcham, chiziq) orasidagi asosiy grafik farq nimada?", options: ["Model elementlari faqat 2D-da, Anotatsion elementlar esa 3D-da ko'rinadi", "Anotatsion elementlar avtomatik ravishda 3D modelga aylanadi", "Model elementlari barcha vidlarda ko'rinadi, Anotatsion elementlar faqat o'zi chizilgan vidda ko'rinadi", "Ularning orasida hech qanday farq yo'q"], correct: 2 }
];

async function initExtendedTables() {
  try {
    // Yangi (bo'sh) bazada quyidagi ALTER/INSERT'lar shu ikki jadvalga tayanadi — avval ular yaratiladi.
    // Mavjud bazada bu ikki buyruq hech narsani o'zgartirmaydi (IF NOT EXISTS).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS academy_settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS courses (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        subtitle TEXT,
        price VARCHAR(100),
        total_modules INT DEFAULT 0,
        total_lessons INT DEFAULT 0,
        release_date VARCHAR(100),
        cover_url TEXT,
        status VARCHAR(50) DEFAULT 'active',
        order_index INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query('ALTER TABLE progress ADD COLUMN IF NOT EXISTS watched_at TIMESTAMPTZ DEFAULT NOW()');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS access_started_at TIMESTAMPTZ');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS access_expires_at TIMESTAMPTZ');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS access_revoked_at TIMESTAMPTZ');
    try {
      await pool.query(`
        UPDATE construction_materials 
        SET image_url = 'https://media.knauf.com/a/XgtGrzJJqhxmeDRwrMsXDA?fit=wrap&fmt=webp&hei=400' 
        WHERE sub_category = 'Gipsokarton' OR title ILIKE '%gipsokarton%';

        UPDATE construction_materials 
        SET image_url = 'https://images.unsplash.com/photo-1590069261209-f8e9b8642343?w=800&auto=format&fit=crop&q=80' 
        WHERE sub_category = 'Gazoblok' OR title ILIKE '%gazoblok%';

        UPDATE construction_materials 
        SET image_url = 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800&auto=format&fit=crop&q=80' 
        WHERE sub_category = 'Penoblok' OR title ILIKE '%penoblok%';

        UPDATE construction_materials 
        SET image_url = 'https://images.unsplash.com/photo-1546484396-fb3fc6f95f98?w=800&auto=format&fit=crop&q=80' 
        WHERE sub_category = 'MDF' OR title ILIKE '%mdf%';
      `);
    } catch (matUpErr) {}
    await pool.query(`
      UPDATE users 
      SET access_expires_at = access_until,
          access_started_at = COALESCE(access_started_at, created_at, NOW())
      WHERE access_until IS NOT NULL AND access_expires_at IS NULL
    `);
    await pool.query('ALTER TABLE modules ADD COLUMN IF NOT EXISTS description TEXT');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS active_device_id TEXT');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS device_last_seen TIMESTAMPTZ');
    await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS preferred_language VARCHAR(5) DEFAULT 'uz'");
    await pool.query("UPDATE users SET preferred_language = 'uz' WHERE preferred_language IS NULL");
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted BOOLEAN DEFAULT false');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ');
    await pool.query('ALTER TABLE lessons ADD COLUMN IF NOT EXISTS telegram_chat_id TEXT');
    await pool.query('ALTER TABLE lessons ADD COLUMN IF NOT EXISTS telegram_message_id BIGINT');
    await pool.query('ALTER TABLE lessons ADD COLUMN IF NOT EXISTS telegram_file_id TEXT');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS video_platform VARCHAR(50) DEFAULT NULL');
    await pool.query("INSERT INTO academy_settings (key, value) VALUES ('default_video_platform', 'youtube') ON CONFLICT (key) DO NOTHING");
    await pool.query('ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()');
    await pool.query('ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ');
    await pool.query('ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS approved_by BIGINT');
    await pool.query('ALTER TABLE lesson_files ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()');
    await pool.query('ALTER TABLE modules ADD COLUMN IF NOT EXISTS course_id INT REFERENCES courses(id) ON DELETE SET NULL');
    await pool.query("ALTER TABLE courses ADD COLUMN IF NOT EXISTS category VARCHAR(100) DEFAULT 'Boshqa'");
    await pool.query("ALTER TABLE courses ADD COLUMN IF NOT EXISTS categories TEXT[]");
    await pool.query("ALTER TABLE courses ADD COLUMN IF NOT EXISTS discount_price VARCHAR(100)");
    await pool.query("ALTER TABLE courses ADD COLUMN IF NOT EXISTS discount_until TIMESTAMPTZ");
    await pool.query(`
      UPDATE courses
      SET categories = ARRAY[category]
      WHERE (categories IS NULL OR array_length(categories, 1) IS NULL) AND category IS NOT NULL
    `);

    // Eski modullarni (course_id bo'lmagan) birinchi kursga bog'lab qo'yamiz, ma'lumot yo'qolmasligi uchun
    var orphanModulesResult = await pool.query('SELECT COUNT(*)::int AS count FROM modules WHERE course_id IS NULL');
    if (orphanModulesResult.rows[0].count > 0) {
      var firstCourseResult = await pool.query('SELECT id FROM courses ORDER BY order_index ASC, id ASC LIMIT 1');
      if (firstCourseResult.rows[0]) {
        await pool.query('UPDATE modules SET course_id = $1 WHERE course_id IS NULL', [firstCourseResult.rows[0].id]);
        console.log('MIGRATION: eski modullar birinchi kursga bogolandi');
      }
    }
    
    // Sozlamalar jadvali (telefon, telegram link, admin rasm)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS academy_settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT
      )
    `);

    // Kurslar jadvali (Talab 3)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS courses (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        subtitle TEXT,
        price VARCHAR(100),
        total_modules INT DEFAULT 0,
        total_lessons INT DEFAULT 0,
        release_date VARCHAR(100),
        cover_url TEXT,
        status VARCHAR(50) DEFAULT 'active',
        order_index INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await pool.query(`
      ALTER TABLE courses ADD COLUMN IF NOT EXISTS show_on_home BOOLEAN DEFAULT false;
    `);

    // Bepul kurs endi aniq belgi (courses.is_free) bilan aniqlanadi.
    // Ustun birinchi marta qo'shilganda mavjud kurslar ESKI qoida bo'yicha bir marta to'ldiriladi
    // (narx bo'sh/0 yoki sarlavhada marafon/stream so'zlari) — hozir ochiq kurslar yopilib qolmaydi.
    var courseIsFreeCol = await pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name = 'courses' AND column_name = 'is_free'"
    );
    if (!courseIsFreeCol.rows.length) {
      await pool.query('ALTER TABLE courses ADD COLUMN IF NOT EXISTS is_free BOOLEAN');
      await pool.query(`
        UPDATE courses SET is_free = (
          regexp_replace(COALESCE(price, ''), '\\D', '', 'g') ~ '^0*$'
          OR COALESCE(title, '') ~* '(marafon|марафон|stream|jonli|efir|vebinar|\\m7\\s*kun)'
        )
        WHERE is_free IS NULL
      `);
      console.log('MIGRATION: courses.is_free qo\'shildi va mavjud kurslar uchun to\'ldirildi');
    }
    // Modulni o'quvchilarga ko'rsatish/yashirish (admin sozlaydi). Default true — mavjud modullar ko'rinishda qoladi;
    // darsi yo'q (bo'sh) modullar o'quvchilarga baribir ko'rsatilmaydi (studentModuleFilterSql).
    await pool.query('ALTER TABLE modules ADD COLUMN IF NOT EXISTS is_visible BOOLEAN NOT NULL DEFAULT true');
    // YouTube'da "Private" (faqat taklif qilingan emaillarga) video: embed pleyerda ochilmaydi,
    // shuning uchun o'quvchiga "YouTube'da ochish" tugmasi ko'rsatiladi.
    await pool.query('ALTER TABLE lessons ADD COLUMN IF NOT EXISTS youtube_private BOOLEAN NOT NULL DEFAULT false');
    // Alohida a'zolikli kurs (default false — mavjud kurslar avvalgidek umumiy a'zolik bilan ishlaydi)
    await pool.query('ALTER TABLE courses ADD COLUMN IF NOT EXISTS separate_access BOOLEAN NOT NULL DEFAULT false');

    // Testimonials (O'quvchilar fikri) jadvali (Talab 5)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS testimonials (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        text TEXT NOT NULL,
        role VARCHAR(255) DEFAULT 'O''quvchi',
        order_index INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // FAQ savol-javoblar jadvali (Talab 2)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS faqs (
        id SERIAL PRIMARY KEY,
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        author VARCHAR(255) DEFAULT 'Admin',
        order_index INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Amaliy vazifa topshiriqlari (Practice)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS practice_submissions (
        id SERIAL PRIMARY KEY,
        lesson_id INT NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        submission_url TEXT NOT NULL,
        comment TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'submitted',
        admin_comment TEXT,
        submitted_at TIMESTAMPTZ DEFAULT NOW(),
        reviewed_at TIMESTAMPTZ,
        UNIQUE(lesson_id, user_id)
      )
    `);

    // Admin tomonidan o'quvchiga alohida modulga (ketma-ketlikdan tashqari) beriladigan ruxsat
    await pool.query(`
      CREATE TABLE IF NOT EXISTS module_access_grants (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        module_id INT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
        granted_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, module_id)
      )
    `);

    // Kursni to'liq tugatgani (barcha testlardan o'tgani) haqida bir martalik tabrik xabari yuborilganini kuzatish
    await pool.query(`
      CREATE TABLE IF NOT EXISTS course_completions (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        course_id INT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        notified_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, course_id)
      )
    `);

    // Darslar bo'yicha savol-javoblar (Q&A) jadvali
    await pool.query(`
      CREATE TABLE IF NOT EXISTS lesson_questions (
        id SERIAL PRIMARY KEY,
        lesson_id INT NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        question TEXT NOT NULL,
        answer TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'pending',
        is_public BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        answered_at TIMESTAMPTZ,
        answered_by BIGINT
      )
    `);
    await pool.query('ALTER TABLE lesson_questions ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT false');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_lesson_questions_lesson_id ON lesson_questions(lesson_id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_lesson_questions_user_id ON lesson_questions(user_id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_lesson_questions_status ON lesson_questions(status)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_lesson_questions_is_public ON lesson_questions(is_public)');

    // Default kurs mavjudligini tekshiramiz
    var cCount = await pool.query('SELECT COUNT(*)::int AS count FROM courses');
    if (cCount.rows[0].count === 0) {
      await pool.query(`
        INSERT INTO courses (title, subtitle, price, total_modules, total_lessons, release_date, cover_url, status, order_index)
        VALUES (
          'INTPRO — Revit dasturida interyer loyihalash',
          'Interyer Loyihalash & BIM Modellashtirish',
          '1 500 000 so''m',
          11,
          140,
          'Faol kurs',
          '',
          'active',
          1
        )
      `);
    }

    // Default FAQ lar
    var fCount = await pool.query('SELECT COUNT(*)::int AS count FROM faqs');
    if (fCount.rows[0].count === 0) {
      await pool.query(`
        INSERT INTO faqs (question, answer, author, order_index) VALUES
        ('Kursga qanday to''lov qilaman?', 'Chat bo''limidan adminga murojaat qiling yoki Telegram orqali to''g''ridan-to''g''ri bog''laning.', 'Admin', 1),
        ('Kirish huquqi qancha muddatga beriladi?', 'To''lov tasdiqlangandan so''ng darslarga 1 yil (365 kun) davomida to''liq kirish huquqi beriladi.', 'Admin', 2),
        ('Namuna darslarni ko''ra olamanmi?', 'Ha, ba''zi darslar hammaga bepul ochiq — Namuna belgisi bilan ko''rsatilgan.', 'Admin', 3)
      `);
    }

    // Default aloqa va ijtimoiy tarmoq sozlamalari
    await pool.query(`
      INSERT INTO academy_settings (key, value) VALUES
      ('contact_telegram', 'texnik_uzb'),
      ('contact_phone', '+998900000000'),
      ('admin_photo_url', '/admin.jpg'),
      ('social_telegram', 'https://t.me/yoshuzbekk'),
      ('social_instagram', 'https://instagram.com/yoshuzbekk'),
      ('social_youtube', 'https://youtube.com/@yoshuzbekk'),
      ('social_channel', 'https://t.me/yoshuzbekk_academy')
      ON CONFLICT (key) DO NOTHING
    `);

    // Testimonials default yozuvlari
    var tCount = await pool.query('SELECT COUNT(*)::int AS count FROM testimonials');
    if (tCount.rows[0].count === 0) {
      await pool.query(`
        INSERT INTO testimonials (name, text, role, order_index) VALUES
        ('Sardor M.', 'Darslar juda tushunarli va amaliy. Revitda loyiha chizishni 0 dan o''rgandim.', 'Arxitektor', 1),
        ('Malika K.', 'Revit shablonlari va ishchi chizmalar tayyorlash bo''yicha eng zo''r akademiya!', 'Dizayner', 2),
        ('Jasur B.', 'Har bir darsda yangi qulayliklar bor. Oilalar va materiallar kutubxonasi juda asqotdi.', 'BIM Modeler', 3)
      `);
    }

    // Kamida 1 ta kurs bosh sahifada ko'rinishini ta'minlash
    try {
      var featCheck = await pool.query('SELECT COUNT(*)::int AS c FROM courses WHERE show_on_home = true');
      if (featCheck.rows[0].c === 0) {
        await pool.query('UPDATE courses SET show_on_home = true WHERE id = (SELECT id FROM courses ORDER BY id ASC LIMIT 1)');
      }
    } catch (fErr) {
      console.warn('FEATURED COURSE SEED WARNING:', fErr.message);
    }

    // Eski standart qiymatni ('yoshuzbekk') haqiqiy admin nikiga bir martalik yangilash
    await pool.query(`
      UPDATE academy_settings
      SET value = 'texnik_uzb'
      WHERE key = 'contact_telegram' AND (value = 'yoshuzbekk' OR value = '' OR value IS NULL)
    `);

    // 2-Modul uchun test savollarini bir martalik joylash (agar hali test kiritilmagan bo'lsa)
    try {
      var m2Result = await pool.query(`
        SELECT m.id FROM modules m
        JOIN courses c ON c.id = m.course_id
        WHERE m.order_index = 2 AND c.title ILIKE '%revit%'
        ORDER BY m.id ASC
      `);

      if (m2Result.rows.length === 1) {
        var module2Id = m2Result.rows[0].id;
        var existingM2TestCount = await pool.query(
          'SELECT COUNT(*)::int AS c FROM module_tests WHERE module_id = $1',
          [module2Id]
        );

        if (existingM2TestCount.rows[0].c === 0) {
          for (var qi = 0; qi < MODULE2_TEST_SEED.length; qi++) {
            var qItem = MODULE2_TEST_SEED[qi];
            await pool.query(
              'INSERT INTO module_tests (module_id, question, options, correct_index, order_index) VALUES ($1, $2, $3, $4, $5)',
              [module2Id, qItem.q, JSON.stringify(qItem.options), qItem.correct, qi + 1]
            );
          }
          console.log('✅ 2-MODUL TEST SEED: ' + MODULE2_TEST_SEED.length + ' ta savol module_id=' + module2Id + ' ga joylandi');
        }
      } else if (m2Result.rows.length > 1) {
        console.warn('⚠️ 2-MODUL TEST SEED: bir nechta mos modul topildi (' + m2Result.rows.length + ' ta), aniqlik uchun avtomatik joylanmadi');
      } else {
        console.warn('⚠️ 2-MODUL TEST SEED: mos modul topilmadi (order_index=2, Revit kursi)');
      }
    } catch (seedError) {
      console.error('2-MODUL TEST SEED ERROR:', seedError.message);
    }

    // INTPRO 5-modul YouTube darslari (playlist "PRO / INT / M5"), bir martalik
    try {
      await require('./services/seedIntproM5').seedIntproM5(pool);
    } catch (m5Error) {
      console.error('INTPRO M5 SEED ERROR:', m5Error.message);
    }

    // "AI bilan Revit" kursi (7 modul, 10 ta tayyor dars, Private YouTube), bir martalik
    try {
      await require('./services/seedAiRevit').seedAiRevit(pool);
    } catch (aiRevitError) {
      console.error('AI REVIT SEED ERROR:', aiRevitError.message);
    }
    try {
      await require('./services/seedAiRevit').featureAiRevit(pool);
    } catch (aiRevitHomeError) {
      console.error('AI REVIT HOME ERROR:', aiRevitHomeError.message);
    }
    try {
      await require('./services/seedAiRevit').coverAiRevit(pool);
    } catch (aiRevitCoverError) {
      console.error('AI REVIT COVER ERROR:', aiRevitCoverError.message);
    }
    try {
      await require('./services/seedAiRevit').separateAiRevit(pool);
    } catch (aiRevitSepError) {
      console.error('AI REVIT SEPARATE ERROR:', aiRevitSepError.message);
    }
    // 5-modulni 4-modul alohida ochilgan o'quvchilarga ham ochish (bir martalik)
    try {
      await require('./services/seedIntproM5').grantM5LikeM4(pool);
    } catch (m5gError) {
      console.error('INTPRO M5 GRANTS ERROR:', m5gError.message);
    }

    // 1. O'QUVCHILAR NATIJALARI & RABOCHKA LOYIHALAR SLAYDERI (Talab 3)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS course_showcases (
        id SERIAL PRIMARY KEY,
        course_id INT REFERENCES courses(id) ON DELETE SET NULL,
        course_title VARCHAR(255),
        title VARCHAR(255) NOT NULL,
        student_name VARCHAR(255),
        description TEXT,
        pdf_url TEXT NOT NULL,
        preview_image_url TEXT,
        discount_badge TEXT,
        order_index INT DEFAULT 0,
        selected_pages TEXT DEFAULT '1, 2, 3, 4, 5',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await pool.query(`
      ALTER TABLE course_showcases ADD COLUMN IF NOT EXISTS selected_pages TEXT DEFAULT '1, 2, 3, 4, 5';
    `);

    // Eski dummy/namunaviy soxta chizmalarni o'chirib tozalash
    await pool.query("DELETE FROM course_showcases WHERE pdf_url LIKE '%sample%' OR preview_image_url LIKE '%unsplash%'");

    // 2. KUTUBXONA ERKIN MANBALARI VA TESTLARI (Talab 2)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS library_open_resources (
        id SERIAL PRIMARY KEY,
        type VARCHAR(50) NOT NULL,
        title VARCHAR(255) NOT NULL,
        category VARCHAR(100),
        description TEXT,
        link_url TEXT,
        test_data JSONB DEFAULT '[]',
        icon VARCHAR(50),
        order_index INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    var lrCount = await pool.query('SELECT COUNT(*)::int AS c FROM library_open_resources');
    if (lrCount.rows[0].c === 0) {
      // Erkin sinov testlari
      var freeRevitQuestions = [
        { q: "Revit-da ishchi loyiha faylining asosiy formati qaysi?", options: ["RTE", "RVT", "RFA", "RFT"], correct: 1 },
        { q: "Revit-da yangi qavat balandligini belgilash uchun qaysi elementdan foydalaniladi?", options: ["Grid (O'q)", "Level (Daraja)", "Scope Box", "Section"], correct: 1 },
        { q: "Devor chizilayotganda uning yo'nalishi va ichki/tashqi tomonini tez almashtirish tugmasi qaysi?", options: ["Tab", "Enter", "Space (Probel)", "Shift"], correct: 2 },
        { q: "AutoCAD chizmasini Revit-ga yangilanib turadigan havola sifatida olib kirish qaysi buyruq orqali bajariladi?", options: ["Import CAD", "Link CAD (Svyaz SAPR)", "Open CAD", "Attach CAD"], correct: 1 },
        { q: "Chizmadagi barcha eshik va derazalarning avtomatik hisob-kitob jadvali nima deb ataladi?", options: ["Plan vid", "Spetsifikatsiya (Schedule/Quantities)", "List (Sheet)", "Shablon vid"], correct: 1 }
      ];

      var freeArchQuestions = [
        { q: "Standart turar-joy binolarida polning toza sathi qanday belgi bilan ko'rsatiladi?", options: ["±0.000", "+3.000", "-0.150", "100%"], correct: 0 },
        { q: "Xonadondagi standart kirish eshigining minimal kengligi qancha bo'lishi tavsiya etiladi?", options: ["600 mm", "700 mm", "900 mm", "1200 mm"], correct: 2 },
        { q: "Interyer loyihalashda 'Demontaj rejasi' nima maqsadda chiziladi?", options: ["Yangi quriladigan devorlarni ko'rsatish", "Buziladigan mavjud devor va konstruksiyalarni aniq ko'rsatish", "Mebel sotib olish uchun", "Bo'yoq rangini tanlash uchun"], correct: 1 },
        { q: "Oshxona ishchi yuzasi (stol usti) balandligi standart bo'yicha necha sm bo'lishi maqbul hisoblanadi?", options: ["60 sm", "85-90 sm", "110 sm", "130 sm"], correct: 1 }
      ];

      await pool.query(`
        INSERT INTO library_open_resources (type, title, category, description, test_data, icon, order_index)
        VALUES
        (
          'test',
          'Revit Bazaviy Bilim Testi (Erkin Sinov)',
          'Sinov Testi',
          'Revit dasturidagi asosiy terminlar, fayl turlari va modellashtirish qoidalarini tekshirish uchun bepul test sinovi.',
          $1,
          '🎯',
          4
        ),
        (
          'test',
          'Arxitektura va Chizmachilik Savodxonligi Testi',
          'Sinov Testi',
          'Loyiha chizmalari, o''lchamlar, eshik-deraza standartlari va shaharsozlik me''yorlari bo''yicha erkin sinov testi.',
          $2,
          '📝',
          5
        )
      `, [JSON.stringify(freeRevitQuestions), JSON.stringify(freeArchQuestions)]);
    }

    // 3-TALAB: Namuna Rick Astley demo video va noto'g'ri manba yozuvlarini bazadan tozalash
    try {
      await pool.query("DELETE FROM library_open_resources WHERE link_url LIKE '%dQw4w9WgXcQ%' OR (type IN ('video', 'source') AND title LIKE '%Revit-da 0 dan%')");
    } catch (eClean) {
      console.warn("CLEANUP OPEN RESOURCES WARNING:", eClean.message);
    }

    // 3. QURILISH VA REMONT MATERIALLARI BAZASI (MARKETPLACE / ENSIKLOPEDIYA) (Talab 6)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS construction_materials (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        category VARCHAR(100) NOT NULL,
        sub_category VARCHAR(100) NOT NULL,
        image_url TEXT,
        short_desc TEXT,
        what_is_it TEXT,
        dimensions TEXT,
        history TEXT,
        usage_area TEXT,
        pros TEXT,
        cons TEXT,
        uzbekistan_sources TEXT,
        bim_tips TEXT,
        order_index INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    var matCount = await pool.query('SELECT COUNT(*)::int AS c FROM construction_materials');
    if (matCount.rows[0].c === 0) {
      var seedMaterials = [
        {
          title: "LDSP (Laminatsiyalangan DSP)",
          category: "Mebel",
          sub_category: "LDSP",
          image_url: "https://images.unsplash.com/photo-1538688525198-9b88f6f53126?w=800&auto=format&fit=crop&q=80",
          short_desc: "Mebel korpuslari, javonlar va shkaflar uchun eng ommabop laminat qoplangan yog'och qirindili plita.",
          what_is_it: "LDSP — yuqori bosim va harorat ostida qatronlar bilan presslangan yog'och qirindilari (DSP) ustiga melamin smolasi shimdirilgan qog'oz plyonka qoplab tayyorlanadigan mebel plitasi. U turli xil yog'och fakturalari, matoviy va glyanets ranglarga ega.",
          dimensions: "Standart formatlar: 2800 x 2070 mm, 2750 x 1830 mm. Qalinliklari: 16 mm (asosiy mebel korpusi), 18 mm, 22 mm, 25 mm.",
          history: "DSP ilk bor 1930-yillarda Germaniyada yog'och chiqindilarini tejash maqsadida yaratilgan. Melamin qoplamali LDSP esa 1960-yillardan boshlab butun dunyo mebel sanoatining asosiy materialiga aylangan.",
          usage_area: "Oshxona garniturlari karkasi, shkaf-kupe, yotoqxona va bolalar xonasi mebellari, ofis stollari, kiyim javonlari.",
          pros: "✅ Hamyonbop narx; Ranglar va fakturalar xilma-xilligi; Mexanik yuklamalarga chidamlilik; Oson kesilishi va yig'ilishi.",
          cons: "❌ Namlikka o'ta ta'sirchan (suv tegsa shishib ketadi); Egiluvchan emas (faqat to'g'ri chiziqli mebellar); Formaldegid smolalari mavjudligi tufayli chetlariga (kromka) sifatli PVX yopishtirilishi shart.",
          uzbekistan_sources: "O'zbekistondagi manbalar: Egger, Kastamonu, Kronospan, Yildiz Entegre dilerlari. Bozorlar: O'rikzor bozori 'Mebelchilar' qatori, Chilonzor 'Kastamonu' rasmiy do'koni, Toshkent halqa yo'lidagi mebel furnitura markazlari.",
          bim_tips: "Revitda mebel oilalarida Material parametri sifatida 'Wood - LDSP Egger' qilib biriktiriladi. 3ds Maxda CoronaPhysicalMtl orqali Diffuse va yengil Roughness (0.4-0.6) kartasi beriladi.",
          order_index: 1
        },
        {
          title: "MDF (O'rta zichlikdagi yog'och tolali plita)",
          category: "Mebel",
          sub_category: "MDF",
          image_url: "https://images.unsplash.com/photo-1546484396-fb3fc6f95f98?w=800&auto=format&fit=crop&q=80",
          short_desc: "Frezalash, bo'yash va profilli fasadlar tayyorlash uchun ideal zich va ekologik toza mebel plitasi.",
          what_is_it: "MDF (Medium Density Fibreboard) — mayda yog'och tolalarini tabiiy lignin va parafin bilan yuqori bosimda qizdirib tayyorlanadigan monolit material. Qirindi o'rniga nozik changsimon tolalardan iborat bo'lgani sababli g'ovaksiz va o'ta silliq yuzaga ega.",
          dimensions: "Plita o'lchami: 2800 x 2070 mm, 2440 x 1220 mm. Qalinliklari: 6, 8, 10, 16, 18, 19, 22, 25, 30 mm.",
          history: "1965 yilda AQSHning Nyu-York shtatida birinchi MDF zavodi ishga tushirilgan. 1980-yillardan boshlab frezalangan oshxona fasadlari uchun standart materialga aylangan.",
          usage_area: "Oshxona fasadlari, profilli va klassik naqshli eshiklar, devor panellari (reyka va MDF reykalar), kornizlar, plintuslar.",
          pros: "✅ Chuqur 3D frezalash (ornament, profil) qilish imkoni; Emal bo'yoq bilan mukammal silliq bo'yalishi; Ekologik toza (smolasiz); Zichligi yuqori va namlikka LDSPga qaraganda ancha chidamli.",
          cons: "❌ LDSPga qaraganda 1.5-2 baravar qimmatroq; Yuqori og'irlik (og'ir mebel qismlari); Bo'yalgan yuzasi o'tkir tirnalishlarga sezgir.",
          uzbekistan_sources: "Kastamonu Uzbekistan, AGT dilerlik markazlari, Bek To'pi bozori, O'rikzor mebel do'konlari.",
          bim_tips: "Revitda fasad oilalarida profil chizilib Sweep komandasi bilan chiqariladi. 3ds Maxda bo'yalgan emal effekti uchun yuqori Glossiness va minimal bump beriladi.",
          order_index: 2
        },
        {
          title: "Gazoblok (Avtoklav gazobeton D500)",
          category: "Devor",
          sub_category: "Gazoblok",
          image_url: "https://images.unsplash.com/photo-1590069261209-f8e9b8642343?w=800&auto=format&fit=crop&q=80",
          short_desc: "Tashqi devorlar va xonalararo to'siqlar uchun engil, issiq va geometrik aniq qurilish bloki.",
          what_is_it: "Gazoblok — kvars qumi, sement, ohak, suv va alyuminiy kukuni aralashmasidan tayyorlanib, avtoklavda 12 atmosfera bosimi va 190°C bug' ostida pishiriladigan g'ovakli sun'iy tosh.",
          dimensions: "Uzunligi: 600 mm, Balandligi: 200, 250, 300 mm. Qalinligi: 100, 120, 150 mm (pardevor), 200, 250, 300, 400 mm (tashqi devor).",
          history: "1924 yilda shved arxitektori Aksel Eriksson tomonidan patentlangan va 'Ytong' brendi ostida ommalashgan. O'zbekistonda so'nggi 7 yilda eng ommabop qurilish materialiga aylandi.",
          usage_area: "Monolit-karkasli ko'p qavatli binolar to'ldiruvchi tashqi devorlari, kottedjlar va xonalararo pardevorlar.",
          pros: "✅ A'lo darajadagi issiqlik izolyatsiyasi (g'ishtdan 3 baravar issiq); Yengil og'irlik (poydevorga kam yuk); Geometrik o'lcham xatosi 1-2 mm (yupqa kley bilan teriladi); Oson arralanadi va shtroba qilinadi.",
          cons: "❌ To'g'ridan-to'g'ri suv va namlikka uzoq turishi mumkin emas (suvoq va gidroizolyatsiya talab etiladi); Mo'rtroq (og'ir ankerlar uchun maxsus dyubel kerak).",
          uzbekistan_sources: "O'zbekistonda ishlab chiqaruvchilar: Arton Gazobeton, EkoGazobeton, Drenaj, Jomiy qurilish bozori, Chilonzor qurilish materiallari bozori.",
          bim_tips: "Revitda 'Basic Wall - Gazoblok D500 200mm' oilasi yaratiladi va material termal xususiyatlariga issiqlik o'tkazuvchanlik 0.12 W/mK kiritiladi.",
          order_index: 3
        },
        {
          title: "Penoblok (Ko'pikli beton blok)",
          category: "Devor",
          sub_category: "Penoblok",
          image_url: "https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=800&auto=format&fit=crop&q=80",
          short_desc: "Sement va ko'pik aralashmasidan tabiiy sharoitda quriydigan issiqlik saqlovchi blok.",
          what_is_it: "Penoblok — sement-qum qorishmasiga organik yoki sintetik ko'pikturgich qo'shib, avtoklavsiz tabiiy qotish orqali ishlab chiqariladigan engil beton bloki.",
          dimensions: "600 x 300 x 200 mm, 600 x 300 x 100 mm.",
          history: "XIX asr oxirida ixtiro qilingan, avtoklav talab qilmasligi tufayli kichik sexlarda ishlab chiqarish osonligi bilan keng tarqalgan.",
          usage_area: "Xonalararo to'siq devorlari, omborxonalar, kottejlar va issiqlik izolyatsiyasi qatlamlari.",
          pros: "✅ Arzon narx; Yaxshi tovush va issiqlik yutuvchanlik; Yonmaydi va chirimaydi.",
          cons: "❌ Gazoblokka qaraganda geometriyasi noaniqroq (qalinroq qorishma talab qiladi); Siqilishga chidamliligi pastroq va yoriq berish ehtimoli bor.",
          uzbekistan_sources: "Sergeli qurilish bozori, Rohat bozori, viloyat mahalliy ishlab chiqaruvchi sexlari.",
          bim_tips: "Revitda devor qalinligi 100mm yoki 200mm bo'lgan ichki devor turi sifatida kiritiladi.",
          order_index: 4
        },
        {
          title: "Pishgan g'isht (M100 - M150 Qizil g'isht)",
          category: "Devor",
          sub_category: "G'isht",
          image_url: "https://images.unsplash.com/photo-1589939705384-5185137a7f0f?w=800&auto=format&fit=crop&q=80",
          short_desc: "Asrlar davomida sinovdan o'tgan mustahkam, uzoq umr ko'ruvchi loy pishig'i.",
          what_is_it: "Tabiiy loy mineral xomashyosini qoliplab, pechlarda 1000°C yuqori haroratda kuydirish orqali olinadigan to'liq yoki teshikli an'anaviy qurilish toshi.",
          dimensions: "O'zbekiston standarti: 250 x 120 x 65 mm (yakka g'isht), 250 x 120 x 88 mm (bir yarimtalik g'isht).",
          history: "Miloddan avvalgi 3000-yillardan beri qadimiy Shumer, Bobil va O'rta Osiyo me'morchiligida ishlatib kelinmoqda.",
          usage_area: "Yuk ko'taruvchi asosiy devorlar, sanuzel va ho'l xonalar to'siqlari, zaminlar va devor qoplamalari.",
          pros: "✅ O'ta yuqori mustahkamlik (M125-M150); 100% namlikka chidamlilik (sanuzellarda devor sifatida birinchi raqamli tanlov); Yuqori tovush izolyatsiyasi; 100+ yil xizmat muddati.",
          cons: "❌ Og'ir vazn; Issiqlikni gazoblokka nisbatan tezroq o'tkazadi (qalinroq terish yoki izolyatsiya kerak); Terish jarayoni ko'p mehnat va vaqt talab qiladi.",
          uzbekistan_sources: "Bekobod, Qibray, Bo'stonliq g'isht zavodlari, Toshkentdagi barcha qurilish mollari bozorlari.",
          bim_tips: "Revitda 'Wall - Pishgan g'isht 120mm' va '250mm' qilib chiziladi. Sanuzel devorlari doim pishgan g'ishtdan olinadi.",
          order_index: 5
        },
        {
          title: "Gipsokarton GKLV (Namlikka chidamli)",
          category: "Shift",
          sub_category: "Gipsokarton",
          image_url: "https://media.knauf.com/a/XgtGrzJJqhxmeDRwrMsXDA?fit=wrap&fmt=webp&hei=400",
          short_desc: "Shiftlar, figuriy pataloklar va pardevorlar uchun yashil rangli namlikka chidamli list.",
          what_is_it: "GKLV — ikki qavat maxsus ishlov berilgan karton orasiga gidrofob qo'shimchalar qo'shilgan gips yadrosi joylashtirilgan list. Rangi doimo och yashil bo'ladi.",
          dimensions: "Standart o'lcham: 2500 x 1200 mm (maydoni 3 m²), Qalinliklari: 9.5 mm (shift uchun yengil), 12.5 mm (devor va pardevor uchun).",
          history: "1894 yilda Ogustin Sekett tomonidan AQSHda ixtiro qilingan. Knauf kompaniyasi orqali dunyo standartiga aylandi.",
          usage_area: "Oshxona va sanuzel shiftlari, ikki sathli gipsokarton pataloklar, korniz nishalari, devorlarni tekislash.",
          pros: "✅ Tez va toza montaj; Har qanday egri chiziqli shakllarni yasash imkoni; Yashil karton qatlami zamburug' va mog'orga chidamli; Bo'yash yoki kafel yopishtirishga tayyor tekis yuza.",
          cons: "❌ Metall karkas (profil) talab qiladi; Kuchli zarbaga chidamliligi g'ishtdan past.",
          uzbekistan_sources: "Knauf Gips Buxoro, Akfa Gipsokarton dilerlari, Jomiy va O'rikzor bozorlari.",
          bim_tips: "Revitda patalok planida (Reflected Ceiling Plan) 'Compound Ceiling - GKLV 12.5mm' sifatida chiziladi va svetilniklar joylanadi.",
          order_index: 6
        },
        {
          title: "Ottocento (Ipak effektli dekorativ bo'yoq)",
          category: "Bezak",
          sub_category: "Ottocento",
          image_url: "https://images.unsplash.com/photo-1562663474-6cbb3eaa4d14?w=800&auto=format&fit=crop&q=80",
          short_desc: "Devorlarda tovlanuvchi baxmal va tabiiy ipak matosi ko'rinishini hosil qiluvchi premium qoplama.",
          what_is_it: "Ottocento — maxsus metallashgan va marvaridli pigmentlar hamda suvli akril dispersiyasidan iborat nozik pardozlash bo'yog'i. Yorug'lik tushish burchagiga qarab rangi tovlanadi.",
          dimensions: "1 litr, 2.5 litr, 5 litr bankalarda sotiladi. 1 litr bilan o'rtacha 7-9 m² devor qoplanadi.",
          history: "Italiyaning Oikos kompaniyasi tomonidan Qadimgi Rim ipak matolari sharafiga yaratilgan va interyer dizaynida klassik va neoklassika uslubining timsoliga aylangan.",
          usage_area: "Mehmonxona, yotoqxona devorlari, TV-zona orqa foni, restoran va mehmonxona zallari.",
          pros: "✅ Vizual o'ta hashamatli va qimmatbaho ko'rinish; Choksiz (monolit) yuza; Ekologik toza, hid chiqarmaydi; Uzoq yillar rangini yo'qotmaydi.",
          cons: "❌ Devor yuzasi shpaklyovka orqali oynadek silliq bo'lishi shart; Surkaydigan ustaning yuqori mahorati talab etiladi.",
          uzbekistan_sources: "Oikos Uzbekistan rasmiy saloni, San Marco, Novacolor do'konlari, Parkent qurilish mollari bozori.",
          bim_tips: "Revitda Material qatlamiga 'Paint - Ottocento Pearl' deb nomlanadi. 3ds Maxda CoronaMtl Fresnel IOR=1.6 va Ipak falloff xaritasi bilan teksturalanadi.",
          order_index: 7
        },
        {
          title: "Keramogranit plita (60x120 sm)",
          category: "Pol",
          sub_category: "Keramogranit",
          image_url: "https://images.unsplash.com/photo-1616486338812-3dadae4b4ace?w=800&auto=format&fit=crop&q=80",
          short_desc: "Pol va devorlar uchun mustahkam, tirnalmaydigan marmar va beton fakturali yirik plita.",
          what_is_it: "Keramogranit — loy, dala shpati, kvars va tabiiy pigmentlarni 450 kg/sm² bosimda presslab, 1300°C da monolit qilib eritib olinadigan sun'iy tosh. Suv shimish darajasi deyarli 0% (0.05%).",
          dimensions: "60 x 120 sm, 80 x 80 sm, 80 x 160 sm. Qalinligi: 9 mm - 11 mm.",
          history: "1970-yillarda Italiyaning Sassuolo shahrida kafelning mustahkam muqobili sifatida yaratilgan.",
          usage_area: "Xonadon yo'lagi (prixojka), oshxona poli, sanuzel devor va pollari, dush kabinalari, issiq pol (tyoply pol) usti.",
          pros: "✅ Suv, namlik va kimyoviy vositalarga 100% chidamli; Tirnalmaydi, to'kilmaydi; Issiq pol uchun eng samarali issiqlik o'tkazuvchi material; Yirik o'lchami tufayli oraliq choklar juda kam bo'ladi.",
          cons: "❌ Yalangoyoq yurganda sovuq (issiq pol tavsiya etiladi); Kesish va teshik ochish uchun olmosli maxsus uskuna kerak.",
          uzbekistan_sources: "Kerasun, Modern Keramika, O'zbekistondagi Eko-Kafel do'konlari, Jomiy plitka bozori, Parkent bozori.",
          bim_tips: "Revitda 'Floor - Keramogranit 60x120 + Kley' qilib chiziladi va Pattern orqali 600x1200 model setkasi qo'yiladi.",
          order_index: 8
        },
        {
          title: "Laminat (33-klass, Faskali suvga chidamli)",
          category: "Pol",
          sub_category: "Laminat",
          image_url: "https://images.unsplash.com/photo-1581858726788-75bc0f6a952d?w=800&auto=format&fit=crop&q=80",
          short_desc: "Yotoqxona va mehmonxonalar uchun tabiiy yog'och ko'rinishidagi qulay va iliq pol qoplamasi.",
          what_is_it: "Laminat — yuqori zichlikdagi HDF plitasi asosida tayyorlangan, ustiga yog'och rasmi tushirilgan va korund (olmos changi) qo'shilgan mustahkam himoya qatlami qoplangan pol materiali.",
          dimensions: "1380 x 193 mm, 1285 x 192 mm. Qalinliklari: 8 mm, 10 mm, 12 mm.",
          history: "1977 yilda Shvetsiyaning Perstorp kompaniyasi tomonidan ishlab chiqilgan va tezda parketning eng yaxshi hamyonbop o'rnini egalladi.",
          usage_area: "Yotoqxona, bolalar xonasi, mehmonxona, kabinet va ofislar.",
          pros: "✅ Oson va tez qulflanuvchi (Click) montaj; Tabiiy yog'ochga o'xshash iliq his; Ranglar va teksturalar xilma-xilligi; Qayta ko'chirish mumkinligi.",
          cons: "❌ Suv to'kilib uzoq qolsa choklaridan shishishi mumkin; Tagiga to'g'ri podlojka to'shalishi shart.",
          uzbekistan_sources: "Tarkett Uzbekistan, Egger, Kronotex dilerlari, O'rikzor va Bek To'pi pol qoplamalari qatori.",
          bim_tips: "Revitda zamin qatlami qalinligi 8-10 mm qilib kiritiladi va 'Floor finish' sifatida hisoblanadi.",
          order_index: 9
        },
        {
          title: "Polipropilen truba va fitinglar (PPR PN25)",
          category: "Santexnika",
          sub_category: "Trubalar",
          image_url: "https://images.unsplash.com/photo-1585704032915-c3400ca199e7?w=800&auto=format&fit=crop&q=80",
          short_desc: "Ichki issiq va sovuq suv ta'minoti hamda isitish tizimi uchun chidamli plastik quvurlar.",
          what_is_it: "Random kopolimer polipropilendan tayyorlangan, ichida shisha tolali (fiberglass) yoki alyuminiy folga armatura qatlami bo'lgan, issiq ta'sirida erib payvandlanadigan suv quvuri.",
          dimensions: "Diametrlari: 20 mm, 25 mm, 32 mm, 40 mm, 50 mm. Standart uzunligi: 4 metr.",
          history: "1980-yillardan boshlab po'lat va cho'yan quvurlar o'rnini egallagan va zanglamaslik xususiyati bilan inqilob qilgan.",
          usage_area: "Kvartira ichki vodoprovodi, dush va vanna tarmoqlari, radiatorli isitish va kombi tizimlari.",
          pros: "✅ Zanglamaydi, chirimaydi, ichida cho'kindi yig'ilmaydi; Diffuzion payvandlash tufayli ulanish joyi monolit bo'ladi; 50 yil xizmat muddati.",
          cons: "❌ Devor ichiga ko'milishidan oldin bosim ostida gidravlik sinovdan (opressovka) o'tkazilishi shart; O'rnatish uchun maxsus payvandlagich (dazmol) kerak.",
          uzbekistan_sources: "Firat, Kalde, Akfa Plastik, Grand Santexnika do'konlari, O'rikzor santexnika bozori, Jomiy bozori.",
          bim_tips: "Revit MEP da 'Pipe - Polypropylene PPR' tizimida chiziladi va diametrlari avtomatik hisoblanadi.",
          order_index: 10
        },
        {
          title: "Elektr kabeli VVGng-LS (Mis sim)",
          category: "Elektr",
          sub_category: "Kabellar",
          image_url: "https://images.unsplash.com/photo-1558346490-a72e53ae2d4f?w=800&auto=format&fit=crop&q=80",
          short_desc: "Xonadon elektr montaji uchun yong'inga xavfsiz va tutun chiqarmaydigan monolit mis kabel.",
          what_is_it: "VVGng-LS — har bir tomiri alohida PVX izolyatsiyalangan va umumiy yonishni tarqatmaydigan (ng) hamda tutun ajratmaydigan (LS - Low Smoke) qobiqqa o'ralgan yaxlit mis kabel.",
          dimensions: "Rozetkalar uchun: 3 x 2.5 mm²; Yoritish (lyustra, svetilnik) uchun: 3 x 1.5 mm²; Plita va konditsioner uchun: 3 x 4 mm² yoki 3 x 6 mm².",
          history: "Davlat GOST standartlari bo'yicha turar-joy binolarida xavfsizlik maqsadida alyuminiy simlar taqiqlanib, mis VVGng-LS standarti joriy qilingan.",
          usage_area: "Barcha xonalarning devor ichidagi elektr provodkasi, shchitok avtomatlari va rozetkalar.",
          pros: "✅ 100% yonishni davom ettirmaydi; Yuqori elektr o'tkazuvchanlik va qizib ketmaslik; Mexanik mustahkamlik; 30+ yil xizmat kafolati.",
          cons: "❌ Qalbaki va kesimi ingichkaroq qilingan nusxalari ko'p (faqat GOST sertifikatli kabel tanlash shart).",
          uzbekistan_sources: "Uzkabel, Andijankabel dilerlari, Chilonzor elektrobozori, Jomiy va Yangi Bozor elektrotovar do'konlari.",
          bim_tips: "Revit Electrical bo'limida yuklamalar quvvati (Katta kVt) hisoblanib, qaysi guruhga qanday kabel ketishi avtomatik chiqariladi.",
          order_index: 11
        }
      ];

      for (var mi = 0; mi < seedMaterials.length; mi++) {
        var mat = seedMaterials[mi];
        await pool.query(`
          INSERT INTO construction_materials
          (title, category, sub_category, image_url, short_desc, what_is_it, dimensions, history, usage_area, pros, cons, uzbekistan_sources, bim_tips, order_index)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        `, [
          mat.title, mat.category, mat.sub_category, mat.image_url, mat.short_desc,
          mat.what_is_it, mat.dimensions, mat.history, mat.usage_area, mat.pros, mat.cons,
          mat.uzbekistan_sources, mat.bim_tips, mat.order_index
        ]);
      }
      console.log('✅ QURILISH MATERIALLARI BAZASI: ' + seedMaterials.length + ' ta toliq material kiritildi');
    }

    // 4. DONAT VA QO'LLAB-QUVVATLASH SOZLAMALARI (Talab 5)
    await pool.query(`
      INSERT INTO academy_settings (key, value) VALUES
      ('donate_card_number', '8600 5304 1234 5678'),
      ('donate_card_holder', 'Abdulloh S. (YOSHUZBEKK)'),
      ('donate_description', 'Akademiyamiz darslari, ochiq manbalar va bepul testlar rivoji uchun ixtiyoriy moliyaviy qo''llab-quvvatlash (ehson/donat).')
      ON CONFLICT (key) DO NOTHING
    `);

    // ======================================================
    // 5. SUPPORT CARDS (QO'LLAB-QUVVATLASH KARTALARI BAZASI)
    // ======================================================
    await pool.query(`
      CREATE TABLE IF NOT EXISTS support_cards (
        id SERIAL PRIMARY KEY,
        card_type VARCHAR(50) NOT NULL,
        card_number VARCHAR(100) NOT NULL,
        cardholder_name VARCHAR(255) NOT NULL,
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    var scCount = await pool.query('SELECT COUNT(*)::int AS count FROM support_cards');
    if (scCount.rows[0].count === 0) {
      await pool.query(`
        INSERT INTO support_cards (card_type, card_number, cardholder_name, is_active) VALUES
        ('UZCARD', '8600 5304 1234 5678', 'ABDULLOH TANGIRBERGANOV', true),
        ('HUMO', '9860 1234 5678 9012', 'ABDULLOH TANGIRBERGANOV', true)
      `);
      console.log('✅ SUPPORT CARDS: Standart UZCARD va HUMO kartalari kiritildi');
    }

    // =================== KUTUBXONA V2: Jadvallar ensureLibraryV2Tables() orqali to'liq sozlanadi ===================
  } catch (error) {
    console.error('INIT EXTENDED TABLES ERROR:', error);
  }
}

// =================== LIVE ACTIVITY & ANALYTICS SCHEMA SETUP ===================
async function ensureUserActivityTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_activity (
        user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    // Check if column last_seen exists and rename to last_seen_at
    try {
      await pool.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'user_activity' AND column_name = 'last_seen'
          ) AND NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'user_activity' AND column_name = 'last_seen_at'
          ) THEN
            ALTER TABLE user_activity RENAME COLUMN last_seen TO last_seen_at;
          END IF;
        END $$;
      `);
    } catch (e) {
      console.warn('user_activity rename check:', e.message);
    }

    var uaCols = [
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ DEFAULT NOW()',
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS current_section VARCHAR(40)',
      "ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS current_tab VARCHAR(50) DEFAULT 'home'",
      "ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'online'",
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS lesson_id INT',
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS lesson_title VARCHAR(500)',
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS module_title VARCHAR(500)',
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS course_title VARCHAR(500)',
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS video_progress INT DEFAULT 0',
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS video_duration INT DEFAULT 0',
      "ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS video_status VARCHAR(30) DEFAULT 'idle'",
      "ALTER TABLE user_activity ALTER COLUMN video_status SET DEFAULT 'idle'",
      "UPDATE user_activity SET video_status = 'idle' WHERE lesson_id IS NULL AND video_status = 'watching'",
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS module_id INT',
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS test_question_index INT DEFAULT 0',
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS test_total_questions INT DEFAULT 0',
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS device_info VARCHAR(100)',
      'ALTER TABLE user_activity ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()'
    ];

    for (var sql of uaCols) {
      try {
        await pool.query(sql);
      } catch (colErr) {
        console.warn('user_activity col add:', colErr.message);
      }
    }

    try {
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_user_activity_user_id ON user_activity(user_id)');
    } catch (uErr) {
      console.warn('idx_user_activity_user_id:', uErr.message);
    }

    try {
      await pool.query('CREATE INDEX IF NOT EXISTS idx_user_activity_last_seen ON user_activity(last_seen_at)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_user_activity_status ON user_activity(status)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_user_activity_lesson ON user_activity(lesson_id)');
    } catch (idxErr) {
      console.warn('user_activity indexes:', idxErr.message);
    }

    // activity_history table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS activity_history (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        activity_type VARCHAR(50) NOT NULL,
        lesson_id INT,
        module_id INT,
        duration_seconds INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    var histCols = [
      'ALTER TABLE activity_history ADD COLUMN IF NOT EXISTS activity_type VARCHAR(50)',
      'ALTER TABLE activity_history ADD COLUMN IF NOT EXISTS lesson_id INT',
      'ALTER TABLE activity_history ADD COLUMN IF NOT EXISTS module_id INT',
      'ALTER TABLE activity_history ADD COLUMN IF NOT EXISTS duration_seconds INT DEFAULT 0',
      'ALTER TABLE activity_history ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()'
    ];
    for (var hSql of histCols) {
      try {
        await pool.query(hSql);
      } catch (hErr) {
        console.warn('activity_history col add:', hErr.message);
      }
    }

    try {
      await pool.query('CREATE INDEX IF NOT EXISTS idx_activity_history_created ON activity_history(created_at)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_activity_history_type ON activity_history(activity_type)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_activity_history_user ON activity_history(user_id)');
    } catch (hIdxErr) {
      console.warn('activity_history indexes:', hIdxErr.message);
    }

    console.log('✅ LIVE ACTIVITY: user_activity va activity_history muvaffaqiyatli tekshirildi/sozlandi');
  } catch (err) {
    console.error('ensureUserActivityTable xatosi:', err.message);
  }
}

// =================== DEDICATED LIBRARY BOOKS SCHEMA ===================
let libraryBooksTableReady = false;

async function ensureLibraryBooksTable() {
  try {
    // 1. Ko'p hisobli Google Drive manbalari jadvali
    await pool.query(`
      CREATE TABLE IF NOT EXISTS drive_sources (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        provider VARCHAR(50) NOT NULL DEFAULT 'google_drive',
        root_folder_id VARCHAR(255) NOT NULL,
        api_key TEXT,
        credentials_reference TEXT,
        is_active BOOLEAN DEFAULT true,
        last_sync_at TIMESTAMPTZ,
        last_sync_stats JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // 2. Kitoblar asosiy jadvali
    await pool.query(`
      CREATE TABLE IF NOT EXISTS library_books (
        id SERIAL PRIMARY KEY,
        title VARCHAR(500) NOT NULL DEFAULT '',
        author VARCHAR(255),
        short_description TEXT NOT NULL DEFAULT '',
        what_you_learn TEXT NOT NULL DEFAULT '',
        categories TEXT[] DEFAULT '{}',
        pdf_url TEXT NOT NULL DEFAULT '',
        cover_url TEXT,
        generated_cover_url TEXT,
        page_count INT DEFAULT 0,
        reading_time_minutes INT DEFAULT 0,
        access_type VARCHAR(20) DEFAULT 'free',
        is_recommended BOOLEAN DEFAULT false,
        status VARCHAR(30) DEFAULT 'published',
        view_count INT DEFAULT 0,
        download_count INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        published_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    var cols = [
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS title VARCHAR(500) NOT NULL DEFAULT ''",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS author VARCHAR(255)",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS short_description TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS what_you_learn TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS categories TEXT[] DEFAULT '{}'",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS pdf_url TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS cover_url TEXT",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS generated_cover_url TEXT",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS page_count INT DEFAULT 0",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS reading_time_minutes INT DEFAULT 0",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS access_type VARCHAR(20) DEFAULT 'free'",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS is_recommended BOOLEAN DEFAULT false",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'published'",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS view_count INT DEFAULT 0",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS download_count INT DEFAULT 0",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ DEFAULT NOW()",
      // Google Drive va AI maydonlari
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS drive_source_id INT REFERENCES drive_sources(id) ON DELETE SET NULL",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS drive_file_id VARCHAR(255)",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS drive_file_name VARCHAR(500)",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS drive_web_view_url TEXT",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS drive_mime_type VARCHAR(100) DEFAULT 'application/pdf'",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS drive_file_size BIGINT DEFAULT 0",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS language VARCHAR(50) DEFAULT 'uz'",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS publication_year VARCHAR(20)",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS tags TEXT[] DEFAULT '{}'",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS ai_generated BOOLEAN DEFAULT false",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS admin_approved BOOLEAN DEFAULT false",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS sync_error TEXT",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS retry_count INT DEFAULT 0",
      "ALTER TABLE library_books ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ"
    ];

    for (var colSql of cols) {
      try {
        await pool.query(colSql);
      } catch (colErr) {
        // ignore if already exists
      }
    }

    try { await pool.query('CREATE INDEX IF NOT EXISTS idx_library_books_status ON library_books(status)'); } catch(e){}
    try { await pool.query('CREATE INDEX IF NOT EXISTS idx_library_books_recommended ON library_books(is_recommended)'); } catch(e){}
    try { await pool.query('CREATE INDEX IF NOT EXISTS idx_library_books_categories ON library_books USING GIN(categories)'); } catch(e){}
    try { await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_library_books_drive_file_id ON library_books(drive_file_id) WHERE drive_file_id IS NOT NULL'); } catch(e){}
    try { await pool.query('CREATE INDEX IF NOT EXISTS idx_library_books_drive_source_id ON library_books(drive_source_id)'); } catch(e){}

    // Default Google Drive manbasi agar mavjud bo'lmasa yaratib qo'yish
    var dsCount = await pool.query('SELECT COUNT(*)::int AS c FROM drive_sources');
    if (dsCount.rows[0].c === 0) {
      await pool.query(`
        INSERT INTO drive_sources (name, provider, root_folder_id, is_active)
        VALUES ('Asosiy Kitoblar (Google Drive)', 'google_drive', '', true)
      `);
    }

    // 3. Foydalanuvchilar saqlagan kitoblar (Bookmarks / Saved books)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS saved_books (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        book_id INT NOT NULL REFERENCES library_books(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, book_id)
      )
    `);
    try { await pool.query('CREATE INDEX IF NOT EXISTS idx_saved_books_user ON saved_books(user_id)'); } catch(e){}
    try { await pool.query('CREATE INDEX IF NOT EXISTS idx_saved_books_book ON saved_books(book_id)'); } catch(e){}
    try { await pool.query('CREATE INDEX IF NOT EXISTS idx_saved_books_created ON saved_books(created_at)'); } catch(e){}

    // 4. Kitob o''qish jarayoni va oxirgi sahifa (Reading progress)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS reading_progress (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        book_id INT NOT NULL REFERENCES library_books(id) ON DELETE CASCADE,
        page_number INT NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, book_id)
      )
    `);
    try { await pool.query('CREATE INDEX IF NOT EXISTS idx_reading_progress_user_book ON reading_progress(user_id, book_id)'); } catch(e){}

    libraryBooksTableReady = true;
    console.log('✅ LIBRARY BOOKS TABLE: library_books, drive_sources, saved_books va reading_progress jadvallari to\'liq tekshirildi');
  } catch (err) {
    console.error('ensureLibraryBooksTable error:', err.message);
  }
}

// =================== KUTUBXONA 2.0 & SUPPORT SCHEMA SETUP ===================
async function ensureLibraryV2Tables() {
  try {
    // 0. library_views table (MUST exist)
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS library_views (
          id SERIAL PRIMARY KEY,
          user_id INT NOT NULL,
          resource_id INT NOT NULL,
          viewed_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await pool.query('ALTER TABLE library_views ADD COLUMN IF NOT EXISTS user_id INT');
      await pool.query('ALTER TABLE library_views ADD COLUMN IF NOT EXISTS resource_id INT');
      await pool.query('ALTER TABLE library_views ADD COLUMN IF NOT EXISTS viewed_at TIMESTAMPTZ DEFAULT NOW()');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_views_user ON library_views(user_id)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_views_resource ON library_views(resource_id)');
    } catch (lvErr) {
      console.warn('ensure library_views:', lvErr.message);
    }

    // 0.1 library_bookmarks table (MUST exist and have resource_id)
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS library_bookmarks (
          id SERIAL PRIMARY KEY,
          user_id INT NOT NULL,
          resource_id INT NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await pool.query('ALTER TABLE library_bookmarks ADD COLUMN IF NOT EXISTS user_id INT');
      await pool.query('ALTER TABLE library_bookmarks ADD COLUMN IF NOT EXISTS resource_id INT');
      await pool.query('ALTER TABLE library_bookmarks ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_bookmarks_user ON library_bookmarks(user_id)');
      
      // If old column exists, migrate values
      await pool.query(`
        DO $$
        BEGIN
          IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'library_bookmarks' AND column_name = 'open_resource_id') THEN
            UPDATE library_bookmarks SET resource_id = open_resource_id WHERE resource_id IS NULL;
          END IF;
          IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'library_bookmarks' AND column_name = 'item_id') THEN
            UPDATE library_bookmarks SET resource_id = item_id WHERE resource_id IS NULL;
          END IF;
        END $$;
      `);
    } catch (bmErr) {
      console.warn('ensure library_bookmarks:', bmErr.message);
    }

    // 1. library_sections table
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS library_sections (
          id SERIAL PRIMARY KEY,
          slug VARCHAR(100) NOT NULL UNIQUE,
          name VARCHAR(255) NOT NULL,
          subtitle TEXT,
          icon VARCHAR(50) DEFAULT '📁',
          description TEXT,
          order_index INT DEFAULT 0,
          is_active BOOLEAN DEFAULT true,
          is_visible BOOLEAN DEFAULT true,
          settings JSONB DEFAULT '{}',
          created_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await pool.query('ALTER TABLE library_sections ADD COLUMN IF NOT EXISTS subtitle TEXT');
      await pool.query('ALTER TABLE library_sections ADD COLUMN IF NOT EXISTS icon VARCHAR(50) DEFAULT \'📁\'');
      await pool.query('ALTER TABLE library_sections ADD COLUMN IF NOT EXISTS description TEXT');
      await pool.query('ALTER TABLE library_sections ADD COLUMN IF NOT EXISTS order_index INT DEFAULT 0');
      await pool.query('ALTER TABLE library_sections ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true');
      await pool.query('ALTER TABLE library_sections ADD COLUMN IF NOT EXISTS is_visible BOOLEAN DEFAULT true');
      await pool.query('ALTER TABLE library_sections ADD COLUMN IF NOT EXISTS settings JSONB DEFAULT \'{}\'');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_sections_order ON library_sections(order_index)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_sections_slug ON library_sections(slug)');

      // Seed default sections (books, sources, tests, materials, normatives, process, equipment)
      await pool.query(`
        INSERT INTO library_sections (slug, name, subtitle, icon, description, order_index) VALUES
        ('books', 'Kitoblar', 'Kitoblar va o''quv qo''llanmalar', '📚', 'Arxitektura, BIM, interyer va qurilish bo''yicha professional adabiyotlar', 1),
        ('sources', 'Manbalar', 'RVT, RFA, DWG va boshqa fayllar', '📦', 'Revit oilalari, shablonlar, chizmalar va 3D modellar', 2),
        ('tests', 'Testlar', 'Bilimingizni tekshiring', '✓', 'Kurs va darslar bo''yicha interaktiv sinov testlari', 3),
        ('materials', 'Materiallar', 'Qurilish materiallari haqida', '🧱', 'Qurilish va pardozlash materiallari ensiklopediyasi', 4),
        ('normatives', 'Normativlar va amaliy yechimlar', 'SHNQ, QMQ va standartlar', '📋', 'SHNQ, QMQ, O‘z DSt standartlari va amaliy yo‘l xaritalari', 5),
        ('process', 'Jarayon', 'Interyer va remont bosqichlari', '⚡', 'Interyer va remont ishlarining bosqichma-bosqich interaktiv bilim bazasi', 6),
        -- Equipment (Jihozlar) — alohida backend modul (equipmentApi.js)
        ('equipment', 'Jihozlar', 'Texnik jihozlar katalogi', '⚙️', 'Arxitekt va loyihachilar uchun texnik jihozlar ma''lumotlar bazasi', 7)
        ON CONFLICT (slug) DO UPDATE SET
          name = EXCLUDED.name,
          subtitle = EXCLUDED.subtitle,
          icon = EXCLUDED.icon,
          order_index = EXCLUDED.order_index
      `);
    } catch (secErr) {
      console.warn('ensure library_sections:', secErr.message);
    }

    // 2. library_categories with order_index and section_slug
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS library_categories (
          id SERIAL PRIMARY KEY,
          name VARCHAR(100) NOT NULL,
          section_slug VARCHAR(100) DEFAULT 'books',
          icon VARCHAR(50) DEFAULT '📁',
          order_index INT DEFAULT 0,
          parent_id INT,
          is_active BOOLEAN DEFAULT true
        )
      `);
      await pool.query('ALTER TABLE library_categories ADD COLUMN IF NOT EXISTS section_slug VARCHAR(100) DEFAULT \'books\'');
      await pool.query('ALTER TABLE library_categories ADD COLUMN IF NOT EXISTS icon VARCHAR(50) DEFAULT \'📁\'');
      await pool.query('ALTER TABLE library_categories ADD COLUMN IF NOT EXISTS order_index INT DEFAULT 0');
      await pool.query('ALTER TABLE library_categories ADD COLUMN IF NOT EXISTS parent_id INT');
      await pool.query('ALTER TABLE library_categories ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_categories_section ON library_categories(section_slug)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_categories_order ON library_categories(order_index)');

      // Seed categories for each section if missing
      var catSeeds = [
        // Books
        { section: 'books', name: 'Barchasi', icon: '🌐', order: 0 },
        { section: 'books', name: 'Arxitektura', icon: '📐', order: 1 },
        { section: 'books', name: 'Revit / BIM', icon: '💻', order: 2 },
        { section: 'books', name: 'Interyer', icon: '🏠', order: 3 },
        { section: 'books', name: 'Qurilish', icon: '🏗️', order: 4 },
        { section: 'books', name: 'Loyihalash', icon: '📏', order: 5 },
        { section: 'books', name: 'Normativ', icon: '📋', order: 6 },
        { section: 'books', name: 'Boshqa', icon: '📚', order: 7 },
        // Sources
        { section: 'sources', name: 'Barchasi', icon: '🌐', order: 0 },
        { section: 'sources', name: 'Revit', icon: '📦', order: 1 },
        { section: 'sources', name: 'Families', icon: '🪑', order: 2 },
        { section: 'sources', name: 'DWG', icon: '📐', order: 3 },
        { section: 'sources', name: 'CAD', icon: '📏', order: 4 },
        { section: 'sources', name: 'BIM', icon: '💻', order: 5 },
        { section: 'sources', name: '3D Models', icon: '🧊', order: 6 },
        { section: 'sources', name: 'Textures', icon: '🎨', order: 7 },
        { section: 'sources', name: 'Details', icon: '🔍', order: 8 },
        { section: 'sources', name: 'Templates', icon: '📑', order: 9 },
        { section: 'sources', name: 'Blocks', icon: '🧱', order: 10 },
        { section: 'sources', name: 'Catalogs', icon: '📖', order: 11 },
        { section: 'sources', name: 'Other', icon: '📁', order: 12 },
        // Tests
        { section: 'tests', name: 'Barchasi', icon: '🌐', order: 0 },
        { section: 'tests', name: 'Revit Asoslari', icon: '💻', order: 1 },
        { section: 'tests', name: 'BIM Standartlar', icon: '📐', order: 2 },
        { section: 'tests', name: 'Konstruktsiya', icon: '🏗️', order: 3 },
        { section: 'tests', name: 'Interyer Dizayn', icon: '🏠', order: 4 },
        // Materials
        { section: 'materials', name: 'Barchasi', icon: '🌐', order: 0 },
        { section: 'materials', name: 'Devor', icon: '🧱', order: 1 },
        { section: 'materials', name: 'Pol', icon: '🪵', order: 2 },
        { section: 'materials', name: 'Potolok', icon: '⬜', order: 3 },
        { section: 'materials', name: 'Mebel', icon: '🛋️', order: 4 },
        { section: 'materials', name: 'Fasad', icon: '🏢', order: 5 },
        { section: 'materials', name: 'Izolyatsiya', icon: '🛡️', order: 6 },
        { section: 'materials', name: 'Elektr', icon: '💡', order: 7 },
        { section: 'materials', name: 'Sanitary', icon: '🚿', order: 8 },
        { section: 'materials', name: 'Dekor', icon: '🖼️', order: 9 },
        { section: 'materials', name: 'Konstruktsiya', icon: '🏗️', order: 10 }
      ];

      for (var cs of catSeeds) {
        try {
          var existCat = await pool.query(
            'SELECT id FROM library_categories WHERE section_slug = $1 AND name = $2',
            [cs.section, cs.name]
          );
          if (existCat.rows.length === 0) {
            await pool.query(
              'INSERT INTO library_categories (section_slug, name, icon, order_index, is_active) VALUES ($1, $2, $3, $4, true)',
              [cs.section, cs.name, cs.icon, cs.order]
            );
          }
        } catch (catErr) {}
      }
    } catch (catSetupErr) {
      console.warn('ensure library_categories:', catSetupErr.message);
    }

    // 3. Ensure ALL Columns on library_resources exist (Defensive Alteration)
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS library_resources (
          id SERIAL PRIMARY KEY,
          title VARCHAR(500) NOT NULL DEFAULT '',
          type VARCHAR(50) DEFAULT 'book',
          section_slug VARCHAR(100) DEFAULT 'books',
          order_index INT DEFAULT 0,
          status VARCHAR(30) DEFAULT 'published'
        )
      `);

      var lrCols = [
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS type VARCHAR(50) DEFAULT 'book'",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS section_slug VARCHAR(100) DEFAULT 'books'",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS title VARCHAR(500) DEFAULT ''",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS subtitle TEXT",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS description TEXT",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS category VARCHAR(100) DEFAULT 'Boshqa'",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS sub_category VARCHAR(100)",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS tags TEXT[] DEFAULT '{}'",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS content_url TEXT",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS content_type VARCHAR(50) DEFAULT 'pdf'",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS content_data JSONB",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS preview_image_url TEXT",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS storage_provider VARCHAR(50) DEFAULT 'url'",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS storage_id TEXT",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS author VARCHAR(255)",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS file_size VARCHAR(50)",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS size_bytes BIGINT",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS software VARCHAR(30)",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS file_format VARCHAR(30)",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS size_checked_at TIMESTAMPTZ",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS page_count INT",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS language VARCHAR(10) DEFAULT 'uz'",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'published'",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS view_count INT DEFAULT 0",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS download_count INT DEFAULT 0",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS course_id INT",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS order_index INT DEFAULT 0",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS is_featured BOOLEAN DEFAULT false",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS version VARCHAR(50)",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS versions JSONB DEFAULT '[]'",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS source_label VARCHAR(255)",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS difficulty VARCHAR(50) DEFAULT 'medium'",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS time_limit_min INT DEFAULT 15",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()",
        "ALTER TABLE library_resources ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()"
      ];

      for (var cSql of lrCols) {
        try {
          await pool.query(cSql);
        } catch (cErr) {
          console.warn('library_resources col add:', cErr.message);
        }
      }

      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_resources_type ON library_resources(type)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_resources_section ON library_resources(section_slug)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_resources_category ON library_resources(category)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_resources_status ON library_resources(status)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_resources_order ON library_resources(order_index)');
      await pool.query('CREATE INDEX IF NOT EXISTS idx_library_resources_featured ON library_resources(is_featured)');
    } catch (resSetupErr) {
      console.warn('ensure library_resources setup:', resSetupErr.message);
    }

    // 4. Update section_slug on existing rows if not set
    try {
      await pool.query(`
        UPDATE library_resources SET section_slug = 'books' WHERE (type = 'book' OR type = 'normative' OR type = 'guide') AND (section_slug IS NULL OR section_slug = '');
        UPDATE library_resources SET section_slug = 'sources' WHERE type IN ('source', 'family_pack', 'family', 'video', 'file', 'dwg', 'rfa', 'rvt') AND (section_slug IS NULL OR section_slug = '');
        UPDATE library_resources SET section_slug = 'tests' WHERE type = 'test' AND (section_slug IS NULL OR section_slug = '');
        UPDATE library_resources SET section_slug = 'materials' WHERE type = 'material' AND (section_slug IS NULL OR section_slug = '');
        UPDATE library_resources SET section_slug = 'books' WHERE section_slug IS NULL OR section_slug = '';
        UPDATE library_resources SET type = 'book' WHERE type IS NULL OR type = '';
        UPDATE library_resources SET order_index = 0 WHERE order_index IS NULL;
        UPDATE library_resources SET is_featured = false WHERE is_featured IS NULL;
      `);
    } catch (updErr) {
      console.warn('update library_resources section_slug:', updErr.message);
    }

    // 5. TAYYOR (DEMO) KITOBLARNI TOZALASH
    // Avval bu 3 ta namuna kitob har safar server ishga tushganda qayta yaratilardi
    // (soxta Drive havolalari bilan). Endi ular seed qilinmaydi va bazadan o'chiriladi.
    // Faqat soxta placeholder havolali yozuvlar o'chiriladi — admin yuklagan haqiqiy kitoblarga tegilmaydi.
    try {
      var demoUrlPatterns = ['%1_Revit_Guide_Book%', '%1_ShNQ_KMK_Standards%', '%1_Ergonomika_Noifert%'];
      var demoRes = await pool.query(
        "SELECT id FROM library_resources WHERE content_url LIKE ANY($1::text[])",
        [demoUrlPatterns]
      );
      var demoIds = demoRes.rows.map(function (r) { return r.id; });
      if (demoIds.length) {
        try { await pool.query('DELETE FROM library_views WHERE resource_id = ANY($1::int[])', [demoIds]); } catch (e) {}
        try { await pool.query('DELETE FROM library_bookmarks WHERE resource_id = ANY($1::int[])', [demoIds]); } catch (e) {}
        await pool.query('DELETE FROM library_resources WHERE id = ANY($1::int[])', [demoIds]);
        console.log('Demo kitoblar tozalandi:', demoIds.length);
      }
      try { await pool.query("DELETE FROM library_open_resources WHERE link_url LIKE ANY($1::text[])", [demoUrlPatterns]); } catch (e) {}
      try { await pool.query("DELETE FROM library_books WHERE pdf_url LIKE ANY($1::text[])", [demoUrlPatterns]); } catch (e) {}
    } catch (demoErr) {
      console.warn('demo kitoblarni tozalashda xatolik:', demoErr.message);
    }

    // 6. SEED SAMPLE MANBALAR (SOURCES)
    var sCount = await pool.query("SELECT COUNT(*)::int AS c FROM library_resources WHERE section_slug = 'sources'");
    try {
      await pool.query("DELETE FROM library_resources WHERE section_slug = 'sources' AND (content_url LIKE '%1_Building_Template%' OR content_url LIKE '%1_Genplan_DWG%' OR content_url LIKE '%export=download[?&]id=%' OR content_url LIKE '%1_Kitchen_%')");
    } catch (dsErr) { console.warn('demo manbalar tozalash:', dsErr.message); }
    if (false) { // demo manbalar endi qo'shilmaydi
      await pool.query(`
        INSERT INTO library_resources (
          type, section_slug, title, subtitle, description, category, file_size, version, versions,
          content_url, content_type, content_data, is_featured, order_index, status
        ) VALUES
        (
          'source', 'sources', 'Oshxona Mebellari RFA To''plami (Kitchen Family 2024-2026)',
          'Parametrli oshxona shkaflari, jihozlari va fasadlari',
          'To''liq parametrli Revit oilalari: o''lchamlari erkin o''zgaradi, fasad turlari va materiallari almashtiriladi.',
          'Families', '24.5 MB', 'Revit 2024 / 2025 / 2026',
          'https://drive.google.com/uc?export=download[?&]id=([a-zA-Z0-9_-]{15,})', 'file',
          $1, true, 1, 'published'
        ),
        (
          'source', 'sources', 'Ko''p Qavatli Turar Joy Binosi Arxitektura Shablon (RVT)',
          'ShNQ talablariga mos tayyor listlar, vidlar va spetsifikatsiyalar',
          'O''zbekiston qurilish me''yorlariga moslashtirilgan to''liq arxitektura shabloni (Template).',
          'Templates', '118 MB', 'Revit 2025',
          'https://drive.google.com/uc?export=download&id=1_Building_Template', 'file',
          $2, true, 2, 'published'
        ),
        (
          'source', 'sources', 'Bosh Reja (Genplan) Chizmasi Standart DWG Bloklari',
          'Daraxtlar, yo''llar, avtomobillar va ko''kalamzorlashtirish belgilari',
          'AutoCAD va Revit uchun toza chizilgan genplan va obodonlashtirish DWG bloklari to''plami.',
          'DWG', '16.2 MB', 'AutoCAD 2024',
          'https://drive.google.com/uc?export=download&id=1_Genplan_DWG', 'file',
          $3, false, 3, 'published'
        )
      `, [
        JSON.stringify([
          { version: 'Revit 2024', format: 'RFA', url: 'https://drive.google.com/uc?export=download&id=1_Kitchen_2024' },
          { version: 'Revit 2025', format: 'RFA', url: 'https://drive.google.com/uc?export=download&id=1_Kitchen_2025' },
          { version: 'Revit 2026', format: 'RFA', url: 'https://drive.google.com/uc?export=download&id=1_Kitchen_2026' }
        ]),
        JSON.stringify([
          { version: 'Revit 2025', format: 'RVT', url: 'https://drive.google.com/uc?export=download&id=1_Building_Template' }
        ]),
        JSON.stringify([
          { version: 'AutoCAD 2024', format: 'DWG', url: 'https://drive.google.com/uc?export=download&id=1_Genplan_DWG' }
        ])
      ]);
    }

    // 7. SEED INTERACTIVE TEST (TESTLAR)
    var tCount = await pool.query("SELECT COUNT(*)::int AS c FROM library_resources WHERE section_slug = 'tests'");
    if (tCount.rows[0].c === 0) {
      await pool.query(`
        INSERT INTO library_resources (
          type, section_slug, title, subtitle, description, category, source_label, difficulty, time_limit_min,
          content_type, content_data, is_featured, order_index, status
        ) VALUES (
          'test', 'tests', 'Revit & BIM Boshlang''ich Daraja Sinov Testi',
          '10 ta saralangan interaktiv savol',
          'Revit dasturining asosiy interfeysi, element turlari, vidlar va chizmalar tayyorlash bo''yicha bilimingizni sinab ko''ring.',
          'Revit Asoslari', 'INTPRO Kursi / 1-Modul', 'medium', 15,
          'quiz_json', $1, false, 1, 'published'
        )
      `, [JSON.stringify([
        {
          q: "Revit-da 'Family' (Oila) nima?",
          options: [
            "Faqat tashqi ko'rinish uchun rasm",
            "Parametrli xususiyatlarga va o'lchamlarga ega 3D/2D model elementi",
            "Faqat chizma listi",
            "AutoCAD faylini import qilish usuli"
          ],
          correct: 1,
          explanation: "Revit-da hamma narsa Family hisoblanadi (devor, eshik, mebel). Ular parametrli bo'lib, o'lcham va xususiyatlari erkin o'zgaradi."
        },
        {
          q: "Devor balandligini qavat balandligiga (Level) bog'lab chizishning asosiy afzalligi nimada?",
          options: [
            "Qavat balandligi o'zgarganda devorlar balandligi ham avtomatik moslashib o'zgaradi",
            "Devor rangi avtomatik o'zgaradi",
            "Devor materiali o'zgarmaydi",
            "Devor faqat 3D vidda ko'rinadi"
          ],
          correct: 0,
          explanation: "Devor Level'ga bog'langanda, agar arxitektor qavat balandligini 3.00m dan 3.30m ga o'zgartirsa, barcha devorlar avtomatik uzayadi."
        },
        {
          q: "Revit-da View Template nima uchun ishlatiladi?",
          options: [
            "Loyiha faylini zip arxiv qilish uchun",
            "Chizmalar grafikasi, masshtabi va filtrlarini bir xil standartda saqlash va boshqarish uchun",
            "Faqat render qilish tezligini oshirish uchun",
            "Kompyuter xotirasini tozalash uchun"
          ],
          correct: 1,
          explanation: "View Template vidlarning ko'rinishi, filtrlari, chiziq qalinliklari va masshtablarini barcha qavatlarda bir xil standartda ushlab turadi."
        },
        {
          q: "Chizmadagi barcha eshik va derazalarning avtomatik hisob-kitob jadvali nima deb ataladi?",
          options: [
            "Plan vid",
            "Spetsifikatsiya (Schedule/Quantities)",
            "List (Sheet)",
            "Shablon vid"
          ],
          correct: 1,
          explanation: "Schedule/Quantities orqali Revit barcha elementlarni soni, o'lchamlari va material sarfini soniyalar ichida avtomatik hisoblab beradi."
        }
      ])]);
    }

    try {
      await pool.query("UPDATE library_resources SET software = 'Revit' WHERE section_slug = 'sources' AND software IS NULL");
    } catch (swErr) { console.warn('software migratsiya:', swErr.message); }

    // Tavsiya: faqat admin belgilaganlar. Avto-yaratilgan demo test/materiallarni bir marta tozalash
    try {
      await pool.query("CREATE TABLE IF NOT EXISTS app_migrations (key TEXT PRIMARY KEY, done_at TIMESTAMPTZ DEFAULT NOW())");
      var mg = await pool.query("SELECT 1 FROM app_migrations WHERE key = 'unfeature_demo_v1'");
      if (!mg.rows.length) {
        await pool.query("UPDATE library_resources SET is_featured = false WHERE is_featured = true AND (type IN ('test','material') OR section_slug IN ('tests','materials')) AND (content_url IS NULL OR content_url = '')");
        await pool.query("INSERT INTO app_migrations (key) VALUES ('unfeature_demo_v1')");
      }
    } catch (mgErr) { console.warn('unfeature demo:', mgErr.message); }

    // 8. SEED KNOWLEDGE MATERIALS (MATERIALLAR)
    var mCount = await pool.query("SELECT COUNT(*)::int AS c FROM library_resources WHERE section_slug = 'materials'");
    if (mCount.rows[0].c === 0) {
      await pool.query(`
        INSERT INTO library_resources (
          type, section_slug, title, subtitle, description, category, sub_category,
          content_type, content_data, is_featured, order_index, status
        ) VALUES
        (
          'material', 'materials', 'LDSP (Laminatsiyalangan Yog''och-Qipirli Plita)',
          'Ламинированная древесно-стружечная плита (ЛДСП)',
          'Mebel korpuslari, javonlar va ichki pardozlashda eng keng tarqalgan, tejamkor va qulay material.',
          'Mebel', 'Plita materiallari',
          'material_spec', $1, true, 1, 'published'
        ),
        (
          'material', 'materials', 'MDF (O''rta Zichlikdagi Tolali Plita)',
          'Древесноволокнистая плита средней плотности (MDF)',
          'Frezalash (naqsh o''yish) va bo''yash uchun mukammal tekis sirtga ega bo''lgan sifatli material.',
          'Mebel', 'Plita materiallari',
          'material_spec', $2, true, 2, 'published'
        ),
        (
          'material', 'materials', 'Keramogranit (Katta Formatli Plitka)',
          'Керамогранит крупноформатный',
          'Yuqori mustahkamlik, namlikka chidamlilik va estetik jozibaga ega pol va fasad qoplamasi.',
          'Pol', 'Plitka va Tosh',
          'material_spec', $3, true, 3, 'published'
        ),
        (
          'material', 'materials', 'Gipsokarton (GKL / GKLV / GKLO)',
          'Гипсокартонный лист',
          'Ichki devorlar, peregorodkalar va to''xtatilgan shiftlar qurish uchun asosiy quruq qurilish materiali.',
          'Devor', 'Quruq qurilish',
          'material_spec', $4, false, 4, 'published'
        )
      `, [
        JSON.stringify({
          russian_name: "Ламинированная древесно-стружечная плита (ЛДСП)",
          english_name: "Melamine Faced Chipboard (MFC)",
          usage: ["Mebel korpuslari va javonlar", "Oshxona karkaslari", "Ofis mebellari", "Shkaf-kupe devorlari"],
          dimensions: "2750 x 1830 mm, 2800 x 2070 mm",
          thickness: "16 mm, 18 mm, 25 mm",
          density: "650 - 750 kg/m³",
          advantages: ["Hamyonbop narx", "Ranglar va teksturalar xilma-xilligi", "Ishlov berish qulayligi", "O'lchamlar barqarorligi"],
          disadvantages: ["Suvga uzoq turmaslik (chetlari bo'rtishi mumkin)", "Murakkab naqshli frezalash qilib bo'lmasligi"],
          related_materials: ["MDF", "HPL Plastik", "Fanera"],
          catalog_link: "https://kastamonu.uz"
        }),
        JSON.stringify({
          russian_name: "Древесноволокнистая плита средней плотности (МДФ)",
          english_name: "Medium Density Fiberboard (MDF)",
          usage: ["Oshxona fasadlari", "Emal va shpon bilan qoplash", "Eshik polotnolari", "Devor panellari (Reika)"],
          dimensions: "2800 x 2070 mm",
          thickness: "6, 8, 10, 16, 18, 22 mm",
          density: "720 - 850 kg/m³",
          advantages: ["Bir jinsli zich tuzilma", "Frezalash va bo'yash uchun ideal", "Yuqori mexanik mustahkamlik"],
          disadvantages: ["LDSP ga nisbatan og'irroq va qimmatroq"],
          related_materials: ["LDSP", "Shpon", "Emal"],
          catalog_link: "https://egger.com"
        }),
        JSON.stringify({
          russian_name: "Керамогранит 600x1200 / 1200x2400",
          english_name: "Porcelain Stoneware Slab",
          usage: ["Zallar va sanuzellar poli", "Devor panellari", "Stoleshnitsalar", "Ventfasad"],
          dimensions: "600x600, 600x1200, 1200x2400 mm",
          thickness: "9 mm, 11 mm, 6 mm (Slim)",
          density: "2400 kg/m³",
          advantages: ["Suv singishi 0.05% dan kam (ayozga va namga chidamli)", "Tirnalishga o'ta chidamli", "Issiq pollar uchun ideal"],
          disadvantages: ["Kesish va o'rnatish uchun maxsus usta talab qiladi", "Og'ir vazn"],
          related_materials: ["Marmar", "Granit", "Kafel"],
          catalog_link: ""
        }),
        JSON.stringify({
          russian_name: "Гипсокартонный лист (ГКЛ / ГКЛВ)",
          english_name: "Gypsum Plasterboard",
          usage: ["Xonalararo peregorodkalar", "Ko'p bosqichli shiftlar", "Quvurlarni yashirish qutilari"],
          dimensions: "2500 x 1200 mm, 3000 x 1200 mm",
          thickness: "9.5 mm (shift uchun), 12.5 mm (devor uchun)",
          density: "800 kg/m³",
          advantages: ["Tez va oson montaj", "Ekologik toza va yonmaydi", "Mukammal tekis yuza"],
          disadvantages: ["Zarbaga nisbatan nozik", "Og'ir yuklarni to'g'ridan-to'g'ri osmab bo'lmaydi (zakladnoy kerak)"],
          related_materials: ["Gips", "Profil Knauf", "Shpatlyovka"],
          catalog_link: ""
        })
      ]);
    }

    // 9. SEED ACADEMY SETTINGS FOR SUPPORT / DONATION
    var donSettings = [
      ["support_title", "Akademiyani qo'llab-quvvatlash"],
      ["support_subtitle", "YOSHUZBEKK platformasini rivojlantirishga o'z hissangizni qo'shing"],
      ["support_description", "Akademiyamiz darslari, ochiq manbalar, BIM standartlari va erkin testlar rivoji uchun ixtiyoriy moliyaviy qo'llab-quvvatlash."],
      ["donate_card_number", "8600 5304 1234 5678"],
      ["donate_card_holder", "Abdulloh S. (YOSHUZBEKK)"],
      ["donate_payment_type", "UZCARD / HUMO"],
      ["support_telegram_contact", "@yoshuzbekk_admin"]
    ];
    for (var ds of donSettings) {
      await pool.query(`
        INSERT INTO academy_settings (key, value) VALUES ($1, $2)
        ON CONFLICT (key) DO NOTHING
      `, [ds[0], ds[1]]);
    }

    // 10. SYNC MODULE TESTS (INTPRO & barcha kurslar modul testlarini library_resources ga ulash)
    try {
      var moduleTestsAgg = await pool.query(`
        SELECT m.id AS module_id, m.title AS module_title, m.course_id, c.title AS course_title,
               json_agg(json_build_object(
                 'id', mt.id,
                 'question', mt.question,
                 'options', CASE WHEN jsonb_typeof(mt.options::jsonb) = 'array' THEN mt.options::jsonb ELSE jsonb_build_array() END,
                 'correct_index', mt.correct_index,
                 'correct', mt.correct_index
               ) ORDER BY mt.order_index ASC, mt.id ASC) AS questions
        FROM modules m
        JOIN module_tests mt ON mt.module_id = m.id
        LEFT JOIN courses c ON c.id = m.course_id
        GROUP BY m.id, m.title, m.course_id, c.title
      `);

      for (var mRow of moduleTestsAgg.rows) {
        var testTitle = mRow.module_title + ' (Sinov Testi)';
        var existingTest = await pool.query(
          "SELECT id FROM library_resources WHERE section_slug = 'tests' AND (course_id = $1 OR title = $2) AND title = $2 LIMIT 1",
          [mRow.course_id, testTitle]
        );
        if (existingTest.rows.length === 0) {
          await pool.query(`
            INSERT INTO library_resources (
              section_slug, type, title, subtitle, description, category,
              content_type, content_data, course_id, status, is_featured, order_index
            ) VALUES (
              'tests', 'test', $1, $2, $3, 'Kurs Testi',
              'quiz_json', $4, $5, 'published', false, 10
            )
          `, [
            testTitle,
            (mRow.course_title || 'Kurs') + ' amaliy sinov testi',
            mRow.module_title + ' bo‘yicha o‘zlashtirgan bilimlaringizni sinash uchun mo‘ljallangan amaliy test savollari.',
            JSON.stringify(mRow.questions),
            mRow.course_id
          ]);
        }
      }
    } catch (testSyncErr) {
      console.warn('MODULE TESTS AUTO-SYNC WARNING:', testSyncErr.message);
    }

    // 8. DEDICATED LIBRARY BOOKS TABLE & AUTO-MIGRATION
    try {
      await ensureLibraryBooksTable();

      // Mavjud kitoblarni library_resources dan library_books ga xavfsiz ko'chirish
      await pool.query(`
        INSERT INTO library_books (
          title, author, short_description, what_you_learn, categories,
          pdf_url, cover_url, generated_cover_url, page_count, reading_time_minutes,
          access_type, is_recommended, status, created_at, updated_at
        )
        SELECT
          title,
          COALESCE(author, ''),
          COALESCE(description, subtitle, ''),
          CASE
            WHEN content_data IS NOT NULL AND content_data->'what_you_learn' IS NOT NULL THEN
              CASE
                WHEN jsonb_typeof(content_data->'what_you_learn') = 'array' THEN
                  array_to_string(ARRAY(SELECT jsonb_array_elements_text(content_data->'what_you_learn')), E'\n• ')
                ELSE content_data->>'what_you_learn'
              END
            ELSE ''
          END,
          CASE
            WHEN tags IS NOT NULL AND array_length(tags, 1) > 0 THEN tags
            WHEN category IS NOT NULL AND category != '' AND category != 'Boshqa' THEN ARRAY[category]
            ELSE '{}'
          END,
          COALESCE(content_url, ''),
          preview_image_url,
          preview_image_url,
          COALESCE(page_count, 0),
          CASE WHEN page_count IS NOT NULL AND page_count > 0 THEN page_count * 2 ELSE 30 END,
          'free',
          COALESCE(is_featured, false),
          COALESCE(status, 'published'),
          created_at,
          updated_at
        FROM library_resources
        WHERE (section_slug = 'books' OR type = 'book')
          AND NOT EXISTS (SELECT 1 FROM library_books WHERE library_books.title = library_resources.title)
      `);
      console.log('✅ LIBRARY BOOKS: library_books jadvali va mavjud kitoblar migratsiyasi muvaffaqiyatli tekshirildi');

      // O'zbek tilidagi arxitektura / interyer / chizmachilik / qurilish kitoblari (idempotent)
      await require('./uzBooksSeed').seedUzArchBooks(pool);
    } catch (bkErr) {
      console.warn('ensure library_books table warning:', bkErr.message);
    }

    console.log("✅ KUTUBXONA 2.0 & SUPPORT: Barcha jadvallar, 4 bo'lim, 3 kitob va kategoriyalar muvaffaqiyatli tekshirildi/sozlandi");
  } catch (err) {
    console.error('ensureLibraryV2Tables xatosi:', err.message);
  }
}

// ======================================================
// SQL MIGRATSIYALAR (migrations/*.sql) — avtomatik, bir martalik
// Har bir fayl app_migrations jadvalida 'sql:<fayl nomi>' kaliti bilan belgilanadi.
// Fayllar o'z BEGIN/COMMIT'iga ega; xato bo'lsa ROLLBACK qilinadi va belgilanmaydi
// (keyingi ishga tushishda qayta urinadi). Mavjud jadvallarga tegmaydi.
// ======================================================
async function runSqlMigrations() {
  var dir = path.join(__dirname, 'migrations');
  var files = [];
  try {
    files = fs.readdirSync(dir).filter(function (f) { return /^\d+_.+\.sql$/.test(f); }).sort();
  } catch (e) { return; }
  if (!files.length) return;
  // users jadvali (FK uchun) tayyor bo'lishini kutamiz — yangi bazada init parallel ishlaydi
  for (var w = 0; w < 30; w++) {
    var ready = await pool.query("SELECT to_regclass('public.users') AS t").catch(function () { return { rows: [{}] }; });
    if (ready.rows[0] && ready.rows[0].t) break;
    await new Promise(function (r) { setTimeout(r, 1000); });
  }
  await pool.query("CREATE TABLE IF NOT EXISTS app_migrations (key TEXT PRIMARY KEY, done_at TIMESTAMPTZ DEFAULT NOW())");
  for (var i = 0; i < files.length; i++) {
    var key = 'sql:' + files[i];
    var done = await pool.query('SELECT 1 FROM app_migrations WHERE key = $1', [key]);
    if (done.rows.length) continue;
    var client = await pool.connect();
    try {
      await client.query(fs.readFileSync(path.join(dir, files[i]), 'utf8'));
      await client.query('INSERT INTO app_migrations (key) VALUES ($1) ON CONFLICT DO NOTHING', [key]);
      console.log('  [OK] SQL migratsiya qo\'llandi: ' + files[i]);
    } catch (migErr) {
      try { await client.query('ROLLBACK'); } catch (rbErr) {}
      console.error('  [ERROR] SQL migratsiya ' + files[i] + ': ' + migErr.message);
      client.release();
      return; // keyingi fayllar oldingisiga bog'liq — to'xtaymiz
    }
    client.release();
  }
}

initExtendedTables();
runSqlMigrations().catch(function (e) { console.error('SQL MIGRATIONS ERROR:', e.message); });
ensureUserActivityTable();
ensureLibraryV2Tables();
initLearningTables(pool);
var materialsTablesReady = initMaterialsTables(pool);
initNormativesTables(pool);
initProcessDatabase(pool);

// ======================================================
// USER RESTRICTIONS (BAN & RESTRICTION SYSTEM)
// ======================================================

async function ensureUserRestrictionsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_restrictions (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        restriction_type VARCHAR(50) NOT NULL,
        reason VARCHAR(255) NOT NULL,
        admin_note TEXT,
        starts_at TIMESTAMPTZ DEFAULT NOW(),
        expires_at TIMESTAMPTZ,
        is_permanent BOOLEAN DEFAULT false,
        is_active BOOLEAN DEFAULT true,
        created_by BIGINT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        revoked_at TIMESTAMPTZ,
        revoked_by BIGINT
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_user_restrictions_user_active ON user_restrictions(user_id, is_active)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_user_restrictions_expires ON user_restrictions(expires_at)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_user_restrictions_user ON user_restrictions(user_id)');
    console.log('✅ USER RESTRICTIONS: user_restrictions jadvali va indekslari sozlandi');
  } catch (err) {
    console.error('ensureUserRestrictionsTable xatosi:', err.message);
  }
}

ensureUserRestrictionsTable();

// ======================================================
// BUNNY STREAM
// ======================================================

function generateBunnyToken(videoId, expiresAt) {
  var securityKey = process.env.BUNNY_TOKEN_AUTH_KEY;
  if (!securityKey) {
    return null;
  }
  var hashableString = securityKey + videoId + expiresAt;
  return crypto.createHash('sha256').update(hashableString).digest('hex');
}

function generateBunnyPlayerUrl(libraryId, videoId) {
  var securityKey = process.env.BUNNY_TOKEN_AUTH_KEY;
  if (securityKey) {
    var expiresAt = Math.floor(Date.now() / 1000) + 2 * 60 * 60;
    var token = generateBunnyToken(videoId, expiresAt);
    if (token) {
      return 'https://iframe.mediadelivery.net/embed/' + libraryId + '/' + videoId + '?token=' + token + '&expires=' + expiresAt;
    }
  }
  return 'https://iframe.mediadelivery.net/embed/' + libraryId + '/' + videoId;
}

// ======================================================
// YOUTUBE
// ======================================================

function getYouTubeVideoId(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    var clean = url.trim();
    // If it's an iframe tag, extract the src attribute
    var srcMatch = clean.match(/src=["']([^"']+)["']/i);
    if (srcMatch && srcMatch[1]) clean = srcMatch[1];

    // If it's just an 11-char ID
    if (/^[a-zA-Z0-9_-]{11}$/.test(clean)) return clean;

    // 1. Check youtu.be/VIDEO_ID
    var youtuMatch = clean.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/i);
    if (youtuMatch && youtuMatch[1]) return youtuMatch[1];

    // 2. Check /live/VIDEO_ID (YouTube Stream / Jonli Efir)
    var liveMatch = clean.match(/(?:youtube\.com|youtube-nocookie\.com)\/live\/([a-zA-Z0-9_-]{11})/i);
    if (liveMatch && liveMatch[1]) return liveMatch[1];

    // 3. Check /embed/VIDEO_ID
    var embedMatch = clean.match(/(?:youtube\.com|youtube-nocookie\.com)\/embed\/([a-zA-Z0-9_-]{11})/i);
    if (embedMatch && embedMatch[1]) return embedMatch[1];

    // 4. Check /shorts/VIDEO_ID
    var shortsMatch = clean.match(/(?:youtube\.com|youtube-nocookie\.com)\/shorts\/([a-zA-Z0-9_-]{11})/i);
    if (shortsMatch && shortsMatch[1]) return shortsMatch[1];

    // 5. Check watch?v=VIDEO_ID
    var vMatch = clean.match(/[?&]v=([a-zA-Z0-9_-]{11})/i);
    if (vMatch && vMatch[1]) return vMatch[1];

    // 6. Generic regex fallback for any youtube URL
    var genMatch = clean.match(/(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?|live|shorts)\/|.*[?&]v=)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i);
    if (genMatch && genMatch[1]) return genMatch[1];

    return null;
  } catch (error) {
    console.error('YOUTUBE URL ERROR:', error.message);
    return null;
  }
}

function generateYouTubePlayerUrl(youtubeUrl) {
  var videoId = getYouTubeVideoId(youtubeUrl);
  if (!videoId) return null;
  return 'https://www.youtube.com/embed/' + videoId + '?rel=0&modestbranding=1&enablejsapi=1&playsinline=1&controls=1&iv_load_policy=3&showinfo=0';
}

// Google Drive va boshqa rasm linklarini to'g'ridan-to'g'ri rasm CDN formatiga o'tkazish
function formatDirectImageUrl(url) {
  if (!url || typeof url !== 'string') return '';
  var cleanUrl = url.trim();
  if (!cleanUrl) return '';

  var driveMatch = cleanUrl.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (driveMatch && driveMatch[1]) {
    return 'https://lh3.googleusercontent.com/d/' + driveMatch[1];
  }

  var driveIdMatch = cleanUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (cleanUrl.indexOf('drive.google.com') !== -1 && driveIdMatch && driveIdMatch[1]) {
    return 'https://lh3.googleusercontent.com/d/' + driveIdMatch[1];
  }

  if (cleanUrl.indexOf('dropbox.com') !== -1) {
    return cleanUrl.replace(/[?&]dl=0/, '').concat(cleanUrl.indexOf('?') !== -1 ? '&raw=1' : '?raw=1');
  }

  return cleanUrl;
}

// ======================================================
// ACCESS (STRICT INTPRO & PAID COURSE ACCESS CONTROL)
// ======================================================

function getUserAccessState(user) {
  if (!user) {
    return {
      state: 'NO_ACCESS',
      is_active: false,
      started_at: null,
      expires_at: null,
      revoked_at: null,
      days_left: 0
    };
  }

  var isMainAdmin = String(user.telegram_id) === String(ADMIN_TELEGRAM_ID);
  if (isMainAdmin) {
    return {
      state: 'ADMIN',
      is_active: true,
      started_at: user.access_started_at || user.created_at || null,
      expires_at: null,
      revoked_at: null,
      days_left: 9999
    };
  }

  // Revoked (Bekor qilingan)
  if (user.access_revoked_at) {
    return {
      state: 'REVOKED',
      is_active: false,
      started_at: user.access_started_at || null,
      expires_at: user.access_expires_at || user.access_until || null,
      revoked_at: user.access_revoked_at,
      days_left: 0
    };
  }

  var expiresAt = user.access_expires_at || user.access_until || null;
  if (!expiresAt) {
    return {
      state: 'NO_ACCESS',
      is_active: false,
      started_at: null,
      expires_at: null,
      revoked_at: null,
      days_left: 0
    };
  }

  var expDate = new Date(expiresAt);
  var now = new Date();

  if (expDate <= now) {
    return {
      state: 'EXPIRED',
      is_active: false,
      started_at: user.access_started_at || null,
      expires_at: expDate.toISOString(),
      revoked_at: null,
      days_left: 0
    };
  }

  var diffMs = expDate.getTime() - now.getTime();
  var daysLeft = Math.ceil(diffMs / (24 * 60 * 60 * 1000));

  return {
    state: 'ACTIVE',
    is_active: true,
    started_at: user.access_started_at || user.created_at || null,
    expires_at: expDate.toISOString(),
    revoked_at: null,
    days_left: daysLeft
  };
}


// (Eski "includes('0 so')" va "7" regex "1 500 000 so'm" kabi pullik narxlarni ham bepul deb hisoblardi.)
// YANGI QOIDA: kurs faqat admin "Bepul kurs" deb belgilagan bo'lsa (courses.is_free = true) bepul.
// Belgi yo'q (NULL) bo'lsa — faqat narx aniq "0" deb yozilgan bo'lsa bepul. Bo'sh narx = PULLIK (xavfsiz default).
// Sarlavhadagi so'zlar (marafon, jonli efir, ...) endi kirish huquqiga ta'sir qilmaydi.
function isPriceExplicitlyZero(price) {
  var digits = String(price == null ? '' : price).replace(/\D/g, '');
  return digits !== '' && Number(digits) === 0;
}
function isFreeCourseRecord(c) {
  if (!c) return false;
  if (c.is_free === true || c.is_free === false) return c.is_free;
  return isPriceExplicitlyZero(c.price);
}
function parseOptionalBool(v) {
  if (v === true || v === 'true' || v === 1 || v === '1') return true;
  if (v === false || v === 'false' || v === 0 || v === '0') return false;
  return null;
}

function hasAccess(user) {
  var acc = getUserAccessState(user);
  return acc.is_active;
}

// ALOHIDA A'ZOLIKLI KURS (courses.separate_access = true): umumiy a'zolik (users.access_until — INTPRO)
// bu kursni ochmaydi. Kirish faqat admin shu kurs modullaridan biriga bergan ruxsat (module_access_grants)
// orqali; ruxsat bor bo'lsa butun kurs odatdagi ketma-ket tartibda ochiladi.
function isSeparateAccessCourse(course) {
  return Boolean(course && course.separate_access);
}
async function getSeparateCourseMemberships(userId) {
  var r = await pool.query(
    'SELECT DISTINCT m.course_id FROM module_access_grants g JOIN modules m ON m.id = g.module_id JOIN courses c ON c.id = m.course_id WHERE g.user_id = $1 AND c.separate_access = true',
    [userId]
  );
  return new Set(r.rows.map(function (x) { return Number(x.course_id); }));
}
// Foydalanuvchi shu kursning a'zosimi (adminlik va bepullik bu yerda hisobga olinmaydi)
async function userHasCourseMembership(user, course) {
  if (!user) return false;
  if (!isSeparateAccessCourse(course)) return hasAccess(user);
  var r = await pool.query(
    'SELECT 1 FROM module_access_grants g JOIN modules m ON m.id = g.module_id WHERE g.user_id = $1 AND m.course_id = $2 LIMIT 1',
    [user.id, course.id]
  );
  return r.rows.length > 0;
}

// ======================================================
// KURS NASHR HOLATI: published ('published' yoki eski 'active') | in_progress | draft
// ======================================================
function courseStatusKind(raw) {
  var v = String(raw == null ? '' : raw).trim().toLowerCase();
  if (v === 'active' || v === 'published' || v === 'publish') return 'published';
  if (v === 'in_progress' || v === 'in-progress' || v === 'inprogress' || v === 'progress') return 'in_progress';
  return 'draft';
}

// O'quvchi uchun: faqat published kurs ichiga (modul/dars/test/vazifa) kiriladi. Admin — hamma holatda.
function denyCourseByStatus(res, course, isAdmin) {
  if (!course || isAdmin) return false;
  var kind = courseStatusKind(course.status);
  if (kind === 'published') return false;
  if (kind === 'in_progress') {
    res.status(403).json({ ok: false, error: 'in_progress', course_status: 'in_progress', message: 'Ushbu kurs hozir tayyorlanmoqda.' });
  } else {
    res.status(403).json({ ok: false, error: 'draft', message: "Ushbu kurs hozircha o'quvchilarga yopiq." });
  }
  return true;
}

// "Jarayonda" kurs uchun o'quvchiga faqat kartochka ma'lumotlari beriladi (narx, modul/dars soni, tafsilotlar yuborilmaydi)
var IN_PROGRESS_PUBLIC_FIELDS = ['id', 'title', 'subtitle', 'cover_url', 'category', 'categories', 'order_index', 'show_on_home'];
function sanitizeInProgressCourse(c) {
  var out = {};
  IN_PROGRESS_PUBLIC_FIELDS.forEach(function (k) { if (c[k] !== undefined) out[k] = c[k]; });
  out.status = 'in_progress';
  out.publication_status = 'in_progress';
  out.is_in_progress = true;
  out.is_free = false;
  return out;
}

async function isAdminUserObject(user) {
  if (!user) return false;
  if (String(user.telegram_id) === String(ADMIN_TELEGRAM_ID)) return true;
  var adm = await getAdminByTelegramId(user.telegram_id);
  return Boolean(adm);
}

async function getCourseByLessonId(lessonId) {
  var r = await pool.query('SELECT c.* FROM lessons l JOIN modules m ON m.id = l.module_id LEFT JOIN courses c ON c.id = m.course_id WHERE l.id = $1 LIMIT 1', [Number(lessonId)]);
  return r.rows[0] && r.rows[0].id ? r.rows[0] : null;
}
async function getCourseByModuleId(moduleId) {
  var r = await pool.query('SELECT c.* FROM modules m LEFT JOIN courses c ON c.id = m.course_id WHERE m.id = $1 LIMIT 1', [Number(moduleId)]);
  return r.rows[0] && r.rows[0].id ? r.rows[0] : null;
}

// Hech qachon kirish huquqi berilmagan (hali to'lov qilmagan / yangi) foydalanuvchimi?
// Bunday foydalanuvchiga 1-modul bepul namuna sifatida ochiq bo'ladi.
// Lekin agar admin avval ruxsat berib, keyin bekor qilgan/tugatgan bo'lsa (access_until mavjud, lekin o'tgan),
// bu endi "yangi mehmon" hisoblanmaydi va 1-modul ham yopiladi.
function isNeverPaidUser(user) {
  return !user || !user.access_until;
}

// Bitta hisob — bitta faol qurilma nazorati.
// Agar hisobga boshqa qurilmadan (10 daqiqa ichida faol bo'lgan) kirilgan bo'lsa, video berilmaydi.
var DEVICE_LOCK_MINUTES = 10;

async function checkDeviceLock(user, deviceId) {
  if (!deviceId) return null; // eski frontend versiyasi bilan orqaga moslik uchun bloklanmaydi

  var lastSeen = user.device_last_seen ? new Date(user.device_last_seen) : null;
  var isStale = !lastSeen || (Date.now() - lastSeen.getTime()) > DEVICE_LOCK_MINUTES * 60 * 1000;

  if (user.active_device_id && user.active_device_id !== deviceId && !isStale) {
    var waitMinutes = Math.max(1, Math.ceil((lastSeen.getTime() + DEVICE_LOCK_MINUTES * 60 * 1000 - Date.now()) / 60000));
    return {
      error: 'device_locked',
      retry_after_minutes: waitMinutes,
      message: 'Ushbu hisob hozir boshqa qurilmada faol. Bir hisobdan faqat bitta qurilmada video ko\'rish mumkin. Oldingi qurilmada ilovani yoping va ' + waitMinutes + ' daqiqadan so\'ng qayta urinib ko\'ring yoki administrator bilan bog\'laning: @texnikuzb'
    };
  }

  await pool.query(
    'UPDATE users SET active_device_id = $1, device_last_seen = NOW() WHERE id = $2',
    [deviceId, user.id]
  );
  return null;
}

// ======================================================
// GET / CREATE TELEGRAM USER
// ======================================================

async function getOrCreateUser(initData) {
  if (!initData) {
    console.error('GET USER ERROR: initData mavjud emas');
    return null;
  }
  var tgUser = verifyInitData(initData, process.env.BOT_TOKEN);
  if (!tgUser) {
    console.error('GET USER ERROR: Telegram initData notogri');
    return null;
  }
  var result = await pool.query(
    'INSERT INTO users (telegram_id, first_name, last_name, username) VALUES ($1, $2, $3, $4) ON CONFLICT (telegram_id) DO UPDATE SET first_name = CASE WHEN users.first_name IS NULL OR TRIM(users.first_name) = \'\' THEN EXCLUDED.first_name ELSE users.first_name END, last_name = CASE WHEN users.last_name IS NULL OR TRIM(users.last_name) = \'\' THEN EXCLUDED.last_name ELSE users.last_name END, username = EXCLUDED.username RETURNING *',
    [tgUser.id, tgUser.first_name || '', tgUser.last_name || null, tgUser.username || null]
  );
  return result.rows[0];
}

// ======================================================
// ADMIN FUNCTIONS
// ======================================================

async function getAdminByTelegramId(telegramId) {
  var result = await pool.query(
    'SELECT id, telegram_id, first_name, role, created_at FROM admins WHERE telegram_id = $1 LIMIT 1',
    [telegramId]
  );
  return result.rows[0] || null;
}

// ======================================================
// USER RESTRICTION CHECK (BAN & RESTRICTION SYSTEM)
// ======================================================

async function checkUserRestriction(userIdOrTelegramId) {
  if (!userIdOrTelegramId) return { isRestricted: false };

  try {
    // 1. Asosiy Super Admin va boshqa adminlar hech qachon bloklanmaydi
    var mainAdminCheck = await pool.query(
      'SELECT id FROM users WHERE (id = $1 OR telegram_id = $1) AND telegram_id = $2 LIMIT 1',
      [userIdOrTelegramId, ADMIN_TELEGRAM_ID]
    );
    if (mainAdminCheck.rows.length > 0) return { isRestricted: false };

    var adminCheck = await pool.query(
      'SELECT a.id FROM admins a JOIN users u ON u.telegram_id = a.telegram_id WHERE u.id = $1 OR u.telegram_id = $1 LIMIT 1',
      [userIdOrTelegramId]
    );
    if (adminCheck.rows.length > 0) return { isRestricted: false };

    // 2. Faol cheklovni qidiramiz
    var banRes = await pool.query(`
      SELECT r.*, u.first_name, u.last_name, u.telegram_id
      FROM user_restrictions r
      JOIN users u ON u.id = r.user_id
      WHERE (r.user_id = $1 OR u.telegram_id = $1) AND r.is_active = true
      ORDER BY r.id DESC LIMIT 1
    `, [userIdOrTelegramId]);

    if (banRes.rows.length === 0) return { isRestricted: false };

    var r = banRes.rows[0];

    // 3. Avtomatik muddat tugashi tekshiruvi:
    if (!r.is_permanent && r.expires_at) {
      if (new Date(r.expires_at) <= new Date()) {
        await pool.query('UPDATE user_restrictions SET is_active = false WHERE id = $1', [r.id]);
        return { isRestricted: false };
      }
    }

    return {
      isRestricted: true,
      restriction: {
        id: r.id,
        type: r.restriction_type,
        reason: r.reason,
        admin_note: r.admin_note,
        starts_at: r.starts_at,
        expires_at: r.expires_at,
        is_permanent: Boolean(r.is_permanent)
      }
    };
  } catch (e) {
    console.error('checkUserRestriction error:', e.message);
    return { isRestricted: false };
  }
}

async function enforceNotRestricted(user, res) {
  if (!user) return false;
  try {
    var restrictionCheck = await checkUserRestriction(user.id);
    if (restrictionCheck && restrictionCheck.isRestricted) {
      res.status(403).json({
        error: 'Platformadan foydalanish cheklangan',
        restricted: true,
        restriction: restrictionCheck.restriction
      });
      return true;
    }
  } catch (err) {
    console.error('enforceNotRestricted error:', err.message);
  }
  return false;
}

// ======================================================
// ADMIN AUTH MIDDLEWARE
// ======================================================

async function requireAdmin(req, res, next) {
  try {
    var initData = (req.body && req.body.initData) || (req.query && req.query.initData) || req.headers['x-telegram-init-data'];
    if (!initData) {
      return res.status(401).json({ error: 'Telegram initData yuborilmagan' });
    }
    var user = await getOrCreateUser(initData);
    if (!user) {
      return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    }
    var telegramId = String(user.telegram_id);
    if (telegramId === String(ADMIN_TELEGRAM_ID)) {
      req.user = user;
      req.admin = {
        id: null,
        telegram_id: telegramId,
        first_name: user.first_name || 'Super Admin',
        role: 'super_admin',
        created_at: null
      };
      console.log('MAIN SUPER ADMIN ACCESS: ' + telegramId);
      return next();
    }
    var admin = await getAdminByTelegramId(user.telegram_id);
    if (!admin) {
      console.warn('ADMIN ACCESS DENIED: ' + telegramId);
      return res.status(403).json({ error: 'Sizda admin huquqi mavjud emas' });
    }
    req.user = user;
    req.admin = admin;
    console.log('ADMIN ACCESS: ' + telegramId + ' | ROLE: ' + admin.role);
    next();
  } catch (error) {
    console.error('ADMIN AUTH ERROR:', error);
    return res.status(500).json({ error: 'Admin tekshirishda server xatosi' });
  }
}

// ======================================================
// SUPER ADMIN AUTH
// ======================================================

async function requireSuperAdmin(req, res, next) {
  try {
    if (!req.admin) {
      return res.status(403).json({ error: 'Admin huquqi kerak' });
    }
    var currentTelegramId = String(req.admin.telegram_id);
    var mainAdminId = String(ADMIN_TELEGRAM_ID);
    var isMainAdmin = currentTelegramId === mainAdminId;
    var isSuperAdmin = String(req.admin.role) === 'super_admin';
    if (!isMainAdmin && !isSuperAdmin) {
      console.warn('SUPER ADMIN ACCESS DENIED: ' + currentTelegramId);
      return res.status(403).json({ error: 'Faqat super admin bu amalni bajarishi mumkin' });
    }
    console.log('SUPER ADMIN ACCESS: ' + currentTelegramId);
    next();
  } catch (error) {
    console.error('SUPER ADMIN AUTH ERROR:', error);
    return res.status(500).json({ error: 'Super admin tekshirishda xato' });
  }
}

// ======================================================
// REGISTER
// ======================================================

app.post('/api/register', async function (req, res) {
  try {
    var initData = req.body && req.body.initData;
    var firstName = String(req.body && req.body.first_name || '').trim();
    var lastName = String(req.body && req.body.last_name || '').trim();
    var phone = String(req.body && req.body.phone || '').trim();
    if (!initData) return res.status(401).json({ error: 'Telegram initData yuborilmagan' });
    if (!firstName) return res.status(400).json({ error: 'Ismni kiriting' });
    if (!lastName) return res.status(400).json({ error: 'Familiyani kiriting' });
    if (!phone) return res.status(400).json({ error: 'Telefon raqamini kiriting' });

    var tgUser = verifyInitData(initData, process.env.BOT_TOKEN);
    if (!tgUser) return res.status(401).json({ error: 'Telegram malumotlari notogri' });

    var normalizedPhone = phone.replace(/[^\d+]/g, '').trim();
    if (normalizedPhone.length < 9) {
      return res.status(400).json({ error: 'Telefon raqamini togri kiriting' });
    }

    var result = await pool.query(
      'INSERT INTO users (telegram_id, first_name, last_name, phone, username) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (telegram_id) DO UPDATE SET first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name, phone = EXCLUDED.phone, username = EXCLUDED.username RETURNING *',
      [tgUser.id, firstName, lastName, normalizedPhone, tgUser.username || null]
    );

    var user = result.rows[0];
    console.log('USER REGISTERED: ' + user.telegram_id + ' ' + user.first_name + ' ' + user.last_name);

    return res.json({
      ok: true, registered: true,
      message: 'Royxatdan otish muvaffaqiyatli yakunlandi',
      user: {
        id: user.id, telegram_id: user.telegram_id.toString(),
        first_name: user.first_name || '', last_name: user.last_name || '',
        phone: user.phone || '', username: user.username || null,
        has_access: hasAccess(user), access_until: user.access_until || null
      }
    });
  } catch (error) {
    console.error('REGISTRATION ERROR:', error);
    return res.status(500).json({ error: 'Royxatdan otishda server xatosi' });
  }
});

// ======================================================
// AUTH
// ======================================================

app.post('/api/auth', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });

    var admin = await getAdminByTelegramId(user.telegram_id);
    var isMainAdmin = String(user.telegram_id) === String(ADMIN_TELEGRAM_ID);

    return res.json({
      telegram_id: user.telegram_id.toString(),
      first_name: user.first_name || '',
      last_name: user.last_name || '',
      phone: user.phone || '',
      username: user.username || '',
      registered: Boolean(user.first_name && user.last_name && user.phone),
      has_access: hasAccess(user),
      access_state: getUserAccessState(user).state,
      access_started_at: getUserAccessState(user).started_at,
      access_expires_at: getUserAccessState(user).expires_at,
      days_left: getUserAccessState(user).days_left,
      access_until: user.access_until || user.access_expires_at || null,
      is_admin: Boolean(admin || isMainAdmin),
      admin_role: isMainAdmin ? 'super_admin' : (admin ? admin.role : null),
      terms_accepted: Boolean(user.terms_accepted),
      terms_accepted_at: user.terms_accepted_at || null,
      language: normLang(user.preferred_language)
    });
  } catch (error) {
    console.error('AUTH ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi' });
  }
});

// ======================================================
// TERMS OF USE ACCEPTANCE (FOYDALANISH QOIDALARINI QABUL QILISH)
// ======================================================

app.post('/api/user/accept-terms', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body && req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });

    var now = new Date();
    await pool.query(
      'UPDATE users SET terms_accepted = true, terms_accepted_at = $1 WHERE id = $2',
      [now, user.id]
    );

    return res.json({
      success: true,
      terms_accepted: true,
      terms_accepted_at: now
    });
  } catch (error) {
    console.error('ACCEPT TERMS ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi: ' + error.message });
  }
});

// ======================================================
// PROFILE UPDATE
// ======================================================

app.post('/api/user/language', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    var lang = normLang(req.body.language);
    await pool.query('UPDATE users SET preferred_language = $1 WHERE id = $2', [lang, user.id]);
    return res.json({ ok: true, language: lang });
  } catch (e) {
    console.error('LANGUAGE SAVE ERROR:', e.message);
    return res.status(500).json({ error: 'Tilni saqlashda xatolik' });
  }
});

// Admin: kontent tarjimalarini o'qish/yozish (5 til). Original (uz) maydonlarga tegilmaydi.
// Kontent tarjimalari uchun i18n JSONB ustunlari (idempotent; jadvallar keyinroq yaratilishi mumkin, shuning uchun qayta uriniladi)
var I18N_CONTENT_TABLES = ['courses', 'modules', 'lessons', 'library_books', 'library_resources', 'library_sections', 'materials', 'material_categories', 'faqs', 'normative_documents', 'practical_cases'];
async function ensureI18nColumns() {
  for (var i = 0; i < I18N_CONTENT_TABLES.length; i++) {
    try { await pool.query("ALTER TABLE IF EXISTS " + I18N_CONTENT_TABLES[i] + " ADD COLUMN IF NOT EXISTS i18n JSONB DEFAULT '{}'::jsonb"); }
    catch (e) { console.warn('i18n column ' + I18N_CONTENT_TABLES[i] + ':', e.message); }
  }
}
[15000, 60000, 240000].forEach(function (ms) { setTimeout(function () { ensureI18nColumns().catch(function () {}); }, ms); });

var I18N_ENTITIES = {
  lessons: { table: 'lessons', fields: ['title', 'task_text', 'warning_text'] },
  modules: { table: 'modules', fields: ['title', 'description'] },
  courses: { table: 'courses', fields: ['title', 'subtitle'] },
  books: { table: 'library_books', fields: ['title', 'author', 'short_description', 'what_you_learn'] },
  resources: { table: 'library_resources', fields: ['title', 'subtitle', 'description', 'category'] },
  sections: { table: 'library_sections', fields: ['name', 'subtitle', 'description'] },
  materials: { table: 'materials', fields: ['name_uz', 'short_description_uz', 'description_uz'] },
  faqs: { table: 'faqs', fields: ['question', 'answer'] },
  normatives: { table: 'normative_documents', fields: ['title', 'description', 'requirements', 'target_audience', 'application_scope'] },
  cases: { table: 'practical_cases', fields: ['title', 'subtitle', 'description'] }
};

app.post('/api/admin/i18n/get', requireAdmin, async function (req, res) {
  try {
    var ent = I18N_ENTITIES[req.body.entity];
    if (!ent) return res.status(400).json({ error: "Noma'lum obyekt turi" });
    var r = await pool.query('SELECT i18n FROM ' + ent.table + ' WHERE id = $1', [parseInt(req.body.id, 10)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Topilmadi' });
    return res.json({ ok: true, fields: ent.fields, langs: I18N_LANGS, i18n: r.rows[0].i18n || {} });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/i18n/set', requireAdmin, async function (req, res) {
  try {
    var ent = I18N_ENTITIES[req.body.entity];
    if (!ent) return res.status(400).json({ error: "Noma'lum obyekt turi" });
    var lang = String(req.body.lang || '').toLowerCase();
    if (lang === 'uz' || I18N_LANGS.indexOf(lang) === -1) return res.status(400).json({ error: "Til noto'g'ri (uz asl matn — asosiy maydonda saqlanadi)" });
    var id = parseInt(req.body.id, 10);
    var incoming = req.body.fields || {};
    var clean = {};
    ent.fields.forEach(function (f) { if (typeof incoming[f] === 'string') clean[f] = incoming[f].slice(0, 20000); });
    var cur = await pool.query('SELECT i18n FROM ' + ent.table + ' WHERE id = $1', [id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Topilmadi' });
    var all = cur.rows[0].i18n || {};
    all[lang] = Object.assign({}, all[lang] || {}, clean);
    await pool.query('UPDATE ' + ent.table + ' SET i18n = $1::jsonb WHERE id = $2', [JSON.stringify(all), id]);
    return res.json({ ok: true, i18n: all });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.post('/api/profile/update', async function (req, res) {
  try {
    var initData = req.body && req.body.initData;
    if (!initData) return res.status(401).json({ error: 'Telegram initData yuborilmagan' });

    var tgUser = verifyInitData(initData, process.env.BOT_TOKEN);
    if (!tgUser) return res.status(401).json({ error: 'Telegram malumotlari notogri' });

    var firstName = String(req.body.first_name || '').trim();
    var lastName = String(req.body.last_name || '').trim();
    var phone = String(req.body.phone || '').trim();

    if (!firstName) return res.status(400).json({ error: 'Ismni kiriting' });
    if (!lastName) return res.status(400).json({ error: 'Familiyani kiriting' });
    if (!phone) return res.status(400).json({ error: 'Telefon raqamini kiriting' });

    var normalizedPhone = phone.replace(/[^\d+]/g, '').trim();
    if (normalizedPhone.length < 9) {
      return res.status(400).json({ error: 'Telefon raqamini togri kiriting' });
    }

    var result = await pool.query(
      'UPDATE users SET first_name = $1, last_name = $2, phone = $3 WHERE telegram_id = $4 RETURNING *',
      [firstName, lastName, normalizedPhone, tgUser.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
    }

    var user = result.rows[0];

    // Admin jadvalidagi ismni ham yangilaymiz
    await pool.query(
      'UPDATE admins SET first_name = $1 WHERE telegram_id = $2',
      [firstName, tgUser.id]
    );

    console.log('PROFILE UPDATED: ' + user.telegram_id);

    return res.json({
      ok: true,
      user: {
        id: user.id, telegram_id: user.telegram_id.toString(),
        first_name: user.first_name || '', last_name: user.last_name || '',
        phone: user.phone || '', username: user.username || null,
        has_access: hasAccess(user), access_until: user.access_until || null
      }
    });
  } catch (error) {
    console.error('PROFILE UPDATE ERROR:', error);
    return res.status(500).json({ error: 'Profilni yangilashda xato' });
  }
});

// ======================================================
// CONTENT
// ======================================================

app.post('/api/content', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });

    var restrictionCheck = await checkUserRestriction(user.id);
    if (restrictionCheck.isRestricted) {
      return res.status(403).json({
        error: 'Platformadan foydalanish cheklangan',
        restricted: true,
        restriction: restrictionCheck.restriction
      });
    }

    var userHasAccess = hasAccess(user);
    var admin = await getAdminByTelegramId(user.telegram_id);
    var isMainAdmin = String(user.telegram_id) === String(ADMIN_TELEGRAM_ID);
    var isAdminUser = Boolean(admin || isMainAdmin);

    // Kurslar ro'yxati: Qoralama (status != 'active') bo'lgan kurslar o'quvchilarga ko'rinmasin!
    var courses = [];
    try {
      var coursesQuery = isAdminUser
        ? 'SELECT * FROM courses ORDER BY order_index ASC, id ASC'
        : "SELECT * FROM courses WHERE status IN ('active', 'published', 'in_progress') ORDER BY order_index ASC, id ASC";
      var coursesRes = await pool.query(coursesQuery);
      courses = coursesRes.rows.map(function (c) {
        if (!isAdminUser && courseStatusKind(c.status) === 'in_progress') {
          var basic = sanitizeInProgressCourse(c);
          basic.cover_url = formatDirectImageUrl(c.cover_url);
          return basic;
        }
        var isDiscountActive = Boolean(c.discount_price) && c.discount_until && new Date(c.discount_until) > new Date();
        var isFree = isFreeCourseRecord(c);
        return Object.assign({}, c, {
          cover_url: formatDirectImageUrl(c.cover_url),
          is_discount_active: isDiscountActive,
          is_free: isFree,
          original_price: c.price,
          display_price: isDiscountActive ? c.discount_price : c.price,
          publication_status: courseStatusKind(c.status)
        });
      });
    } catch (cErr) {
      console.warn('COURSES QUERY WARNING:', cErr.message);
    }

    var activeCourseIds = courses.filter(function (c) {
      return isAdminUser || courseStatusKind(c.status) === 'published';
    }).map(function (c) { return c.id; });
    var activeCourseMap = new Map();
    courses.forEach(function (c) { activeCourseMap.set(c.id, c); });

    var modulesResult = isAdminUser
      ? await pool.query('SELECT id, course_id, title, order_index FROM modules ORDER BY order_index ASC, id ASC')
      : (activeCourseIds.length
          ? await pool.query('SELECT id, course_id, title, order_index FROM modules WHERE course_id = ANY($1) AND ' + studentModuleFilterSql('modules') + ' ORDER BY order_index ASC, id ASC', [activeCourseIds])
          : { rows: [] });
    var modules = modulesResult.rows;
    var moduleIds = modules.map(function (m) { return m.id; });

    var lessons = [];
    if (moduleIds.length) {
      var lessonsResult = await pool.query(
        'SELECT id, module_id, title, order_index, youtube_url, task_text, is_free FROM lessons WHERE module_id = ANY($1) ORDER BY order_index ASC, id ASC',
        [moduleIds]
      );
      lessons = lessonsResult.rows;
    }

    var progressResult = await pool.query(
      'SELECT lesson_id FROM progress WHERE user_id = $1 AND watched = true',
      [user.id]
    );
    var watchedSet = new Set(progressResult.rows.map(function (r) { return r.lesson_id; }));

    // Alohida a'zolikli kurslarda umumiy a'zolik emas, shu kursga berilgan ruxsat hisoblanadi
    var separateMemberships = await getSeparateCourseMemberships(user.id);
    function isCourseMember(course) {
      if (!course) return userHasAccess;
      return isSeparateAccessCourse(course) ? separateMemberships.has(Number(course.id)) : userHasAccess;
    }
    courses.forEach(function (c) {
      c.separate_access = Boolean(c.separate_access);
      c.has_access = isAdminUser || Boolean(c.is_free) || isCourseMember(c);
    });

    var data = modules.map(function (mod) {
      var course = activeCourseMap.get(mod.course_id);
      var isFreeCourse = Boolean(course && course.is_free);
      // Faqat aniq belgilangan bepul kurs hammaga ochiq (sarlavhadagi so'zlar hisobga olinmaydi)
      var isStreamCourseOrModule = isFreeCourse;
      var userHasAccess = isCourseMember(course);

      var moduleUnlocked = isStreamCourseOrModule || userHasAccess || isAdminUser;
      var moduleLessons = lessons.filter(function (l) { return l.module_id === mod.id; });
      var watchedCount = 0;

      var mappedLessons = moduleLessons.map(function (lesson) {
        var isStreamLesson = isStreamCourseOrModule;
        var available = Boolean(lesson.is_free) || isStreamLesson || isAdminUser || (userHasAccess && moduleUnlocked);
        var watched = watchedSet.has(lesson.id);
        if (watched) watchedCount++;
        return {
          id: lesson.id, title: lesson.title, is_free: Boolean(lesson.is_free),
          task_text: available ? lesson.task_text : null, available: available, watched: watched
        };
      });

      return {
        id: mod.id, course_id: mod.course_id || 1, title: mod.title, order_index: mod.order_index,
        unlocked: moduleUnlocked, lessons: mappedLessons,
        watched_count: watchedCount, total_count: moduleLessons.length
      };
    });

    var lastLesson = null;
    try {
      var lastLessonResult = await pool.query(
        'SELECT p.lesson_id, l.title AS lesson_title, l.order_index AS lesson_order, m.id AS module_id, m.title AS module_title, c.id AS course_id, c.title AS course_title FROM progress p JOIN lessons l ON l.id = p.lesson_id JOIN modules m ON m.id = l.module_id LEFT JOIN courses c ON c.id = m.course_id WHERE p.user_id = $1 AND p.watched = true AND ($2::boolean = true OR c.status IN (\'active\', \'published\')) ORDER BY p.id DESC LIMIT 1',
        [user.id, isAdminUser]
      );
      lastLesson = lastLessonResult.rows[0] || null;
    } catch (llError) {
      console.warn('LAST LESSON QUERY WARNING:', llError.message);
    }

    // FAQ savol-javoblar (Talab 2)
    var faqs = [];
    try {
      var faqsRes = await pool.query('SELECT * FROM faqs ORDER BY order_index ASC, id ASC');
      faqs = faqsRes.rows;
    } catch (fErr) {
      console.warn('FAQS QUERY WARNING:', fErr.message);
    }

    // Sozlamalar (Talab 1 & 5)
    var settings = {};
    try {
      var setRes = await pool.query('SELECT key, value FROM academy_settings');
      setRes.rows.forEach(function (r) {
        settings[r.key] = r.value;
      });
      if (settings.admin_photo_url) {
        settings.admin_photo_url = formatDirectImageUrl(settings.admin_photo_url);
      }
    } catch (sErr) {
      console.warn('SETTINGS QUERY WARNING:', sErr.message);
    }

    // O'quvchilar fikri (Talab 5)
    var testimonials = [];
    try {
      var tRes = await pool.query('SELECT * FROM testimonials ORDER BY order_index ASC, id ASC');
      testimonials = tRes.rows;
    } catch (tErr) {
      console.warn('TESTIMONIALS QUERY WARNING:', tErr.message);
    }

    // O'quvchilar natijalari va rabochka loyihalar karuseli (Talab 3)
    var showcases = [];
    try {
      var scRes = await pool.query('SELECT * FROM course_showcases ORDER BY order_index ASC, id ASC');
      showcases = scRes.rows;
    } catch (scErr) {
      console.warn('SHOWCASES QUERY WARNING:', scErr.message);
    }

    // Kutubxona ochiq manbalari va erkin testlar (Talab 2)
    var openResources = [];
    try {
      var orRes = await pool.query('SELECT * FROM library_open_resources ORDER BY order_index ASC, id ASC');
      openResources = orRes.rows;
    } catch (orErr) {
      console.warn('OPEN RESOURCES QUERY WARNING:', orErr.message);
    }

    // Qurilish va remont materiallari bazasi (Talab 6)
    var materials = [];
    try {
      var matRes = await pool.query('SELECT * FROM construction_materials ORDER BY order_index ASC, id ASC');
      materials = matRes.rows;
    } catch (matErr) {
      console.warn('MATERIALS QUERY WARNING:', matErr.message);
    }

    // Platformani qo'llab-quvvatlash kartalari (faqat faol kartalar)
    var supportCards = [];
    try {
      var scRes = await pool.query('SELECT id, card_type, card_number, cardholder_name, is_active FROM support_cards WHERE is_active = true ORDER BY id ASC');
      supportCards = scRes.rows;
    } catch (scErr) {
      console.warn('SUPPORT CARDS QUERY WARNING:', scErr.message);
    }

    var userAcc = getUserAccessState(user);
    if (isAdminUser) { userAcc.state = 'ADMIN'; userAcc.is_active = true; }
    return res.json({
      has_access: userAcc.is_active,
      access_state: userAcc.state,
      access_started_at: userAcc.started_at,
      access_expires_at: userAcc.expires_at,
      days_left: userAcc.days_left,
      access_until: user.access_until || user.access_expires_at || null,
      telegram_id: user.telegram_id.toString(),
      first_name: user.first_name || '', last_name: user.last_name || '',
      phone: user.phone || '', username: user.username || '',
      registered: Boolean(user.first_name && user.last_name && user.phone),
      terms_accepted: Boolean(user.terms_accepted),
      terms_accepted_at: user.terms_accepted_at || null,
      modules: data,
      last_lesson: lastLesson,
      courses: courses,
      faqs: faqs,
      settings: settings,
      testimonials: testimonials,
      showcases: showcases,
      open_resources: openResources,
      materials: materials,
      support_cards: supportCards
    });
  } catch (error) {
    console.error('CONTENT ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi: ' + error.message });
  }
});

// ======================================================
// COURSE MODULES (bitta kursga tegishli modul/darslar)
// ======================================================

app.post('/api/course/:id/modules', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    if (await enforceNotRestricted(user, res)) return;

    var courseId = Number(req.params.id);
    var courseResult = await pool.query('SELECT * FROM courses WHERE id = $1 LIMIT 1', [courseId]);
    var course = courseResult.rows[0];
    if (!course) return res.status(404).json({ error: 'Kurs topilmadi' });

    var userHasAccess = await userHasCourseMembership(user, course);
    var isMainAdminUser = String(user.telegram_id) === String(ADMIN_TELEGRAM_ID);
    var adminUser = await getAdminByTelegramId(user.telegram_id);
    var isAdmin = Boolean(isMainAdminUser || adminUser);

    var isCoursePublished = course.status === 'active' || course.status === 'published';
    if (!isAdmin) {
      if (course.status === 'draft') {
        return res.status(403).json({ error: 'draft', message: "Ushbu kurs hozircha o'quvchilarga yopiq (Qoralama holatida)." });
      }
      if (course.status === 'in_progress') {
        return res.status(403).json({ error: 'in_progress', message: "Ushbu kurs hozir tayyorlanmoqda." });
      }
      if (!isCoursePublished) {
        return res.status(403).json({ error: 'draft', message: "Ushbu kurs hozircha o'quvchilarga yopiq." });
      }
    }

    var isFreeCourse = isFreeCourseRecord(course);

    var modulesResult = await pool.query(
      'SELECT id, title, order_index, is_visible FROM modules WHERE course_id = $1' + (isAdmin ? '' : ' AND ' + studentModuleFilterSql('modules')) + ' ORDER BY order_index ASC, id ASC',
      [courseId]
    );
    var modules = modulesResult.rows;
    var moduleIds = modules.map(function (m) { return m.id; });

    var lessons = [];
    if (moduleIds.length) {
      var lessonsResult = await pool.query(
        'SELECT id, module_id, title, order_index, youtube_url, task_text, is_free FROM lessons WHERE module_id = ANY($1) ORDER BY order_index ASC, id ASC',
        [moduleIds]
      );
      lessons = lessonsResult.rows;
    }

    var progressResult = await pool.query(
      'SELECT lesson_id FROM progress WHERE user_id = $1 AND watched = true',
      [user.id]
    );
    var watchedSet = new Set(progressResult.rows.map(function (r) { return r.lesson_id; }));

    var grantedModuleIds = new Set();
    if (moduleIds.length) {
      var grantsResult = await pool.query(
        'SELECT module_id FROM module_access_grants WHERE user_id = $1 AND module_id = ANY($2)',
        [user.id, moduleIds]
      );
      grantsResult.rows.forEach(function (r) { grantedModuleIds.add(r.module_id); });
    }

    // Modul testlaridan o'tish holati: keyingi modulga o'tish uchun oldingi modul testidan (agar mavjud bo'lsa) 65%+ ball kerak
    var passedModulesSet = new Set();
    var modulesWithTestsSet = new Set();
    var retakeAvailableAtMap = {};
    if (moduleIds.length) {
      var testResultsResult = await pool.query(
        'SELECT module_id, passed, attempted_at FROM module_results WHERE user_id = $1 AND module_id = ANY($2)',
        [user.id, moduleIds]
      );
      testResultsResult.rows.forEach(function (r) {
        if (r.passed) {
          passedModulesSet.add(r.module_id);
          var retakeDate = new Date(new Date(r.attempted_at).getTime() + 15 * 24 * 60 * 60 * 1000);
          retakeAvailableAtMap[r.module_id] = retakeDate;
        }
      });

      var modulesWithTestsResult = await pool.query(
        'SELECT DISTINCT module_id FROM module_tests WHERE module_id = ANY($1)',
        [moduleIds]
      );
      modulesWithTestsResult.rows.forEach(function (r) { modulesWithTestsSet.add(r.module_id); });
    }

    var firstModuleId = modules.length ? modules[0].id : null;

    // Kurs bo'yicha darslarni modul tartibida "tekislab" chiqamiz — ketma-ket ochilish shu tartibga asoslanadi
    var flatLessons = [];
    modules.forEach(function (mod) {
      lessons.filter(function (l) { return l.module_id === mod.id; }).forEach(function (l) {
        flatLessons.push(l);
      });
    });

    var hasCourseAccess = isFreeCourse || userHasAccess || isAdmin;
    var sequentialUnlockedSet = new Set();
    var unlockedModuleIds = new Set();

    if (hasCourseAccess) {
      var canAccessNextModule = true;
      for (var mIdx = 0; mIdx < modules.length; mIdx++) {
        var modItem = modules[mIdx];
        var isMod1 = (mIdx === 0);
        var modLessons = lessons.filter(function (l) { return l.module_id === modItem.id; });

        if (!canAccessNextModule) break;
        unlockedModuleIds.add(modItem.id);

        if (isMod1) {
          // 1-modul to'liq ochiladi
          modLessons.forEach(function (l) { sequentialUnlockedSet.add(l.id); });
          if (modulesWithTestsSet.has(modItem.id) && !passedModulesSet.has(modItem.id)) {
            canAccessNextModule = false;
          }
        } else {
          // 2-modul va keyingi modullar ketma-ketlikda bittalab ochiladi
          var chainInMod = true;
          for (var lIdx = 0; lIdx < modLessons.length; lIdx++) {
            var lItem = modLessons[lIdx];
            if (chainInMod) {
              sequentialUnlockedSet.add(lItem.id);
              if (!watchedSet.has(lItem.id)) { chainInMod = false; }
            }
          }
          var allModLessonsWatched = modLessons.length > 0 && modLessons.every(function (l) { return watchedSet.has(l.id); });
          var modTestPassed = !modulesWithTestsSet.has(modItem.id) || passedModulesSet.has(modItem.id);
          if (!allModLessonsWatched || !modTestPassed) {
            canAccessNextModule = false;
          }
        }
      }
    }

    var data = modules.map(function (mod) {
      var isGranted = grantedModuleIds.has(mod.id);
      // Faqat aniq belgilangan bepul kurs hammaga ochiq (sarlavhadagi so'zlar hisobga olinmaydi)
      var isStreamCourseOrModule = isFreeCourse;
      var moduleUnlocked = isStreamCourseOrModule || isGranted || isAdmin || (userHasAccess && unlockedModuleIds.has(mod.id));
      var moduleLessons = lessons.filter(function (l) { return l.module_id === mod.id; });
      var watchedCount = 0;

      var mappedLessons = moduleLessons.map(function (lesson) {
        var isStreamLesson = isStreamCourseOrModule;
        var available = Boolean(lesson.is_free) || isStreamLesson || isAdmin || isGranted ||
          (userHasAccess && sequentialUnlockedSet.has(lesson.id));
        var watched = watchedSet.has(lesson.id);
        if (watched) watchedCount++;
        return {
          id: lesson.id, title: lesson.title, is_free: Boolean(lesson.is_free),
          task_text: available ? lesson.task_text : null, available: available, watched: watched
        };
      });

      return {
        id: mod.id, title: mod.title, order_index: mod.order_index,
        unlocked: moduleUnlocked, lessons: mappedLessons,
        watched_count: watchedCount, total_count: moduleLessons.length,
        has_test: modulesWithTestsSet.has(mod.id), test_passed: passedModulesSet.has(mod.id),
        retake_available_at: retakeAvailableAtMap[mod.id] || null
      };
    });

    if (course && course.cover_url) {
      course.cover_url = formatDirectImageUrl(course.cover_url);
    }
    var courseAcc = getUserAccessState(user);
    if (isSeparateAccessCourse(course)) {
      // Alohida kurs: holat umumiy (INTPRO) muddatiga emas, shu kursga berilgan ruxsatga qarab
      courseAcc = { state: userHasAccess ? 'ACTIVE' : 'NO_ACCESS', is_active: userHasAccess, started_at: null, expires_at: null, revoked_at: null, days_left: userHasAccess ? 9999 : 0 };
    }
    if (isAdmin) { courseAcc.state = 'ADMIN'; courseAcc.is_active = true; }
    course.separate_access = isSeparateAccessCourse(course);
    course.is_free = isFreeCourse;
    course.has_access = hasCourseAccess;
    course.access_state = courseAcc.state;
    course.access_started_at = courseAcc.started_at;
    course.access_expires_at = courseAcc.expires_at;
    course.days_left = courseAcc.days_left;

    return res.json({ ok: true, course: course, modules: data, has_access: hasCourseAccess, access_state: courseAcc.state, days_left: courseAcc.days_left });
  } catch (error) {
    console.error('COURSE MODULES ERROR:', error);
    return res.status(500).json({ error: 'Kurs modullarini olishda xato' });
  }
});

// ======================================================
// KETMA-KET OCHILISH HOLATI (server tomonda yagona manba)
// /api/course/:id/modules dagi mantiq bilan bir xil:
// 1-modul to'liq ochiq; keyingi modul — oldingisi to'liq ko'rilib, testi o'tilgach;
// 2-moduldan boshlab darslar birinchi ko'rilmagan darsgacha (shu dars ham) ochiladi.
// ======================================================

// O'quvchiga ko'rinadigan modul: admin "o'quvchilarga ko'rsatish"ni o'chirmagan VA kamida bitta darsi bor.
// Yashirin modul ketma-ket ochilishda hisobga olinmaydi (keyingi modulni to'sib qo'ymaydi). Admin hamma modulni ko'radi.
function studentModuleFilterSql(alias) {
  return '(COALESCE(' + alias + '.is_visible, true) = true AND EXISTS (SELECT 1 FROM lessons lv WHERE lv.module_id = ' + alias + '.id))';
}

async function computeSequentialUnlock(userId, courseId) {
  var out = { lessonIds: new Set(), moduleIds: new Set() };
  if (!courseId) return out;
  var modulesRes = await pool.query(
    'SELECT id FROM modules WHERE course_id = $1 AND ' + studentModuleFilterSql('modules') + ' ORDER BY order_index ASC, id ASC', [courseId]
  );
  var mods = modulesRes.rows;
  if (!mods.length) return out;
  var modIds = mods.map(function (m) { return m.id; });
  var lessonsRes = await pool.query(
    'SELECT id, module_id FROM lessons WHERE module_id = ANY($1) ORDER BY order_index ASC, id ASC', [modIds]
  );
  var watchedRes = await pool.query(
    'SELECT lesson_id FROM progress WHERE user_id = $1 AND watched = true', [userId]
  );
  var watched = new Set(watchedRes.rows.map(function (r) { return Number(r.lesson_id); }));
  var passedRes = await pool.query(
    'SELECT module_id FROM module_results WHERE user_id = $1 AND module_id = ANY($2) AND passed = true', [userId, modIds]
  );
  var passed = new Set(passedRes.rows.map(function (r) { return Number(r.module_id); }));
  var withTestsRes = await pool.query(
    'SELECT DISTINCT module_id FROM module_tests WHERE module_id = ANY($1)', [modIds]
  );
  var withTests = new Set(withTestsRes.rows.map(function (r) { return Number(r.module_id); }));

  var canAccessNext = true;
  for (var i = 0; i < mods.length; i++) {
    if (!canAccessNext) break;
    var mid = Number(mods[i].id);
    out.moduleIds.add(mid);
    var modLessons = lessonsRes.rows.filter(function (l) { return Number(l.module_id) === mid; });
    var testOk = !withTests.has(mid) || passed.has(mid);
    if (i === 0) {
      modLessons.forEach(function (l) { out.lessonIds.add(Number(l.id)); });
      if (!testOk) canAccessNext = false;
    } else {
      var chain = true;
      modLessons.forEach(function (l) {
        if (!chain) return;
        out.lessonIds.add(Number(l.id));
        if (!watched.has(Number(l.id))) chain = false;
      });
      var allWatched = modLessons.length > 0 && modLessons.every(function (l) { return watched.has(Number(l.id)); });
      if (!allWatched || !testOk) canAccessNext = false;
    }
  }
  return out;
}

// Foydalanuvchi shu darsni ochishi mumkinmi? (/api/lesson/:id bilan bir xil qoidalar)
async function canUserOpenLesson(user, lessonId) {
  var lRes = await pool.query(
    'SELECT l.id, l.title, l.is_free, m.id AS module_id, m.title AS module_title, m.course_id FROM lessons l JOIN modules m ON m.id = l.module_id WHERE l.id = $1 LIMIT 1',
    [Number(lessonId)]
  );
  var row = lRes.rows[0];
  if (!row) return false;
  if (await isAdminUserObject(user)) return true;
  var course = row.course_id ? (await pool.query('SELECT * FROM courses WHERE id = $1 LIMIT 1', [row.course_id])).rows[0] : null;
  if (course && courseStatusKind(course.status) !== 'published') return false;
  if (row.is_free) return true;
  if (isFreeCourseRecord(course)) return true;
  var grant = await pool.query('SELECT 1 FROM module_access_grants WHERE user_id = $1 AND module_id = $2 LIMIT 1', [user.id, row.module_id]);
  if (grant.rows.length) return true;
  if (!(await userHasCourseMembership(user, course))) return false;
  var unlock = await computeSequentialUnlock(user.id, row.course_id);
  return unlock.lessonIds.has(Number(row.id));
}

// Foydalanuvchi shu modul testini ochishi/topshirishi mumkinmi?
async function canUserTakeModuleTest(user, moduleId) {
  if (String(user.telegram_id) === String(ADMIN_TELEGRAM_ID)) return true;
  if (await isAdminUserObject(user)) return true;
  var mRes = await pool.query('SELECT id, course_id FROM modules WHERE id = $1 LIMIT 1', [Number(moduleId)]);
  var mod = mRes.rows[0];
  if (!mod) return false;
  var grant = await pool.query('SELECT 1 FROM module_access_grants WHERE user_id = $1 AND module_id = $2 LIMIT 1', [user.id, mod.id]);
  if (grant.rows.length) return true;
  var testCourse = mod.course_id ? (await pool.query('SELECT * FROM courses WHERE id = $1 LIMIT 1', [mod.course_id])).rows[0] : null;
  if (!(await userHasCourseMembership(user, testCourse))) return false;
  var unlock = await computeSequentialUnlock(user.id, mod.course_id);
  return unlock.moduleIds.has(Number(mod.id));
}

// ======================================================
// LESSON
// ======================================================

app.post('/api/lesson/:id', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    if (await enforceNotRestricted(user, res)) return;

    var lessonResult = await pool.query(
      'SELECT id, module_id, title, order_index, youtube_url, task_text, is_free, bunny_video_id, warning_text, telegram_chat_id, telegram_message_id, telegram_file_id, youtube_private FROM lessons WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    var lesson = lessonResult.rows[0];
    if (!lesson) return res.status(404).json({ error: 'Dars topilmadi' });

    var moduleResult = await pool.query(
      'SELECT id, title, order_index, course_id FROM modules WHERE id = $1 LIMIT 1',
      [lesson.module_id]
    );
    var mod = moduleResult.rows[0];
    if (!mod) return res.status(404).json({ error: 'Darsga tegishli modul topilmadi' });

    var userHasAccess = hasAccess(user);
    var isMainAdminUser = String(user.telegram_id) === String(ADMIN_TELEGRAM_ID);

    var firstModuleResult = await pool.query(
      'SELECT id FROM modules WHERE course_id = $1 AND ' + studentModuleFilterSql('modules') + ' ORDER BY order_index ASC, id ASC LIMIT 1',
      [mod.course_id]
    );
    var firstModule = firstModuleResult.rows[0];
    var isFirstModule = firstModule && Number(firstModule.id) === Number(mod.id);

    var isGranted = false;
    try {
      var grantCheck = await pool.query(
        'SELECT 1 FROM module_access_grants WHERE user_id = $1 AND module_id = $2 LIMIT 1',
        [user.id, mod.id]
      );
      isGranted = grantCheck.rows.length > 0;
    } catch (grantError) {
      console.error('MODULE GRANT CHECK ERROR:', grantError);
    }

    var courseRes = await pool.query('SELECT * FROM courses WHERE id = $1 LIMIT 1', [mod.course_id]);
    var courseData = courseRes.rows[0];
    var adminUser = await getAdminByTelegramId(user.telegram_id);
    var isAdmin = Boolean(isMainAdminUser || adminUser);
    // Alohida a'zolikli kursda umumiy a'zolik emas, shu kursga berilgan ruxsat hisoblanadi
    var isSeparateCourse = isSeparateAccessCourse(courseData);
    if (isSeparateCourse) userHasAccess = await userHasCourseMembership(user, courseData);

    // 1. Qoralama (draft) va Jarayonda (in_progress) kurs tekshiruvi: faqat adminga ochiq
    var isParentPublished = courseData && (courseData.status === 'active' || courseData.status === 'published');
    if (!isAdmin && courseData) {
      if (courseData.status === 'in_progress') {
        return res.status(403).json({ error: 'in_progress', message: "Ushbu kurs hozir tayyorlanmoqda." });
      }
      if (courseData.status === 'draft' || !isParentPublished) {
        return res.status(403).json({ error: 'draft', message: "Ushbu dars tegishli bo'lgan kurs hozircha qoralama holatida." });
      }
    }

    var isFreeCourse = isFreeCourseRecord(courseData);
    // Faqat aniq belgilangan bepul kurs hammaga ochiq (sarlavhadagi so'zlar hisobga olinmaydi)
    var isStreamLesson = isFreeCourse;

    // Admin yashirgan modul darsi o'quvchiga ochilmaydi (bepul belgisi bo'lsa ham)
    if (!isAdmin) {
      var modVisible = await pool.query('SELECT 1 FROM modules WHERE id = $1 AND COALESCE(is_visible, true) = true', [mod.id]);
      if (!modVisible.rows.length) {
        return res.status(404).json({ error: 'Dars topilmadi', message: 'Bu dars hali joylashtirilmagan.' });
      }
    }

    var lessonAvailable = Boolean(lesson.is_free) || isStreamLesson || isAdmin || isGranted;

    if (!lessonAvailable && userHasAccess) {
      var courseModulesResult = await pool.query(
        'SELECT id FROM modules WHERE course_id = $1 AND ' + studentModuleFilterSql('modules') + ' ORDER BY order_index ASC, id ASC',
        [mod.course_id]
      );
      var courseModules = courseModulesResult.rows;
      var courseModuleIds = courseModules.map(function (r) { return r.id; });

      var courseLessonsResult = await pool.query(
        'SELECT id, module_id FROM lessons WHERE module_id = ANY($1) ORDER BY order_index ASC, id ASC',
        [courseModuleIds]
      );
      var courseLessons = courseLessonsResult.rows;

      var watchedForCheckResult = await pool.query(
        'SELECT lesson_id FROM progress WHERE user_id = $1 AND watched = true',
        [user.id]
      );
      var watchedForCheckSet = new Set(watchedForCheckResult.rows.map(function (r) { return r.lesson_id; }));

      var passedModulesForCheckSet = new Set();
      var modulesWithTestsForCheckSet = new Set();
      if (courseModuleIds.length) {
        var testResultsForCheckResult = await pool.query(
          'SELECT module_id, passed FROM module_results WHERE user_id = $1 AND module_id = ANY($2)',
          [user.id, courseModuleIds]
        );
        testResultsForCheckResult.rows.forEach(function (r) { if (r.passed) passedModulesForCheckSet.add(r.module_id); });

        var modulesWithTestsForCheckResult = await pool.query(
          'SELECT DISTINCT module_id FROM module_tests WHERE module_id = ANY($1)',
          [courseModuleIds]
        );
        modulesWithTestsForCheckResult.rows.forEach(function (r) { modulesWithTestsForCheckSet.add(r.module_id); });
      }

      var canAccessNext = true;
      for (var mIdx = 0; mIdx < courseModules.length; mIdx++) {
        var cMod = courseModules[mIdx];
        if (!canAccessNext) break;
        var cModLessons = courseLessons.filter(function (l) { return l.module_id === cMod.id; });
        var isMod1 = (mIdx === 0);

        if (isMod1) {
          if (cModLessons.some(function (l) { return Number(l.id) === Number(lesson.id); })) {
            lessonAvailable = true;
            break;
          }
          if (modulesWithTestsForCheckSet.has(cMod.id) && !passedModulesForCheckSet.has(cMod.id)) {
            canAccessNext = false;
          }
        } else {
          var chain = true;
          for (var lIdx = 0; lIdx < cModLessons.length; lIdx++) {
            var cl = cModLessons[lIdx];
            if (chain) {
              if (Number(cl.id) === Number(lesson.id)) {
                lessonAvailable = true;
                break;
              }
              if (!watchedForCheckSet.has(cl.id)) { chain = false; }
            }
          }
          if (lessonAvailable) break;

          var allWatched = cModLessons.length > 0 && cModLessons.every(function (l) { return watchedForCheckSet.has(l.id); });
          var testPassed = !modulesWithTestsForCheckSet.has(cMod.id) || passedModulesForCheckSet.has(cMod.id);
          if (!allWatched || !testPassed) {
            canAccessNext = false;
          }
        }
      }
    }

    if (!lessonAvailable) {
      var userAccState = getUserAccessState(user);
      if (isSeparateCourse) {
        userAccState = { state: userHasAccess ? 'ACTIVE' : 'NO_ACCESS' };
      }
      var errCode = 'COURSE_ACCESS_REQUIRED';
      var errMsg = isSeparateCourse
        ? "«" + (courseData.title || 'Bu kurs') + "» kursi alohida to‘lov bilan ochiladi. Kursga a’zo bo‘lish uchun to‘lov qiling."
        : "INTPRO kursiga faol access talab qilinadi.";

      if (isSeparateCourse) {
        if (userHasAccess) {
          errCode = 'LESSON_LOCKED_SEQUENTIAL';
          errMsg = "Ushbu dars hali ochilmagan. Qachonki siz bundan oldingi darslikni to'liq ko'rib bo'lganingizdan keyin ('To'liq ko'rib bo'ldim' tugmasini bosgach), keyingi darslik ochiladi.";
        }
      } else if (userAccState.state === 'EXPIRED') {
        errCode = 'COURSE_ACCESS_EXPIRED';
        errMsg = "INTPRO kursiga kirish muddati tugagan. Qayta darslarni ko'rish uchun kurs a'zoligini yangilang.";
      } else if (userAccState.state === 'REVOKED') {
        errCode = 'COURSE_ACCESS_REVOKED';
        errMsg = "INTPRO kursiga kirish huquqi bekor qilingan.";
      } else if (userAccState.state === 'ACTIVE' || userHasAccess) {
        errCode = 'LESSON_LOCKED_SEQUENTIAL';
        errMsg = "Ushbu dars hali ochilmagan. Qachonki siz bundan oldingi darslikni to'liq ko'rib bo'lganingizdan keyin ('To'liq ko'rib bo'ldim' tugmasini bosgach), keyingi darslik ochiladi.";
      }

      return res.status(403).json({
        success: false,
        error: errCode,
        reason: (userAccState.state === 'ACTIVE' || userHasAccess) ? 'sequential' : 'unpaid',
        message: errMsg,
        access_state: userAccState.state,
        locked: true
      });
    }

    // Bitta hisob — bitta qurilma nazorati (faqat haqiqiy to'lovchi o'quvchilar uchun, admin bundan mustasno)
    if (userHasAccess && !isAdmin) {
      var deviceLockResult = await checkDeviceLock(user, req.body.device_id);
      if (deviceLockResult) {
        return res.status(403).json(deviceLockResult);
      }
    }

    var files = [];
    try {
      var filesResult = await pool.query(
        'SELECT id, file_name, file_url FROM lesson_files WHERE lesson_id = $1 ORDER BY id ASC',
        [lesson.id]
      );
      files = filesResult.rows;
    } catch (fileError) {
      console.error('LESSON FILES ERROR:', fileError);
    }

    var mySubmission = null;
    try {
      var submissionResult = await pool.query(
        'SELECT id, submission_url, comment, status, admin_comment, submitted_at, reviewed_at FROM practice_submissions WHERE lesson_id = $1 AND user_id = $2 LIMIT 1',
        [lesson.id, user.id]
      );
      mySubmission = submissionResult.rows[0] || null;
    } catch (submissionError) {
      console.error('MY SUBMISSION ERROR:', submissionError);
    }

    var isWatched = false;
    try {
      var watchedResult = await pool.query(
        'SELECT watched FROM progress WHERE lesson_id = $1 AND user_id = $2 LIMIT 1',
        [lesson.id, user.id]
      );
      isWatched = Boolean(watchedResult.rows[0] && watchedResult.rows[0].watched);
    } catch (watchedError) {
      console.error('LESSON WATCHED CHECK ERROR:', watchedError);
    }

    try {
      await pool.query(
        'INSERT INTO progress (user_id, lesson_id, watched) VALUES ($1, $2, true) ON CONFLICT (user_id, lesson_id) DO UPDATE SET watched = true',
        [user.id, lesson.id]
      );
    } catch (progressError) {
      console.error('PROGRESS ERROR:', progressError.message);
    }

    var defaultWarning = 'Ushbu darslik va undagi materiallar sizga faqat shaxsiy foydalanishingiz uchun berilgan OMONATdir.\n\nDarsliklarni boshqa shaxslarga yuborish, tarqatish, nusxalash, sotish yoki internetga joylashtirish qatiyan taqiqlanadi.\n\nIltimos, sizga berilgan ushbu omonatni asrang va boshqalarga tarqatmang.';
    var warningText = (lesson.warning_text && lesson.warning_text.trim()) ? lesson.warning_text : defaultWarning;

    var questions = [];
    try {
      var isAdmin = Boolean(user && user.is_admin);
      var qRes = await pool.query(
        `SELECT lq.id, lq.lesson_id, lq.user_id, lq.question, lq.answer, lq.status, lq.is_public, lq.created_at, lq.answered_at,
                u.first_name, u.last_name, u.username,
                (lq.user_id = $2) AS is_mine
         FROM lesson_questions lq
         JOIN users u ON u.id = lq.user_id
         WHERE lq.lesson_id = $1
           AND ($3 = true OR lq.is_public = true OR lq.user_id = $2)
         ORDER BY (CASE WHEN lq.is_public = true THEN 0 ELSE 1 END) ASC, lq.created_at DESC`,
        [lesson.id, user.id, isAdmin]
      );
      questions = qRes.rows;
    } catch (qErr) {
      console.error('LESSON QUESTIONS QUERY ERROR:', qErr);
    }

    // Multi-source video resolution (YouTube + Telegram + Bunny)
    var defaultPlatform = 'youtube';
    try {
      var dSetting = await pool.query("SELECT value FROM academy_settings WHERE key = 'default_video_platform' LIMIT 1");
      if (dSetting.rows.length && dSetting.rows[0].value) {
        defaultPlatform = dSetting.rows[0].value.trim();
      }
    } catch (settErr) {}

    var resolved = resolveLessonVideoSource(lesson, user, defaultPlatform);

    if (resolved.chosenPlatform === 'telegram') {
      var streamToken = signVideoToken({ user_id: user.id, lesson_id: lesson.id });
      var streamUrl = '/api/video/stream?token=' + encodeURIComponent(streamToken);
      var fallbackYtUrl = lesson.youtube_url ? generateYouTubePlayerUrl(lesson.youtube_url) : null;
      var fallbackBunnyUrl = lesson.bunny_video_id ? generateBunnyPlayerUrl(process.env.BUNNY_LIBRARY_ID || 'library', lesson.bunny_video_id) : null;
      return res.json({
        id: lesson.id,
        title: lesson.title,
        video_type: 'telegram',
        stream_url: streamUrl,
        video_url: streamUrl,
        youtube_player_url: fallbackYtUrl,
        bunny_player_url: fallbackBunnyUrl,
        chosen_platform: 'telegram',
        available_sources: resolved.availableSources,
        task_text: lesson.task_text || '',
        warning_text: warningText,
        files: files,
        my_submission: mySubmission,
        watched: isWatched,
        questions: questions
      });
    }

    if (resolved.chosenPlatform === 'bunny') {
      var libId = process.env.BUNNY_LIBRARY_ID || 'library';
      var bunnyPlayerUrl = generateBunnyPlayerUrl(libId, lesson.bunny_video_id);
      return res.json({
        id: lesson.id,
        title: lesson.title,
        video_type: 'bunny',
        bunny_video_id: lesson.bunny_video_id,
        bunny_library_id: libId,
        bunny_player_url: bunnyPlayerUrl,
        chosen_platform: 'bunny',
        available_sources: resolved.availableSources,
        task_text: lesson.task_text || '',
        warning_text: warningText,
        files: files,
        my_submission: mySubmission,
        watched: isWatched,
        questions: questions
      });
    }

    var rawVideoUrl = (lesson.youtube_url || '').trim();
    if (!rawVideoUrl && lesson.bunny_video_id && /^https?:\/\//i.test(lesson.bunny_video_id.trim())) {
      rawVideoUrl = lesson.bunny_video_id.trim();
    }
    if (!rawVideoUrl && files && files.length > 0) {
      var streamFile = files.find(f => /youtube|youtu\.be|mediadelivery|bunny|drive\.google|\.mp4/i.test(f.file_url || ''));
      if (streamFile) {
        rawVideoUrl = streamFile.file_url.trim();
      }
    }
    var youtubePlayerUrl = generateYouTubePlayerUrl(rawVideoUrl);

    if (youtubePlayerUrl) {
      var ytPrivate = Boolean(lesson.youtube_private);
      return res.json({
        id: lesson.id, title: lesson.title, video_type: 'youtube',
        youtube_url: isMainAdminUser ? rawVideoUrl : null,
        youtube_player_url: ytPrivate ? null : youtubePlayerUrl,
        youtube_private: ytPrivate,
        youtube_watch_url: ytPrivate ? 'https://www.youtube.com/watch?v=' + getYouTubeVideoId(rawVideoUrl) : null,
        task_text: lesson.task_text || '', warning_text: warningText, files: files, my_submission: mySubmission, watched: isWatched,
        questions: questions
      });
    }

    if (lesson.bunny_video_id && (process.env.BUNNY_LIBRARY_ID || lesson.bunny_video_id.includes('/'))) {
      var libId = process.env.BUNNY_LIBRARY_ID || 'library';
      var bunnyPlayerUrl = generateBunnyPlayerUrl(libId, lesson.bunny_video_id);
      return res.json({
        id: lesson.id, title: lesson.title, video_type: 'bunny',
        bunny_video_id: lesson.bunny_video_id, bunny_library_id: libId,
        bunny_player_url: bunnyPlayerUrl,
        task_text: lesson.task_text || '', warning_text: warningText, files: files, my_submission: mySubmission, watched: isWatched,
        questions: questions
      });
    }

    // Bunny to'g'ridan-to'g'ri embed yoki stream havolasi
    if (/mediadelivery\.net|bunnycdn\.com/i.test(rawVideoUrl)) {
      return res.json({
        id: lesson.id, title: lesson.title, video_type: 'bunny',
        bunny_player_url: rawVideoUrl,
        task_text: lesson.task_text || '', warning_text: warningText, files: files, my_submission: mySubmission, watched: isWatched,
        questions: questions
      });
    }

    // Google Drive video havolasi (stream / preview orqali o'ynatish)
    var driveVidMatch = rawVideoUrl.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || rawVideoUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (/drive\.google\.com/i.test(rawVideoUrl) && driveVidMatch && driveVidMatch[1]) {
      return res.json({
        id: lesson.id, title: lesson.title, video_type: 'drive',
        bunny_player_url: 'https://drive.google.com/file/d/' + driveVidMatch[1] + '/preview',
        task_text: lesson.task_text || '', warning_text: warningText, files: files, my_submission: mySubmission, watched: isWatched,
        questions: questions
      });
    }

    // Har qanday boshqa to'g'ridan-to'g'ri video yoki ochiq stream havolasi
    if (/^https?:\/\//i.test(rawVideoUrl)) {
      return res.json({
        id: lesson.id, title: lesson.title, video_type: 'stream',
        bunny_player_url: rawVideoUrl,
        task_text: lesson.task_text || '', warning_text: warningText, files: files, my_submission: mySubmission, watched: isWatched,
        questions: questions
      });
    }

    return res.json({
      id: lesson.id, title: lesson.title, video_type: null,
      task_text: lesson.task_text || '', warning_text: warningText, files: files, my_submission: mySubmission, watched: isWatched,
      questions: questions
    });
  } catch (error) {
    console.error('LESSON ERROR:', error);
    return res.status(500).json({ error: 'Darsni ochishda server xatosi' });
  }
});

// ======================================================
// PRACTICE — VAZIFA TOPSHIRISH
// ======================================================

app.post('/api/practice/:lessonId/submit', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    if (await enforceNotRestricted(user, res)) return;

    var lessonId = Number(req.params.lessonId);
    var submissionUrl = String(req.body.submission_url || '').trim();
    var comment = String(req.body.comment || '').trim();

    if (!submissionUrl) return res.status(400).json({ error: 'Ishingiz linki kiritilishi shart' });

    var lessonResult = await pool.query('SELECT id, title FROM lessons WHERE id = $1 LIMIT 1', [lessonId]);
    var lesson = lessonResult.rows[0];
    if (!lesson) return res.status(404).json({ error: 'Dars topilmadi' });

    if (denyCourseByStatus(res, await getCourseByLessonId(lessonId), await isAdminUserObject(user))) return;

    var result = await pool.query(
      `INSERT INTO practice_submissions (lesson_id, user_id, submission_url, comment, status, admin_comment, submitted_at, reviewed_at)
       VALUES ($1, $2, $3, $4, 'submitted', NULL, NOW(), NULL)
       ON CONFLICT (lesson_id, user_id)
       DO UPDATE SET submission_url = $3, comment = $4, status = 'submitted', admin_comment = NULL, submitted_at = NOW(), reviewed_at = NULL
       RETURNING *`,
      [lessonId, user.id, submissionUrl, comment || null]
    );

    var studentName = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || ('ID ' + user.telegram_id);
    await notifyAdmin(
      `📥 Yangi vazifa topshirildi!\n\n👤 ${studentName}\n📚 Dars: ${lesson.title}\n🔗 ${submissionUrl}${comment ? `\n💬 ${comment}` : ''}`,
      user.telegram_id.toString()
    );

    return res.json({ ok: true, message: 'Vazifa muvaffaqiyatli yuborildi', submission: result.rows[0] });
  } catch (error) {
    console.error('PRACTICE SUBMIT ERROR:', error);
    return res.status(500).json({ error: 'Vazifani yuborishda xatolik' });
  }
});

app.post('/api/admin/practice/submissions', requireAdmin, async function (req, res) {
  try {
    var statusFilter = req.body.status;
    var query = `
      SELECT ps.id, ps.lesson_id, ps.submission_url, ps.comment, ps.status, ps.admin_comment, ps.submitted_at, ps.reviewed_at,
             l.title AS lesson_title, u.telegram_id, u.first_name, u.last_name, u.username
      FROM practice_submissions ps
      JOIN lessons l ON l.id = ps.lesson_id
      JOIN users u ON u.id = ps.user_id
    `;
    var params = [];
    if (statusFilter) {
      query += ' WHERE ps.status = $1';
      params.push(statusFilter);
    }
    query += ' ORDER BY ps.submitted_at DESC';

    var result = await pool.query(query, params);
    return res.json({ ok: true, submissions: result.rows });
  } catch (error) {
    console.error('ADMIN PRACTICE LIST ERROR:', error);
    return res.status(500).json({ error: 'Vazifalarni olishda xatolik' });
  }
});

app.post('/api/admin/practice/:id/review', requireAdmin, async function (req, res) {
  try {
    var status = String(req.body.status || '').trim();
    var adminComment = String(req.body.admin_comment || '').trim();

    if (!['approved', 'needs_revision'].includes(status)) {
      return res.status(400).json({ error: 'Status notogri (approved yoki needs_revision bolishi kerak)' });
    }

    var result = await pool.query(
      `UPDATE practice_submissions SET status = $1, admin_comment = $2, reviewed_at = NOW()
       WHERE id = $3 RETURNING *`,
      [status, adminComment || null, Number(req.params.id)]
    );
    var submission = result.rows[0];
    if (!submission) return res.status(404).json({ error: 'Topshiriq topilmadi' });

    var lessonResult = await pool.query('SELECT title FROM lessons WHERE id = $1', [submission.lesson_id]);
    var userResult = await pool.query('SELECT telegram_id FROM users WHERE id = $1', [submission.user_id]);
    var lessonTitle = lessonResult.rows[0] ? lessonResult.rows[0].title : 'Dars';
    var telegramId = userResult.rows[0] ? userResult.rows[0].telegram_id : null;

    if (telegramId) {
      var statusText = status === 'approved' ? '✅ Vazifangiz qabul qilindi!' : '🔁 Vazifangiz qayta ko\'rib chiqish uchun qaytarildi.';
      var msg = `${statusText}\n\n📚 Dars: ${lessonTitle}${adminComment ? `\n💬 Izoh: ${adminComment}` : ''}`;
      try {
        await botModule.bot.telegram.sendMessage(telegramId, msg);
      } catch (notifyError) {
        console.warn('Practice review xabari yuborilmadi:', notifyError.message);
      }
    }

    return res.json({ ok: true, message: 'Baholandi', submission: submission });
  } catch (error) {
    console.error('ADMIN PRACTICE REVIEW ERROR:', error);
    return res.status(500).json({ error: 'Baholashda xatolik' });
  }
});

// ======================================================
// LESSON Q&A (SAVOL-JAVOBLAR TIZIMI)
// ======================================================

// O'quvchi dars bo'yicha savol yuborishi

// ======================================================
// SECURE TELEGRAM VIDEO STREAMING PROXY (HTTP 206 RANGE)
// ======================================================

app.get('/api/video/stream', async function (req, res) {
  try {
    var token = req.query.token;
    var tokenResult = verifyVideoToken(token);
    if (!tokenResult.valid) {
      return res.status(403).json({ error: tokenResult.error || 'Yaroqsiz yoki muddati tugagan video token' });
    }

    var userId = tokenResult.payload.user_id;
    var lessonId = tokenResult.payload.lesson_id;

    // 1. Foydalanuvchini olish va cheklovlarni tekshirish
    var uRes = await pool.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [userId]);
    var user = uRes.rows[0];
    if (!user) return res.status(401).json({ error: 'Foydalanuvchi topilmadi' });

    if (await enforceNotRestricted(user, res)) return;

    // 2. Darsni olish
    var lRes = await pool.query(
      'SELECT id, module_id, title, is_free, telegram_chat_id, telegram_message_id, telegram_file_id FROM lessons WHERE id = $1 LIMIT 1',
      [lessonId]
    );
    var lesson = lRes.rows[0];
    if (!lesson) return res.status(404).json({ error: 'Dars topilmadi' });

    // 3. Ruxsat tekshiruvi — /api/lesson/:id bilan BIR XIL qoida (canUserOpenLesson):
    // bepul dars/kurs, admin, alohida ochilgan modul (module_access_grants), to'lov + ketma-ket ochilish.
    if (!(await canUserOpenLesson(user, lesson.id))) {
      return res.status(403).json({ error: 'ACCESS_DENIED', message: 'Ushbu videoni ko\'rish uchun pullik kurs ruxsati kerak' });
    }

    // 4. Telegram file_id ni olish / keshdan topish
    var fileId = await resolveTelegramFileId(pool, tgApi, ADMIN_TELEGRAM_ID, lesson);
    if (!fileId) {
      return res.status(404).json({ error: 'Telegram video fayli topilmadi yoki bot kanal/guruh admini emas' });
    }

    // 5. Telegram Bot API orqali stream URL olish
    var streamUrl = await getTelegramFileStreamUrl(tgApi, fileId);
    if (!streamUrl) {
      return res.status(404).json({ error: 'Telegram video faylini olishda xatolik yuz berdi' });
    }

    // 6. Range bilan stream qilish
    await proxyStreamRange(req, res, streamUrl);
  } catch (err) {
    console.error('VIDEO STREAM ROUTE ERROR:', err);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Video oqimida xatolik yuz berdi' });
    }
  }
});

app.post('/api/lesson/:id/question', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    if (await enforceNotRestricted(user, res)) return;

    var userHasAccess = await userHasCourseMembership(user, await getCourseByLessonId(Number(req.params.id)));
    var isMainAdminUser = String(user.telegram_id) === String(ADMIN_TELEGRAM_ID);
    var adminUser = await getAdminByTelegramId(user.telegram_id);
    var isAdmin = Boolean(isMainAdminUser || adminUser);

    if (!userHasAccess && !isAdmin) {
      return res.status(403).json({
        error: 'forbidden',
        message: "Dars bo'yicha savol berish faqat kursga a'zo bo'lgan (to'lov qilgan) o'quvchilar uchun mavjud."
      });
    }

    var lessonId = Number(req.params.id);
    var questionText = String(req.body.question || '').trim();
    if (!questionText) {
      return res.status(400).json({ error: 'Savol matni kiritilishi shart' });
    }
    if (denyCourseByStatus(res, await getCourseByLessonId(lessonId), isAdmin)) return;

    var lessonRes = await pool.query(
      `SELECT l.id, l.title AS lesson_title, m.title AS module_title, c.title AS course_title
       FROM lessons l
       JOIN modules m ON m.id = l.module_id
       LEFT JOIN courses c ON c.id = m.course_id
       WHERE l.id = $1 LIMIT 1`,
      [lessonId]
    );
    var lessonInfo = lessonRes.rows[0];
    if (!lessonInfo) return res.status(404).json({ error: 'Dars topilmadi' });

    var result = await pool.query(
      `INSERT INTO lesson_questions (lesson_id, user_id, question, status, is_public, created_at)
       VALUES ($1, $2, $3, 'pending', false, NOW())
       RETURNING *`,
      [lessonId, user.id, questionText]
    );
    var newQuestion = result.rows[0];

    // Telegram Bot orqali adminga zudlik bilan bildirishnoma yuborish
    try {
      var studentName = [user.first_name, user.last_name].filter(Boolean).join(' ') || 'Noma‘lum';
      var studentUsername = user.username ? `@${user.username}` : 'mavjud emas';
      var studentPhone = user.phone || 'yo‘q';
      var adminNotice =
        `❓ <b>Yangi dars savoli keldi!</b>\n\n` +
        `👤 <b>O'quvchi:</b> ${studentName} (${studentUsername})\n` +
        `📱 <b>Tel:</b> ${studentPhone}\n` +
        `📚 <b>Kurs:</b> ${lessonInfo.course_title || 'Kurs'}\n` +
        `📑 <b>Modul:</b> ${lessonInfo.module_title || ''}\n` +
        `🎬 <b>Dars:</b> ${lessonInfo.lesson_title}\n\n` +
        `💬 <b>Savol:</b>\n<i>"${questionText}"</i>\n\n` +
        `<i>Mini App ichidagi "Chat" bo‘limidan javob qaytarishingiz yoki barcha o‘quvchilarga ommaviy qilishingiz mumkin.</i>`;
      await notifyAdmin(adminNotice);
    } catch (notifErr) {
      console.warn('ADMIN Q NOTIFY WARNING:', notifErr.message);
    }

    return res.json({
      ok: true,
      message: 'Savolingiz ustozga yuborildi. Ustoz javob bergach xabar beramiz!',
      question: Object.assign({}, newQuestion, {
        first_name: user.first_name,
        last_name: user.last_name,
        username: user.username,
        is_mine: true,
        is_public: false
      })
    });
  } catch (error) {
    console.error('SUBMIT QUESTION ERROR:', error);
    return res.status(500).json({ error: 'Savolni yuborishda xatolik yuz berdi' });
  }
});

// O'quvchi o'zining barcha savollari va javoblarini ko'rishi (Chat bo'limi uchun)
app.post('/api/chat/my-questions', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    if (await enforceNotRestricted(user, res)) return;

    var result = await pool.query(
      `SELECT lq.id, lq.lesson_id, lq.question, lq.answer, lq.status, lq.is_public, lq.created_at, lq.answered_at,
              l.title AS lesson_title, m.title AS module_title, c.title AS course_title, c.id AS course_id
       FROM lesson_questions lq
       JOIN lessons l ON l.id = lq.lesson_id
       JOIN modules m ON m.id = l.module_id
       LEFT JOIN courses c ON c.id = m.course_id
       WHERE lq.user_id = $1
       ORDER BY lq.created_at DESC`,
      [user.id]
    );

    return res.json({ ok: true, questions: result.rows });
  } catch (error) {
    console.error('MY QUESTIONS ERROR:', error);
    return res.status(500).json({ error: 'Savollarni yuklashda xatolik' });
  }
});

// Admin barcha o'quvchilar savollarini ko'rishi (Chat bo'limidagi Admin Hub)
app.post('/api/admin/questions', requireAdmin, async function (req, res) {
  try {
    var result = await pool.query(
      `SELECT lq.id, lq.lesson_id, lq.user_id, lq.question, lq.answer, lq.status, lq.is_public, lq.created_at, lq.answered_at,
              u.first_name, u.last_name, u.username, u.phone, u.telegram_id,
              l.title AS lesson_title, m.title AS module_title, c.title AS course_title, c.id AS course_id
       FROM lesson_questions lq
       JOIN users u ON u.id = lq.user_id
       JOIN lessons l ON l.id = lq.lesson_id
       JOIN modules m ON m.id = l.module_id
       LEFT JOIN courses c ON c.id = m.course_id
       ORDER BY (CASE WHEN lq.status = 'pending' THEN 0 ELSE 1 END) ASC, lq.created_at DESC`
    );

    return res.json({ ok: true, questions: result.rows });
  } catch (error) {
    console.error('ADMIN QUESTIONS LIST ERROR:', error);
    return res.status(500).json({ error: 'Savollar ro‘yxatini olishda xatolik' });
  }
});

// Admin o'quvchi savoliga Mini App ichida javob berishi
app.post('/api/admin/questions/:id/reply', requireAdmin, async function (req, res) {
  try {
    var questionId = Number(req.params.id);
    var answerText = String(req.body.answer || '').trim();
    if (!answerText) {
      return res.status(400).json({ error: 'Javob matni bo‘sh bo‘lishi mumkin emas' });
    }

    var hasIsPublic = typeof req.body.is_public !== 'undefined';
    var isPublicVal = Boolean(req.body.is_public);

    var querySql = hasIsPublic
      ? `UPDATE lesson_questions SET answer = $1, status = 'answered', answered_at = NOW(), answered_by = $2, is_public = $4 WHERE id = $3 RETURNING *`
      : `UPDATE lesson_questions SET answer = $1, status = 'answered', answered_at = NOW(), answered_by = $2 WHERE id = $3 RETURNING *`;
    var queryArgs = hasIsPublic
      ? [answerText, req.user.telegram_id, questionId, isPublicVal]
      : [answerText, req.user.telegram_id, questionId];

    var result = await pool.query(querySql, queryArgs);
    var updated = result.rows[0];
    if (!updated) return res.status(404).json({ error: 'Savol topilmadi' });

    // O'quvchining Telegram botiga avtomatik xabar yuborish
    try {
      var detailsRes = await pool.query(
        `SELECT u.telegram_id, l.title AS lesson_title, c.title AS course_title
         FROM users u
         JOIN lesson_questions lq ON lq.user_id = u.id
         JOIN lessons l ON l.id = lq.lesson_id
         JOIN modules m ON m.id = l.module_id
         LEFT JOIN courses c ON c.id = m.course_id
         WHERE lq.id = $1 LIMIT 1`,
        [questionId]
      );
      var details = detailsRes.rows[0];
      if (details && details.telegram_id) {
        var replyMsg =
          `💬 <b>Ustoz savolingizga javob berdi!</b>\n\n` +
          `📚 <b>Dars:</b> ${details.lesson_title}\n` +
          `❓ <b>Sizning savolingiz:</b>\n<i>"${updated.question}"</i>\n\n` +
          `✅ <b>Ustoz javobi:</b>\n${answerText}\n\n` +
          `<i>Mini Appga kirib dars materiallarini ko‘rishingiz mumkin.</i>`;
        await botModule.bot.telegram.sendMessage(details.telegram_id, replyMsg, { parse_mode: 'HTML' });
      }
    } catch (notifErr) {
      console.warn('STUDENT REPLY NOTIFY WARNING:', notifErr.message);
    }

    return res.json({ ok: true, message: 'Javob saqlandi va o‘quvchiga yuborildi', question: updated });
  } catch (error) {
    console.error('REPLY QUESTION ERROR:', error);
    return res.status(500).json({ error: 'Javobni yuborishda xatolik yuz berdi' });
  }
});

// Admin savolni ommaviy / shaxsiy qilish (Variant 1 & 3: Shaxsiy qoldirish yoki Hammaga ulashish)
app.post('/api/admin/questions/:id/toggle-public', requireAdmin, async function (req, res) {
  try {
    var questionId = Number(req.params.id);
    var targetPublic = typeof req.body.is_public === 'boolean' ? req.body.is_public : null;
    var result = await pool.query(
      `UPDATE lesson_questions
       SET is_public = (CASE WHEN $1::boolean IS NOT NULL THEN $1::boolean ELSE NOT is_public END)
       WHERE id = $2
       RETURNING *`,
      [targetPublic, questionId]
    );
    var updated = result.rows[0];
    if (!updated) return res.status(404).json({ error: 'Savol topilmadi' });

    var msg = updated.is_public
      ? 'Savol barcha o‘quvchilarga ommaviy qilindi (dars ichida ko‘rinadi)!'
      : 'Savol shaxsiy holatga o‘tkazildi (faqat o‘quvchi va adminga ko‘rinadi)!';
    return res.json({ ok: true, is_public: updated.is_public, message: msg, question: updated });
  } catch (error) {
    console.error('TOGGLE QUESTION PUBLIC ERROR:', error);
    return res.status(500).json({ error: 'Savol ko‘rinishini o‘zgartirishda xatolik yuz berdi' });
  }
});

// Admin savolni butunlay o'chirib tashlash (Variant 2: O'chirib tashlash)
app.post('/api/admin/questions/:id/delete', requireAdmin, async function (req, res) {
  try {
    var questionId = Number(req.params.id);
    var result = await pool.query('DELETE FROM lesson_questions WHERE id = $1 RETURNING id', [questionId]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Savol topilmadi' });
    return res.json({ ok: true, message: 'Savol muvaffaqiyatli o‘chirildi' });
  } catch (error) {
    console.error('DELETE QUESTION ERROR:', error);
    return res.status(500).json({ error: 'Savolni o‘chirishda xatolik yuz berdi' });
  }
});

// ======================================================
// PROGRESS MARK
// ======================================================

app.post('/api/progress/mark', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    if (await enforceNotRestricted(user, res)) return;

    var lessonId = req.body.lesson_id;
    if (!lessonId) return res.status(400).json({ error: 'lesson_id majburiy' });
    if (denyCourseByStatus(res, await getCourseByLessonId(lessonId), await isAdminUserObject(user))) return;
    if (!(await canUserOpenLesson(user, lessonId))) {
      return res.status(403).json({ ok: false, error: 'LESSON_LOCKED', message: "Bu dars hali siz uchun ochilmagan, shuning uchun uni ko'rilgan deb belgilab bo'lmaydi." });
    }

    await pool.query(
      'INSERT INTO progress (user_id, lesson_id, watched) VALUES ($1, $2, true) ON CONFLICT (user_id, lesson_id) DO UPDATE SET watched = true',
      [user.id, lessonId]
    );

    return res.json({ ok: true });
  } catch (error) {
    console.error('PROGRESS MARK ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi' });
  }
});

// ======================================================
// MODULE TEST
// ======================================================

app.post('/api/module/:id/test', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    if (await enforceNotRestricted(user, res)) return;

    var isMainAdminForTest = String(user.telegram_id) === String(ADMIN_TELEGRAM_ID);
    var testCourseRow = await getCourseByModuleId(req.params.id);
    if (denyCourseByStatus(res, testCourseRow, await isAdminUserObject(user))) return;
    if (!(await userHasCourseMembership(user, testCourseRow)) && !isMainAdminForTest) {
      return res.status(403).json({ error: 'locked', message: 'Testlar faqat kursga toʻlov qilib, kirish huquqi berilgan oʻquvchilar uchun ochiq.' });
    }
    if (!isMainAdminForTest && !(await canUserTakeModuleTest(user, req.params.id))) {
      return res.status(403).json({ error: 'module_locked', message: "Bu modul testi oldingi modullar yakunlangach ochiladi." });
    }

    if (!isMainAdminForTest) {
      var prevResultCheck = await pool.query(
        'SELECT passed, attempted_at FROM module_results WHERE user_id = $1 AND module_id = $2 LIMIT 1',
        [user.id, req.params.id]
      );
      var prevResult = prevResultCheck.rows[0];
      if (prevResult && prevResult.passed) {
        var daysSincePass = (Date.now() - new Date(prevResult.attempted_at).getTime()) / (1000 * 60 * 60 * 24);
        if (daysSincePass < 15) {
          var daysLeftForRetake = Math.ceil(15 - daysSincePass);
          return res.status(403).json({
            error: 'cooldown',
            message: 'Siz bu testdan allaqachon muvaffaqiyatli o\'tgansiz. Qayta topshirish uchun yana ' + daysLeftForRetake + ' kun kutishingiz kerak.',
            days_left: daysLeftForRetake
          });
        }
      }
    }

    var questionsResult = await pool.query(
      'SELECT id, question, options, order_index FROM module_tests WHERE module_id = $1 ORDER BY order_index ASC, id ASC',
      [req.params.id]
    );

    return res.json({ questions: questionsResult.rows });
  } catch (error) {
    console.error('TEST ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi' });
  }
});

// ======================================================
// SUBMIT TEST
// ======================================================

app.post('/api/module/:id/submit', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    if (await enforceNotRestricted(user, res)) return;

    var isMainAdminForSubmit = String(user.telegram_id) === String(ADMIN_TELEGRAM_ID);
    var submitCourseRow = await getCourseByModuleId(req.params.id);
    if (denyCourseByStatus(res, submitCourseRow, await isAdminUserObject(user))) return;
    if (!(await userHasCourseMembership(user, submitCourseRow)) && !isMainAdminForSubmit) {
      return res.status(403).json({ error: 'locked', message: 'Testlar faqat kursga toʻlov qilib, kirish huquqi berilgan oʻquvchilar uchun ochiq.' });
    }
    if (!isMainAdminForSubmit && !(await canUserTakeModuleTest(user, req.params.id))) {
      return res.status(403).json({ error: 'module_locked', message: "Bu modul testi oldingi modullar yakunlangach ochiladi." });
    }

    var answers = req.body.answers || {};
    var questionsResult = await pool.query(
      'SELECT id, question, options, correct_index FROM module_tests WHERE module_id = $1 ORDER BY order_index ASC, id ASC',
      [req.params.id]
    );
    var questions = questionsResult.rows;
    var correct = 0;
    var breakdown = [];
    for (var i = 0; i < questions.length; i++) {
      var q = questions[i];
      var userAnswerIdx = (answers[q.id] !== undefined && answers[q.id] !== null) ? Number(answers[q.id]) : null;
      var correctIdx = Number(q.correct_index);
      var isCorrect = userAnswerIdx !== null && userAnswerIdx === correctIdx;
      if (isCorrect) correct++;
      breakdown.push({
        question: q.question,
        options: q.options,
        your_answer_index: userAnswerIdx,
        correct_index: correctIdx,
        is_correct: isCorrect
      });
    }
    var score = questions.length > 0 ? Math.round((correct / questions.length) * 100) : 0;
    var passed = score >= 65;

    await pool.query(
      'INSERT INTO module_results (user_id, module_id, passed, score) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, module_id) DO UPDATE SET passed = $3, score = $4, attempted_at = now()',
      [user.id, req.params.id, passed, score]
    );

    // Agar shu urinishda o'tgan bo'lsa — shu modul tegishli kursning BARCHA testlaridan o'tganmi tekshiramiz
    if (passed) {
      try {
        var moduleInfoResult = await pool.query('SELECT course_id FROM modules WHERE id = $1', [req.params.id]);
        var courseId = moduleInfoResult.rows[0] ? moduleInfoResult.rows[0].course_id : null;

        if (courseId) {
          var courseModuleIdsResult = await pool.query('SELECT id FROM modules WHERE course_id = $1', [courseId]);
          var courseModuleIds = courseModuleIdsResult.rows.map(function (r) { return r.id; });

          var modulesWithTestsResult = await pool.query(
            'SELECT DISTINCT module_id FROM module_tests WHERE module_id = ANY($1)',
            [courseModuleIds]
          );
          var moduleIdsWithTests = modulesWithTestsResult.rows.map(function (r) { return r.module_id; });

          var allPassed = true;
          if (moduleIdsWithTests.length > 0) {
            var passedResultsResult = await pool.query(
              'SELECT module_id FROM module_results WHERE user_id = $1 AND module_id = ANY($2) AND passed = true',
              [user.id, moduleIdsWithTests]
            );
            var passedModuleIdSet = new Set(passedResultsResult.rows.map(function (r) { return r.module_id; }));
            allPassed = moduleIdsWithTests.every(function (mid) { return passedModuleIdSet.has(mid); });
          }

          // Kursning BARCHA darslari ko'rilganmi (nafaqat test bor modullar, balki hamma modullar)?
          var courseLessonsResult = await pool.query('SELECT id FROM lessons WHERE module_id = ANY($1)', [courseModuleIds]);
          var courseLessonIds = courseLessonsResult.rows.map(function (r) { return r.id; });
          var allLessonsWatched = false;
          if (courseLessonIds.length > 0) {
            var watchedCountResult = await pool.query(
              'SELECT COUNT(*)::int AS c FROM progress WHERE user_id = $1 AND lesson_id = ANY($2) AND watched = true',
              [user.id, courseLessonIds]
            );
            allLessonsWatched = watchedCountResult.rows[0].c === courseLessonIds.length;
          }

          if (allPassed && allLessonsWatched && courseLessonIds.length > 0) {
            var insertCompletionResult = await pool.query(
              'INSERT INTO course_completions (user_id, course_id) VALUES ($1, $2) ON CONFLICT (user_id, course_id) DO NOTHING RETURNING id',
              [user.id, courseId]
            );
            if (insertCompletionResult.rows.length > 0) {
              var courseTitleResult = await pool.query('SELECT title FROM courses WHERE id = $1', [courseId]);
              var courseTitle = courseTitleResult.rows[0] ? courseTitleResult.rows[0].title : 'Kurs';
              try {
                await botModule.bot.telegram.sendMessage(
                  user.telegram_id,
                  '🎉🎓 TABRIKLAYMIZ!\n\n' +
                  '"' + courseTitle + '" kursini muvaffaqiyatli yakunladingiz — barcha darslar va testlardan muvaffaqiyatli o\'tdingiz!\n\n' +
                  '👏 Bilim va mehnatingiz uchun tabriklaymiz. Sizni yangi kurslarimizda ham kutamiz!\n\n' +
                  'Yangiliklardan xabardor bo\'lish uchun kanalimizga obuna bo\'ling: @Yosh_uzbekk'
                );
              } catch (notifyErr) {
                console.warn('Kurs tugatish xabari yuborilmadi:', notifyErr.message);
              }
            }
          }
        }
      } catch (completionError) {
        console.error('COURSE COMPLETION CHECK ERROR:', completionError);
      }
    }

    return res.json({ score: score, passed: passed, breakdown: breakdown });
  } catch (error) {
    console.error('SUBMIT TEST ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi' });
  }
});

// ======================================================
// ACCOUNT RESET (O'quvchi o'zi hisobini "o'chiradi" — yangi o'quvchi holatiga qaytaradi)
// ======================================================

app.post('/api/account/reset', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });

    await pool.query(
      'UPDATE users SET access_until = NULL, active_device_id = NULL, device_last_seen = NULL WHERE id = $1',
      [user.id]
    );
    await pool.query('DELETE FROM progress WHERE user_id = $1', [user.id]);
    await pool.query('DELETE FROM module_results WHERE user_id = $1', [user.id]);
    await pool.query('DELETE FROM module_access_grants WHERE user_id = $1', [user.id]);
    await pool.query('DELETE FROM practice_submissions WHERE user_id = $1', [user.id]);
    await pool.query(
      "UPDATE payment_requests SET status = 'cancelled' WHERE user_id = $1 AND status = 'pending'",
      [user.id]
    );

    console.log('ACCOUNT RESET: user_id=' + user.id);
    return res.json({ ok: true, message: 'Hisobingiz tozalandi' });
  } catch (error) {
    console.error('ACCOUNT RESET ERROR:', error);
    return res.status(500).json({ error: 'Hisobni ochirishda xatolik' });
  }
});

// ======================================================
// REQUEST ACCESS
// ======================================================

app.post('/api/request-access', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ ok: false, error: 'Telegram foydalanuvchisi aniqlanmadi' });

    var fullName = [user.first_name, user.last_name].filter(Boolean).join(' ') || 'Nomalum';

    var courseLine = '';
    if (req.body.course_id) {
      try {
        var courseResult = await pool.query('SELECT title FROM courses WHERE id = $1 LIMIT 1', [Number(req.body.course_id)]);
        if (courseResult.rows[0]) {
          courseLine = '\nKurs: ' + courseResult.rows[0].title;
        }
      } catch (courseError) {
        console.error('REQUEST ACCESS COURSE LOOKUP ERROR:', courseError);
      }
    }

    var isRenewal = hasAccess(user);

    var existingResult = await pool.query(
      "SELECT id FROM payment_requests WHERE user_id = $1 AND status = 'pending' LIMIT 1",
      [user.id]
    );

    if (existingResult.rows.length > 0) {
      var adminMsg1 = (isRenewal ? 'MUDDATNI UZAYTIRISH SOROVI!' : 'TOLOV SOROVI!') +
        '\n\nIsm: ' + fullName + '\nTelefon: ' + (user.phone || 'Telefon yoq') + '\nUsername: @' + (user.username || 'username yoq') + '\nTelegram ID: ' + user.telegram_id + courseLine +
        '\n\nBu foydalanuvchi oldin ham sorov yuborgan.';
      await notifyAdmin(adminMsg1, user.telegram_id.toString());
      return res.json({ ok: true, already_pending: true, message: 'Sorovingiz adminga yuborildi' });
    }

    await pool.query(
      "INSERT INTO payment_requests (user_id, status) VALUES ($1, 'pending')",
      [user.id]
    );

    var adminMsg2 = (isRenewal ? '🔄 MUDDATNI UZAYTIRISH SO\'ROVI!' : '💳 YANGI KURSGA A\'ZO BO\'LISH SO\'ROVI!') +
      '\n\n👤 Ism: ' + fullName + '\n📱 Telefon: ' + (user.phone || 'Telefon yo\'q') + '\n🌐 Username: @' + (user.username || 'username yo\'q') + '\n🆔 Telegram ID: ' + user.telegram_id + courseLine +
      (isRenewal
        ? ('\n⏳ Joriy muddat: ' + new Date(user.access_until).toLocaleDateString('uz-UZ') + ' sanasigacha\n\nO\'quvchi kirish muddatini uzaytirishni so\'ramoqda.')
        : '\n\n⚡ Admin panelda "O\'quvchilar" bo\'limidan "Ruxsat berish" yoki "Rad etish" mumkin.');
    await notifyAdmin(adminMsg2, user.telegram_id.toString());

    return res.json({ ok: true, already_pending: false, message: 'Sorov adminga yuborildi' });
  } catch (error) {
    console.error('REQUEST ACCESS ERROR:', error);
    return res.status(500).json({ ok: false, error: 'Adminga murojaat yuborishda xatolik: ' + error.message });
  }
});

// ======================================================
// USER CHAT MESSAGE TO ADMIN
// ======================================================

app.post('/api/chat/send', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ ok: false, error: 'Foydalanuvchi aniqlanmadi' });
    if (await enforceNotRestricted(user, res)) return;

    var text = String(req.body.text || '').trim();
    if (!text) return res.status(400).json({ ok: false, error: 'Xabar matnini kiriting' });

    var fullName = [user.first_name, user.last_name].filter(Boolean).join(' ') || 'Foydalanuvchi';
    var tgUserLink = user.username ? '@' + user.username : 'ID: ' + user.telegram_id;

    var adminMsg = '💬 CHATDAN YANGI XABAR!\n\n' +
      '👤 Kimdan: ' + fullName + ' (' + tgUserLink + ')\n' +
      '📱 Telefon: ' + (user.phone || 'Kiritilmagan') + '\n' +
      '🆔 Telegram ID: ' + user.telegram_id + '\n\n' +
      '📝 Xabar:\n' + text;

    await notifyAdmin(adminMsg);

    console.log('CHAT MESSAGE SENT TO ADMIN from: ' + user.telegram_id);
    return res.json({ ok: true, message: 'Xabaringiz adminga yetkazildi!' });
  } catch (error) {
    console.error('CHAT SEND ERROR:', error);
    return res.status(500).json({ ok: false, error: 'Xabarni yuborishda server xatosi' });
  }
});


// ======================================================
// ADMIN API
// ======================================================

app.post('/api/admin/auth', requireAdmin, async function (req, res) {
  return res.json({
    ok: true,
    admin: {
      id: req.admin.id, telegram_id: req.admin.telegram_id.toString(),
      first_name: req.admin.first_name || '', role: req.admin.role
    }
  });
});

// ======================================================
// LIVE ACTIVITY & HEARTBEAT
// ======================================================

app.post('/api/activity/heartbeat', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) {
      return res.status(401).json({ error: 'Autentifikatsiya xatosi' });
    }

    var b = req.body || {};
    var currentTab = (b.current_tab || 'home').slice(0, 50);
    var currentSection = statsOverview.normalizeSection(b.current_section);
    var status = (b.status || 'online').slice(0, 50);
    var lessonId = b.lesson_id ? parseInt(b.lesson_id) : null;
    var lessonTitle = b.lesson_title ? String(b.lesson_title).slice(0, 500) : null;
    var moduleTitle = b.module_title ? String(b.module_title).slice(0, 500) : null;
    var courseTitle = b.course_title ? String(b.course_title).slice(0, 500) : null;
    var videoProgress = Math.max(0, parseInt(b.video_progress) || 0);
    var videoDuration = Math.max(0, parseInt(b.video_duration) || 0);
    var videoStatus = (b.video_status || 'idle').slice(0, 30);
    var moduleId = b.module_id ? parseInt(b.module_id) : null;
    var testQuestionIndex = Math.max(0, parseInt(b.test_question_index) || 0);
    var testTotalQuestions = Math.max(0, parseInt(b.test_total_questions) || 0);
    var deviceInfo = (b.device_info || '').slice(0, 100);

    if (!lessonId) {
      // Dars ochiq emas: tomosha qilmayapti
      videoStatus = 'idle';
      if (status === 'watching') status = 'online';
    } else if (status !== 'idle' && videoStatus === 'watching') {
      status = 'watching';
    } else if (status === 'watching') {
      status = 'online';
    }
    if (moduleId && status === 'testing') {
      status = 'testing';
    }

    await pool.query(`
      INSERT INTO user_activity (
        user_id, last_seen_at, current_tab, status,
        lesson_id, lesson_title, module_title, course_title,
        video_progress, video_duration, video_status,
        module_id, test_question_index, test_total_questions,
        device_info, updated_at, current_section
      ) VALUES (
        $1, NOW(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW(), $15
      )
      ON CONFLICT (user_id) DO UPDATE SET
        last_seen_at = NOW(),
        current_section = EXCLUDED.current_section,
        current_tab = EXCLUDED.current_tab,
        status = EXCLUDED.status,
        lesson_id = EXCLUDED.lesson_id,
        lesson_title = EXCLUDED.lesson_title,
        module_title = EXCLUDED.module_title,
        course_title = EXCLUDED.course_title,
        video_progress = EXCLUDED.video_progress,
        video_duration = EXCLUDED.video_duration,
        video_status = EXCLUDED.video_status,
        module_id = EXCLUDED.module_id,
        test_question_index = EXCLUDED.test_question_index,
        test_total_questions = EXCLUDED.test_total_questions,
        device_info = EXCLUDED.device_info,
        updated_at = NOW()
    `, [
      user.id, currentTab, status,
      lessonId, lessonTitle, moduleTitle, courseTitle,
      videoProgress, videoDuration, videoStatus,
      moduleId, testQuestionIndex, testTotalQuestions,
      deviceInfo, currentSection
    ]);

    // Qurilma qulfini faqat qulf egasi bo'lgan qurilma yangilaydi. Aks holda bloklangan qurilmaning o'z
    // heartbeat'lari eski qurilmaning qulfini cheksiz uzaytirib yuborardi va qulf hech qachon bo'shamasdi.
    if (b.device_id && b.release_device) {
      // Ilova yashirildi / yopildi: qulf egasi qulfni darhol bo'shatadi
      await pool.query(
        'UPDATE users SET active_device_id = NULL, device_last_seen = NULL WHERE id = $1 AND active_device_id = $2',
        [user.id, String(b.device_id)]
      );
    } else if (b.device_id) {
      // Dars ichida qaytib ochilgan qurilma bo'sh qulfni qayta egallaydi (bir vaqtda ikki qurilmada ko'rmaslik uchun)
      var inLesson = Boolean(lessonId) && status !== 'idle';
      await pool.query(
        'UPDATE users SET active_device_id = CASE WHEN active_device_id IS NULL AND $3 THEN $2 ELSE active_device_id END, device_last_seen = NOW() WHERE id = $1 AND (active_device_id IS NULL OR active_device_id = $2)',
        [user.id, String(b.device_id), inLesson]
      );
    }

    // Kunlik faollik (Statistika uchun): ilova ochiq bo'lgan heartbeat'lar hisoblanadi
    if (status !== 'idle') {
      ensureStatsOverview().then(function () {
        return statsOverview.recordDaily(pool, user.id, {
          lesson: Boolean(lessonId) || status === 'testing',
          book: currentSection === 'books',
          material: currentSection === 'materials' || currentSection === 'equipment',
          normative: currentSection === 'normatives'
        });
      }).catch(function (e) { console.warn('daily activity:', e.message); });
    }

    // Davlat (IP bo'yicha, IP saqlanmaydi): ilova ochiq paytda, kamdan-kam yoziladi
    if (status !== 'idle') {
      var geoIp = geoCountry.clientIpFromReq(req);
      if (geoIp) {
        ensureStatsOverview().then(function () {
          return statsOverview.recordGeo(pool, user.id, geoIp);
        }).catch(function (e) { console.warn('geo record:', e.message); });
      }
    }

    analyticsService.recordSessionPing(user.id, b, req.headers['user-agent']).catch(function(e) {
      console.error('Session ping record error:', e.message);
    });

    return res.json({ ok: true, server_time: new Date() });
  } catch (error) {
    console.error('HEARTBEAT ERROR:', error.message);
    if (error.message && (error.message.includes('column') || error.message.includes('relation') || error.message.includes('does not exist'))) {
      ensureUserActivityTable().catch(function(e) { console.error('Auto repair error:', e.message); });
    }
    return res.status(500).json({ error: 'Heartbeat xatosi' });
  }
});

// ======================================================
// ADMIN STATS & LIVE ANALYTICS
// ======================================================

app.post('/api/admin/stats', requireAdmin, async function (req, res) {
  try {
    var totalResult = await pool.query('SELECT COUNT(*)::int AS total FROM users');
    var paidResult = await pool.query('SELECT COUNT(*)::int AS paid FROM users WHERE (access_revoked_at IS NULL AND COALESCE(access_expires_at, access_until) > NOW())');
    var unpaidResult = await pool.query('SELECT COUNT(*)::int AS unpaid FROM users WHERE NOT (access_revoked_at IS NULL AND COALESCE(access_expires_at, access_until) > NOW())');
    var activeResult = await pool.query('SELECT COUNT(DISTINCT user_id)::int AS active FROM progress WHERE watched = true');
    var lessonsResult = await pool.query('SELECT COUNT(*)::int AS total FROM lessons');
    var modulesResult = await pool.query('SELECT COUNT(*)::int AS total FROM modules');
    var pendingNewResult = await pool.query(
      "SELECT COUNT(*)::int AS c FROM payment_requests pr JOIN users u ON u.id = pr.user_id WHERE pr.status = 'pending' AND u.access_until IS NULL"
    );
    var pendingRenewalResult = await pool.query(
      "SELECT COUNT(*)::int AS c FROM payment_requests pr JOIN users u ON u.id = pr.user_id WHERE pr.status = 'pending' AND u.access_until IS NOT NULL"
    );

    // Live counts (safe query with fallback)
    var la = { online_now: 0, watching_now: 0, testing_now: 0, today_active: 0 };
    try {
      var liveResult = await pool.query(`
        SELECT
          COUNT(CASE WHEN last_seen_at >= NOW() - INTERVAL '75 SECONDS' THEN 1 END)::int AS online_now,
          COUNT(CASE WHEN last_seen_at >= NOW() - INTERVAL '75 SECONDS' AND lesson_id IS NOT NULL AND status = 'watching' AND video_status = 'watching' THEN 1 END)::int AS watching_now,
          COUNT(CASE WHEN last_seen_at >= NOW() - INTERVAL '75 SECONDS' AND status = 'testing' THEN 1 END)::int AS testing_now,
          COUNT(DISTINCT CASE WHEN last_seen_at >= CURRENT_DATE THEN user_id END)::int AS today_active
        FROM user_activity
      `);
      if (liveResult.rows[0]) {
        la = liveResult.rows[0];
      }
    } catch (liveErr) {
      console.error('LIVE STATS QUERY WARNING:', liveErr.message);
      ensureUserActivityTable().catch(function(e) { console.error('Auto repair error:', e.message); });
    }

    var todayProgressResult = await pool.query(`
      SELECT COUNT(*)::int AS today_views FROM progress WHERE watched = true AND watched_at >= CURRENT_DATE
    `);
    var todayTestsResult = await pool.query(`
      SELECT COUNT(*)::int AS today_tests FROM module_results WHERE attempted_at >= CURRENT_DATE
    `);

    var todayBookReadersResult = await pool.query(`
      SELECT COUNT(DISTINCT user_id)::int AS today_book_readers FROM reading_progress WHERE updated_at >= CURRENT_DATE
    `).catch(() => ({ rows: [{ today_book_readers: 0 }] }));
    var todayMaterialViewersResult = await pool.query(`
      SELECT COUNT(DISTINCT user_id)::int AS today_material_viewers FROM material_view_log WHERE viewed_on >= CURRENT_DATE
    `).catch(() => ({ rows: [{ today_material_viewers: 0 }] }));
    var todaySourceUsersResult = await pool.query(`
      SELECT COUNT(DISTINCT user_id)::int AS today_source_users FROM library_views WHERE viewed_at >= CURRENT_DATE
    `).catch(() => ({ rows: [{ today_source_users: 0 }] }));

    return res.json({
      ok: true,
      stats: {
        total_students: totalResult.rows[0].total,
        paid_students: paidResult.rows[0].paid,
        unpaid_students: unpaidResult.rows[0].unpaid,
        active_students: activeResult.rows[0].active,
        total_lessons: lessonsResult.rows[0].total,
        total_modules: modulesResult.rows[0].total,
        pending_new: pendingNewResult.rows[0].c,
        pending_renewal: pendingRenewalResult.rows[0].c,
        online_now: la.online_now || 0,
        watching_now: la.watching_now || 0,
        testing_now: la.testing_now || 0,
        today_active: Math.max(la.today_active || 0, la.online_now || 0),
        today_lesson_views: todayProgressResult.rows[0]?.today_views || 0,
        today_test_attempts: todayTestsResult.rows[0]?.today_tests || 0,
        today_book_readers: todayBookReadersResult.rows[0]?.today_book_readers || 0,
        today_material_viewers: todayMaterialViewersResult.rows[0]?.today_material_viewers || 0,
        today_source_users: todaySourceUsersResult.rows[0]?.today_source_users || 0
      }
    });
  } catch (error) {
    console.error('ADMIN STATS ERROR:', error);
    return res.status(500).json({ error: 'Statistikani olishda xato' });
  }
});

app.post('/api/admin/live-activity', requireAdmin, async function (req, res) {
  try {
    // Statistika sahifasi bilan bir xil qoidalar: adminlar hisobga kirmaydi, "online" = oxirgi
    // LIVE_WINDOW_SECONDS ichida va ilova yashirilmagan, "bugun" = Toshkent vaqti bo'yicha.
    var exclIds = await statsOverview.getAdminTelegramIds(pool, ADMIN_TELEGRAM_ID);
    var liveWin = statsOverview.LIVE_WINDOW_SECONDS;
    var liveStatsPromise = pool.query(`
      SELECT
        COUNT(*)::int AS total_students,
        COUNT(CASE WHEN (access_revoked_at IS NULL AND COALESCE(access_expires_at, access_until) > NOW()) THEN 1 END)::int AS paid_students,
        COUNT(CASE WHEN NOT (access_revoked_at IS NULL AND COALESCE(access_expires_at, access_until) > NOW()) THEN 1 END)::int AS unpaid_students
      FROM users
      WHERE telegram_id::text <> ALL($1::text[])
    `, [exclIds]).catch(function(e) {
      console.warn('liveStatsPromise warn:', e.message);
      return { rows: [{ total_students: 0, paid_students: 0, unpaid_students: 0 }] };
    });

    var liveActivityPromise = pool.query(`
      SELECT
        COUNT(CASE WHEN ua.last_seen_at >= NOW() - ($2::int * INTERVAL '1 second') AND COALESCE(ua.status, 'online') <> 'idle' THEN 1 END)::int AS online_now,
        COUNT(CASE WHEN ua.last_seen_at >= NOW() - ($2::int * INTERVAL '1 second') AND ua.lesson_id IS NOT NULL AND ua.status = 'watching' AND ua.video_status = 'watching' THEN 1 END)::int AS watching_now,
        COUNT(CASE WHEN ua.last_seen_at >= NOW() - ($2::int * INTERVAL '1 second') AND ua.status = 'testing' THEN 1 END)::int AS testing_now,
        COUNT(DISTINCT CASE WHEN (ua.last_seen_at AT TIME ZONE 'Asia/Tashkent')::date = (NOW() AT TIME ZONE 'Asia/Tashkent')::date THEN ua.user_id END)::int AS today_active
      FROM user_activity ua
      JOIN users u ON u.id = ua.user_id
      WHERE u.telegram_id::text <> ALL($1::text[])
    `, [exclIds, liveWin]).catch(function(e) {
      console.warn('liveActivityPromise warn:', e.message);
      ensureUserActivityTable().catch(function(err) { console.error('Auto repair error:', err.message); });
      return { rows: [{ online_now: 0, watching_now: 0, testing_now: 0, today_active: 0 }] };
    });

    var todayProgressPromise = pool.query(`
      SELECT COUNT(*)::int AS today_lesson_views
      FROM progress
      WHERE watched = true AND (watched_at AT TIME ZONE 'Asia/Tashkent')::date = (NOW() AT TIME ZONE 'Asia/Tashkent')::date
    `).catch(function() { return { rows: [{ today_lesson_views: 0 }] }; });

    var todayTestsPromise = pool.query(`
      SELECT
        COUNT(*)::int AS today_test_attempts,
        COUNT(CASE WHEN passed = true THEN 1 END)::int AS today_test_passed
      FROM module_results
      WHERE (attempted_at AT TIME ZONE 'Asia/Tashkent')::date = (NOW() AT TIME ZONE 'Asia/Tashkent')::date
    `).catch(function() { return { rows: [{ today_test_attempts: 0, today_test_passed: 0 }] }; });

    var activeUsersPromise = pool.query(`
      SELECT
        ua.user_id, ua.last_seen_at, ua.current_tab, ua.status,
        ua.lesson_id, ua.lesson_title, ua.module_title, ua.course_title,
        ua.video_progress, ua.video_duration, ua.video_status,
        ua.module_id, ua.test_question_index, ua.test_total_questions,
        ua.device_info, ua.updated_at,
        u.telegram_id, u.first_name, u.last_name, u.username, u.phone, u.access_until
      FROM user_activity ua
      JOIN users u ON u.id = ua.user_id
      WHERE ua.last_seen_at >= NOW() - INTERVAL '20 MINUTES'
      ORDER BY ua.last_seen_at DESC
      LIMIT 60
    `).catch(function(e) {
      console.warn('activeUsersPromise warn:', e.message);
      ensureUserActivityTable().catch(function(err) { console.error('Auto repair error:', err.message); });
      return { rows: [] };
    });

    var [liveStatsRes, liveActRes, todayProgRes, todayTestsRes, activeUsersRes] = await Promise.all([
      liveStatsPromise,
      liveActivityPromise,
      todayProgressPromise,
      todayTestsPromise,
      activeUsersPromise
    ]);

    var ls = liveStatsRes.rows[0] || {};
    var la = liveActRes.rows[0] || {};
    var tp = todayProgRes.rows[0] || {};
    var tt = todayTestsRes.rows[0] || {};

    return res.json({
      ok: true,
      stats: {
        total_students: ls.total_students || 0,
        paid_students: ls.paid_students || 0,
        unpaid_students: ls.unpaid_students || 0,
        online_now: la.online_now || 0,
        watching_now: la.watching_now || 0,
        testing_now: la.testing_now || 0,
        today_active: Math.max(la.today_active || 0, la.online_now || 0),
        today_lesson_views: tp.today_lesson_views || 0,
        today_test_attempts: tt.today_test_attempts || 0,
        today_test_passed: tt.today_test_passed || 0
      },
      active_users: activeUsersRes.rows || []
    });
  } catch (error) {
    console.error('LIVE ACTIVITY ERROR:', error);
    return res.status(500).json({ error: 'Live statistikalarni olishda xato' });
  }
});

app.post('/api/admin/analytics/history', requireAdmin, async function (req, res) {
  try {
    var period = req.body.period || '7days';
    var startDateSql = "CURRENT_DATE - INTERVAL '6 DAYS'";
    var endDateSql = "CURRENT_DATE + INTERVAL '1 DAY'";

    if (period === 'today') {
      startDateSql = "CURRENT_DATE";
      endDateSql = "CURRENT_DATE + INTERVAL '1 DAY'";
    } else if (period === 'yesterday') {
      startDateSql = "CURRENT_DATE - INTERVAL '1 DAY'";
      endDateSql = "CURRENT_DATE";
    } else if (period === '30days') {
      startDateSql = "CURRENT_DATE - INTERVAL '29 DAYS'";
      endDateSql = "CURRENT_DATE + INTERVAL '1 DAY'";
    }

    var summaryPromise = pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM users WHERE created_at >= ${startDateSql} AND created_at < ${endDateSql}) AS new_users,
        (SELECT COUNT(DISTINCT user_id)::int FROM user_activity WHERE last_seen_at >= ${startDateSql} AND last_seen_at < ${endDateSql}) AS active_users,
        (SELECT COUNT(*)::int FROM progress WHERE watched = true AND watched_at >= ${startDateSql} AND watched_at < ${endDateSql}) AS lesson_views,
        (SELECT COUNT(*)::int FROM module_results WHERE attempted_at >= ${startDateSql} AND attempted_at < ${endDateSql}) AS test_attempts,
        (SELECT COUNT(*)::int FROM module_results WHERE passed = true AND attempted_at >= ${startDateSql} AND attempted_at < ${endDateSql}) AS passed_tests
    `).catch(function(e) {
      console.warn('summaryPromise error:', e.message);
      ensureUserActivityTable().catch(function(err) { console.error('Auto repair error:', err.message); });
      return { rows: [{ new_users: 0, active_users: 0, lesson_views: 0, test_attempts: 0, passed_tests: 0 }] };
    });

    var dailyPromise = pool.query(`
      WITH dates AS (
        SELECT generate_series(
          (${startDateSql})::date,
          (LEAST((${endDateSql})::date - INTERVAL '1 DAY', CURRENT_DATE))::date,
          '1 day'::interval
        )::date AS day
      )
      SELECT
        d.day::text AS date,
        TO_CHAR(d.day, 'DD.MM') AS label,
        COALESCE(u.cnt, 0)::int AS new_users,
        COALESCE(p.cnt, 0)::int AS lesson_views,
        COALESCE(t.cnt, 0)::int AS test_attempts
      FROM dates d
      LEFT JOIN (
        SELECT created_at::date AS day, COUNT(*) AS cnt FROM users GROUP BY day
      ) u ON u.day = d.day
      LEFT JOIN (
        SELECT watched_at::date AS day, COUNT(*) AS cnt FROM progress WHERE watched = true GROUP BY day
      ) p ON p.day = d.day
      LEFT JOIN (
        SELECT attempted_at::date AS day, COUNT(*) AS cnt FROM module_results GROUP BY day
      ) t ON t.day = d.day
      ORDER BY d.day ASC
    `);

    var [summaryRes, dailyRes] = await Promise.all([summaryPromise, dailyPromise]);
    var summary = summaryRes.rows[0] || {};

    return res.json({
      ok: true,
      period: period,
      summary: {
        new_users: summary.new_users || 0,
        active_users: Math.max(summary.active_users || 0, summary.new_users || 0),
        lesson_views: summary.lesson_views || 0,
        test_attempts: summary.test_attempts || 0,
        passed_tests: summary.passed_tests || 0
      },
      daily: dailyRes.rows
    });
  } catch (error) {
    console.error('ANALYTICS HISTORY ERROR:', error);
    return res.status(500).json({ error: 'Tarixiy tahlillarni olishda xato' });
  }
});

// ======================================================
// ADVANCED ANALYTICS DASHBOARD API
// ======================================================

app.post('/api/analytics/track', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya talab etiladi' });
    var { event_type, category, content_id, metadata, duration_seconds, session_id, device_type, operating_system } = req.body;
    if (event_type) {
      await analyticsService.trackEvent(user.id, event_type, category, content_id, metadata, duration_seconds, {
        session_id,
        device_type,
        operating_system
      });
    }
    return res.json({ ok: true });
  } catch (e) {
    return res.json({ ok: false });
  }
});

// ======================================================
// ADMIN → STATISTIKA (sodda): hozir platformada, bugun, kunlik faollik
// ======================================================
var statsOverviewReady = null;
function ensureStatsOverview() {
  if (!statsOverviewReady) {
    statsOverviewReady = (async function () {
      await statsOverview.ensureTables(pool);
      await statsOverview.backfillOnce(pool);
    })().catch(function (e) { console.warn('ensureStatsOverview:', e.message); statsOverviewReady = null; throw e; });
  }
  return statsOverviewReady;
}

// Server ishga tushganda jadval va bir martalik to'ldirish tayyor bo'lsin (birinchi heartbeat'ni kutmasdan)
setTimeout(function () { ensureStatsOverview().catch(function () {}); }, 20000);

app.post('/api/admin/stats/overview', requireAdmin, async function (req, res) {
  try {
    await ensureStatsOverview();
    var excl = await statsOverview.getAdminTelegramIds(pool, ADMIN_TELEGRAM_ID);
    var data = await statsOverview.getOverview(pool, parseInt(req.body.days, 10) || 7, excl);
    return res.json(data);
  } catch (error) {
    console.error('STATS OVERVIEW ERROR:', error);
    return res.status(500).json({ ok: false, error: 'Statistikani yuklashda xatolik yuz berdi.' });
  }
});

// Yengil: faqat "hozir" va "bugun" (har 10 soniyada yangilanadi)
app.post('/api/admin/stats/live', requireAdmin, async function (req, res) {
  try {
    await ensureStatsOverview();
    var excl = await statsOverview.getAdminTelegramIds(pool, ADMIN_TELEGRAM_ID);
    var results = await Promise.all([statsOverview.getLive(pool, excl), statsOverview.getToday(pool, excl)]);
    return res.json({ ok: true, generated_at: new Date().toISOString(), live: results[0].live, live_users: results[0].users, today: results[1] });
  } catch (error) {
    console.error('STATS LIVE ERROR:', error);
    return res.status(500).json({ ok: false, error: 'Statistikani yuklashda xatolik yuz berdi.' });
  }
});

app.post('/api/admin/analytics/dashboard', requireAdmin, async function (req, res) {
  try {
    var data = await analyticsService.getDashboardData(req.body || {});
    return res.json(data);
  } catch (error) {
    console.error('ANALYTICS DASHBOARD ERROR:', error);
    return res.status(500).json({ error: 'Analytics ma\'lumotlarini olishda xatolik: ' + error.message });
  }
});

app.post('/api/admin/student/:id/live-dossier', requireAdmin, async function (req, res) {
  try {
    var userId = parseInt(req.params.id);
    var uRes = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
    if (!uRes.rows.length) return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });

    var user = uRes.rows[0];
    var actRes = await pool.query('SELECT * FROM user_activity WHERE user_id = $1', [userId]);
    var activity = actRes.rows[0] || null;

    var progRes = await pool.query('SELECT COUNT(*)::int AS watched FROM progress WHERE user_id = $1 AND watched = true', [userId]);
    var totalLessRes = await pool.query('SELECT COUNT(*)::int AS total FROM lessons');
    var testsRes = await pool.query(`
      SELECT mr.*, m.title AS module_title
      FROM module_results mr
      JOIN modules m ON m.id = mr.module_id
      WHERE mr.user_id = $1
      ORDER BY mr.attempted_at DESC
    `, [userId]);

    var [booksRes, matsRes, sourcesRes, savedBooksRes, deviceProfile] = await Promise.all([
      pool.query('SELECT COUNT(DISTINCT book_id)::int AS c FROM reading_progress WHERE user_id = $1', [userId]).catch(() => ({ rows: [{ c: 0 }] })),
      pool.query('SELECT COUNT(DISTINCT material_id)::int AS c FROM material_view_log WHERE user_id = $1', [userId]).catch(() => ({ rows: [{ c: 0 }] })),
      pool.query('SELECT COUNT(DISTINCT resource_id)::int AS c FROM library_views WHERE user_id = $1', [userId]).catch(() => ({ rows: [{ c: 0 }] })),
      pool.query('SELECT COUNT(*)::int AS c FROM saved_books WHERE user_id = $1', [userId]).catch(() => ({ rows: [{ c: 0 }] }))
    ]);

    return res.json({
      ok: true,
      student: {
        id: user.id,
        telegram_id: user.telegram_id,
        first_name: user.first_name,
        last_name: user.last_name,
        username: user.username,
        phone: user.phone,
        access_until: user.access_until,
        created_at: user.created_at,
        watched_lessons: progRes.rows[0].watched || 0,
        total_lessons: totalLessRes.rows[0].total || 0,
        books_read_count: booksRes.rows[0].c || 0,
        materials_viewed_count: matsRes.rows[0].c || 0,
        sources_viewed_count: sourcesRes.rows[0].c || 0,
        saved_books_count: savedBooksRes.rows[0].c || 0,
        activity: activity,
        tests: testsRes.rows
      }
    });
  } catch (error) {
    console.error('STUDENT LIVE DOSSIER ERROR:', error);
    return res.status(500).json({ error: 'O\'quvchi ma\'lumotlarini olishda xato' });
  }
});

app.post('/api/admin/students/detail-list', requireAdmin, async function (req, res) {
  try {
    var filter = req.body.filter;
    var query = '';
    var params = [];

    if (filter === 'active') {
      query = `
        SELECT u.id, u.telegram_id, u.first_name, u.last_name, u.username, u.access_until,
               lr.created_at AS requested_at, lr.approved_at
        FROM users u
        LEFT JOIN LATERAL (
          SELECT created_at, approved_at FROM payment_requests
          WHERE user_id = u.id AND status = 'approved'
          ORDER BY approved_at DESC NULLS LAST LIMIT 1
        ) lr ON true
        WHERE (u.access_revoked_at IS NULL AND COALESCE(u.access_expires_at, u.access_until) > NOW())
        ORDER BY COALESCE(u.access_expires_at, u.access_until) DESC
      `;
    } else if (filter === 'expired') {
      query = `
        SELECT u.id, u.telegram_id, u.first_name, u.last_name, u.username, u.access_until,
               lr.created_at AS requested_at, lr.approved_at
        FROM users u
        LEFT JOIN LATERAL (
          SELECT created_at, approved_at FROM payment_requests
          WHERE user_id = u.id AND status = 'approved'
          ORDER BY approved_at DESC NULLS LAST LIMIT 1
        ) lr ON true
        WHERE NOT (u.access_revoked_at IS NULL AND COALESCE(u.access_expires_at, u.access_until) > NOW())
        ORDER BY u.access_until DESC NULLS LAST
      `;
    } else if (filter === 'pending_new') {
      query = `
        SELECT u.id, u.telegram_id, u.first_name, u.last_name, u.username, u.access_until,
               pr.created_at AS requested_at, NULL::timestamptz AS approved_at
        FROM payment_requests pr
        JOIN users u ON u.id = pr.user_id
        WHERE pr.status = 'pending' AND u.access_until IS NULL
        ORDER BY pr.created_at DESC
      `;
    } else if (filter === 'pending_renewal') {
      query = `
        SELECT u.id, u.telegram_id, u.first_name, u.last_name, u.username, u.access_until,
               pr.created_at AS requested_at, NULL::timestamptz AS approved_at
        FROM payment_requests pr
        JOIN users u ON u.id = pr.user_id
        WHERE pr.status = 'pending' AND u.access_until IS NOT NULL
        ORDER BY pr.created_at DESC
      `;
    } else {
      return res.status(400).json({ error: 'Notogri filter' });
    }

    var result = await pool.query(query, params);
    return res.json({ ok: true, students: result.rows });
  } catch (error) {
    console.error('ADMIN STUDENTS DETAIL LIST ERROR:', error);
    return res.status(500).json({ error: 'Royxatni olishda xato' });
  }
});

// ======================================================
// ADMIN STUDENTS
// ======================================================

app.post('/api/admin/students', requireAdmin, async function (req, res) {
  try {
    var result = await pool.query(
      'SELECT u.id, u.telegram_id, u.first_name, u.last_name, u.phone, u.username, u.access_until, u.access_started_at, u.access_expires_at, u.access_revoked_at, u.created_at, COUNT(DISTINCT CASE WHEN p.watched = true THEN p.lesson_id END)::int AS watched_lessons, (SELECT COUNT(*)::int FROM lessons) AS total_lessons FROM users u LEFT JOIN progress p ON p.user_id = u.id GROUP BY u.id ORDER BY u.created_at DESC'
    );

    var lastPositionResult = await pool.query(`
      SELECT DISTINCT ON (p.user_id) p.user_id, l.title AS lesson_title, m.title AS module_title, c.title AS course_title, p.watched_at
      FROM progress p
      JOIN lessons l ON l.id = p.lesson_id
      JOIN modules m ON m.id = l.module_id
      LEFT JOIN courses c ON c.id = m.course_id
      WHERE p.watched = true
      ORDER BY p.user_id, p.watched_at DESC
    `);
    var lastPositionMap = {};
    lastPositionResult.rows.forEach(function (r) { lastPositionMap[r.user_id] = r; });

    // Eng so'nggi restrictionlarni olamiz
    var restrictionsResult = await pool.query(`
      SELECT DISTINCT ON (user_id)
        id, user_id, restriction_type, reason, admin_note, starts_at, expires_at,
        is_permanent, is_active, created_by, created_at, revoked_at, revoked_by
      FROM user_restrictions
      ORDER BY user_id, id DESC
    `);
    var restrictionMap = {};
    restrictionsResult.rows.forEach(function (r) { restrictionMap[r.user_id] = r; });

    var now = new Date();
    var students = result.rows.map(function (s) {
      var pos = lastPositionMap[s.id];
      var r = restrictionMap[s.id] || null;

      var restrictionStatus = 'active'; // Faol (cheklovsiz)
      if (r) {
        if (r.is_active && r.is_permanent) {
          restrictionStatus = 'permanent';
        } else if (r.is_active && !r.is_permanent && r.expires_at && new Date(r.expires_at) > now) {
          restrictionStatus = 'temporary';
        } else if (r.revoked_at) {
          restrictionStatus = 'revoked';
        } else if (r.expires_at && new Date(r.expires_at) <= now) {
          restrictionStatus = 'expired';
        }
      }

      var sAcc = getUserAccessState(s);
      return {
        id: s.id, telegram_id: s.telegram_id.toString(),
        first_name: s.first_name || '', last_name: s.last_name || '',
        phone: s.phone || null, username: s.username || null,
        access_until: s.access_until || s.access_expires_at || null,
        access_started_at: sAcc.started_at,
        access_expires_at: sAcc.expires_at,
        access_revoked_at: sAcc.revoked_at,
        access_state: sAcc.state,
        days_left: sAcc.days_left,
        created_at: s.created_at,
        watched_lessons: s.watched_lessons, total_lessons: s.total_lessons,
        has_access: sAcc.is_active,
        current_position: pos ? { course_title: pos.course_title, module_title: pos.module_title, lesson_title: pos.lesson_title, watched_at: pos.watched_at } : null,
        restriction_status: restrictionStatus,
        restriction: (restrictionStatus === 'permanent' || restrictionStatus === 'temporary') ? {
          id: r.id,
          type: r.restriction_type,
          reason: r.reason,
          admin_note: r.admin_note,
          starts_at: r.starts_at,
          expires_at: r.expires_at,
          is_permanent: r.is_permanent
        } : null
      };
    });

    return res.json({ ok: true, students: students });
  } catch (error) {
    console.error('ADMIN STUDENTS ERROR:', error);
    return res.status(500).json({ error: 'Oquvchilarni olishda xato' });
  }
});

// ======================================================
// ADMIN STUDENT DETAIL
// ======================================================

app.post('/api/admin/student/:id', requireAdmin, async function (req, res) {
  try {
    var studentResult = await pool.query(
      'SELECT id, telegram_id, first_name, last_name, phone, username, video_platform, access_until, access_started_at, access_expires_at, access_revoked_at, created_at FROM users WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    var student = studentResult.rows[0];
    if (!student) return res.status(404).json({ error: 'Oquvchi topilmadi' });

    var progressResult = await pool.query(
      'SELECT m.id AS module_id, m.title AS module_title, m.order_index AS module_order, m.course_id AS course_id, l.id AS lesson_id, l.title AS lesson_title, l.order_index AS lesson_order, COALESCE(p.watched, false) AS watched FROM modules m LEFT JOIN lessons l ON l.module_id = m.id LEFT JOIN progress p ON p.lesson_id = l.id AND p.user_id = $1 ORDER BY m.order_index ASC, l.order_index ASC, l.id ASC',
      [student.id]
    );

    var testResult = await pool.query(
      'SELECT mr.module_id, m.title AS module_title, mr.passed, mr.score, mr.attempted_at FROM module_results mr JOIN modules m ON m.id = mr.module_id WHERE mr.user_id = $1 ORDER BY m.order_index ASC',
      [student.id]
    );

    var coursesResult = await pool.query('SELECT id, title FROM courses ORDER BY order_index ASC, id ASC');
    var modulesForGrantResult = await pool.query('SELECT id, course_id, title, order_index FROM modules ORDER BY order_index ASC, id ASC');
    var grantsResult = await pool.query('SELECT module_id FROM module_access_grants WHERE user_id = $1', [student.id]);
    var grantedModuleIds = grantsResult.rows.map(function (r) { return r.module_id; });

    // Restriction tarixi va joriy faol cheklov
    var historyResult = await pool.query(`
      SELECT r.*,
             ca.first_name AS creator_name,
             ra.first_name AS revoker_name
      FROM user_restrictions r
      LEFT JOIN admins ca ON ca.telegram_id::text = r.created_by::text
      LEFT JOIN admins ra ON ra.telegram_id::text = r.revoked_by::text
      WHERE r.user_id = $1
      ORDER BY r.id DESC
    `, [student.id]);

    var activeRestriction = null;
    var now = new Date();
    for (var bi = 0; bi < historyResult.rows.length; bi++) {
      var row = historyResult.rows[bi];
      if (row.is_active) {
        if (row.is_permanent || (row.expires_at && new Date(row.expires_at) > now)) {
          activeRestriction = row;
          break;
        } else if (!row.is_permanent && row.expires_at && new Date(row.expires_at) <= now) {
          // Muddati tugagan, statusni yangilash
          pool.query('UPDATE user_restrictions SET is_active = false WHERE id = $1', [row.id]).catch(function () {});
          row.is_active = false;
        }
      }
    }

    var deviceProfile = await analyticsService.getUserDeviceProfile(student.id);
    var detailAcc = getUserAccessState(student);
    return res.json({
      ok: true,
      student: {
        id: student.id, telegram_id: student.telegram_id.toString(),
        first_name: student.first_name || '', last_name: student.last_name || '',
        phone: student.phone || null, username: student.username || null,
        access_until: student.access_until || student.access_expires_at || null,
        access_started_at: detailAcc.started_at,
        access_expires_at: detailAcc.expires_at,
        access_revoked_at: detailAcc.revoked_at,
        access_state: detailAcc.state,
        days_left: detailAcc.days_left,
        created_at: student.created_at,
        has_access: detailAcc.is_active
      },
      current_restriction: activeRestriction,
      restriction_history: historyResult.rows,
      progress: progressResult.rows,
      tests: testResult.rows,
      courses: coursesResult.rows,
      modules: modulesForGrantResult.rows,
      granted_module_ids: grantedModuleIds,
      device_profile: deviceProfile
    });
  } catch (error) {
    console.error('ADMIN STUDENT DETAIL ERROR:', error);
    return res.status(500).json({ error: 'Oquvchi malumotlarini olishda xato' });
  }
});

// ======================================================
// BAN & RESTRICTION SYSTEM: ADMIN API
// ======================================================

// O'quvchini bloklash / cheklash
app.post('/api/admin/student/:id/restriction', requireAdmin, async function (req, res) {
  try {
    var targetStudentId = Number(req.params.id);
    var currentAdminTelegramId = String(req.admin.telegram_id);
    var currentAdminUserId = req.user ? Number(req.user.id) : null;
    var currentAdminRole = String(req.admin.role || 'admin');
    var isMainSuperAdmin = currentAdminTelegramId === String(ADMIN_TELEGRAM_ID);

    var stRes = await pool.query('SELECT id, telegram_id, first_name, last_name, phone, username FROM users WHERE id = $1 LIMIT 1', [targetStudentId]);
    if (stRes.rows.length === 0) {
      return res.status(404).json({ error: 'Oquvchi topilmadi' });
    }
    var target = stRes.rows[0];
    var targetTelegramId = String(target.telegram_id);

    // 1. ENG MUHIM XAVFSIZLIK: Admin o'zini bloklay olmasin!
    if (targetStudentId === currentAdminUserId || targetTelegramId === currentAdminTelegramId) {
      return res.status(403).json({
        error: 'Siz o‘zingizning administrator akkauntingizga taqiq qo‘ya olmaysiz.'
      });
    }

    // 2. Bosh Super Adminni hech kim bloklay olmaydi!
    if (targetTelegramId === String(ADMIN_TELEGRAM_ID)) {
      return res.status(403).json({
        error: 'Bosh administrator akkauntini cheklash taqiqlanadi.'
      });
    }

    // 3. Adminlar iyerarxiyasi:
    var targetAdminRes = await pool.query('SELECT id, role FROM admins WHERE telegram_id = $1 LIMIT 1', [targetTelegramId]);
    if (targetAdminRes.rows.length > 0) {
      if (!isMainSuperAdmin && currentAdminRole !== 'super_admin') {
        return res.status(403).json({
          error: 'Oddiy administrator boshqa administratorni cheklay olmaydi. Bu amal faqat Bosh Administrator (Super Admin) tomonidan amalga oshiriladi.'
        });
      }
    }

    var reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Bloklash sababi ko‘rsatilishi shart' });

    var adminNote = String(req.body.admin_note || '').trim() || null;
    var isPermanent = Boolean(req.body.is_permanent);
    var durationDays = Number(req.body.duration_days) || 0;
    var customExpiresAt = req.body.expires_at ? new Date(req.body.expires_at) : null;

    var expiresAt = null;
    var restrictionType = isPermanent ? 'PERMANENT_BAN' : 'TEMPORARY_BAN';

    if (!isPermanent) {
      if (customExpiresAt && !isNaN(customExpiresAt.getTime()) && customExpiresAt > new Date()) {
        expiresAt = customExpiresAt;
      } else if (durationDays > 0) {
        expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000);
      } else {
        return res.status(400).json({ error: 'Bloklash muddati notogri kiritildi' });
      }
    }

    // Oldingi faol restrictionlarni yopamiz (tarix saqlanadi, is_active = false)
    await pool.query(
      'UPDATE user_restrictions SET is_active = false WHERE user_id = $1 AND is_active = true',
      [targetStudentId]
    );

    // Yangi restriction yozuvini kiritamiz
    var insertRes = await pool.query(`
      INSERT INTO user_restrictions (
        user_id, restriction_type, reason, admin_note, starts_at, expires_at,
        is_permanent, is_active, created_by, created_at
      ) VALUES ($1, $2, $3, $4, NOW(), $5, $6, true, $7, NOW())
      RETURNING *
    `, [
      targetStudentId, restrictionType, reason, adminNote, expiresAt,
      isPermanent, currentAdminTelegramId
    ]);

    var newRestriction = insertRes.rows[0];

    // Telegram Bot orqali ogohlantirish yuborish
    if (target.telegram_id && botModule && typeof botModule.sendBanNotification === 'function') {
      botModule.sendBanNotification(target.telegram_id, newRestriction).catch(function (e) {
        console.warn('sendBanNotification warning:', e.message);
      });
    }

    console.log(`ADMIN ACTION: User ${targetStudentId} (${targetTelegramId}) restricted by admin ${currentAdminTelegramId}. Reason: ${reason}`);

    return res.json({
      ok: true,
      message: 'Foydalanuvchiga muvaffaqiyatli taqiq qo‘yildi',
      restriction: newRestriction
    });
  } catch (error) {
    console.error('SET RESTRICTION ERROR:', error);
    return res.status(500).json({ error: 'Cheklov ornatishda xatolik yuz berdi: ' + error.message });
  }
});

// O'quvchi blokini bekor qilish
app.post('/api/admin/student/:id/restriction/revoke', requireAdmin, async function (req, res) {
  try {
    var targetStudentId = Number(req.params.id);
    var currentAdminTelegramId = String(req.admin.telegram_id);
    var currentAdminRole = String(req.admin.role || 'admin');
    var isMainSuperAdmin = currentAdminTelegramId === String(ADMIN_TELEGRAM_ID);

    var stRes = await pool.query('SELECT id, telegram_id, first_name, last_name FROM users WHERE id = $1 LIMIT 1', [targetStudentId]);
    if (stRes.rows.length === 0) {
      return res.status(404).json({ error: 'Oquvchi topilmadi' });
    }
    var target = stRes.rows[0];

    var activeBanRes = await pool.query(
      'SELECT * FROM user_restrictions WHERE user_id = $1 AND is_active = true ORDER BY id DESC LIMIT 1',
      [targetStudentId]
    );

    if (activeBanRes.rows.length === 0) {
      return res.status(400).json({ error: 'Ushbu oquvchida faol taqiq mavjud emas' });
    }

    var ban = activeBanRes.rows[0];

    var targetAdminRes = await pool.query('SELECT id FROM admins WHERE telegram_id = $1 LIMIT 1', [String(target.telegram_id)]);
    if (targetAdminRes.rows.length > 0 && !isMainSuperAdmin && currentAdminRole !== 'super_admin') {
      return res.status(403).json({
        error: 'Administratorga qoyilgan taqiqni faqat Bosh Administrator (Super Admin) bekor qilishi mumkin'
      });
    }

    await pool.query(`
      UPDATE user_restrictions
      SET is_active = false, revoked_at = NOW(), revoked_by = $1
      WHERE id = $2
    `, [currentAdminTelegramId, ban.id]);

    if (target.telegram_id && botModule && typeof botModule.sendUnbanNotification === 'function') {
      botModule.sendUnbanNotification(target.telegram_id).catch(function (e) {
        console.warn('sendUnbanNotification warning:', e.message);
      });
    }

    console.log(`ADMIN ACTION: Restriction #${ban.id} for User ${targetStudentId} revoked by admin ${currentAdminTelegramId}`);

    return res.json({
      ok: true,
      message: 'Taqiq muvaffaqiyatli bekor qilindi'
    });
  } catch (error) {
    console.error('REVOKE RESTRICTION ERROR:', error);
    return res.status(500).json({ error: 'Taqiqni bekor qilishda xato: ' + error.message });
  }
});

// O'quvchi restriction tarixi
app.post('/api/admin/student/:id/restrictions/history', requireAdmin, async function (req, res) {
  try {
    var targetStudentId = Number(req.params.id);
    var historyRes = await pool.query(`
      SELECT r.*,
             ca.first_name AS creator_name,
             ra.first_name AS revoker_name
      FROM user_restrictions r
      LEFT JOIN admins ca ON ca.telegram_id::text = r.created_by::text
      LEFT JOIN admins ra ON ra.telegram_id::text = r.revoked_by::text
      WHERE r.user_id = $1
      ORDER BY r.id DESC
    `, [targetStudentId]);

    return res.json({
      ok: true,
      history: historyRes.rows
    });
  } catch (error) {
    console.error('RESTRICTION HISTORY ERROR:', error);
    return res.status(500).json({ error: 'Tarixni olishda xato' });
  }
});

// ======================================================
// ADMIN STUDENT ACCESS
// ======================================================


// ======================================================
// SET STUDENT VIDEO PLATFORM PREFERENCE
// ======================================================

app.post('/api/admin/student/:id/video-platform', requireAdmin, async function (req, res) {
  try {
    var studentId = Number(req.params.id);
    var platform = req.body.platform ? String(req.body.platform).toLowerCase().trim() : null;
    if (platform && !['default', 'youtube', 'telegram', 'bunny'].includes(platform)) {
      return res.status(400).json({ error: "Noto'g'ri video platformasi" });
    }
    var dbVal = (platform === 'default' || !platform) ? null : platform;
    await pool.query('UPDATE users SET video_platform = $1 WHERE id = $2', [dbVal, studentId]);
    return res.json({ ok: true, message: 'Talabaning video platformasi yangilandi', video_platform: dbVal });
  } catch (error) {
    console.error('SET VIDEO PLATFORM ERROR:', error);
    return res.status(500).json({ error: 'Video platformani yangilashda xato: ' + error.message });
  }
});

app.post('/api/admin/student/:id/access', requireAdmin, async function (req, res) {
  try {
    var studentResult = await pool.query(
      'SELECT id, telegram_id, access_until, access_started_at, access_expires_at, access_revoked_at FROM users WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    if (studentResult.rows.length === 0) return res.status(404).json({ error: 'Oquvchi topilmadi' });
    var student = studentResult.rows[0];

    var action = req.body.action; // 'grant_1year', 'revoke', or custom date in access_until
    var accessUntil = req.body.access_until;

    var newAccessUntil = null;
    var newAccessStartedAt = student.access_started_at || new Date();
    var isGrantingOrExtending = false;

    if (action === 'grant_1year') {
      isGrantingOrExtending = true;
      newAccessStartedAt = new Date();
      // 1 yil = 365 kun
      newAccessUntil = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    } else if (action === 'revoke') {
      isGrantingOrExtending = false;
    } else if (accessUntil) {
      newAccessUntil = new Date(accessUntil);
      isGrantingOrExtending = newAccessUntil > new Date();
      if (isGrantingOrExtending && !student.access_started_at) {
        newAccessStartedAt = new Date();
      }
    } else {
      return res.status(400).json({ error: 'Amal (action) yoki access_until sanasi kiritilishi shart' });
    }

    var wasAlreadyActive = Boolean(student.access_expires_at && new Date(student.access_expires_at) > new Date() && !student.access_revoked_at);
    var studentTelegramId = student.telegram_id;

    if (isGrantingOrExtending) {
      await pool.query(
        'UPDATE users SET access_until = $1, access_expires_at = $1, access_started_at = $2, access_revoked_at = NULL WHERE id = $3',
        [newAccessUntil, newAccessStartedAt, req.params.id]
      );

      await pool.query(
        "UPDATE payment_requests SET status = 'approved', approved_at = NOW() WHERE user_id = $1 AND status = 'pending'",
        [req.params.id]
      );
      console.log('STUDENT ACCESS GRANTED (1 year / extended): user_id=' + req.params.id);

      if (studentTelegramId) {
        botModule.sendAccessGrantedMessage(studentTelegramId, newAccessUntil, wasAlreadyActive).catch(function (e) {
          console.warn('Access granted xabari yuborilmadi:', e.message);
        });
      }
    } else {
      // Kirish huquqi bekor qilinadi (Revoked)
      await pool.query(
        'UPDATE users SET access_until = NULL, access_expires_at = NOW(), access_revoked_at = NOW(), active_device_id = NULL, device_last_seen = NULL WHERE id = $1',
        [req.params.id]
      );
      await pool.query('DELETE FROM progress WHERE user_id = $1', [req.params.id]);
      await pool.query('DELETE FROM module_results WHERE user_id = $1', [req.params.id]);
      await pool.query('DELETE FROM module_access_grants WHERE user_id = $1', [req.params.id]);
      await pool.query('DELETE FROM practice_submissions WHERE user_id = $1', [req.params.id]);
      await pool.query('DELETE FROM course_completions WHERE user_id = $1', [req.params.id]);
      await pool.query(
        "UPDATE payment_requests SET status = 'cancelled' WHERE user_id = $1 AND status = 'pending'",
        [req.params.id]
      );

      console.log('STUDENT ACCESS REVOKED: user_id=' + req.params.id);

      if (studentTelegramId) {
        botModule.sendAccessLimitedMessage(studentTelegramId).catch(function (e) {
          console.warn('Access limited xabari yuborilmadi:', e.message);
        });
      }
    }

    var updatedStudentRes = await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    var updatedStudent = updatedStudentRes.rows[0];
    var accState = getUserAccessState(updatedStudent);

    return res.json({
      ok: true,
      message: isGrantingOrExtending ? '1 yillik kirish huquqi berildi' : 'Kirish huquqi bekor qilindi (Revoked)',
      access_state: accState.state,
      access_started_at: accState.started_at,
      access_expires_at: accState.expires_at,
      days_left: accState.days_left
    });
  } catch (error) {
    console.error('ADMIN STUDENT ACCESS ERROR:', error);
    return res.status(500).json({ error: 'Kirish huquqini berishda xato' });
  }
});

// ======================================================
// ADMIN MODULE ACCESS GRANTS (ketma-ketlikdan tashqari alohida ruxsat)
// ======================================================

app.post('/api/admin/module-access/set', requireAdmin, async function (req, res) {
  try {
    var userId = Number(req.body.user_id);
    var moduleIds = Array.isArray(req.body.module_ids) ? req.body.module_ids.map(Number) : [];

    if (!userId) return res.status(400).json({ error: 'user_id majburiy' });

    var courseId = req.body.course_id ? Number(req.body.course_id) : null;

    if (courseId) {
      // Faqat shu kursga tegishli grantlarni almashtiramiz, boshqa kurslarnikiga tegmaymiz
      await pool.query(
        'DELETE FROM module_access_grants WHERE user_id = $1 AND module_id IN (SELECT id FROM modules WHERE course_id = $2)',
        [userId, courseId]
      );
    } else {
      await pool.query('DELETE FROM module_access_grants WHERE user_id = $1', [userId]);
    }

    for (var i = 0; i < moduleIds.length; i++) {
      await pool.query(
        'INSERT INTO module_access_grants (user_id, module_id) VALUES ($1, $2) ON CONFLICT (user_id, module_id) DO NOTHING',
        [userId, moduleIds[i]]
      );
    }

    return res.json({ ok: true, message: 'Modul ruxsatlari yangilandi' });
  } catch (error) {
    console.error('MODULE ACCESS SET ERROR:', error);
    return res.status(500).json({ error: 'Modul ruxsatlarini saqlashda xato' });
  }
});

// ======================================================
// ADMIN MODULES
// ======================================================

app.post('/api/admin/modules', requireAdmin, async function (req, res) {
  try {
    var courseId = req.body.course_id;
    var query = 'SELECT m.id, m.title, m.description, m.order_index, m.course_id, COALESCE(m.is_visible, true) AS is_visible, COUNT(l.id)::int AS lesson_count FROM modules m LEFT JOIN lessons l ON l.module_id = m.id';
    var params = [];
    if (courseId) {
      query += ' WHERE m.course_id = $1';
      params.push(Number(courseId));
    }
    query += ' GROUP BY m.id ORDER BY m.order_index ASC, m.id ASC';
    var result = await pool.query(query, params);
    return res.json({ ok: true, modules: result.rows });
  } catch (error) {
    console.error('ADMIN MODULES ERROR:', error);
    return res.status(500).json({ error: 'Modullarni olishda xato' });
  }
});

// ======================================================
// ADD MODULE
// ======================================================

app.post('/api/admin/modules/add', requireAdmin, async function (req, res) {
  try {
    var courseId = req.body.course_id;
    var title = String(req.body.title || '').trim();
    var description = String(req.body.description || '').trim();

    if (!courseId) return res.status(400).json({ error: 'Kurs tanlanishi majburiy' });
    if (!title) return res.status(400).json({ error: 'Modul nomi majburiy' });

    var courseCheck = await pool.query('SELECT id FROM courses WHERE id = $1 LIMIT 1', [Number(courseId)]);
    if (courseCheck.rows.length === 0) return res.status(404).json({ error: 'Kurs topilmadi' });

    var result = await pool.query(
      'INSERT INTO modules (course_id, title, description, order_index) VALUES ($1, $2, $3, (SELECT COALESCE(MAX(order_index), 0) + 1 FROM modules WHERE course_id = $1)) RETURNING *',
      [Number(courseId), title, description || null]
    );

    console.log('MODULE ADDED: ' + result.rows[0].id);
    return res.json({ ok: true, message: 'Modul qoshildi', module: result.rows[0] });
  } catch (error) {
    console.error('ADD MODULE ERROR:', error);
    return res.status(500).json({ error: 'Modul qoshishda xato' });
  }
});

// ======================================================
// UPDATE MODULE
// ======================================================

app.post('/api/admin/modules/:id/update', requireAdmin, async function (req, res) {
  try {
    var title = String(req.body.title || '').trim();
    var orderIndex = req.body.order_index;
    var hasDescription = req.body.description !== undefined;
    var description = hasDescription ? String(req.body.description || '').trim() : null;

    if (!title) return res.status(400).json({ error: 'Modul nomi majburiy' });
    if (orderIndex === undefined || orderIndex === null) return res.status(400).json({ error: 'Tartib raqami majburiy' });

    var result = hasDescription
      ? await pool.query(
          'UPDATE modules SET title = $1, description = $2, order_index = $3 WHERE id = $4 RETURNING *',
          [title, description || null, Number(orderIndex), req.params.id]
        )
      : await pool.query(
          'UPDATE modules SET title = $1, order_index = $2 WHERE id = $3 RETURNING *',
          [title, Number(orderIndex), req.params.id]
        );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Modul topilmadi' });

    return res.json({ ok: true, message: 'Modul yangilandi', module: result.rows[0] });
  } catch (error) {
    console.error('UPDATE MODULE ERROR:', error);
    return res.status(500).json({ error: 'Modulni yangilashda xato' });
  }
});

// ======================================================
// MODULNI O'QUVCHILARGA KO'RSATISH / YASHIRISH
// ======================================================
// Yashirin modul (va darsi yo'q modul) o'quvchilarga ro'yxatda ham, darsga kirishda ham ko'rinmaydi; admin hammasini ko'radi.

app.post('/api/admin/modules/:id/visibility', requireAdmin, async function (req, res) {
  try {
    var visible = parseOptionalBool(req.body.is_visible);
    if (visible === null) return res.status(400).json({ error: 'is_visible true yoki false bo\'lishi kerak' });
    var result = await pool.query(
      'UPDATE modules SET is_visible = $1 WHERE id = $2 RETURNING id, title, is_visible, (SELECT COUNT(*)::int FROM lessons WHERE module_id = modules.id) AS lesson_count',
      [visible, Number(req.params.id)]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Modul topilmadi' });
    console.log('MODULE VISIBILITY: ' + req.params.id + ' -> ' + visible + ' (admin ' + req.admin.telegram_id + ')');
    return res.json({ ok: true, module: result.rows[0] });
  } catch (error) {
    console.error('MODULE VISIBILITY ERROR:', error);
    return res.status(500).json({ error: 'Modul ko\'rinishini saqlashda xato' });
  }
});

// ======================================================
// DELETE MODULE
// ======================================================

app.post('/api/admin/modules/:id/delete', requireAdmin, async function (req, res) {
  try {
    var moduleId = Number(req.params.id);
    var moduleResult = await pool.query('SELECT id FROM modules WHERE id = $1 LIMIT 1', [moduleId]);
    if (moduleResult.rows.length === 0) return res.status(404).json({ error: 'Modul topilmadi' });

    // Delete all related data
    var lessonsResult = await pool.query('SELECT id FROM lessons WHERE module_id = $1', [moduleId]);
    var lessonIds = lessonsResult.rows.map(function (r) { return r.id; });

    if (lessonIds.length > 0) {
      await pool.query('DELETE FROM progress WHERE lesson_id = ANY($1)', [lessonIds]);
      await pool.query('DELETE FROM lesson_files WHERE lesson_id = ANY($1)', [lessonIds]);
      await pool.query('DELETE FROM lessons WHERE module_id = $1', [moduleId]);
    }

    await pool.query('DELETE FROM module_tests WHERE module_id = $1', [moduleId]);
    await pool.query('DELETE FROM module_results WHERE module_id = $1', [moduleId]);
    await pool.query('DELETE FROM modules WHERE id = $1', [moduleId]);

    console.log('MODULE DELETED: ' + moduleId);
    return res.json({ ok: true, message: 'Modul ochirildi' });
  } catch (error) {
    console.error('DELETE MODULE ERROR:', error);
    return res.status(500).json({ error: 'Modulni ochirishda xato' });
  }
});

// ======================================================
// ADMIN MODULE LESSONS
// ======================================================

app.post('/api/admin/module/:id/lessons', requireAdmin, async function (req, res) {
  try {
    var moduleResult = await pool.query(
      'SELECT id, title, order_index FROM modules WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    if (moduleResult.rows.length === 0) return res.status(404).json({ error: 'Modul topilmadi' });

    var result = await pool.query(
      'SELECT l.id, l.module_id, l.title, l.order_index, l.youtube_url, l.task_text, l.is_free, l.bunny_video_id, l.warning_text, COUNT(lf.id)::int AS file_count FROM lessons l LEFT JOIN lesson_files lf ON lf.lesson_id = l.id WHERE l.module_id = $1 GROUP BY l.id ORDER BY l.order_index ASC, l.id ASC',
      [req.params.id]
    );

    return res.json({ ok: true, module: moduleResult.rows[0], lessons: result.rows });
  } catch (error) {
    console.error('ADMIN MODULE LESSONS ERROR:', error);
    return res.status(500).json({ error: 'Darslarni olishda xato' });
  }
});

// ======================================================
// CREATE LESSON
// ======================================================

app.post('/api/admin/lesson', requireAdmin, async function (req, res) {
  try {
    var moduleId = req.body.module_id;
    var title = req.body.title;
    var fileName = req.body.file_name;
    var fileUrl = req.body.file_url;

    if (!moduleId || !title) {
      return res.status(400).json({ error: 'Modul va dars nomi majburiy' });
    }

    var moduleResult = await pool.query('SELECT id FROM modules WHERE id = $1 LIMIT 1', [moduleId]);
    if (moduleResult.rows.length === 0) return res.status(404).json({ error: 'Modul topilmadi' });

    // Tartib raqami avtomatik: shu moduldagi eng oxirgi dars raqamidan keyingisi
    var maxOrderResult = await pool.query(
      'SELECT COALESCE(MAX(order_index), 0) AS max_order FROM lessons WHERE module_id = $1',
      [moduleId]
    );
    var orderIndex = Number(maxOrderResult.rows[0].max_order) + 1;

    var tgChatId = req.body.telegram_chat_id || null;
    var tgMsgId = req.body.telegram_message_id ? parseInt(req.body.telegram_message_id, 10) : null;
    var tgFileId = req.body.telegram_file_id || null;
    if (req.body.telegram_url) {
      var parsedTg = parseTelegramVideoSource(req.body.telegram_url);
      if (parsedTg) {
        if (parsedTg.file_id) {
          tgFileId = parsedTg.file_id;
        } else {
          tgChatId = parsedTg.chat_id;
          tgMsgId = parsedTg.message_id;
        }
      }
    }

    var result = await pool.query(
      'INSERT INTO lessons (module_id, title, order_index, youtube_url, task_text, is_free, bunny_video_id, warning_text, telegram_chat_id, telegram_message_id, telegram_file_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *',
      [Number(moduleId), title.trim(), orderIndex, req.body.youtube_url || null, req.body.task_text || null, Boolean(req.body.is_free), req.body.bunny_video_id || null, req.body.warning_text || null, tgChatId, tgMsgId, tgFileId]
    );

    var createdLesson = result.rows[0];

    // Agar dars yaratilayotganda fayl ham berilgan bo'lsa, birdaniga biriktiramiz
    if (fileName && fileUrl && String(fileName).trim() && String(fileUrl).trim()) {
      await pool.query(
        'INSERT INTO lesson_files (lesson_id, file_name, file_url) VALUES ($1, $2, $3)',
        [createdLesson.id, String(fileName).trim(), String(fileUrl).trim()]
      );
    }

    return res.json({ ok: true, message: 'Dars muvaffaqiyatli yaratildi', lesson: createdLesson });
  } catch (error) {
    console.error('CREATE LESSON ERROR:', error);
    return res.status(500).json({ error: 'Dars yaratishda server xatosi: ' + error.message });
  }
});

// ======================================================
// UPDATE LESSON
// ======================================================

app.post('/api/admin/lesson/:id/update', requireAdmin, async function (req, res) {
  try {
    var existingResult = await pool.query('SELECT * FROM lessons WHERE id = $1 LIMIT 1', [req.params.id]);
    if (existingResult.rows.length === 0) return res.status(404).json({ error: 'Dars topilmadi' });
    var existing = existingResult.rows[0];

    var rawModId = req.body.module_id;
    var moduleId = (rawModId !== undefined && rawModId !== null && Number(rawModId) > 0)
      ? Number(rawModId)
      : existing.module_id;

    // Agar berilgan modul bazada bo'lmasa, mavjud modulni saqlab qolish
    var modCheck = await pool.query('SELECT id FROM modules WHERE id = $1 LIMIT 1', [moduleId]);
    if (modCheck.rows.length === 0) {
      moduleId = existing.module_id;
    }
    var title = req.body.title ? String(req.body.title).trim() : existing.title;
    var orderIndex = req.body.order_index !== undefined ? Number(req.body.order_index) : existing.order_index;
    var youtubeUrl = req.body.youtube_url !== undefined ? (req.body.youtube_url || null) : existing.youtube_url;
    var bunnyVideoId = req.body.bunny_video_id !== undefined ? (req.body.bunny_video_id || null) : existing.bunny_video_id;
    var taskText = req.body.task_text !== undefined ? (req.body.task_text || null) : existing.task_text;
    var warningText = req.body.warning_text !== undefined ? (req.body.warning_text || null) : existing.warning_text;
    var isFree = req.body.is_free !== undefined ? Boolean(req.body.is_free) : existing.is_free;

    var duplicateResult = await pool.query(
      'SELECT id FROM lessons WHERE module_id = $1 AND order_index = $2 AND id <> $3 LIMIT 1',
      [moduleId, orderIndex, Number(req.params.id)]
    );
    if (duplicateResult.rows.length > 0) {
      return res.status(400).json({ error: 'Bu modulda ushbu tartib raqamli boshqa dars mavjud' });
    }

    var tgChatId = existing.telegram_chat_id;
    var tgMsgId = existing.telegram_message_id;
    var tgFileId = existing.telegram_file_id;

    if (req.body.telegram_url !== undefined) {
      if (req.body.telegram_url && String(req.body.telegram_url).trim()) {
        var parsedTg = parseTelegramVideoSource(req.body.telegram_url);
        if (parsedTg) {
          if (parsedTg.file_id) {
            tgFileId = parsedTg.file_id;
            tgChatId = null;
            tgMsgId = null;
          } else {
            if (tgChatId !== parsedTg.chat_id || tgMsgId !== parsedTg.message_id) {
              tgFileId = null; // Reset cached file_id if source post changed
            }
            tgChatId = parsedTg.chat_id;
            tgMsgId = parsedTg.message_id;
          }
        }
      } else {
        tgChatId = null;
        tgMsgId = null;
        tgFileId = null;
      }
    } else {
      if (req.body.telegram_file_id !== undefined) tgFileId = req.body.telegram_file_id || null;
      if (req.body.telegram_chat_id !== undefined) tgChatId = req.body.telegram_chat_id || null;
      if (req.body.telegram_message_id !== undefined) tgMsgId = req.body.telegram_message_id ? parseInt(req.body.telegram_message_id, 10) : null;
      if (tgChatId !== existing.telegram_chat_id || tgMsgId !== existing.telegram_message_id) {
        tgFileId = null;
      }
    }

    var result = await pool.query(
      'UPDATE lessons SET module_id = $1, title = $2, order_index = $3, youtube_url = $4, task_text = $5, is_free = $6, bunny_video_id = $7, warning_text = $8, telegram_chat_id = $9, telegram_message_id = $10, telegram_file_id = $11 WHERE id = $12 RETURNING *',
      [moduleId, title, orderIndex, youtubeUrl, taskText, isFree, bunnyVideoId, warningText, tgChatId, tgMsgId, tgFileId, Number(req.params.id)]
    );

    // Agar yangilayotganda yangi fayl ham kiritilgan bo'lsa
    var fileName = req.body.file_name;
    var fileUrl = req.body.file_url;
    if (fileName && fileUrl && String(fileName).trim() && String(fileUrl).trim()) {
      await pool.query(
        'INSERT INTO lesson_files (lesson_id, file_name, file_url) VALUES ($1, $2, $3)',
        [Number(req.params.id), String(fileName).trim(), String(fileUrl).trim()]
      );
    }

    return res.json({ ok: true, message: 'Dars muvaffaqiyatli yangilandi', lesson: result.rows[0] });
  } catch (error) {
    console.error('UPDATE LESSON ERROR:', error);
    return res.status(500).json({ error: 'Darsni yangilashda xato: ' + error.message });
  }
});

// ======================================================
// DELETE LESSON
// ======================================================


// ======================================================
// ADMIN TELEGRAM VIDEO VALIDATION
// ======================================================

app.post('/api/admin/telegram/check-video', requireAdmin, async function (req, res) {
  try {
    var rawInput = req.body.telegram_url || req.body.url || '';
    var parsed = parseTelegramVideoSource(rawInput);
    if (!parsed) {
      if (req.body.chat_id && req.body.message_id) {
        parsed = {
          chat_id: String(req.body.chat_id).trim(),
          message_id: parseInt(req.body.message_id, 10)
        };
      }
    }
    if (!parsed) {
      return res.status(400).json({
        ok: false,
        error: "Telegram havolasi noto'g'ri kiritildi",
        hint: "Namuna: https://t.me/c/1234567890/45 yoki https://t.me/kanal_nomi/45"
      });
    }

    // 1. Bot haqidagi ma'lumotni olish
    var botMe = null;
    var botUsername = '@bot';
    try {
      botMe = await tgApi('getMe', {});
      if (botMe && botMe.result && botMe.result.username) {
        botUsername = '@' + botMe.result.username;
      }
    } catch (e) {}

    // 2. Avval kanal/guruh mavjudligini va bot a'zoligini tekshiramiz
    var chatInfo = null;
    try {
      chatInfo = await tgApi('getChat', { chat_id: parsed.chat_id });
    } catch (e) {}

    if (!chatInfo || !chatInfo.ok || !chatInfo.result) {
      var tgDesc = (chatInfo && chatInfo.description) || '';
      return res.json({
        ok: false,
        error: "Bot kanal/guruhni topa olmadi",
        details: tgDesc,
        hint: "Telegram kanalingizga kiring -> Sozlamalar -> Administratorlar -> " + botUsername + " ni ADMIN qilib qo'shing.",
        parsed: parsed,
        bot_username: botUsername
      });
    }

    var channelTitle = chatInfo.result.title || chatInfo.result.username || 'Telegram kanali';

    // 3. Postdagi videoni tekshiramiz
    var recipientChatId = (req.user && req.user.telegram_id) || ADMIN_TELEGRAM_ID;

    var r = null;
    try {
      r = await tgApi('forwardMessage', {
        chat_id: recipientChatId,
        from_chat_id: parsed.chat_id,
        message_id: parsed.message_id
      });
    } catch (e) {}

    // Agar forward qilish taqiqlangan bo'lsa (Protect content) yoki boshqa xato bo'lsa
    if (!r || !r.ok || !r.result) {
      var fwdError = (r && r.description) || '';

      // Agar bot adminga xabar yuborolmasa (admin botga /start bosmagan)
      if (/chat not found|bot was blocked|user is deactivated/i.test(fwdError)) {
        return res.json({
          ok: false,
          error: "Bot sizning shaxsiy Telegramingizga xabar yubora olmadi",
          details: fwdError,
          hint: "Iltimos, avval Telegramda " + botUsername + " ga kiring va /start tugmasini bosing.",
          parsed: parsed,
          channel_title: channelTitle
        });
      }

      // Agar kanal posti topilmasa
      if (/message.*not found/i.test(fwdError)) {
        return res.json({
          ok: false,
          error: "Kanalda #" + parsed.message_id + " raqamli post topilmadi",
          details: fwdError,
          hint: "Post raqami to'g'riligini yoki kanal ichida post o'chirilmaganini tekshiring.",
          parsed: parsed,
          channel_title: channelTitle
        });
      }

      // Agar kontent himoyalangan bo'lsa (Protected content), kanal mavjud va bot admin ekanligi ma'lum!
      if (/can't be forwarded|protected/i.test(fwdError)) {
        return res.json({
          ok: true,
          chat_id: parsed.chat_id,
          message_id: parsed.message_id,
          channel_title: channelTitle,
          file_name: "Himoyalangan video (Kanal: " + channelTitle + ")",
          file_size: 0,
          protected_content: true,
          message: "✓ Kanal tasdiqlandi: \"" + channelTitle + "\" (Post #" + parsed.message_id + ")"
        });
      }

      return res.json({
        ok: false,
        error: "Xabarni olishda xatolik yuz berdi",
        details: fwdError,
        hint: botUsername + " kanalga admin qilinganini va post mavjudligini tekshiring.",
        parsed: parsed,
        channel_title: channelTitle
      });
    }

    var fMsg = r.result;
    var media = fMsg.video || fMsg.document || fMsg.animation || null;
    var fileSize = media ? (media.file_size || 0) : 0;
    var fileName = (media && (media.file_name || (fMsg.video ? 'Video fayl' : 'Fayl'))) || 'Telegram video';

    // Xabarni darhol o'chirib tozalash
    try {
      await tgApi('deleteMessage', {
        chat_id: recipientChatId,
        message_id: fMsg.message_id
      });
    } catch (e) {}

    if (!media) {
      return res.json({
        ok: false,
        error: "Ushbu postda video fayl topilmadi",
        hint: "Kiritilgan post video formatda ekanligiga ishonch hosil qiling.",
        parsed: parsed,
        channel_title: channelTitle
      });
    }

    return res.json({
      ok: true,
      chat_id: parsed.chat_id,
      message_id: parsed.message_id,
      channel_title: channelTitle,
      file_size: fileSize,
      file_name: fileName,
      file_id: media ? media.file_id : null,
      has_video: Boolean(fMsg.video || (fMsg.document && fMsg.document.mime_type && fMsg.document.mime_type.startsWith('video/')))
    });
  } catch (error) {
    console.error('CHECK TELEGRAM VIDEO ERROR:', error);
    return res.status(500).json({ ok: false, error: 'Telegram videoni tekshirishda server xatosi: ' + error.message });
  }
});

app.post('/api/admin/lesson/:id/delete', requireAdmin, async function (req, res) {
  try {
    var lessonId = Number(req.params.id);
    var lessonResult = await pool.query('SELECT id FROM lessons WHERE id = $1 LIMIT 1', [lessonId]);
    if (lessonResult.rows.length === 0) return res.status(404).json({ error: 'Dars topilmadi' });

    await pool.query('DELETE FROM progress WHERE lesson_id = $1', [lessonId]);
    await pool.query('DELETE FROM lesson_files WHERE lesson_id = $1', [lessonId]);
    await pool.query('DELETE FROM lessons WHERE id = $1', [lessonId]);

    return res.json({ ok: true, message: 'Dars ochirildi' });
  } catch (error) {
    console.error('DELETE LESSON ERROR:', error);
    return res.status(500).json({ error: 'Darsni ochirishda xato' });
  }
});

// ======================================================
// GET LESSON FILES
// ======================================================

app.post('/api/admin/lesson/:id', requireAdmin, async function (req, res) {
  try {
    var result = await pool.query(
      'SELECT id, module_id, title, order_index, youtube_url, bunny_video_id, task_text, warning_text, is_free, telegram_chat_id, telegram_message_id, telegram_file_id FROM lessons WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Dars topilmadi' });
    return res.json({ ok: true, lesson: result.rows[0] });
  } catch (error) {
    console.error('ADMIN LESSON DETAIL ERROR:', error);
    return res.status(500).json({ error: 'Darsni olishda xato' });
  }
});

app.post('/api/admin/lesson/:id/files', requireAdmin, async function (req, res) {
  try {
    var lessonResult = await pool.query('SELECT id, title FROM lessons WHERE id = $1 LIMIT 1', [req.params.id]);
    if (lessonResult.rows.length === 0) return res.status(404).json({ error: 'Dars topilmadi' });

    var result = await pool.query(
      'SELECT id, lesson_id, file_name, file_url FROM lesson_files WHERE lesson_id = $1 ORDER BY id ASC',
      [req.params.id]
    );

    return res.json({ ok: true, lesson: lessonResult.rows[0], files: result.rows });
  } catch (error) {
    console.error('GET FILES ERROR:', error);
    return res.status(500).json({ error: 'Materiallarni olishda xato' });
  }
});

// ======================================================
// ADD LESSON FILE
// ======================================================

app.post('/api/admin/lesson/:id/files/add', requireAdmin, async function (req, res) {
  try {
    var fileName = req.body.file_name;
    var fileUrl = req.body.file_url;
    if (!fileName || !fileUrl) return res.status(400).json({ error: 'file_name va file_url majburiy' });

    var lessonResult = await pool.query('SELECT id FROM lessons WHERE id = $1 LIMIT 1', [req.params.id]);
    if (lessonResult.rows.length === 0) return res.status(404).json({ error: 'Dars topilmadi' });

    var result = await pool.query(
      'INSERT INTO lesson_files (lesson_id, file_name, file_url) VALUES ($1, $2, $3) RETURNING *',
      [Number(req.params.id), fileName.trim(), fileUrl.trim()]
    );

    return res.json({ ok: true, message: 'Material qoshildi', file: result.rows[0] });
  } catch (error) {
    console.error('ADD FILE ERROR:', error);
    return res.status(500).json({ error: 'Material qoshishda xato' });
  }
});

// ======================================================
// UPDATE LESSON FILE
// ======================================================

app.post('/api/admin/file/:id/update', requireAdmin, async function (req, res) {
  try {
    var fileName = req.body.file_name;
    var fileUrl = req.body.file_url;
    if (!fileName || !fileUrl) return res.status(400).json({ error: 'file_name va file_url majburiy' });

    var result = await pool.query(
      'UPDATE lesson_files SET file_name = $1, file_url = $2 WHERE id = $3 RETURNING *',
      [fileName.trim(), fileUrl.trim(), Number(req.params.id)]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Material topilmadi' });

    return res.json({ ok: true, message: 'Material yangilandi', file: result.rows[0] });
  } catch (error) {
    console.error('UPDATE FILE ERROR:', error);
    return res.status(500).json({ error: 'Materialni yangilashda xato' });
  }
});

// ======================================================
// DELETE LESSON FILE
// ======================================================

app.post('/api/admin/file/:id/delete', requireAdmin, async function (req, res) {
  try {
    var result = await pool.query(
      'DELETE FROM lesson_files WHERE id = $1 RETURNING id',
      [Number(req.params.id)]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Material topilmadi' });

    return res.json({ ok: true, message: 'Material ochirildi' });
  } catch (error) {
    console.error('DELETE FILE ERROR:', error);
    return res.status(500).json({ error: 'Materialni ochirishda xato' });
  }
});

// ======================================================
// ADMIN LIST
// ======================================================

app.post('/api/admin/admins', requireAdmin, requireSuperAdmin, async function (req, res) {
  try {
    var result = await pool.query(
      'SELECT id, telegram_id, first_name, role, created_at FROM admins ORDER BY created_at ASC NULLS FIRST, id ASC'
    );

    var admins = result.rows.map(function (admin) {
      return {
        id: admin.id, telegram_id: admin.telegram_id.toString(),
        first_name: admin.first_name || '', role: admin.role, created_at: admin.created_at
      };
    });

    var mainAdminExists = admins.some(function (admin) {
      return String(admin.telegram_id) === String(ADMIN_TELEGRAM_ID);
    });

    if (!mainAdminExists) {
      admins.unshift({
        id: null, telegram_id: String(ADMIN_TELEGRAM_ID),
        first_name: 'Super Admin', role: 'super_admin', created_at: null
      });
    }

    return res.json({ ok: true, admins: admins });
  } catch (error) {
    console.error('ADMIN LIST ERROR:', error);
    return res.status(500).json({ error: 'Adminlarni olishda xato' });
  }
});

// ======================================================
// ADD ADMIN
// ======================================================

app.post('/api/admin/admins/add', requireAdmin, requireSuperAdmin, async function (req, res) {
  try {
    var telegramId = String(req.body.telegram_id || '').trim();
    var firstName = String(req.body.first_name || '').trim();
    var requestedRole = String(req.body.role || 'admin').trim();

    if (!telegramId) return res.status(400).json({ error: 'Telegram ID majburiy' });
    if (!/^\d+$/.test(telegramId)) return res.status(400).json({ error: 'Telegram ID faqat raqamlardan iborat bolishi kerak' });

    var selectedRole = requestedRole === 'super_admin' ? 'super_admin' : 'admin';

    if (telegramId === String(ADMIN_TELEGRAM_ID)) {
      return res.status(400).json({ error: 'Bu Telegram ID allaqachon asosiy Super Admin hisoblanadi' });
    }

    var result = await pool.query(
      'INSERT INTO admins (telegram_id, first_name, role) VALUES ($1, $2, $3) ON CONFLICT (telegram_id) DO UPDATE SET first_name = EXCLUDED.first_name, role = EXCLUDED.role RETURNING id, telegram_id, first_name, role, created_at',
      [telegramId, firstName, selectedRole]
    );

    var admin = result.rows[0];
    console.log('ADMIN ADDED/UPDATED: ' + admin.telegram_id + ' ROLE: ' + admin.role);

    return res.json({
      ok: true, message: 'Admin muvaffaqiyatli qoshildi',
      admin: {
        id: admin.id, telegram_id: admin.telegram_id.toString(),
        first_name: admin.first_name || '', role: admin.role, created_at: admin.created_at
      }
    });
  } catch (error) {
    console.error('ADD ADMIN ERROR:', error);
    if (error.code === '23505') {
      return res.status(400).json({ error: 'Bu Telegram ID bilan admin allaqachon mavjud' });
    }
    return res.status(500).json({ error: 'Admin qoshishda xato: ' + error.message });
  }
});

// ======================================================
// DELETE ADMIN
// ======================================================

app.post('/api/admin/admins/:id/delete', requireAdmin, requireSuperAdmin, async function (req, res) {
  try {
    var adminId = Number(req.params.id);
    if (!Number.isInteger(adminId) || adminId <= 0) {
      return res.status(400).json({ error: 'Admin ID notogri' });
    }

    var targetResult = await pool.query(
      'SELECT id, telegram_id, first_name, role FROM admins WHERE id = $1 LIMIT 1',
      [adminId]
    );
    var target = targetResult.rows[0];
    if (!target) return res.status(404).json({ error: 'Admin topilmadi' });

    var targetTelegramId = String(target.telegram_id);
    if (targetTelegramId === String(ADMIN_TELEGRAM_ID)) {
      return res.status(400).json({ error: 'Asosiy Super Adminni ochirib bolmaydi' });
    }
    if (target.role === 'super_admin') {
      return res.status(400).json({ error: 'Super Adminni ochirib bolmaydi' });
    }

    await pool.query('DELETE FROM admins WHERE id = $1', [adminId]);
    console.log('ADMIN DELETED: ' + targetTelegramId);

    return res.json({ ok: true, message: 'Admin ochirildi' });
  } catch (error) {
    console.error('DELETE ADMIN ERROR:', error);
    return res.status(500).json({ error: 'Adminni ochirishda xato: ' + error.message });
  }
});

// ======================================================
// ADMIN FAQS CRUD (Talab 2)
// ======================================================

app.post('/api/admin/faq/add', requireAdmin, async function (req, res) {
  try {
    var question = String(req.body.question || '').trim();
    var answer = String(req.body.answer || '').trim();
    var author = String(req.body.author || 'Admin').trim();

    if (!question || !answer) return res.status(400).json({ error: 'Savol va javob majburiy' });

    var result = await pool.query(
      'INSERT INTO faqs (question, answer, author, order_index) VALUES ($1, $2, $3, (SELECT COALESCE(MAX(order_index), 0) + 1 FROM faqs)) RETURNING *',
      [question, answer, author]
    );

    return res.json({ ok: true, faq: result.rows[0] });
  } catch (error) {
    console.error('ADD FAQ ERROR:', error);
    return res.status(500).json({ error: 'Savol qo‘shishda xatolik' });
  }
});

app.post('/api/admin/faq/:id/update', requireAdmin, async function (req, res) {
  try {
    var question = String(req.body.question || '').trim();
    var answer = String(req.body.answer || '').trim();
    var author = String(req.body.author || 'Admin').trim();

    if (!question || !answer) return res.status(400).json({ error: 'Savol va javob majburiy' });

    var result = await pool.query(
      'UPDATE faqs SET question = $1, answer = $2, author = $3 WHERE id = $4 RETURNING *',
      [question, answer, author, Number(req.params.id)]
    );

    return res.json({ ok: true, faq: result.rows[0] });
  } catch (error) {
    console.error('UPDATE FAQ ERROR:', error);
    return res.status(500).json({ error: 'Savolni yangilashda xato' });
  }
});

app.post('/api/admin/faq/:id/delete', requireAdmin, async function (req, res) {
  try {
    await pool.query('DELETE FROM faqs WHERE id = $1', [Number(req.params.id)]);
    return res.json({ ok: true, message: 'Savol o‘chirildi' });
  } catch (error) {
    console.error('DELETE FAQ ERROR:', error);
    return res.status(500).json({ error: 'Savolni o‘chirishda xato' });
  }
});

// ======================================================
// ADMIN COURSES CRUD (Talab 3)
// ======================================================

app.all(['/api/admin/courses'], requireAdmin, async function (req, res) {
  try {
    var result = await pool.query(
      'SELECT c.*, ' +
      'COUNT(DISTINCT m.id)::int AS module_count, ' +
      'COUNT(DISTINCT l.id)::int AS lesson_count ' +
      'FROM courses c ' +
      'LEFT JOIN modules m ON m.course_id = c.id ' +
      'LEFT JOIN lessons l ON l.module_id = m.id ' +
      'GROUP BY c.id ' +
      'ORDER BY c.order_index ASC, c.id ASC'
    );
    return res.json({ ok: true, courses: result.rows });
  } catch (error) {
    console.error('ADMIN COURSES LIST ERROR:', error);
    return res.status(500).json({ error: 'Kurslarni olishda xato' });
  }
});

app.post('/api/admin/courses/add', requireAdmin, async function (req, res) {
  try {
    var title = String(req.body.title || '').trim();
    var subtitle = String(req.body.subtitle || '').trim();
    var price = String(req.body.price || '1 500 000 so‘m').trim();
    var totalModules = Number(req.body.total_modules) || 0;
    var totalLessons = Number(req.body.total_lessons) || 0;
    var releaseDate = String(req.body.release_date || 'Qoralama').trim();
    var coverUrl = formatDirectImageUrl(String(req.body.cover_url || '').trim());
    var status = String(req.body.status || 'draft').trim();
    if (status === 'published' || status === 'active') status = 'published';
    else if (status === 'in_progress') status = 'in_progress';
    else status = 'draft';
    var categories = Array.isArray(req.body.categories) && req.body.categories.length
      ? req.body.categories.map(function (c) { return String(c).trim(); }).filter(Boolean)
      : ['Boshqa'];
    var category = categories[0];
    var discountPrice = req.body.discount_price ? String(req.body.discount_price).trim() : null;
    var discountUntil = req.body.discount_until ? new Date(req.body.discount_until) : null;

    // Bepul belgisi: admin aniq tanlagan bo'lsa shu, aks holda faqat narx aniq "0" bo'lsa bepul
    var isFreeFlag = parseOptionalBool(req.body.is_free);
    if (isFreeFlag === null) isFreeFlag = isPriceExplicitlyZero(price);

    if (!title) return res.status(400).json({ error: 'Kurs nomi majburiy' });

    var result = await pool.query(
      'INSERT INTO courses (title, subtitle, price, total_modules, total_lessons, release_date, cover_url, status, category, categories, discount_price, discount_until, is_free, order_index) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, (SELECT COALESCE(MAX(order_index), 0) + 1 FROM courses)) RETURNING *',
      [title, subtitle, price, totalModules, totalLessons, releaseDate, coverUrl, status, category, categories, discountPrice || null, discountUntil, isFreeFlag]
    );

    return res.json({ ok: true, course: result.rows[0] });
  } catch (error) {
    console.error('ADD COURSE ERROR:', error);
    return res.status(500).json({ error: 'Kurs qo‘shishda xato' });
  }
});

app.post('/api/admin/courses/:id/update', requireAdmin, async function (req, res) {
  try {
    var title = String(req.body.title || '').trim();
    var subtitle = String(req.body.subtitle || '').trim();
    var price = String(req.body.price || '').trim();
    var totalModules = Number(req.body.total_modules) || 0;
    var totalLessons = Number(req.body.total_lessons) || 0;
    var releaseDate = String(req.body.release_date || '').trim();
    var coverUrl = formatDirectImageUrl(String(req.body.cover_url || '').trim());
    var status = String(req.body.status || 'draft').trim();
    if (status === 'published' || status === 'active') status = 'published';
    else if (status === 'in_progress') status = 'in_progress';
    else status = 'draft';
    var categories = Array.isArray(req.body.categories) && req.body.categories.length
      ? req.body.categories.map(function (c) { return String(c).trim(); }).filter(Boolean)
      : ['Boshqa'];
    var category = categories[0];
    var discountPrice = req.body.discount_price ? String(req.body.discount_price).trim() : null;
    var discountUntil = req.body.discount_until ? new Date(req.body.discount_until) : null;

    if (!title) return res.status(400).json({ error: 'Kurs nomi majburiy' });

    var result = await pool.query(
      'UPDATE courses SET title = $1, subtitle = $2, price = $3, total_modules = $4, total_lessons = $5, release_date = $6, cover_url = $7, status = $8, category = $9, categories = $10, discount_price = $11, discount_until = $12, is_free = COALESCE($14, is_free) WHERE id = $13 RETURNING *',
      [title, subtitle, price, totalModules, totalLessons, releaseDate, coverUrl, status, category, categories, discountPrice || null, discountUntil, Number(req.params.id), parseOptionalBool(req.body.is_free)]
    );

    return res.json({ ok: true, course: result.rows[0] });
  } catch (error) {
    console.error('UPDATE COURSE ERROR:', error);
    return res.status(500).json({ error: 'Kursni yangilashda xato' });
  }
});

app.post('/api/admin/courses/:id/status', requireAdmin, async function (req, res) {
  try {
    var courseId = Number(req.params.id);
    var status = String(req.body.status || 'draft').trim();
    if (status === 'published' || status === 'active') status = 'published';
    else if (status === 'in_progress') status = 'in_progress';
    else status = 'draft';
    var result = await pool.query(
      'UPDATE courses SET status = $1 WHERE id = $2 RETURNING *',
      [status, courseId]
    );
    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Kurs topilmadi' });
    }
    return res.json({ ok: true, course: Object.assign({}, result.rows[0], { publication_status: courseStatusKind(result.rows[0].status) }) });
  } catch (error) {
    console.error('UPDATE COURSE STATUS ERROR:', error);
    return res.status(500).json({ error: 'Kurs holatini o‘zgartirishda xato' });
  }
});

app.post('/api/admin/courses/:id/delete', requireAdmin, async function (req, res) {
  try {
    await pool.query('DELETE FROM courses WHERE id = $1', [Number(req.params.id)]);
    return res.json({ ok: true, message: 'Kurs o‘chirildi' });
  } catch (error) {
    console.error('DELETE COURSE ERROR:', error);
    return res.status(500).json({ error: 'Kursni o‘chirishda xato' });
  }
});

app.post('/api/admin/courses/:id/toggle-home', requireAdmin, async function (req, res) {
  try {
    var id = Number(req.params.id);
    var courseRes = await pool.query('SELECT show_on_home FROM courses WHERE id = $1', [id]);
    if (courseRes.rows.length === 0) return res.status(404).json({ error: 'Kurs topilmadi' });
    var newState = !courseRes.rows[0].show_on_home;
    var result = await pool.query('UPDATE courses SET show_on_home = $1 WHERE id = $2 RETURNING *', [newState, id]);
    return res.json({ ok: true, course: result.rows[0] });
  } catch (error) {
    console.error('TOGGLE COURSE HOME ERROR:', error);
    return res.status(500).json({ error: 'Bosh sahifa holatini o‘zgartirishda xato' });
  }
});

// ======================================================
// ADMIN SETTINGS (Talab 1 & 5: Aloqa, Ijtimoiy Tarmoqlar & Rasm)
// ======================================================

app.post('/api/admin/settings/update', requireAdmin, async function (req, res) {
  try {
    var contactTelegram = String(req.body.contact_telegram || '').trim().replace(/^@/, '');
    var contactPhone = String(req.body.contact_phone || '').trim();
    var adminPhotoUrl = String(req.body.admin_photo_url || '').trim();
    var socialTelegram = String(req.body.social_telegram || '').trim();
    var socialInstagram = String(req.body.social_instagram || '').trim();
    var socialYoutube = String(req.body.social_youtube || '').trim();
    var socialChannel = String(req.body.social_channel || '').trim();

    if (adminPhotoUrl) {
      adminPhotoUrl = formatDirectImageUrl(adminPhotoUrl);
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'admin_photo_url\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [adminPhotoUrl]);
    }
    if (contactTelegram) {
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'contact_telegram\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [contactTelegram]);
    }
    if (contactPhone) {
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'contact_phone\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [contactPhone]);
    }
    if (socialTelegram) {
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'social_telegram\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [socialTelegram]);
    }
    if (socialInstagram) {
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'social_instagram\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [socialInstagram]);
    }
    if (socialYoutube) {
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'social_youtube\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [socialYoutube]);
    }
    if (socialChannel) {
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'social_channel\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [socialChannel]);
    }

    if (req.body.free_minicourse_title !== undefined) {
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'free_minicourse_title\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [String(req.body.free_minicourse_title).trim()]);
    }
    if (req.body.free_minicourse_subtitle !== undefined) {
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'free_minicourse_subtitle\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [String(req.body.free_minicourse_subtitle).trim()]);
    }
    if (req.body.free_minicourse_cover_url !== undefined) {
      var fmcCover = String(req.body.free_minicourse_cover_url || '').trim().slice(0, 1000);
      if (fmcCover && !/^https?:\/\//i.test(fmcCover)) fmcCover = '';
      await pool.query("INSERT INTO academy_settings (key, value) VALUES ('free_minicourse_cover_url', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [fmcCover]);
    }
    if (req.body.free_minicourse_points !== undefined) {
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'free_minicourse_points\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [String(req.body.free_minicourse_points).trim()]);
    }
    if (req.body.default_video_platform !== undefined) {
      var dPlatform = String(req.body.default_video_platform).toLowerCase().trim();
      if (['youtube', 'telegram', 'bunny'].includes(dPlatform)) {
        await pool.query("INSERT INTO academy_settings (key, value) VALUES ('default_video_platform', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [dPlatform]);
      }
    }
    if (req.body.free_minicourse_lesson_ids !== undefined) {
      await pool.query('INSERT INTO academy_settings (key, value) VALUES (\'free_minicourse_lesson_ids\', $1) ON CONFLICT (key) DO UPDATE SET value = $1', [String(req.body.free_minicourse_lesson_ids).trim()]);
    }

    return res.json({ ok: true, message: 'Sozlamalar saqlandi' });
  } catch (error) {
    console.error('SETTINGS UPDATE ERROR:', error);
    return res.status(500).json({ error: 'Sozlamalarni saqlashda xato' });
  }
});

// ======================================================
// SUPPORT CARDS API (FOYDALANUVCHILAR VA ADMIN BOSHQARUVI)
// ======================================================

// Ommaviy / Foydalanuvchi: Faol kartalar ro'yxati
app.get('/api/support-cards', async function (req, res) {
  try {
    var result = await pool.query(
      'SELECT id, card_type, card_number, cardholder_name, is_active FROM support_cards WHERE is_active = true ORDER BY id ASC'
    );
    return res.json({ success: true, cards: result.rows });
  } catch (error) {
    console.error('SUPPORT CARDS GET ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi' });
  }
});

// Admin: Barcha kartalar ro'yxati (faol va nofaol)
app.post('/api/admin/support-cards/list', requireAdmin, async function (req, res) {
  try {
    var result = await pool.query('SELECT * FROM support_cards ORDER BY id ASC');
    return res.json({ success: true, cards: result.rows });
  } catch (error) {
    console.error('ADMIN SUPPORT CARDS LIST ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi' });
  }
});

// Admin: Yangi karta qo'shish
app.post('/api/admin/support-cards/add', requireAdmin, async function (req, res) {
  try {
    var cardType = String(req.body.card_type || 'UZCARD').trim().toUpperCase();
    var cardNumber = String(req.body.card_number || '').trim();
    var cardholderName = String(req.body.cardholder_name || '').trim().toUpperCase();
    var isActive = req.body.is_active !== undefined ? Boolean(req.body.is_active) : true;

    if (!cardNumber) return res.status(400).json({ error: 'Karta raqamini kiriting' });
    if (!cardholderName) return res.status(400).json({ error: 'Karta egasini kiriting' });

    var result = await pool.query(
      'INSERT INTO support_cards (card_type, card_number, cardholder_name, is_active) VALUES ($1, $2, $3, $4) RETURNING *',
      [cardType, cardNumber, cardholderName, isActive]
    );
    return res.json({ success: true, card: result.rows[0] });
  } catch (error) {
    console.error('ADMIN SUPPORT CARDS ADD ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi' });
  }
});

// Admin: Karta ma'lumotlarini tahrirlash / saqlash
app.post('/api/admin/support-cards/:id/update', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'ID notogri' });

    var cardType = String(req.body.card_type || 'UZCARD').trim().toUpperCase();
    var cardNumber = String(req.body.card_number || '').trim();
    var cardholderName = String(req.body.cardholder_name || '').trim().toUpperCase();
    var isActive = req.body.is_active !== undefined ? Boolean(req.body.is_active) : true;

    if (!cardNumber) return res.status(400).json({ error: 'Karta raqamini kiriting' });
    if (!cardholderName) return res.status(400).json({ error: 'Karta egasini kiriting' });

    var result = await pool.query(
      'UPDATE support_cards SET card_type = $1, card_number = $2, cardholder_name = $3, is_active = $4, updated_at = NOW() WHERE id = $5 RETURNING *',
      [cardType, cardNumber, cardholderName, isActive, id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Karta topilmadi' });
    return res.json({ success: true, card: result.rows[0] });
  } catch (error) {
    console.error('ADMIN SUPPORT CARDS UPDATE ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi' });
  }
});

// Admin: Karta faolligini yoqish / o'chirish (Toggle)
app.post('/api/admin/support-cards/:id/toggle', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'ID notogri' });

    var result = await pool.query(
      'UPDATE support_cards SET is_active = NOT is_active, updated_at = NOW() WHERE id = $1 RETURNING *',
      [id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Karta topilmadi' });
    return res.json({ success: true, card: result.rows[0] });
  } catch (error) {
    console.error('ADMIN SUPPORT CARDS TOGGLE ERROR:', error);
    return res.status(500).json({ error: 'Server xatosi' });
  }
});

// ======================================================
// ADMIN TESTIMONIALS (O'quvchilar fikri CRUD)
// ======================================================

app.post('/api/admin/testimonials/add', requireAdmin, async function (req, res) {
  try {
    var name = req.body.name ? String(req.body.name).trim() : '';
    var text = req.body.text ? String(req.body.text).trim() : '';
    var role = req.body.role ? String(req.body.role).trim() : 'O\'quvchi';

    if (!name || !text) {
      return res.status(400).json({ error: 'Ism va fikr matni kiritilishi shart' });
    }

    var result = await pool.query(
      'INSERT INTO testimonials (name, text, role) VALUES ($1, $2, $3) RETURNING *',
      [name, text, role]
    );

    return res.json({ ok: true, testimonial: result.rows[0] });
  } catch (error) {
    console.error('ADD TESTIMONIAL ERROR:', error);
    return res.status(500).json({ error: 'Fikr qo‘shishda xato: ' + error.message });
  }
});

app.post('/api/admin/testimonials/:id/update', requireAdmin, async function (req, res) {
  try {
    var id = Number(req.params.id);
    var name = req.body.name ? String(req.body.name).trim() : '';
    var text = req.body.text ? String(req.body.text).trim() : '';
    var role = req.body.role ? String(req.body.role).trim() : 'O\'quvchi';

    if (!name || !text) {
      return res.status(400).json({ error: 'Ism va fikr matni kiritilishi shart' });
    }

    var result = await pool.query(
      'UPDATE testimonials SET name = $1, text = $2, role = $3 WHERE id = $4 RETURNING *',
      [name, text, role, id]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Fikr topilmadi' });
    return res.json({ ok: true, testimonial: result.rows[0] });
  } catch (error) {
    console.error('UPDATE TESTIMONIAL ERROR:', error);
    return res.status(500).json({ error: 'Fikrni yangilashda xato: ' + error.message });
  }
});

app.post('/api/admin/testimonials/:id/delete', requireAdmin, async function (req, res) {
  try {
    var id = Number(req.params.id);
    await pool.query('DELETE FROM testimonials WHERE id = $1', [id]);
    return res.json({ ok: true, message: 'Fikr o‘chirildi' });
  } catch (error) {
    console.error('DELETE TESTIMONIAL ERROR:', error);
    return res.status(500).json({ error: 'Fikrni o‘chirishda xato' });
  }
});

// ======================================================
// ADMIN TESTS CRUD (Talab 4)
// ======================================================

app.post('/api/admin/tests/add', requireAdmin, async function (req, res) {
  try {
    var moduleId = Number(req.body.module_id);
    var question = String(req.body.question || '').trim();
    var options = req.body.options;
    var correctIndex = Number(req.body.correct_index) || 0;

    if (!moduleId || !question || !options) {
      return res.status(400).json({ error: 'Modul, savol va variantlar majburiy' });
    }

    var optionsJson = typeof options === 'string' ? options : JSON.stringify(options);

    var result = await pool.query(
      'INSERT INTO module_tests (module_id, question, options, correct_index, order_index) VALUES ($1, $2, $3, $4, (SELECT COALESCE(MAX(order_index), 0) + 1 FROM module_tests WHERE module_id = $1)) RETURNING *',
      [moduleId, question, optionsJson, correctIndex]
    );

    return res.json({ ok: true, test: result.rows[0] });
  } catch (error) {
    console.error('ADD TEST ERROR:', error);
    return res.status(500).json({ error: 'Test qo‘shishda xato' });
  }
});

app.post('/api/admin/test/:id/delete', requireAdmin, async function (req, res) {
  try {
    await pool.query('DELETE FROM module_tests WHERE id = $1', [Number(req.params.id)]);
    return res.json({ ok: true, message: 'Test o‘chirildi' });
  } catch (error) {
    console.error('DELETE TEST ERROR:', error);
    return res.status(500).json({ error: 'Testni o‘chirishda xato' });
  }
});


// ======================================================
// COURSE SHOWCASES / PORTFOLIO API (Talab 3)
// ======================================================

app.all(['/api/showcases'], async function (req, res) {
  try {
    var result = await pool.query('SELECT * FROM course_showcases ORDER BY order_index ASC, id ASC');
    return res.json({ ok: true, showcases: result.rows });
  } catch (error) {
    console.error('GET SHOWCASES ERROR:', error);
    return res.status(500).json({ error: 'Natijalar ro‘yxatini olishda xatolik' });
  }
});

function extractGoogleDriveId(rawUrl) {
  if (!rawUrl) return null;
  var str = String(rawUrl).trim();
  var match = str.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  match = str.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  match = str.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  if (/^[a-zA-Z0-9_-]{20,}$/.test(str)) return str;
  return null;
}


// ------------------------------------------------------
// Google Drive fayl/papka hajmini avtomatik aniqlash
// ------------------------------------------------------
function formatBytesUz(n) {
  n = Number(n) || 0;
  if (n <= 0) return '';
  var mb = n / 1048576;
  if (mb >= 1000) return (Math.round(n / 1073741824 * 10) / 10) + ' GB';
  if (mb >= 1) return (Math.round(mb * 10) / 10) + ' MB';
  return Math.max(1, Math.round(n / 1024)) + ' KB';
}

function extToFormat(name) {
  var m = String(name || '').toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  if (!m) return null;
  var e = m[1];
  if (['rvt','rfa','rte','rft','dwg','dwt','dxf','max','skp','fbx','obj','3ds','zip','rar','7z'].indexOf(e) !== -1) return e.toUpperCase();
  if (['exe','msi','iso','dmg'].indexOf(e) !== -1) return 'INSTALLER';
  return null;
}
function softwareFromFormat(f) {
  f = String(f || '').toUpperCase();
  if (['RVT','RFA','RTE','RFT'].indexOf(f) !== -1) return 'Revit';
  if (['DWG','DWT','DXF'].indexOf(f) !== -1) return 'AutoCAD';
  if (['MAX','3DS','FBX','OBJ'].indexOf(f) !== -1) return '3ds Max';
  return null;
}

function isGoogleDriveUrl(u) {
  return /drive\.google\.com|docs\.google\.com/i.test(String(u || ''));
}

async function driveSumFolder(folderId, key, depth, budget) {
  var total = 0, pageToken = '';
  do {
    var q = encodeURIComponent("'" + folderId + "' in parents and trashed = false");
    var url = 'https://www.googleapis.com/drive/v3/files?q=' + q +
      '&fields=nextPageToken,files(id,mimeType,size)&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true&key=' + encodeURIComponent(key) +
      (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
    var r = await fetch(url);
    if (!r.ok) break;
    var d = await r.json();
    for (var f of (d.files || [])) {
      if (budget.left-- <= 0) return total;
      if (f.mimeType === 'application/vnd.google-apps.folder') {
        if (depth < 6) total += await driveSumFolder(f.id, key, depth + 1, budget);
      } else if (f.size) {
        total += Number(f.size) || 0;
      }
    }
    pageToken = d.nextPageToken || '';
  } while (pageToken && budget.left > 0);
  return total;
}

pool.query(`CREATE TABLE IF NOT EXISTS tg_file_index (
  chat_id TEXT NOT NULL, message_id BIGINT NOT NULL, chat_username TEXT, file_name TEXT, file_size BIGINT,
  created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (chat_id, message_id))`).catch(function () {});

// ------------------------------------------------------
// Telegram havolasi (yopiq/ochiq kanal posti) -> fayl hajmi
// ------------------------------------------------------
function parseTelegramLink(rawUrl) {
  var u = String(rawUrl || '').trim();
  var m = u.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/c\/(\d+)\/(?:\d+\/)?(\d+)/i);
  if (m) return { chat_id: '-100' + m[1], message_id: parseInt(m[2], 10) };
  m = u.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{3,})\/(?:\d+\/)?(\d+)/i);
  if (m) return { chat_id: '@' + m[1], message_id: parseInt(m[2], 10) };
  return null;
}

async function tgApi(method, payload) {
  var token = process.env.BOT_TOKEN;
  if (!token) throw new Error('BOT_TOKEN yo\'q');
  var r = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return r.json();
}

function tgExtractFile(msg) {
  if (!msg) return null;
  var f = msg.document || msg.video || msg.audio || msg.animation || msg.voice || msg.video_note ||
    (msg.photo && msg.photo.length ? msg.photo[msg.photo.length - 1] : null);
  if (!f) return null;
  return { size: Number(f.file_size) || 0, name: f.file_name || f.title || '' };
}

async function resolveTelegramSize(rawUrl, adminChatId) {
  var out = { ok: false, bytes: 0, name: '', is_folder: false, provider: 'telegram', error: '' };
  var p = parseTelegramLink(rawUrl);
  if (!p) return out;
  try {
    // 1) Bot kanal/guruhda ko'rgan postlar indeksi (himoyalangan kanallar uchun ham ishlaydi)
    try {
      var idx = await pool.query(
        'SELECT file_size, file_name FROM tg_file_index WHERE (chat_id = $1 OR ($3::text IS NOT NULL AND chat_username = $3)) AND message_id = $2 LIMIT 1',
        [p.chat_id, p.message_id, p.chat_id.charAt(0) === '@' ? p.chat_id.slice(1).toLowerCase() : null]
      );
      if (idx.rows.length && Number(idx.rows[0].file_size) > 0) {
        out.ok = true; out.bytes = Number(idx.rows[0].file_size); out.name = idx.rows[0].file_name || '';
        return out;
      }
    } catch (ie) {}

    // 2) Postni adminga forward qilib fayl hajmini o'qish
    var r = await tgApi('forwardMessage', { chat_id: adminChatId, from_chat_id: p.chat_id, message_id: p.message_id });
    if (!r.ok) {
      var d = r.description || 'xatolik';
      var hint = /restrict|protected|forward/i.test(d)
        ? " Kanal/guruhda 'Saqlash va uzatishni cheklash' yoqilgan. Botni admin qiling va faylni qayta yuboring (bot yangi postlarni o'zi eslab qoladi)."
        : /chat not found|bot is not a member|kicked/i.test(d)
          ? " Botni shu kanal/guruhga admin qilib qo'shing."
          : /message to forward not found|not found/i.test(d)
            ? " Havola noto'g'ri yoki post o'chirilgan."
            : /blocked|initiate|chat not found/i.test(d) ? " Adminning botga /start bosgani tekshirilsin." : '';
      out.error = "Telegram: " + d + "." + hint;
      return out;
    }
    var f = tgExtractFile(r.result);
    try { await tgApi('deleteMessage', { chat_id: adminChatId, message_id: r.result.message_id }); } catch (e) {}
    if (!f || !f.size) { out.error = "Bu postda fayl topilmadi."; return out; }
    out.ok = true; out.bytes = f.size; out.name = f.name;
    return out;
  } catch (e) {
    out.error = e.message;
    return out;
  }
}

// Havoladan fayl (yoki papka) hajmini bayt hisobida qaytaradi
async function getDriveApiKey() {
  var k = (process.env.GOOGLE_DRIVE_API_KEY || '').trim();
  if (k) return k;
  try {
    var r = await pool.query("SELECT api_key FROM drive_sources WHERE api_key IS NOT NULL AND api_key <> '' ORDER BY is_active DESC, id DESC LIMIT 1");
    if (r.rows.length) return String(r.rows[0].api_key).trim();
  } catch (e) {}
  return '';
}

async function resolveDriveSize(rawUrl) {
  var out = { ok: false, bytes: 0, name: '', is_folder: false, error: '' };
  try {
    var url = String(rawUrl || '').trim();
    if (!isGoogleDriveUrl(url)) return out;
    var id = null;
    var fm = url.match(/\/folders\/([a-zA-Z0-9_-]+)/);
    if (fm) { id = fm[1]; out.is_folder = true; }
    if (!id) id = extractGoogleDriveId(url);
    if (!id) { out.error = "Havoladan Drive ID topilmadi. Havola https://drive.google.com/file/d/... ko'rinishida bo'lsin."; return out; }

    var key = await getDriveApiKey();
    if (key) {
      var mUrl = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) +
        '?fields=id,name,mimeType,size&supportsAllDrives=true&key=' + encodeURIComponent(key);
      var mr = await fetch(mUrl);
      if (mr.ok) {
        var m = await mr.json();
        out.name = m.name || '';
        if (m.mimeType === 'application/vnd.google-apps.folder') {
          out.is_folder = true;
          out.bytes = await driveSumFolder(id, key, 0, { left: 3000 });
        } else {
          out.bytes = Number(m.size) || 0;
        }
        if (out.bytes > 0) { out.ok = true; return out; }
        out.error = "Drive fayl hajmini qaytarmadi (Google hujjati yoki bo'sh papka bo'lishi mumkin).";
      } else {
        var ej = {};
        try { ej = await mr.json(); } catch (e) {}
        var em = (ej.error && ej.error.message) || 'xatolik';
        var hint = mr.status === 404
          ? " Fayl topilmadi yoki havola 'Anyone with the link' (ochiq) emas."
          : (mr.status === 400 || mr.status === 403)
            ? " API kalit noto'g'ri yoki Google Cloud'da 'Google Drive API' yoqilmagan, yoki fayl ochiq emas."
            : '';
        out.error = 'Google Drive (' + mr.status + '): ' + em + '.' + hint;
      }
    } else {
      out.error = "Google Drive API kaliti topilmadi (Railway Variables'da GOOGLE_DRIVE_API_KEY yoki admin paneldagi Drive manbasida).";
    }

    // Zaxira: ochiq fayl uchun Range so'rovi orqali umumiy hajm
    if (!out.is_folder) {
      try {
        var gr = await fetch('https://drive.usercontent.google.com/download?id=' + encodeURIComponent(id) + '&export=download&confirm=t', {
          headers: { Range: 'bytes=0-0' }, redirect: 'follow'
        });
        var ct = String(gr.headers.get('content-type') || '');
        var cr = gr.headers.get('content-range') || '';
        var mm = cr.match(/\/(\d+)$/);
        var total = mm ? Number(mm[1]) : (/text\/html/i.test(ct) ? 0 : Number(gr.headers.get('content-length')) || 0);
        try { if (gr.body && gr.body.cancel) gr.body.cancel(); } catch (e) {}
        if (total > 1) { out.bytes = total; out.ok = true; out.error = ''; return out; }
      } catch (fe) {}
    }
  } catch (e) {
    console.warn('resolveDriveSize error:', e.message);
    out.error = out.error || ('Server xatosi: ' + e.message);
  }
  return out;
}

// Drive yoki Telegram havolasidan hajmni aniqlaydi
async function resolveAnySize(url, adminChatId) {
  if (parseTelegramLink(url)) return resolveTelegramSize(url, adminChatId);
  var d = await resolveDriveSize(url);
  if (!d.ok && !d.error) d.error = "Drive hajmi aniqlanmadi. Havola 'Anyone with the link' ekanini va GOOGLE_DRIVE_API_KEY borligini tekshiring.";
  return d;
}

// Hajmi hali avtomatik aniqlanmagan (yoki qo'lda yozilgan) resurslarni tuzatadi
async function refreshResourceSize(row) {
  try {
    if (!row || !row.content_url) return row;
    var url = String(row.content_url);
    if (!(isGoogleDriveUrl(url) || parseTelegramLink(url))) return row;
    if (Number(row.size_bytes) > 0) return row;
    if (row.size_checked_at && (Date.now() - new Date(row.size_checked_at).getTime()) < 600 * 1000) return row;
    var r = await resolveAnySize(url, ADMIN_TELEGRAM_ID);
    if (r.ok) {
      var fs2 = formatBytesUz(r.bytes);
      var ff = extToFormat(r.name);
      await pool.query('UPDATE library_resources SET size_bytes = $1, file_size = $2, size_checked_at = NOW(), file_format = COALESCE(file_format, $4), software = COALESCE(software, $5) WHERE id = $3', [r.bytes, fs2, row.id, ff, softwareFromFormat(ff)]);
      row.size_bytes = r.bytes; row.file_size = fs2;
    } else {
      await pool.query('UPDATE library_resources SET size_checked_at = NOW() WHERE id = $1', [row.id]);
    }
  } catch (e) { console.warn('refreshResourceSize:', e.message); }
  return row;
}

app.post('/api/admin/library-v2/resolve-size', requireAdmin, async function (req, res) {
  var r = await resolveAnySize(req.body.url, req.user.telegram_id);
  if (!r.ok && r.error) return res.json({ ok: false, error: r.error });
  if (!r.ok) {
    return res.json({ ok: false, error: "Hajmni aniqlab bo'lmadi. Havola ochiq ('Anyone with the link') ekanini va GOOGLE_DRIVE_API_KEY borligini tekshiring." });
  }
  return res.json({ ok: true, size_bytes: r.bytes, file_size: formatBytesUz(r.bytes), name: r.name, is_folder: r.is_folder });
});

// PDF fayllarni frontend uchun CORS, Range streaming (206) va disk kesh bilan proxy qilish
var pdfCacheDir = path.join(__dirname, '.cache', 'pdf');
try {
  if (!fs.existsSync(pdfCacheDir)) {
    fs.mkdirSync(pdfCacheDir, { recursive: true });
  }
} catch (cErr) {
  console.warn('PDF cache dir init warning:', cErr.message);
}

function streamPdfFromLocalFile(filePath, req, res) {
  try {
    var stat = fs.statSync(filePath);
    var fileSize = stat.size;
    var range = req.headers.range;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=604800');

    if (range) {
      var parts = range.replace(/bytes=/, '').split('-');
      var start = parseInt(parts[0], 10);
      var end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      if (isNaN(start) || start >= fileSize) {
        res.setHeader('Content-Range', 'bytes */' + fileSize);
        return res.status(416).send('Requested range not satisfiable');
      }
      if (end >= fileSize) end = fileSize - 1;
      var chunksize = (end - start) + 1;
      res.status(206);
      res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + fileSize);
      res.setHeader('Content-Length', chunksize);
      var fileStream = fs.createReadStream(filePath, { start: start, end: end });
      return fileStream.pipe(res);
    } else {
      res.setHeader('Content-Length', fileSize);
      var fileStream = fs.createReadStream(filePath);
      return fileStream.pipe(res);
    }
  } catch (stErr) {
    console.error('STREAM CACHED PDF ERROR:', stErr.message);
    return res.status(500).json({ error: 'Faylni o\'qishda xatolik' });
  }
}

// ======================================================
// PDF KESH: manbadan (Google Drive / URL) yuklab, diskka saqlash.
// Bir xil fayl uchun bir vaqtda kelgan so'rovlar BITTA yuklashni kutadi (PDF.js range so'rovlari
// bir nechta parallel so'rov yuboradi — har biri Drive'dan qayta yuklamasligi kerak).
// ======================================================
var pdfDownloadsInFlight = new Map();

function pdfCacheFileFor(fileId, rawUrl) {
  var cacheKey = crypto.createHash('md5').update(fileId || rawUrl).digest('hex');
  return path.join(pdfCacheDir, cacheKey + '.pdf');
}

function ensurePdfCached(fileId, rawUrl) {
  var cacheFile = pdfCacheFileFor(fileId, rawUrl);
  try {
    if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 1024) return Promise.resolve({ file: cacheFile });
  } catch (e) {}
  if (pdfDownloadsInFlight.has(cacheFile)) return pdfDownloadsInFlight.get(cacheFile);
  var p = downloadPdfToCache(fileId, rawUrl, cacheFile)
    .finally(function () { pdfDownloadsInFlight.delete(cacheFile); });
  pdfDownloadsInFlight.set(cacheFile, p);
  return p;
}

async function downloadPdfToCache(fileId, rawUrl, cacheFile) {
    var fetchRes = null;
    var driveApiKey = process.env.GOOGLE_DRIVE_API_KEY || '';

    // A. Agar Drive File ID va API Key bo'lsa - to'g'ridan-to'g'ri rasmiy Drive API v3 alt=media orqali yuklash (100% barqaror)
    if (fileId && driveApiKey) {
      try {
        var driveApiUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(driveApiKey)}`;
        var apiRes = await fetch(driveApiUrl, {
          method: 'GET',
          headers: { 'User-Agent': 'Mozilla/5.0' },
          redirect: 'follow'
        });
        var apiType = (apiRes.headers.get('content-type') || '').toLowerCase();
        if (apiRes.ok && !apiType.includes('text/html')) {
          fetchRes = apiRes;
        }
      } catch (dErr) {
        console.warn('Drive API media fetch warning:', dErr.message);
      }
    }

    // B. Standart anonim download fallback
    if (!fetchRes) {
      var targetUrl = fileId
        ? 'https://drive.usercontent.google.com/download?id=' + encodeURIComponent(fileId) + '&export=download&confirm=t'
        : rawUrl;

      fetchRes = await fetch(targetUrl, {
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        redirect: 'follow'
      });
    }

    var cType = (fetchRes.headers.get('content-type') || '').toLowerCase();
    if (!fetchRes.ok || cType.includes('text/html')) {
      if (fileId) {
        var fbUrl = 'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(fileId) + '&confirm=t';
        var fbRes = await fetch(fbUrl, {
          method: 'GET',
          headers: { 'User-Agent': 'Mozilla/5.0' },
          redirect: 'follow'
        });
        var fbType = (fbRes.headers.get('content-type') || '').toLowerCase();
        if (fbRes.ok && !fbType.includes('text/html')) {
          fetchRes = fbRes;
        } else {
          var html = await fbRes.text();
          var confirmMatch = html.match(/confirm=([0-9a-zA-Z_-]+)/) || html.match(/name="confirm"\s+value="([0-9a-zA-Z_-]+)"/);
          if (confirmMatch && confirmMatch[1]) {
            var confirmedUrl = 'https://drive.usercontent.google.com/download?id=' + encodeURIComponent(fileId) + '&export=download&confirm=' + confirmMatch[1];
            var confRes = await fetch(confirmedUrl, {
              method: 'GET',
              headers: { 'User-Agent': 'Mozilla/5.0' },
              redirect: 'follow'
            });
            if (confRes.ok) {
              fetchRes = confRes;
            }
          }
        }
      }
    }

    if (!fetchRes.ok) {
      throw new Error('PDF faylni manbadan yuklab bo‘lmadi (' + fetchRes.status + ')');
    }

    var arrayBuffer = await fetchRes.arrayBuffer();
    var buffer = Buffer.from(arrayBuffer);

    // Keshga atomar saqlash (yarim yozilgan fayl hech qachon uzatilmasin)
    try {
      var tmpFile = cacheFile + '.' + process.pid + '.' + Date.now() + '.tmp';
      fs.writeFileSync(tmpFile, buffer);
      fs.renameSync(tmpFile, cacheFile);
      return { file: cacheFile };
    } catch (saveErr) {
      console.warn('PDF cache save error:', saveErr.message);
      return { buffer: buffer };
    }
}

// "O'quvchilar natijalari" PDF'larini oldindan keshga yuklash: deploy'dan keyin disk kesh bo'sh bo'ladi,
// birinchi kirgan o'quvchi Drive'dan to'liq yuklanishini kutmasligi uchun.
async function warmShowcasePdfCache() {
  try {
    var r = await pool.query("SELECT pdf_url FROM course_showcases WHERE COALESCE(pdf_url, '') <> ''");
    for (var i = 0; i < r.rows.length; i++) {
      var url = String(r.rows[i].pdf_url || '').trim();
      var fid = extractGoogleDriveId(url);
      if (!fid && !/^https:\/\//i.test(url)) continue;
      try { await ensurePdfCached(fid, fid ? '' : url); } catch (e) { console.warn('SHOWCASE PDF WARM:', e.message); }
    }
  } catch (e) {
    console.warn('SHOWCASE PDF WARM ERROR:', e.message);
  }
}

app.get('/api/pdf-proxy', async function (req, res) {
  try {
    // 1. Telegram autentifikatsiya va cheklov (ban) nazorati
    var initData = req.query.auth || req.query.initData || req.headers['x-telegram-init-data'];
    // Faqat Telegram orqali tasdiqlangan foydalanuvchiga ruxsat (ochiq proxy bo'lib qolmasligi uchun)
    if (!initData || !verifyInitData(initData, process.env.BOT_TOKEN)) {
      return res.status(401).json({ error: 'Telegram foydalanuvchisi tekshirilmadi' });
    }
    if (initData) {
      try {
        var tgUser = verifyInitData(initData, process.env.BOT_TOKEN);
        if (tgUser && tgUser.id) {
          var restrictionCheck = await checkUserRestriction(tgUser.id);
          if (restrictionCheck && restrictionCheck.isRestricted) {
            return res.status(403).json({
              error: 'Platformadan foydalanish cheklangan',
              restricted: true,
              restriction: restrictionCheck.restriction
            });
          }
        }
      } catch (authErr) {}
    }

    var rawUrl = req.query.url ? String(req.query.url).trim() : '';
    var fileId = req.query.id ? String(req.query.id).trim() : extractGoogleDriveId(rawUrl);

    if (!fileId && (!rawUrl || !/^https?:\/\//i.test(rawUrl))) {
      return res.status(400).json({ error: 'Fayl manzili ko‘rsatilmadi' });
    }

    // 2. SSRF himoyasi: Faqat xavfsiz Google Drive domenlari va Drive fileId ga ruxsat
    if (fileId) {
      if (!/^[a-zA-Z0-9_-]{15,100}$/.test(fileId)) {
        return res.status(400).json({ error: 'Noto‘g‘ri Drive fayl identifikatori' });
      }
    } else if (rawUrl) {
      try {
        var parsedPdfUrl = new URL(rawUrl);
        // Google Drive + kutubxona va normativlar uchun tekshirilgan rasmiy/ta'lim manbalari
        var allowedPdfHosts = [
          'drive.google.com', 'docs.google.com', 'drive.usercontent.google.com', 'lh3.googleusercontent.com',
          'mc.uz', 'api.ziyonet.uz', 'ziyonet.uz', 'ziyouz.com', 'lib.utu-ranch.uz', 'lib.tiet.uz'
        ];
        var isHostAllowed = allowedPdfHosts.some(function (h) {
          return parsedPdfUrl.hostname === h || parsedPdfUrl.hostname.endsWith('.' + h);
        });
        if (!isHostAllowed) {
          return res.status(400).json({ error: 'Xavfsizlik: Bu manzildan PDF ochishga ruxsat berilmagan' });
        }
        if (parsedPdfUrl.protocol !== 'https:') {
          return res.status(400).json({ error: 'Faqat xavfsiz HTTPS manzillarga ruxsat berilgan' });
        }
      } catch (urlErr) {
        return res.status(400).json({ error: 'Noto‘g‘ri fayl manzili formati' });
      }
    }

    // 3. PRO / qoralama kitob himoyasi: fayl kutubxonadagi PRO yoki nashr qilinmagan kitobga tegishli bo'lsa,
    // faqat admin yoki faol obunachiga uzatiladi (keshdan ham).
    try {
      var gateKey = fileId || rawUrl;
      var gateRes = await pool.query(
        "SELECT access_type, status FROM library_books WHERE drive_file_id = $1 OR pdf_url = $2 OR (LENGTH($1) >= 15 AND pdf_url LIKE '%' || $1 || '%')",
        [gateKey, rawUrl || gateKey]
      );
      var needsPro = gateRes.rows.some(function (r) { return String(r.access_type || '').toLowerCase() === 'pro'; });
      var allUnpublished = gateRes.rows.length > 0 && gateRes.rows.every(function (r) { return String(r.status || 'published') !== 'published'; });
      if (needsPro || allUnpublished) {
        var proxyUser = await getOrCreateUser(initData);
        var proxyIsAdmin = await isAdminUserObject(proxyUser);
        if (allUnpublished && !proxyIsAdmin) {
          return res.status(404).json({ error: 'Fayl topilmadi' });
        }
        if (needsPro && !proxyIsAdmin && !hasAccess(proxyUser)) {
          return res.status(403).json({ error: 'PRO_LOCKED', message: "Bu kitob faqat kursga a'zo bo'lgan o'quvchilar uchun ochiq." });
        }
      }
    } catch (gateErr) {
      console.error('PDF PROXY ACCESS CHECK ERROR:', gateErr.message);
      return res.status(500).json({ error: 'Ruxsatni tekshirishda xatolik' });
    }

    var cacheKey = crypto.createHash('md5').update(fileId || rawUrl).digest('hex');
    var cacheFile = path.join(pdfCacheDir, cacheKey + '.pdf');

    // 1. Agar keshda mavjud bo'lsa va hajmi > 1024 bayt bo'lsa — bir zumda keshdan uzatish
    if (fs.existsSync(cacheFile)) {
      try {
        var stat = fs.statSync(cacheFile);
        if (stat.size > 1024) {
          return streamPdfFromLocalFile(cacheFile, req, res);
        }
      } catch (checkErr) {}
    }

    // 2. Keshda yo'q bo'lsa, manbadan yuklab olib keshga yozish (bir vaqtdagi so'rovlar bitta yuklashni kutadi)
    var dl;
    try {
      dl = await ensurePdfCached(fileId, rawUrl);
    } catch (dlErr) {
      return res.status(502).json({ error: dlErr.message || 'PDF faylni manbadan yuklab bo‘lmadi' });
    }
    if (dl.file) return streamPdfFromLocalFile(dl.file, req, res);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline');
    return res.send(dl.buffer);
  } catch (error) {
    console.error('PDF PROXY ERROR:', error);
    return res.status(500).json({ error: 'PDF faylni yuklashda xatolik yuz berdi' });
  }
});

// Admin uchun Google Drive PDF listlarini o'qish va tahlil qilish
app.post('/api/admin/showcases/inspect-pdf', requireAdmin, async function (req, res) {
  try {
    var rawUrl = req.body.pdf_url ? String(req.body.pdf_url).trim() : '';
    if (!rawUrl) {
      return res.status(400).json({ error: 'PDF havolasi kiritilmadi' });
    }
    var fileId = extractGoogleDriveId(rawUrl);
    var downloadUrl = fileId
      ? 'https://drive.usercontent.google.com/download?id=' + encodeURIComponent(fileId) + '&export=download'
      : rawUrl;

    var response = await fetch(downloadUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      redirect: 'follow'
    });

    if (!response.ok && fileId) {
      downloadUrl = 'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(fileId);
      response = await fetch(downloadUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0' },
        redirect: 'follow'
      });
    }

    if (!response.ok) {
      return res.status(400).json({
        ok: false,
        error: 'Google Drive faylini avtomatik yuklab bo‘lmadi (' + response.status + '). Havola "Hammaga ochiq" (Anyone with the link) ekanini tekshiring yoki listlar sonini qo‘lda belgilang.'
      });
    }

    var buffer = Buffer.from(await response.arrayBuffer());
    var str = buffer.toString('latin1');

    var pageCount = 0;
    var pageMatches = str.match(/\/Type\s*\/Page[^s]/g);
    if (pageMatches && pageMatches.length > 0) {
      pageCount = pageMatches.length;
    } else {
      var countMatches = str.match(/\/Count\s+(\d+)/g);
      if (countMatches) {
        var max = 0;
        for (var i = 0; i < countMatches.length; i++) {
          var num = parseInt(countMatches[i].replace(/[^0-9]/g, ''), 10);
          if (num > max) max = num;
        }
        if (max > 0) pageCount = max;
      }
    }

    if (!pageCount || pageCount < 1) {
      pageCount = 10;
    }

    return res.json({
      ok: true,
      file_id: fileId,
      total_pages: pageCount,
      message: 'PDF muvaffaqiyatli o‘qildi: jami ' + pageCount + ' ta list aniqlandi.'
    });
  } catch (error) {
    console.error('INSPECT PDF ERROR:', error);
    return res.status(500).json({ ok: false, error: 'PDF tahlilida xatolik: ' + error.message });
  }
});

app.post('/api/admin/showcases/add', requireAdmin, async function (req, res) {
  try {
    var courseId = req.body.course_id ? Number(req.body.course_id) : null;
    var courseTitle = req.body.course_title ? String(req.body.course_title).trim() : '';
    var title = req.body.title ? String(req.body.title).trim() : (courseTitle ? courseTitle + ' loyihasi' : 'Revit kursi natijasi');
    var studentName = req.body.student_name ? String(req.body.student_name).trim() : '';
    var description = req.body.description ? String(req.body.description).trim() : '';
    var pdfUrl = req.body.pdf_url ? String(req.body.pdf_url).trim() : '';
    var previewImageUrl = req.body.preview_image_url ? String(req.body.preview_image_url).trim() : '';
    var discountBadge = req.body.discount_badge ? String(req.body.discount_badge).trim() : null;
    var orderIndex = req.body.order_index ? Number(req.body.order_index) : 0;
    var selectedPages = req.body.selected_pages ? String(req.body.selected_pages).trim() : '1, 2, 3, 4, 5';

    if (!pdfUrl) {
      return res.status(400).json({ error: 'PDF linki kiritilishi shart' });
    }

    var result = await pool.query(`
      INSERT INTO course_showcases
      (course_id, course_title, title, student_name, description, pdf_url, preview_image_url, discount_badge, order_index, selected_pages)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *
    `, [courseId, courseTitle, title, studentName, description, pdfUrl, previewImageUrl, discountBadge, orderIndex, selectedPages]);

    warmShowcasePdfCache();
    return res.json({ ok: true, showcase: result.rows[0] });
  } catch (error) {
    console.error('ADD SHOWCASE ERROR:', error);
    return res.status(500).json({ error: 'Natija qo‘shishda xatolik: ' + error.message });
  }
});

app.post('/api/admin/showcases/:id/update', requireAdmin, async function (req, res) {
  try {
    var id = Number(req.params.id);
    var courseId = req.body.course_id ? Number(req.body.course_id) : null;
    var courseTitle = req.body.course_title ? String(req.body.course_title).trim() : '';
    var title = req.body.title ? String(req.body.title).trim() : (courseTitle ? courseTitle + ' loyihasi' : 'Revit kursi natijasi');
    var studentName = req.body.student_name ? String(req.body.student_name).trim() : '';
    var description = req.body.description ? String(req.body.description).trim() : '';
    var pdfUrl = req.body.pdf_url ? String(req.body.pdf_url).trim() : '';
    var previewImageUrl = req.body.preview_image_url ? String(req.body.preview_image_url).trim() : '';
    var discountBadge = req.body.discount_badge ? String(req.body.discount_badge).trim() : null;
    var orderIndex = req.body.order_index ? Number(req.body.order_index) : 0;
    var selectedPages = req.body.selected_pages ? String(req.body.selected_pages).trim() : '1, 2, 3, 4, 5';

    if (!pdfUrl) {
      return res.status(400).json({ error: 'PDF linki kiritilishi shart' });
    }

    var result = await pool.query(`
      UPDATE course_showcases
      SET course_id = $1, course_title = $2, title = $3, student_name = $4, description = $5,
          pdf_url = $6, preview_image_url = $7, discount_badge = $8, order_index = $9, selected_pages = $10
      WHERE id = $11
      RETURNING *
    `, [courseId, courseTitle, title, studentName, description, pdfUrl, previewImageUrl, discountBadge, orderIndex, selectedPages, id]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'Natija topilmadi' });
    warmShowcasePdfCache();
    return res.json({ ok: true, showcase: result.rows[0] });
  } catch (error) {
    console.error('UPDATE SHOWCASE ERROR:', error);
    return res.status(500).json({ error: 'Natijani yangilashda xatolik: ' + error.message });
  }
});

app.post('/api/admin/showcases/:id/delete', requireAdmin, async function (req, res) {
  try {
    var id = Number(req.params.id);
    await pool.query('DELETE FROM course_showcases WHERE id = $1', [id]);
    return res.json({ ok: true, message: 'Natija o‘chirildi' });
  } catch (error) {
    console.error('DELETE SHOWCASE ERROR:', error);
    return res.status(500).json({ error: 'Natijani o‘chirishda xatolik' });
  }
});

// ======================================================
// LIBRARY OPEN RESOURCES API (Talab 2)
// ======================================================

app.all(['/api/library/open-resources'], async function (req, res) {
  try {
    var result = await pool.query('SELECT * FROM library_open_resources ORDER BY order_index ASC, id ASC');
    return res.json({ ok: true, resources: result.rows });
  } catch (error) {
    console.error('GET OPEN RESOURCES ERROR:', error);
    return res.status(500).json({ error: 'Ochiq manbalarni olishda xatolik' });
  }
});

app.post('/api/admin/library/resources/add', requireAdmin, async function (req, res) {
  try {
    var type = req.body.type ? String(req.body.type).trim() : 'book';
    var title = req.body.title ? String(req.body.title).trim() : '';
    var category = req.body.category ? String(req.body.category).trim() : '';
    var description = req.body.description ? String(req.body.description).trim() : '';
    var linkUrl = req.body.link_url ? String(req.body.link_url).trim() : '';
    var testData = req.body.test_data ? (typeof req.body.test_data === 'string' ? req.body.test_data : JSON.stringify(req.body.test_data)) : '[]';
    var icon = req.body.icon ? String(req.body.icon).trim() : '📚';
    var orderIndex = req.body.order_index ? Number(req.body.order_index) : 0;

    if (!title) return res.status(400).json({ error: 'Sarlavha kiritilishi shart' });

    var result = await pool.query(`
      INSERT INTO library_open_resources (type, title, category, description, link_url, test_data, icon, order_index)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *
    `, [type, title, category, description, linkUrl, testData, icon, orderIndex]);

    return res.json({ ok: true, resource: result.rows[0] });
  } catch (error) {
    console.error('ADD RESOURCE ERROR:', error);
    return res.status(500).json({ error: 'Manba qo‘shishda xatolik: ' + error.message });
  }
});

app.post('/api/admin/library/resources/:id/update', requireAdmin, async function (req, res) {
  try {
    var id = Number(req.params.id);
    var type = req.body.type ? String(req.body.type).trim() : 'book';
    var title = req.body.title ? String(req.body.title).trim() : '';
    var category = req.body.category ? String(req.body.category).trim() : '';
    var description = req.body.description ? String(req.body.description).trim() : '';
    var linkUrl = req.body.link_url ? String(req.body.link_url).trim() : '';
    var testData = req.body.test_data ? (typeof req.body.test_data === 'string' ? req.body.test_data : JSON.stringify(req.body.test_data)) : '[]';
    var icon = req.body.icon ? String(req.body.icon).trim() : '📚';
    var orderIndex = req.body.order_index ? Number(req.body.order_index) : 0;

    if (!title) return res.status(400).json({ error: 'Sarlavha kiritilishi shart' });

    var result = await pool.query(`
      UPDATE library_open_resources
      SET type = $1, title = $2, category = $3, description = $4, link_url = $5,
          test_data = $6, icon = $7, order_index = $8
      WHERE id = $9
      RETURNING *
    `, [type, title, category, description, linkUrl, testData, icon, orderIndex, id]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'Manba topilmadi' });
    return res.json({ ok: true, resource: result.rows[0] });
  } catch (error) {
    console.error('UPDATE RESOURCE ERROR:', error);
    return res.status(500).json({ error: 'Manbani yangilashda xatolik: ' + error.message });
  }
});

app.post('/api/admin/library/resources/:id/delete', requireAdmin, async function (req, res) {
  try {
    var id = Number(req.params.id);
    await pool.query('DELETE FROM library_open_resources WHERE id = $1', [id]);
    return res.json({ ok: true, message: 'Manba o‘chirildi' });
  } catch (error) {
    console.error('DELETE RESOURCE ERROR:', error);
    return res.status(500).json({ error: 'Manbani o‘chirishda xatolik' });
  }
});

// ======================================================
// CONSTRUCTION MATERIALS MARKETPLACE API (Talab 6)
// ======================================================

app.all(['/api/materials'], async function (req, res) {
  try {
    var result = await pool.query('SELECT * FROM construction_materials ORDER BY order_index ASC, id ASC');
    return res.json({ ok: true, materials: result.rows });
  } catch (error) {
    console.error('GET MATERIALS ERROR:', error);
    return res.status(500).json({ error: 'Materiallarni olishda xatolik' });
  }
});

app.post('/api/admin/materials/add', requireAdmin, async function (req, res) {
  try {
    var title = req.body.title ? String(req.body.title).trim() : '';
    var category = req.body.category ? String(req.body.category).trim() : 'Devor';
    var subCategory = req.body.sub_category ? String(req.body.sub_category).trim() : 'Boshqa';
    var imageUrl = req.body.image_url ? String(req.body.image_url).trim() : '';
    var shortDesc = req.body.short_desc ? String(req.body.short_desc).trim() : '';
    var whatIsIt = req.body.what_is_it ? String(req.body.what_is_it).trim() : '';
    var dimensions = req.body.dimensions ? String(req.body.dimensions).trim() : '';
    var history = req.body.history ? String(req.body.history).trim() : '';
    var usageArea = req.body.usage_area ? String(req.body.usage_area).trim() : '';
    var pros = req.body.pros ? String(req.body.pros).trim() : '';
    var cons = req.body.cons ? String(req.body.cons).trim() : '';
    var uzbSources = req.body.uzbekistan_sources ? String(req.body.uzbekistan_sources).trim() : '';
    var bimTips = req.body.bim_tips ? String(req.body.bim_tips).trim() : '';
    var orderIndex = req.body.order_index ? Number(req.body.order_index) : 0;

    if (!title) return res.status(400).json({ error: 'Material nomi kiritilishi shart' });

    var result = await pool.query(`
      INSERT INTO construction_materials
      (title, category, sub_category, image_url, short_desc, what_is_it, dimensions, history, usage_area, pros, cons, uzbekistan_sources, bim_tips, order_index)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      RETURNING *
    `, [title, category, subCategory, imageUrl, shortDesc, whatIsIt, dimensions, history, usageArea, pros, cons, uzbSources, bimTips, orderIndex]);

    return res.json({ ok: true, material: result.rows[0] });
  } catch (error) {
    console.error('ADD MATERIAL ERROR:', error);
    return res.status(500).json({ error: 'Material qo‘shishda xatolik: ' + error.message });
  }
});

app.post('/api/admin/materials/:id/update', requireAdmin, async function (req, res) {
  try {
    var id = Number(req.params.id);
    var title = req.body.title ? String(req.body.title).trim() : '';
    var category = req.body.category ? String(req.body.category).trim() : 'Devor';
    var subCategory = req.body.sub_category ? String(req.body.sub_category).trim() : 'Boshqa';
    var imageUrl = req.body.image_url ? String(req.body.image_url).trim() : '';
    var shortDesc = req.body.short_desc ? String(req.body.short_desc).trim() : '';
    var whatIsIt = req.body.what_is_it ? String(req.body.what_is_it).trim() : '';
    var dimensions = req.body.dimensions ? String(req.body.dimensions).trim() : '';
    var history = req.body.history ? String(req.body.history).trim() : '';
    var usageArea = req.body.usage_area ? String(req.body.usage_area).trim() : '';
    var pros = req.body.pros ? String(req.body.pros).trim() : '';
    var cons = req.body.cons ? String(req.body.cons).trim() : '';
    var uzbSources = req.body.uzbekistan_sources ? String(req.body.uzbekistan_sources).trim() : '';
    var bimTips = req.body.bim_tips ? String(req.body.bim_tips).trim() : '';
    var orderIndex = req.body.order_index ? Number(req.body.order_index) : 0;

    if (!title) return res.status(400).json({ error: 'Material nomi kiritilishi shart' });

    var result = await pool.query(`
      UPDATE construction_materials
      SET title = $1, category = $2, sub_category = $3, image_url = $4, short_desc = $5,
          what_is_it = $6, dimensions = $7, history = $8, usage_area = $9, pros = $10,
          cons = $11, uzbekistan_sources = $12, bim_tips = $13, order_index = $14
      WHERE id = $15
      RETURNING *
    `, [title, category, subCategory, imageUrl, shortDesc, whatIsIt, dimensions, history, usageArea, pros, cons, uzbSources, bimTips, orderIndex, id]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'Material topilmadi' });
    return res.json({ ok: true, material: result.rows[0] });
  } catch (error) {
    console.error('UPDATE MATERIAL ERROR:', error);
    return res.status(500).json({ error: 'Materialni yangilashda xatolik: ' + error.message });
  }
});

app.post('/api/admin/materials/:id/delete', requireAdmin, async function (req, res) {
  try {
    var id = Number(req.params.id);
    await pool.query('DELETE FROM construction_materials WHERE id = $1', [id]);
    return res.json({ ok: true, message: 'Material o‘chirildi' });
  } catch (error) {
    console.error('DELETE MATERIAL ERROR:', error);
    return res.status(500).json({ error: 'Materialni o‘chirishda xatolik' });
  }
});

// ======================================================
// ADMIN ALL LESSON FILES / LIBRARY MANAGEMENT (Talab 4)
// ======================================================

app.post('/api/admin/library/all-files', requireAdmin, async function (req, res) {
  try {
    var result = await pool.query(`
      SELECT lf.id, lf.lesson_id, lf.file_name, lf.file_url,
             l.title AS lesson_title, l.module_id, m.title AS module_title,
             c.id AS course_id, c.title AS course_title
      FROM lesson_files lf
      JOIN lessons l ON l.id = lf.lesson_id
      JOIN modules m ON m.id = l.module_id
      LEFT JOIN courses c ON c.id = m.course_id
      ORDER BY lf.id DESC
    `);
    return res.json({ ok: true, files: result.rows });
  } catch (error) {
    console.error('GET ALL FILES ERROR:', error);
    return res.status(500).json({ error: 'Dars materiallarini olishda xatolik' });
  }
});


// ======================================================
// KUTUBXONA V2: STUDENT & PUBLIC API
// ======================================================

// Kutubxona bo'limlari (Kitoblar, Manbalar, Testlar, Materiallar va yangi dinamik bo'limlar)
app.all(['/api/library/v2/sections'], async function (req, res) {
  try {
    var result = await pool.query(`
      SELECT * FROM library_sections
      WHERE is_active = true AND is_visible = true
      ORDER BY order_index ASC, id ASC
    `);
    return res.json({ ok: true, sections: result.rows });
  } catch (err) {
    console.error('LIBRARY SECTIONS ERROR:', err.message);
    return res.status(500).json({ error: 'Bo\'limlarni yuklashda xatolik' });
  }
});

// Telegram manbani talabaning bot chatiga yuborish (yopiq kanal, katta fayllar ham)
app.post('/api/library/v2/telegram-send', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });
    var rid = parseInt(req.body.id);
    var rr = await pool.query("SELECT content_url, title FROM library_resources WHERE id = $1 AND status = 'published'", [rid]);
    if (!rr.rows.length) return res.status(404).json({ error: 'Manba topilmadi' });
    var p = parseTelegramLink(rr.rows[0].content_url);
    if (!p) return res.status(400).json({ error: 'Bu Telegram manbasi emas' });
    var r = await tgApi('copyMessage', { chat_id: user.telegram_id, from_chat_id: p.chat_id, message_id: p.message_id, protect_content: true });
    if (!r.ok) {
      console.warn('TG SEND ERROR:', r.description);
      return res.status(502).json({ error: "Faylni yuborib bo'lmadi. Avval botga /start bosing." });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('TG SEND ERROR:', err.message);
    return res.status(500).json({ error: 'Yuborishda xatolik' });
  }
});

// Tavsiya etilgan resurslar
app.post('/api/library/v2/recommended', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var section = req.body.section || req.body.section_slug || null;
    var conds = ["status = 'published'", "is_featured = true", "(COALESCE(content_url, '') <> '' OR type IN ('test','quiz') OR content_data IS NOT NULL)"];
    var params = [];
    if (section && section !== 'all') {
      conds.push('section_slug = $1');
      params.push(section);
    }
    var result = await pool.query(
      'SELECT * FROM library_resources WHERE ' + conds.join(' AND ') + ' ORDER BY order_index ASC, id DESC LIMIT 10',
      params
    );
    return res.json({ ok: true, resources: result.rows });
  } catch (err) {
    console.error('LIBRARY RECOMMENDED ERROR:', err.message);
    return res.status(500).json({ error: 'Tavsiyalarni yuklashda xatolik' });
  }
});

// Kurslar ro'yxati (Test filter dropdown uchun)
app.all(['/api/library/v2/courses'], async function (req, res) {
  try {
    var result = await pool.query("SELECT id, title FROM courses WHERE status IN ('active', 'published') ORDER BY order_index ASC, id ASC");
    return res.json({ ok: true, courses: result.rows });
  } catch (err) {
    console.error('LIBRARY COURSES ERROR:', err.message);
    return res.json({ ok: true, courses: [] });
  }
});

// Qo'llab-quvvatlash (Support / Donation) ma'lumotlari
app.all(['/api/support/info'], async function (req, res) {
  try {
    var result = await pool.query("SELECT key, value FROM academy_settings WHERE key LIKE 'support_%' OR key LIKE 'donate_%'");
    var settings = {};
    for (var r of result.rows) {
      settings[r.key] = r.value;
    }
    return res.json({
      ok: true,
      support: {
        title: settings.support_title || 'Qo‘llab-quvvatlash',
        subtitle: settings.support_subtitle || 'Platforma rivojiga o‘z xohishingiz bilan hissa qo‘shishingiz mumkin.',
        description: settings.support_description || 'Platforma rivojiga o‘z xohishingiz bilan hissa qo‘shishingiz mumkin.',
        card_number: settings.donate_card_number || settings.support_card_number || '8600 5304 1234 5678',
        card_holder: settings.donate_card_holder || settings.support_card_holder || 'Abdulloh S.',
        first_name: settings.support_first_name || '',
        last_name: settings.support_last_name || '',
        payment_type: settings.donate_payment_type || settings.support_payment_type || 'UZCARD / HUMO',
        telegram_contact: settings.support_telegram_contact || '@texnik_uzb'
      }
    });
  } catch (err) {
    console.error('SUPPORT INFO ERROR:', err.message);
    return res.status(500).json({ error: 'Qo\'llab-quvvatlash ma\'lumotlarini olishda xatolik' });
  }
});

// Kutubxona resurslari (bo'lim, filter, search, course_id, pagination)
app.post('/api/library/v2/resources', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var section = req.body.section || req.body.section_slug || null;
    if (section === 'sources') {
      pool.query("SELECT * FROM library_resources WHERE section_slug = 'sources' AND status = 'published' AND COALESCE(size_bytes, 0) = 0 AND content_url IS NOT NULL AND content_url <> '' AND (size_checked_at IS NULL OR size_checked_at < NOW() - INTERVAL '10 minutes') LIMIT 5")
        .then(function (q) { return Promise.all(q.rows.map(refreshResourceSize)); })
        .catch(function () {});
    }
    var type = req.body.type || null;
    var category = req.body.category || null;
    var search = req.body.search || '';
    var courseId = req.body.course_id ? parseInt(req.body.course_id) : null;
    var page = parseInt(req.body.page) || 1;
    var limit = Math.min(parseInt(req.body.limit) || 24, 60);
    var offset = (page - 1) * limit;
    var sort = req.body.sort || 'newest';

    var conditions = ["status = 'published'", "(COALESCE(content_url, '') <> '' OR type IN ('test','quiz') OR content_data IS NOT NULL)"];
    var params = [];
    var paramIdx = 1;

    if (section && section !== 'all') {
      conditions.push('section_slug = $' + paramIdx);
      params.push(section);
      paramIdx++;
    }
    if (type) {
      conditions.push('type = $' + paramIdx);
      params.push(type);
      paramIdx++;
    }
    if (category && category !== 'Barchasi') {
      conditions.push('category = $' + paramIdx);
      params.push(category);
      paramIdx++;
    }
    if (courseId) {
      conditions.push('course_id = $' + paramIdx);
      params.push(courseId);
      paramIdx++;
    }
    if (search.trim()) {
      var sTerm = '%' + search.trim().toLowerCase() + '%';
      conditions.push('(LOWER(title) LIKE $' + paramIdx + ' OR LOWER(COALESCE(description, \'\')) LIKE $' + paramIdx + ' OR LOWER(COALESCE(category, \'\')) LIKE $' + paramIdx + ' OR LOWER(COALESCE(author, \'\')) LIKE $' + paramIdx + ' OR LOWER(COALESCE(content_data::text, \'\')) LIKE $' + paramIdx + ')');
      params.push(sTerm);
      paramIdx++;
    }

    var whereClause = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
    var orderClause = sort === 'popular' ? 'ORDER BY view_count DESC, order_index ASC' :
                      sort === 'alphabetical' ? 'ORDER BY title ASC' :
                      'ORDER BY is_featured DESC, order_index ASC, id DESC';

    var countResult = await pool.query('SELECT COUNT(*)::int AS total FROM library_resources ' + whereClause, params);
    var total = countResult.rows[0].total;

    params.push(limit);
    params.push(offset);
    var dataResult = await pool.query(
      'SELECT library_resources.*, (SELECT title FROM courses WHERE id = library_resources.course_id) AS course_title FROM library_resources ' + whereClause + ' ' + orderClause + ' LIMIT $' + paramIdx + ' OFFSET $' + (paramIdx + 1),
      params
    );

    // Kategoriya hisoblagichlari (shu bo'lim bo'yicha)
    var catWhere = "WHERE status = 'published'";
    var catParams = [];
    if (section && section !== 'all') {
      catWhere += ' AND section_slug = $1';
      catParams.push(section);
    }
    var catResult = await pool.query(
      'SELECT category, COUNT(*)::int AS count FROM library_resources ' + catWhere + ' GROUP BY category ORDER BY count DESC',
      catParams
    );

    return res.json({
      ok: true,
      resources: dataResult.rows,
      total: total,
      page: page,
      totalPages: Math.ceil(total / limit),
      categories: catResult.rows
    });
  } catch (error) {
    console.error('LIBRARY V2 RESOURCES ERROR:', error);
    return res.status(500).json({ error: 'Kutubxona resurslarini yuklashda xatolik' });
  }
});

// Dedicated Student API: Yagona kitob tafsilotlari (Faqat library_books jadvali - 100% to'g'ri ID va mapping)
app.post('/api/library/v2/book/:id', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var bookId = parseInt(req.params.id);
    if (isNaN(bookId) || bookId <= 0) {
      return res.status(400).json({ error: 'Noto\'g\'ri kitob identifikatori' });
    }

    var bookRes = await pool.query('SELECT * FROM library_books WHERE id = $1', [bookId]);
    if (!bookRes.rows.length) {
      return res.status(404).json({ error: 'Kitob topilmadi' });
    }

    var bRow = bookRes.rows[0];

    // Nashr qilinmagan (qoralama) kitob faqat adminga ko'rinadi
    if (String(bRow.status || 'published') !== 'published' && !(await isAdminUserObject(user))) {
      return res.status(404).json({ error: 'Kitob topilmadi' });
    }

    // Ko'rishlar sonini inkrement qilish
    try {
      await pool.query('UPDATE library_books SET view_count = COALESCE(view_count, 0) + 1 WHERE id = $1', [bookId]);
      await pool.query('INSERT INTO library_views (user_id, resource_id, viewed_at) VALUES ($1, $2, NOW()) ON CONFLICT DO NOTHING', [user.id, bookId]).catch(() => {});
    } catch (vErr) {}

    // Bookmark & Saqlanganlik holati
    var isBookmarked = false;
    var isSaved = false;
    var savedCount = 0;
    var lastPage = 1;
    try {
      var sbResult = await pool.query('SELECT id FROM saved_books WHERE user_id = $1 AND book_id = $2', [user.id, bookId]);
      isSaved = sbResult.rows.length > 0;
      var bmResult = await pool.query('SELECT id FROM library_bookmarks WHERE user_id = $1 AND resource_id = $2', [user.id, bookId]);
      isBookmarked = isSaved || bmResult.rows.length > 0;
      var countRes = await pool.query('SELECT COUNT(*)::int AS count FROM saved_books WHERE book_id = $1', [bookId]);
      savedCount = countRes.rows[0].count || 0;
      var rpRes = await pool.query('SELECT page_number FROM reading_progress WHERE user_id = $1 AND book_id = $2', [user.id, bookId]);
      if (rpRes.rows.length) lastPage = rpRes.rows[0].page_number || 1;
    } catch (bmErr) {}

    var isLiked = false, likeCount = 0, readCount = 0;

    try {

      await ensureBookLikes();

      isLiked = (await pool.query('SELECT 1 FROM book_likes WHERE user_id = $1 AND book_id = $2', [user.id, bookId])).rows.length > 0;

      likeCount = (await pool.query('SELECT COUNT(*)::int AS c FROM book_likes WHERE book_id = $1', [bookId])).rows[0].c;

      readCount = (await pool.query('SELECT COUNT(*)::int AS c FROM reading_progress WHERE book_id = $1', [bookId])).rows[0].c;

    } catch (lkErr) {}

    var whatLearn = [];
    if (bRow.what_you_learn) {
      if (typeof bRow.what_you_learn === 'string') {
        try {
          var parsed = JSON.parse(bRow.what_you_learn);
          if (Array.isArray(parsed)) whatLearn = parsed;
          else whatLearn = bRow.what_you_learn.split('\n').filter(Boolean);
        } catch (e) {
          whatLearn = bRow.what_you_learn.split('\n').filter(Boolean);
        }
      } else if (Array.isArray(bRow.what_you_learn)) {
        whatLearn = bRow.what_you_learn;
      }
    }

    return res.json({
      ok: true,
      book: {
        id: bRow.id,
        type: 'book',
        title: bRow.title,
        author: bRow.author || 'Autodesk BIM & Architecture',
        short_description: bRow.short_description || '',
        description: bRow.short_description || '',
        what_you_learn: whatLearn,
        categories: bRow.categories || [],
        category: (bRow.categories && bRow.categories[0]) || 'Arxitektura',
        pdf_url: bRow.pdf_url || '',
        content_url: bRow.pdf_url || '',
        cover_url: bRow.cover_url || bRow.generated_cover_url || (bRow.drive_file_id ? `https://drive.google.com/thumbnail?id=${bRow.drive_file_id}&sz=w800` : ''),
        preview_image_url: bRow.cover_url || bRow.generated_cover_url || (bRow.drive_file_id ? `https://drive.google.com/thumbnail?id=${bRow.drive_file_id}&sz=w800` : ''),
        page_count: bRow.page_count || 0,
        reading_time_minutes: bRow.reading_time_minutes || 30,
        access_type: bRow.access_type || 'free',
        drive_file_id: bRow.drive_file_id,
        drive_file_name: bRow.drive_file_name,
        status: bRow.status,
        is_bookmarked: isBookmarked,
        is_saved: isSaved,
        saved_count: savedCount,
        last_page: lastPage,
        is_liked: isLiked,
        like_count: likeCount,
        read_count: readCount,
        i18n: bRow.i18n || null,
        view_count: (bRow.view_count || 0) + 1
      }
    });
  } catch (err) {
    console.error('LIBRARY V2 BOOK DETAIL ERROR:', err);
    return res.status(500).json({ error: 'Kitob ma\'lumotlarini yuklashda xatolik' });
  }
});

// Yagona resurs detail
app.post('/api/library/v2/resource/:id', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var resourceId = parseInt(req.params.id);
    var result = await pool.query('SELECT * FROM library_resources WHERE id = $1', [resourceId]);
    var isFromBooksTable = false;
    if (!result.rows.length) {
      // library_books jadvalidan izlash
      var bookRes = await pool.query('SELECT * FROM library_books WHERE id = $1', [resourceId]);
      if (bookRes.rows.length) {
        var bRow = bookRes.rows[0];
        isFromBooksTable = true;
        result = {
          rows: [{
            id: bRow.id,
            type: 'book',
            section_slug: 'books',
            title: bRow.title,
            subtitle: bRow.author ? ('Muallif: ' + bRow.author) : '',
            description: bRow.short_description,
            category: (bRow.categories && bRow.categories[0]) || 'Arxitektura',
            tags: bRow.categories || [],
            content_url: bRow.pdf_url,
            content_type: 'pdf',
            content_data: {
              what_you_learn: bRow.what_you_learn,
              reading_time_minutes: bRow.reading_time_minutes,
              access_type: bRow.access_type
            },
            preview_image_url: bRow.cover_url || bRow.generated_cover_url,
            author: bRow.author,
            page_count: bRow.page_count,
            status: bRow.status,
            view_count: bRow.view_count || 0
          }]
        };
      } else {
        return res.status(404).json({ error: 'Resurs topilmadi' });
      }
    }

    // Nashr qilinmagan (qoralama) resurs/kitob faqat adminga ko'rinadi
    if (String(result.rows[0].status || 'published') !== 'published' && !(await isAdminUserObject(user))) {
      return res.status(404).json({ error: 'Resurs topilmadi' });
    }

    if (!isFromBooksTable) await refreshResourceSize(result.rows[0]);

    // Bookmark holati
    var bmResult = await pool.query('SELECT id FROM library_bookmarks WHERE user_id = $1 AND resource_id = $2', [user.id, resourceId]);
    var isBookmarked = bmResult.rows.length > 0;

    // Ko'rish qayd qilish
    try {
      await pool.query('INSERT INTO library_views (user_id, resource_id) VALUES ($1, $2)', [user.id, resourceId]);
      if (isFromBooksTable) {
        await pool.query('UPDATE library_books SET view_count = view_count + 1 WHERE id = $1', [resourceId]);
      } else {
        await pool.query('UPDATE library_resources SET view_count = view_count + 1 WHERE id = $1', [resourceId]);
      }
    } catch (vErr) {}

    // O'xshash resurslar (same category, limit 4)
    var relatedResult = await pool.query(
      "SELECT id, type, title, category, preview_image_url, view_count FROM library_resources WHERE category = $1 AND id != $2 AND status = 'published' ORDER BY view_count DESC LIMIT 4",
      [result.rows[0].category, resourceId]
    );

    return res.json({
      ok: true,
      resource: result.rows[0],
      is_bookmarked: isBookmarked,
      related: relatedResult.rows
    });
  } catch (error) {
    console.error('LIBRARY V2 RESOURCE DETAIL ERROR:', error);
    return res.status(500).json({ error: 'Resurs ma\'lumotlarini olishda xatolik' });
  }
});

// ======================================================
// KUTUBXONA V2: SAQLANGAN KITOBLAR (SAVED BOOKS) & READING PROGRESS
// ======================================================

// ------------------------------------------------------
// KITOBLAR KATALOGI: like (yoqtirish), o'qilganlar va mashhurlik (orqaga mos)
// ------------------------------------------------------
var bookLikesReady = null;
function ensureBookLikes() {
  if (!bookLikesReady) {
    bookLikesReady = pool.query("CREATE TABLE IF NOT EXISTS book_likes (user_id INT NOT NULL, book_id INT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (user_id, book_id))")
      .catch(function (e) { console.warn('ensureBookLikes:', e.message); bookLikesReady = null; });
  }
  return bookLikesReady;
}

var libBooksHasI18n = null;
async function booksI18nColumnSql() {
  if (libBooksHasI18n === null) {
    try {
      var c = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'library_books' AND column_name = 'i18n'");
      libBooksHasI18n = c.rows.length > 0;
    } catch (e) { libBooksHasI18n = false; }
  }
  return libBooksHasI18n ? ', lb.i18n' : '';
}

app.post('/api/library/v2/books/toggle-like', async function (req, res) {
  try {
    await ensureBookLikes();
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });
    var bookId = parseInt(req.body.book_id, 10);
    if (!bookId) return res.status(400).json({ error: 'book_id majburiy' });
    var ex = await pool.query('SELECT 1 FROM book_likes WHERE user_id = $1 AND book_id = $2', [user.id, bookId]);
    var liked;
    if (ex.rows.length) { await pool.query('DELETE FROM book_likes WHERE user_id = $1 AND book_id = $2', [user.id, bookId]); liked = false; }
    else { await pool.query('INSERT INTO book_likes (user_id, book_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, bookId]); liked = true; }
    var c = await pool.query('SELECT COUNT(*)::int AS c FROM book_likes WHERE book_id = $1', [bookId]);
    return res.json({ ok: true, liked: liked, like_count: c.rows[0].c });
  } catch (e) {
    console.error('BOOK LIKE ERROR:', e.message);
    return res.status(500).json({ error: 'Saqlashda xatolik' });
  }
});

// Katalog: barcha nashr etilgan kitoblar (yengil maydonlar) + real faollik statistikasi
app.post('/api/library/v2/books/catalog', async function (req, res) {
  try {
    await ensureBookLikes();
    var user = req.body.initData ? await getOrCreateUser(req.body.initData).catch(function () { return null; }) : null;
    var uid = user ? user.id : 0;
    var i18nCol = await booksI18nColumnSql();
    var q = `
      SELECT lb.id, lb.title, lb.author, LEFT(COALESCE(lb.short_description, ''), 260) AS short_description,
             lb.categories, lb.tags, lb.cover_url, lb.generated_cover_url, lb.page_count, lb.reading_time_minutes,
             lb.access_type, lb.is_recommended, lb.language, lb.publication_year, lb.drive_file_id,
             COALESCE(lb.view_count, 0) AS view_count, lb.created_at${i18nCol},
             COALESCE((SELECT COUNT(*)::int FROM saved_books sb WHERE sb.book_id = lb.id), 0) AS saved_count,
             COALESCE((SELECT COUNT(*)::int FROM book_likes bl WHERE bl.book_id = lb.id), 0) AS like_count,
             COALESCE((SELECT COUNT(*)::int FROM reading_progress rp WHERE rp.book_id = lb.id), 0) AS read_count,
             EXISTS(SELECT 1 FROM saved_books usb WHERE usb.book_id = lb.id AND usb.user_id = $1) AS is_saved,
             EXISTS(SELECT 1 FROM book_likes ubl WHERE ubl.book_id = lb.id AND ubl.user_id = $1) AS is_liked,
             COALESCE((SELECT rp2.page_number FROM reading_progress rp2 WHERE rp2.book_id = lb.id AND rp2.user_id = $1), 1) AS last_page
      FROM library_books lb
      WHERE lb.status = 'published'
      ORDER BY lb.id DESC
      LIMIT 2000`;
    var r = await pool.query(q, [uid]);
    var books = r.rows.map(function (b) {
      b.pop_score = (Number(b.view_count) || 0) + (Number(b.read_count) || 0) * 2 + (Number(b.like_count) || 0) * 3 + (Number(b.saved_count) || 0) * 5;
      return b;
    });
    return res.json({ ok: true, books: books, total: books.length });
  } catch (err) {
    console.error('BOOKS CATALOG ERROR:', err);
    return res.status(500).json({ error: 'Kitoblar katalogini yuklashda xatolik' });
  }
});

// Kitobni saqlash (Saved books / bookmark toggle)
app.post('/api/library/v2/saved-books/toggle', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var bookId = parseInt(req.body.book_id);
    if (!bookId || isNaN(bookId)) return res.status(400).json({ error: 'book_id majburiy' });

    var existing = await pool.query('SELECT id FROM saved_books WHERE user_id = $1 AND book_id = $2', [user.id, bookId]);
    var saved = false;

    if (existing.rows.length > 0) {
      await pool.query('DELETE FROM saved_books WHERE user_id = $1 AND book_id = $2', [user.id, bookId]);
      await pool.query('DELETE FROM library_bookmarks WHERE user_id = $1 AND resource_id = $2', [user.id, bookId]).catch(() => {});
      saved = false;
    } else {
      await pool.query('INSERT INTO saved_books (user_id, book_id) VALUES ($1, $2) ON CONFLICT (user_id, book_id) DO NOTHING', [user.id, bookId]);
      await pool.query('INSERT INTO library_bookmarks (user_id, resource_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, bookId]).catch(() => {});
      saved = true;
    }

    var countRes = await pool.query('SELECT COUNT(*)::int AS count FROM saved_books WHERE book_id = $1', [bookId]);
    var savedCount = countRes.rows[0].count || 0;

    return res.json({
      ok: true,
      saved: saved,
      bookmarked: saved,
      saved_count: savedCount,
      message: saved ? 'Kitob saqlanganlarga qo‘shildi' : 'Kitob saqlanganlardan olib tashlandi'
    });
  } catch (error) {
    console.error('SAVED BOOKS TOGGLE ERROR:', error);
    return res.status(500).json({ error: 'Kitobni saqlashda xatolik yuz berdi' });
  }
});

// Foydalanuvchining shaxsiy saqlagan kitoblari ro'yxati (reading_progress bilan birga)
app.post('/api/library/v2/saved-books/list', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var result = await pool.query(`
      SELECT lb.*,
             sb.created_at AS saved_at,
             COALESCE(rp.page_number, 1) AS last_page,
             COALESCE((SELECT COUNT(*)::int FROM saved_books c_sb WHERE c_sb.book_id = lb.id), 0) AS saved_count,
             true AS is_saved
      FROM library_books lb
      JOIN saved_books sb ON sb.book_id = lb.id
      LEFT JOIN reading_progress rp ON rp.book_id = lb.id AND rp.user_id = $1
      WHERE sb.user_id = $1 AND lb.status = 'published'
      ORDER BY sb.created_at DESC
    `, [user.id]);

    return res.json({ ok: true, books: result.rows });
  } catch (error) {
    console.error('SAVED BOOKS LIST ERROR:', error);
    return res.status(500).json({ error: 'Saqlangan kitoblarni yuklashda xatolik' });
  }
});

// Eng ko'p saqlangan kitoblar reytingi (barcha o'quvchilar bo'yicha)
app.post('/api/library/v2/books/top-saved', async function (req, res) {
  try {
    var user = req.body.initData ? await getOrCreateUser(req.body.initData).catch(() => null) : null;
    var limit = Math.min(30, Math.max(1, parseInt(req.body.limit) || 10));

    var query = `
      SELECT lb.*,
             COUNT(sb.id)::int AS saved_count,
             ${user ? `EXISTS(SELECT 1 FROM saved_books usb WHERE usb.book_id = lb.id AND usb.user_id = ${user.id})` : 'false'} AS is_saved,
             ${user ? `COALESCE((SELECT rp.page_number FROM reading_progress rp WHERE rp.book_id = lb.id AND rp.user_id = ${user.id}), 1)` : '1'} AS last_page
      FROM library_books lb
      JOIN saved_books sb ON sb.book_id = lb.id
      WHERE lb.status = 'published'
      GROUP BY lb.id
      ORDER BY saved_count DESC, lb.is_recommended DESC, lb.id DESC
      LIMIT $1
    `;

    var result = await pool.query(query, [limit]);
    return res.json({ ok: true, books: result.rows });
  } catch (error) {
    console.error('TOP SAVED BOOKS ERROR:', error);
    return res.status(500).json({ error: 'Eng ko‘p saqlangan kitoblarni yuklashda xatolik' });
  }
});

// Kitob mutolaa sahifasini eslab qolish (Reading progress)
app.post('/api/library/v2/reading-progress/save', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var bookId = parseInt(req.body.book_id);
    var pageNum = Math.max(1, parseInt(req.body.page_number) || 1);
    if (!bookId || isNaN(bookId)) return res.status(400).json({ error: 'book_id majburiy' });

    await pool.query(`
      INSERT INTO reading_progress (user_id, book_id, page_number, updated_at)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (user_id, book_id)
      DO UPDATE SET page_number = EXCLUDED.page_number, updated_at = NOW()
    `, [user.id, bookId, pageNum]);

    return res.json({ ok: true, book_id: bookId, page_number: pageNum });
  } catch (error) {
    console.error('READING PROGRESS SAVE ERROR:', error);
    return res.status(500).json({ error: 'Sahifani saqlashda xatolik' });
  }
});

// Kitob mutolaa sahifasini olish (Reading progress)
app.post('/api/library/v2/reading-progress/get', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var bookId = parseInt(req.body.book_id);
    if (!bookId || isNaN(bookId)) return res.status(400).json({ error: 'book_id majburiy' });

    var result = await pool.query('SELECT page_number FROM reading_progress WHERE user_id = $1 AND book_id = $2', [user.id, bookId]);
    var pageNumber = result.rows.length ? result.rows[0].page_number : 1;

    return res.json({ ok: true, book_id: bookId, page_number: pageNumber });
  } catch (error) {
    console.error('READING PROGRESS GET ERROR:', error);
    return res.status(500).json({ error: 'Sahifani yuklashda xatolik' });
  }
});

// Bookmark toggle
app.post('/api/library/v2/bookmark/toggle', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var resourceId = parseInt(req.body.resource_id);
    if (!resourceId) return res.status(400).json({ error: 'resource_id majburiy' });

    var existing = await pool.query('SELECT id FROM library_bookmarks WHERE user_id = $1 AND resource_id = $2', [user.id, resourceId]);

    if (existing.rows.length > 0) {
      await pool.query('DELETE FROM library_bookmarks WHERE user_id = $1 AND resource_id = $2', [user.id, resourceId]);
      return res.json({ ok: true, bookmarked: false, message: 'Sevimlilardan olib tashlandi' });
    } else {
      await pool.query('INSERT INTO library_bookmarks (user_id, resource_id) VALUES ($1, $2)', [user.id, resourceId]);
      return res.json({ ok: true, bookmarked: true, message: 'Sevimlilarga saqlandi' });
    }
  } catch (error) {
    console.error('LIBRARY V2 BOOKMARK ERROR:', error);
    return res.status(500).json({ error: 'Bookmark xatosi' });
  }
});

// Bookmarklar ro'yxati
app.post('/api/library/v2/bookmarks', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var result = await pool.query(`
      SELECT lr.* FROM library_resources lr
      JOIN library_bookmarks lb ON lb.resource_id = lr.id
      WHERE lb.user_id = $1 AND lr.status = 'published'
      ORDER BY lb.created_at DESC
    `, [user.id]);

    return res.json({ ok: true, resources: result.rows });
  } catch (error) {
    console.error('LIBRARY V2 BOOKMARKS ERROR:', error);
    return res.status(500).json({ error: 'Sevimlilarni yuklashda xatolik' });
  }
});

// Yaqinda ko'rilganlar
app.post('/api/library/v2/recent', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ error: 'Autentifikatsiya xatosi' });

    var result = await pool.query(`
      SELECT DISTINCT ON (lr.id) lr.*, lv.viewed_at
      FROM library_resources lr
      JOIN library_views lv ON lv.resource_id = lr.id
      WHERE lv.user_id = $1 AND lr.status = 'published'
      ORDER BY lr.id, lv.viewed_at DESC
    `, [user.id]);

    // Sort by most recent view
    var sorted = result.rows.sort(function(a, b) {
      return new Date(b.viewed_at) - new Date(a.viewed_at);
    }).slice(0, 10);

    return res.json({ ok: true, resources: sorted });
  } catch (error) {
    console.error('LIBRARY V2 RECENT ERROR:', error);
    return res.status(500).json({ error: 'Yaqinda ko\'rilganlarni yuklashda xatolik' });
  }
});

// Kategoriyalar ro'yxati
app.post('/api/library/v2/categories', async function (req, res) {
  try {
    var result = await pool.query('SELECT * FROM library_categories WHERE is_active = true ORDER BY order_index ASC');
    return res.json({ ok: true, categories: result.rows });
  } catch (error) {
    console.error('LIBRARY V2 CATEGORIES ERROR:', error);
    return res.status(500).json({ error: 'Kategoriyalarni yuklashda xatolik' });
  }
});

// ======================================================
// LEARNING CENTER API (ARXITEKTURA VA ISHCHI HUJJATLAR)
// ======================================================

app.post('/api/learning/content', async function (req, res) {
  try {
    var user = null;
    var completedStageIds = [];
    var hasAccess = false;

    if (req.body && req.body.initData) {
      try {
        var tgUser = verifyInitData(req.body.initData);
        if (tgUser && tgUser.id) {
          var uRes = await pool.query('SELECT id, access_until FROM users WHERE telegram_id = $1', [tgUser.id]);
          if (uRes.rows[0]) {
            user = uRes.rows[0];
            hasAccess = Boolean(user.access_until && new Date(user.access_until) > new Date());
            var pRes = await pool.query('SELECT stage_id FROM learning_progress WHERE user_id = $1', [user.id]);
            completedStageIds = pRes.rows.map(function (r) { return r.stage_id; });
          }
        }
      } catch (authErr) {}
    }

    var stagesResult = await pool.query(
      'SELECT id, stage_number, title, subtitle, description, topics, lessons, order_index, is_pro FROM learning_stages ORDER BY order_index ASC, stage_number ASC'
    );

    var resourcesResult = await pool.query(
      'SELECT id, stage_id, title, author, year, language, topic, benefit_description, resource_type, pdf_url, web_url, verification_note, is_free, is_pro, order_index FROM learning_resources ORDER BY order_index ASC, id ASC'
    );

    var tablesResult = await pool.query(
      'SELECT id, table_key, title, subtitle, columns, rows, order_index FROM learning_tables ORDER BY order_index ASC, id ASC'
    );

    return res.json({
      ok: true,
      stages: stagesResult.rows,
      resources: resourcesResult.rows,
      tables: tablesResult.rows,
      completed_stages: completedStageIds,
      has_access: hasAccess
    });
  } catch (error) {
    console.error('GET LEARNING CONTENT ERROR:', error);
    return res.status(500).json({ error: 'O\'rganish ma\'lumotlarini olishda server xatosi' });
  }
});

app.post('/api/learning/progress/toggle', async function (req, res) {
  try {
    if (!req.body || !req.body.initData) {
      return res.status(401).json({ error: 'Avtorizatsiya talab qilinadi' });
    }
    var tgUser = verifyInitData(req.body.initData);
    if (!tgUser || !tgUser.id) {
      return res.status(401).json({ error: 'Yaroqsiz autentifikatsiya' });
    }

    var stageId = parseInt(req.body.stage_id, 10);
    if (!stageId || isNaN(stageId)) {
      return res.status(400).json({ error: 'stage_id ko\'rsatilishi shart' });
    }

    var uRes = await pool.query('SELECT id FROM users WHERE telegram_id = $1', [tgUser.id]);
    if (!uRes.rows[0]) {
      return res.status(404).json({ error: 'Foydalanuvchi topilmadi' });
    }
    var userId = uRes.rows[0].id;

    var checkRes = await pool.query(
      'SELECT id FROM learning_progress WHERE user_id = $1 AND stage_id = $2',
      [userId, stageId]
    );

    var isCompleted = false;
    if (checkRes.rows[0]) {
      await pool.query('DELETE FROM learning_progress WHERE user_id = $1 AND stage_id = $2', [userId, stageId]);
      isCompleted = false;
    } else {
      await pool.query(
        'INSERT INTO learning_progress (user_id, stage_id, completed_at) VALUES ($1, $2, NOW()) ON CONFLICT DO NOTHING',
        [userId, stageId]
      );
      isCompleted = true;
    }

    var pRes = await pool.query('SELECT stage_id FROM learning_progress WHERE user_id = $1', [userId]);
    var completedStageIds = pRes.rows.map(function (r) { return r.stage_id; });

    return res.json({
      ok: true,
      completed: isCompleted,
      completed_stages: completedStageIds
    });
  } catch (error) {
    console.error('TOGGLE LEARNING PROGRESS ERROR:', error);
    return res.status(500).json({ error: 'Progressni yangilashda xatolik yuz berdi' });
  }
});

app.post('/api/admin/learning/stage/save', requireAdmin, async function (req, res) {
  try {
    var b = req.body;
    var id = b.id ? parseInt(b.id, 10) : null;
    var stageNumber = parseInt(b.stage_number, 10);
    var title = String(b.title || '').trim();
    var subtitle = String(b.subtitle || '').trim();
    var description = String(b.description || '').trim();
    var topics = Array.isArray(b.topics) ? b.topics : [];
    var orderIndex = parseInt(b.order_index, 10) || stageNumber;
    var isPro = Boolean(b.is_pro);

    if (!title || !stageNumber) {
      return res.status(400).json({ error: 'Sarlavha va bosqich raqami shart' });
    }

    if (id) {
      await pool.query(
        'UPDATE learning_stages SET stage_number = $1, title = $2, subtitle = $3, description = $4, topics = $5, order_index = $6, is_pro = $7 WHERE id = $8',
        [stageNumber, title, subtitle, description, JSON.stringify(topics), orderIndex, isPro, id]
      );
    } else {
      await pool.query(
        'INSERT INTO learning_stages (stage_number, title, subtitle, description, topics, order_index, is_pro) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [stageNumber, title, subtitle, description, JSON.stringify(topics), orderIndex, isPro]
      );
    }

    return res.json({ ok: true, message: 'Bosqich muvaffaqiyatli saqlandi' });
  } catch (error) {
    console.error('ADMIN STAGE SAVE ERROR:', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/learning/resource/save', requireAdmin, async function (req, res) {
  try {
    var b = req.body;
    var id = b.id ? parseInt(b.id, 10) : null;
    var stageId = b.stage_id ? parseInt(b.stage_id, 10) : null;
    var title = String(b.title || '').trim();
    var author = String(b.author || '').trim();
    var year = String(b.year || '').trim();
    var language = String(b.language || 'uz').trim();
    var topic = String(b.topic || '').trim();
    var benefit = String(b.benefit_description || '').trim();
    var resourceType = String(b.resource_type || 'book').trim();
    var pdfUrl = String(b.pdf_url || '').trim();
    var webUrl = String(b.web_url || '').trim();
    var isFree = b.is_free !== undefined ? Boolean(b.is_free) : true;
    var isPro = Boolean(b.is_pro);
    var orderIndex = parseInt(b.order_index, 10) || 0;

    if (!title) {
      return res.status(400).json({ error: 'Resurs nomi ko\'rsatilishi shart' });
    }

    if (id) {
      await pool.query(
        `UPDATE learning_resources SET stage_id = $1, title = $2, author = $3, year = $4, language = $5, topic = $6,
         benefit_description = $7, resource_type = $8, pdf_url = $9, web_url = $10, is_free = $11, is_pro = $12, order_index = $13 WHERE id = $14`,
        [stageId, title, author, year, language, topic, benefit, resourceType, pdfUrl, webUrl, isFree, isPro, orderIndex, id]
      );
    } else {
      await pool.query(
        `INSERT INTO learning_resources (stage_id, title, author, year, language, topic, benefit_description, resource_type, pdf_url, web_url, is_free, is_pro, order_index)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [stageId, title, author, year, language, topic, benefit, resourceType, pdfUrl, webUrl, isFree, isPro, orderIndex]
      );
    }

    return res.json({ ok: true, message: 'Resurs saqlandi' });
  } catch (error) {
    console.error('ADMIN RESOURCE SAVE ERROR:', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/learning/resource/delete', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.body.id, 10);
    if (!id) return res.status(400).json({ error: 'ID topilmadi' });
    await pool.query('DELETE FROM learning_resources WHERE id = $1', [id]);
    return res.json({ ok: true, message: 'Resurs o\'chirildi' });
  } catch (error) {
    console.error('ADMIN RESOURCE DELETE ERROR:', error);
    return res.status(500).json({ error: error.message });
  }
});

// ======================================================
// MATERIALLAR KUTUBXONASI (MATERIALS KNOWLEDGE BASE) API
// ======================================================

// ------------------------------------------------------
// MATERIALLAR STATISTIKASI: ko'rishlar, like va saqlashlar (orqaga mos, buzmaydi)
// ------------------------------------------------------
var matStatsReady = null;
function ensureMatStats() {
  if (!matStatsReady) {
    matStatsReady = (async function () {
      try {
        await pool.query("ALTER TABLE materials ADD COLUMN IF NOT EXISTS view_count INT DEFAULT 0");
        await pool.query("CREATE TABLE IF NOT EXISTS material_likes (user_id INT NOT NULL, material_id INT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (user_id, material_id))");
        await pool.query("CREATE TABLE IF NOT EXISTS material_saves (user_id INT NOT NULL, material_id INT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (user_id, material_id))");
        await pool.query("CREATE TABLE IF NOT EXISTS material_view_log (user_id INT NOT NULL, material_id INT NOT NULL, viewed_on DATE NOT NULL DEFAULT CURRENT_DATE, PRIMARY KEY (user_id, material_id, viewed_on))");
      } catch (e) {
        console.warn('ensureMatStats:', e.message);
        matStatsReady = null;
      }
    })();
  }
  return matStatsReady;
}

async function matUserFromReq(req) {
  try { return await getOrCreateUser(req.body && req.body.initData); } catch (e) { return null; }
}

app.post('/api/materials/my-state', async function (req, res) {
  try {
    await ensureMatStats();
    var user = await matUserFromReq(req);
    if (!user) return res.json({ ok: true, liked_ids: [], saved_ids: [] });
    var l = await pool.query('SELECT material_id FROM material_likes WHERE user_id = $1', [user.id]);
    var sv = await pool.query('SELECT material_id FROM material_saves WHERE user_id = $1', [user.id]);
    return res.json({ ok: true, liked_ids: l.rows.map(function (r) { return r.material_id; }), saved_ids: sv.rows.map(function (r) { return r.material_id; }) });
  } catch (e) {
    return res.json({ ok: true, liked_ids: [], saved_ids: [] });
  }
});

async function toggleMatFlag(req, res, table) {
  try {
    await ensureMatStats();
    var user = await matUserFromReq(req);
    if (!user) return res.status(401).json({ error: 'Avtorizatsiya kerak' });
    var mid = parseInt(req.body.id, 10);
    if (!mid) return res.status(400).json({ error: 'Material ID kerak' });
    var ex = await pool.query('SELECT 1 FROM ' + table + ' WHERE user_id = $1 AND material_id = $2', [user.id, mid]);
    var on;
    if (ex.rows.length) { await pool.query('DELETE FROM ' + table + ' WHERE user_id = $1 AND material_id = $2', [user.id, mid]); on = false; }
    else { await pool.query('INSERT INTO ' + table + ' (user_id, material_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, mid]); on = true; }
    var c = await pool.query('SELECT COUNT(*)::int AS c FROM ' + table + ' WHERE material_id = $1', [mid]);
    return res.json({ ok: true, active: on, count: c.rows[0].c });
  } catch (e) {
    console.error('TOGGLE MATERIAL FLAG ERROR:', e.message);
    return res.status(500).json({ error: 'Saqlashda xatolik' });
  }
}
app.post('/api/materials/toggle-like', function (req, res) { return toggleMatFlag(req, res, 'material_likes'); });
app.post('/api/materials/toggle-save', function (req, res) { return toggleMatFlag(req, res, 'material_saves'); });

app.all('/api/materials/liked', async function (req, res) {
  try {
    await ensureMatStats();
    var user = await matUserFromReq(req);
    if (!user) return res.status(401).json({ ok: false, error: 'Avtorizatsiya kerak' });
    var q = `
      SELECT m.*, c.name AS category_name, c.slug AS category_slug, c.icon AS category_icon
      FROM material_likes ml
      JOIN materials m ON m.id = ml.material_id
      LEFT JOIN material_categories c ON c.id = m.category_id
      WHERE ml.user_id = $1
      ORDER BY ml.created_at DESC
    `;
    var result = await pool.query(q, [user.id]);
    return res.json({ ok: true, materials: result.rows, total: result.rows.length });
  } catch (err) {
    console.error('GET LIKED MATERIALS ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.all('/api/materials/saved', async function (req, res) {
  try {
    await ensureMatStats();
    var user = await matUserFromReq(req);
    if (!user) return res.status(401).json({ ok: false, error: 'Avtorizatsiya kerak' });
    var category = (req.query.category || (req.body && req.body.category) || '').trim();
    var params = [user.id];
    var whereCategory = '';
    if (category && category !== 'all') {
      params.push(category);
      whereCategory = 'AND (c.slug = $2 OR m.category_slug = $2 OR c.name = $2)';
    }
    var q = `
      SELECT m.*, c.name AS category_name, c.slug AS category_slug, c.icon AS category_icon
      FROM material_saves ms
      JOIN materials m ON m.id = ms.material_id
      LEFT JOIN material_categories c ON c.id = m.category_id
      WHERE ms.user_id = $1 ${whereCategory}
      ORDER BY ms.created_at DESC
    `;
    var result = await pool.query(q, params);
    return res.json({ ok: true, materials: result.rows, total: result.rows.length });
  } catch (err) {
    console.error('GET SAVED MATERIALS ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ======================================================
// UNIVERSAL KUTUBXONA REACTIONS (LIKES & SAVES)
// Kitoblar, Manbalar, Testlar, Materiallar, Normativlar, Jarayonlar
// ======================================================
var reactionsTableReady = null;
function ensureUniversalReactions() {
  if (!reactionsTableReady) {
    reactionsTableReady = (async function () {
      try {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS library_user_reactions (
            id SERIAL PRIMARY KEY,
            user_id INT NOT NULL,
            content_type VARCHAR(32) NOT NULL,
            content_id VARCHAR(64) NOT NULL,
            action_type VARCHAR(16) NOT NULL,
            title TEXT,
            subtitle TEXT,
            image_url TEXT,
            category TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            CONSTRAINT uq_lib_user_reaction UNIQUE (user_id, content_type, content_id, action_type)
          );
          CREATE INDEX IF NOT EXISTS idx_lib_user_reactions_user ON library_user_reactions (user_id, action_type);
        `);
      } catch (e) {
        console.warn('ensureUniversalReactions:', e.message);
        reactionsTableReady = null;
      }
    })();
  }
  return reactionsTableReady;
}

async function universalUserFromReq(req) {
  try {
    var initData = (req.body && req.body.initData) || (req.query && req.query.initData) || req.headers['x-telegram-init-data'];
    return await getOrCreateUser(initData);
  } catch (e) {
    return null;
  }
}

app.post('/api/library/reactions/toggle', async function (req, res) {
  try {
    await ensureUniversalReactions();
    var user = await universalUserFromReq(req);
    if (!user) return res.status(401).json({ ok: false, error: 'Avtorizatsiya talab qilinadi' });

    var { content_type, content_id, action_type, title, subtitle, image_url, category } = req.body || {};
    if (!content_type || !content_id || !action_type) {
      return res.status(400).json({ ok: false, error: 'content_type, content_id va action_type majburiy' });
    }
    action_type = String(action_type).toLowerCase();
    content_type = String(content_type).toLowerCase();
    var cid = String(content_id);

    var existing = await pool.query(
      'SELECT id FROM library_user_reactions WHERE user_id = $1 AND content_type = $2 AND content_id = $3 AND action_type = $4',
      [user.id, content_type, cid, action_type]
    );

    var active = false;
    if (existing.rows.length) {
      await pool.query(
        'DELETE FROM library_user_reactions WHERE user_id = $1 AND content_type = $2 AND content_id = $3 AND action_type = $4',
        [user.id, content_type, cid, action_type]
      );
      active = false;
    } else {
      await pool.query(
        `INSERT INTO library_user_reactions (user_id, content_type, content_id, action_type, title, subtitle, image_url, category)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (user_id, content_type, content_id, action_type) DO UPDATE
         SET title = EXCLUDED.title, subtitle = EXCLUDED.subtitle, image_url = EXCLUDED.image_url, category = EXCLUDED.category`,
        [user.id, content_type, cid, action_type, title || null, subtitle || null, image_url || null, category || null]
      );
      active = true;
    }

    // Bidirectional sync with legacy tables so nothing breaks
    var intId = parseInt(cid, 10);
    if (content_type === 'material' && !isNaN(intId)) {
      var table = action_type === 'like' ? 'material_likes' : 'material_saves';
      if (active) {
        await pool.query(`INSERT INTO ${table} (user_id, material_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [user.id, intId]).catch(() => {});
      } else {
        await pool.query(`DELETE FROM ${table} WHERE user_id = $1 AND material_id = $2`, [user.id, intId]).catch(() => {});
      }
    } else if (content_type === 'book' && !isNaN(intId)) {
      if (action_type === 'like') {
        if (active) await pool.query('INSERT INTO book_likes (user_id, book_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, intId]).catch(() => {});
        else await pool.query('DELETE FROM book_likes WHERE user_id = $1 AND book_id = $2', [user.id, intId]).catch(() => {});
      } else {
        if (active) await pool.query('INSERT INTO saved_books (user_id, book_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, intId]).catch(() => {});
        else await pool.query('DELETE FROM saved_books WHERE user_id = $1 AND book_id = $2', [user.id, intId]).catch(() => {});
      }
    } else if (content_type === 'resource' && !isNaN(intId) && action_type === 'save') {
      if (active) await pool.query('INSERT INTO library_bookmarks (user_id, resource_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, intId]).catch(() => {});
      else await pool.query('DELETE FROM library_bookmarks WHERE user_id = $1 AND resource_id = $2', [user.id, intId]).catch(() => {});
    }

    var countRes = await pool.query(
      'SELECT COUNT(*)::int AS count FROM library_user_reactions WHERE content_type = $1 AND content_id = $2 AND action_type = $3',
      [content_type, cid, action_type]
    );

    return res.json({ ok: true, active, count: countRes.rows[0]?.count || 0 });
  } catch (err) {
    console.error('TOGGLE UNIVERSAL REACTION ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.all('/api/library/reactions/my-state', async function (req, res) {
  try {
    await ensureUniversalReactions();
    var user = await universalUserFromReq(req);
    if (!user) {
      return res.json({
        ok: true,
        liked: { book: [], material: [], normative: [], resource: [], test: [], process: [] },
        saved: { book: [], material: [], normative: [], resource: [], test: [], process: [] }
      });
    }

    var rRes = await pool.query('SELECT content_type, content_id, action_type FROM library_user_reactions WHERE user_id = $1', [user.id]);
    var liked = { book: [], material: [], normative: [], resource: [], test: [], process: [] };
    var saved = { book: [], material: [], normative: [], resource: [], test: [], process: [] };

    rRes.rows.forEach(function (r) {
      var target = r.action_type === 'like' ? liked : saved;
      if (!target[r.content_type]) target[r.content_type] = [];
      target[r.content_type].push(r.content_id);
    });

    try {
      var [matL, matS, bkL, bkS, resS] = await Promise.all([
        pool.query('SELECT material_id FROM material_likes WHERE user_id = $1', [user.id]).catch(() => ({ rows: [] })),
        pool.query('SELECT material_id FROM material_saves WHERE user_id = $1', [user.id]).catch(() => ({ rows: [] })),
        pool.query('SELECT book_id FROM book_likes WHERE user_id = $1', [user.id]).catch(() => ({ rows: [] })),
        pool.query('SELECT book_id FROM saved_books WHERE user_id = $1', [user.id]).catch(() => ({ rows: [] })),
        pool.query('SELECT resource_id FROM library_bookmarks WHERE user_id = $1', [user.id]).catch(() => ({ rows: [] }))
      ]);

      matL.rows.forEach(function(r) { var s = String(r.material_id); if (!liked.material.includes(s)) liked.material.push(s); });
      matS.rows.forEach(function(r) { var s = String(r.material_id); if (!saved.material.includes(s)) saved.material.push(s); });
      bkL.rows.forEach(function(r) { var s = String(r.book_id); if (!liked.book.includes(s)) liked.book.push(s); });
      bkS.rows.forEach(function(r) { var s = String(r.book_id); if (!saved.book.includes(s)) saved.book.push(s); });
      resS.rows.forEach(function(r) { var s = String(r.resource_id); if (!saved.resource.includes(s)) saved.resource.push(s); });
    } catch (legErr) {
      console.warn('Legacy reactions merge warning:', legErr.message);
    }

    return res.json({ ok: true, liked, saved });
  } catch (err) {
    console.error('UNIVERSAL REACTIONS MY-STATE ERROR:', err);
    return res.json({
      ok: true,
      liked: { book: [], material: [], normative: [], resource: [], test: [], process: [] },
      saved: { book: [], material: [], normative: [], resource: [], test: [], process: [] }
    });
  }
});

app.all('/api/library/reactions/list', async function (req, res) {
  try {
    await ensureUniversalReactions();
    var user = await universalUserFromReq(req);
    if (!user) return res.status(401).json({ ok: false, error: 'Avtorizatsiya talab qilinadi' });

    var action_type = (req.query.action_type || (req.body && req.body.action_type) || 'save').toLowerCase();
    var content_type = (req.query.content_type || (req.body && req.body.content_type) || 'all').toLowerCase();

    var params = [user.id, action_type];
    var whereType = '';
    if (content_type && content_type !== 'all') {
      params.push(content_type);
      whereType = 'AND content_type = $3';
    }

    var rRes = await pool.query(
      `SELECT * FROM library_user_reactions
       WHERE user_id = $1 AND action_type = $2 ${whereType}
       ORDER BY created_at DESC`,
      params
    );

    return res.json({ ok: true, items: rRes.rows, total: rRes.rows.length });
  } catch (err) {
    console.error('UNIVERSAL REACTIONS LIST ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// 1. Kategoriyalar va ishlab chiqaruvchilar ro'yxati (GET & POST)
app.all('/api/materials/categories', async function (req, res) {
  try {
    var catRes = await pool.query(`
      SELECT c.*, COUNT(m.id)::int AS materials_count
      FROM material_categories c
      LEFT JOIN materials m ON m.category_id = c.id AND m.status = 'published'
      WHERE c.is_active = true
      GROUP BY c.id
      ORDER BY c.sort_order ASC, c.id ASC
    `);

    var mfgRes = await pool.query(`
      SELECT id, name, slug, country, logo, website, description
      FROM material_manufacturers
      ORDER BY name ASC
    `);

    var cats = catRes.rows || [];
    var mfgs = mfgRes.rows || [];

    if (!cats.length && materialsModule.SEED_CATEGORIES) {
      cats = materialsModule.SEED_CATEGORIES;
    }
    if (!mfgs.length && materialsModule.SEED_MANUFACTURERS) {
      mfgs = materialsModule.SEED_MANUFACTURERS;
    }

    return res.json({
      ok: true,
      categories: cats,
      manufacturers: mfgs
    });
  } catch (error) {
    console.error('GET MATERIALS CATEGORIES ERROR:', error);
    return res.json({
      ok: true,
      categories: materialsModule.SEED_CATEGORIES || [],
      manufacturers: materialsModule.SEED_MANUFACTURERS || []
    });
  }
});

// 2. Materiallar ro'yxati (Search, Filters, Pagination - GET & POST)
// 2. Materiallar ro'yxati (Search, Filters, Pagination - GET & POST)
app.all('/api/materials/list', async function (req, res) {
  try {
    var b = Object.assign({}, req.query, req.body);
    var search = (b.search || '').trim().toLowerCase();
    var categorySlug = (b.category_slug || '').trim();
    var subcategory = (b.subcategory || b.subcategory_name || '').trim();
    var manufacturerSlug = (b.manufacturer_slug || '').trim();
    var scope = (b.scope || '').trim().toLowerCase();
    var purposeTag = (b.purpose_tag || b.purpose || '').trim().toLowerCase();
    var isFrequent = Boolean(b.is_frequent === true || b.is_frequent === 'true');
    var filterVerified = Boolean(b.filter_verified === true || b.filter_verified === 'true');
    var filterInterior = Boolean(b.filter_interior === true || b.filter_interior === 'true');
    var filterMoisture = Boolean(b.filter_moisture === true || b.filter_moisture === 'true');
    var filterFire = Boolean(b.filter_fire === true || b.filter_fire === 'true');
    var status = (b.status || 'published').trim();
    var sort = b.sort || 'newest';
    var limit = Math.min(Math.max(parseInt(b.limit, 10) || 100, 1), 1500);
    var offset = Math.max(parseInt(b.offset, 10) || 0, 0);

    var whereClauses = [];
    var params = [];
    var paramIdx = 1;

    // Status filtering
    if (status !== 'all') {
      whereClauses.push('m.status = $' + paramIdx++);
      params.push(status);
    }

    // Scope filtering (Arxitektura vs Interyer vs Barchasi)
    if (scope && scope !== 'all' && scope !== 'barchasi') {
      if (scope === 'architecture' || scope === 'arxitektura' || scope === 'qurilish') {
        whereClauses.push("(COALESCE(m.scope, 'both') IN ('architecture', 'both') OR COALESCE(c.scope, 'both') IN ('architecture', 'both'))");
      } else if (scope === 'interior' || scope === 'interyer' || scope === 'dizayn') {
        whereClauses.push("(COALESCE(m.scope, 'both') IN ('interior', 'both') OR COALESCE(c.scope, 'both') IN ('interior', 'both'))");
      }
    }

    // Purpose / Area filter
    if (purposeTag && purposeTag !== 'all' && purposeTag !== 'barchasi') {
      whereClauses.push('m.purpose_tag = $' + paramIdx++);
      params.push(purposeTag);
    }

    // Category filter
    if (categorySlug && categorySlug !== 'all' && categorySlug !== 'barchasi') {
      whereClauses.push('c.slug = $' + paramIdx++);
      params.push(categorySlug);
    }

    // Subcategory filter (e.g. Soya profillari, GKL, etc.)
    if (subcategory && subcategory !== 'all') {
      whereClauses.push('m.subcategory_name ILIKE $' + paramIdx++);
      params.push('%' + subcategory + '%');
    }

    // Frequent filter (Ko'p ishlatiladiganlar)
    if (isFrequent) {
      whereClauses.push('m.is_frequent = true');
    }

    // Manufacturer filter
    if (manufacturerSlug && manufacturerSlug !== 'all') {
      whereClauses.push('mfg.slug = $' + paramIdx++);
      params.push(manufacturerSlug);
    }

    // Verified only
    if (filterVerified) {
      whereClauses.push("(m.verification_status = 'verified' OR m.image_verified = true)");
    }

    // Interior filter
    if (filterInterior) {
      whereClauses.push("(m.scope = 'interior' OR m.material_type ILIKE '%ichki%' OR m.material_type ILIKE '%indoor%' OR m.description ILIKE '%ichki%')");
    }

    // Moisture resistance filter
    if (filterMoisture) {
      whereClauses.push("(m.moisture_resistance ILIKE '%yuqori%' OR m.moisture_resistance ILIKE '%100%' OR m.material_type ILIKE '%nam%' OR m.description ILIKE '%namlik%' OR EXISTS (SELECT 1 FROM material_specifications ms WHERE ms.material_id = m.id AND ms.parameter ILIKE '%moisture%'))");
    }

    // Fire resistance filter
    if (filterFire) {
      whereClauses.push("(m.fire_rating ILIKE '%KM0%' OR m.fire_rating ILIKE '%NG%' OR m.fire_rating ILIKE '%G1%' OR EXISTS (SELECT 1 FROM material_specifications ms WHERE ms.material_id = m.id AND ms.parameter = 'fire_rating' AND (ms.value ILIKE '%A1%' OR ms.value ILIKE '%G1%' OR ms.value ILIKE '%НГ%')))");
    }

    // Multilingual Search across UZ, RU, English, Aliases, Subcategories
    if (search) {
      whereClauses.push(`(
        m.name ILIKE $` + paramIdx + ` OR
        m.name_uz ILIKE $` + paramIdx + ` OR
        m.name_ru ILIKE $` + paramIdx + ` OR
        m.original_name ILIKE $` + paramIdx + ` OR
        m.english_name ILIKE $` + paramIdx + ` OR
        m.name_en ILIKE $` + paramIdx + ` OR
        m.brand ILIKE $` + paramIdx + ` OR
        m.article ILIKE $` + paramIdx + ` OR
        m.collection ILIKE $` + paramIdx + ` OR
        m.subcategory_name ILIKE $` + paramIdx + ` OR
        m.product_code ILIKE $` + paramIdx + ` OR
        m.description ILIKE $` + paramIdx + ` OR
        m.description_uz ILIKE $` + paramIdx + ` OR
        m.description_ru ILIKE $` + paramIdx + ` OR
        m.description_en ILIKE $` + paramIdx + ` OR
        m.usage_area ILIKE $` + paramIdx + ` OR
        m.usage_area_uz ILIKE $` + paramIdx + ` OR
        mfg.name ILIKE $` + paramIdx + ` OR
        c.name ILIKE $` + paramIdx + ` OR
        EXISTS (
          SELECT 1 FROM unnest(m.aliases) a WHERE a ILIKE $` + paramIdx + `
        )
      )`);
      params.push('%' + search + '%');
      paramIdx++;
    }

    var whereSql = whereClauses.length ? 'WHERE ' + whereClauses.join(' AND ') : '';
    await ensureMatStats();

    // Sorting
    var orderSql = 'ORDER BY m.id DESC';
    if (sort === 'name_asc') orderSql = 'ORDER BY COALESCE(m.name_uz, m.name) ASC';
    else if (sort === 'verified') orderSql = 'ORDER BY m.verification_status ASC, m.last_verified_at DESC';
    else if (sort === 'frequent') orderSql = 'ORDER BY m.is_frequent DESC, m.id DESC';
    else if (sort === 'newest') orderSql = 'ORDER BY m.created_at DESC, m.id DESC';
    else if (sort === 'views') orderSql = 'ORDER BY COALESCE(m.view_count, 0) DESC, m.id DESC';

    // Total count
    var countQuery = `
      SELECT COUNT(m.id)::int AS total
      FROM materials m
      LEFT JOIN material_categories c ON c.id = m.category_id
      LEFT JOIN material_manufacturers mfg ON mfg.id = m.manufacturer_id
      ${whereSql}
    `;
    var countRes = await pool.query(countQuery, params);
    var total = countRes.rows[0] ? countRes.rows[0].total : 0;

    // List query
    var listParams = params.slice();
    listParams.push(limit);
    var limitIdx = paramIdx++;
    listParams.push(offset);
    var offsetIdx = paramIdx++;

    var listQuery = `
      SELECT
        m.id, m.name, m.name AS title, m.slug, m.original_name, m.english_name, m.aliases,
        m.name_uz, m.name_ru, m.short_description_uz, m.short_description_ru,
        m.description_uz, m.description_ru, m.usage_area_uz, m.usage_area_ru,
        m.pros_uz, m.pros_ru, m.cons_uz, m.cons_ru,
        m.architect_notes_uz, m.architect_notes_ru, m.mounting_instructions_uz, m.mounting_instructions_ru,
        m.dimensions_info_uz, m.dimensions_info_ru, m.is_frequent,
        m.name_en, m.short_description_en, m.description_en, m.usage_area_en,
        m.pros_en, m.cons_en, m.architect_notes_en, m.mounting_instructions_en, m.dimensions_info_en,
        COALESCE(m.gallery_images, '{}') AS gallery_images,
        COALESCE(m.image_url, m.cover_image) AS cover_image,
        COALESCE(m.image_url, m.cover_image) AS image_url,
        COALESCE(m.image_url, m.cover_image) AS featured_image,
        m.image_source, m.image_source_url, m.image_alt, m.image_verified, m.image_verification_note,
        m.subcategory_name, m.product_code, m.material_type,
        m.brand, m.manufacturer, m.country, m.region, m.city,
        m.length_mm, m.width_mm, m.height_mm, m.thickness_mm, m.density_kg_m3, m.weight_kg,
        m.strength, m.strength_class, m.thermal_conductivity, m.water_absorption, m.frost_resistance, m.sound_insulation, m.service_life,
        m.application, m.application_area, m.interior_exterior, m.suitable_rooms, m.suitable_surfaces,
        m.installation_method, m.installation_steps, m.installation_materials, m.required_tools,
        m.price, m.currency, m.price_unit, m.price_region, m.price_date,
        m.underfloor_heating_compatible, m.underfloor_heating_type, m.maximum_temperature,
        m.wear_class, m.usage_class, m.slip_resistance, m.locking_system,
        m.collection, m.article, m.subfloor_requirements, m.underlayment,
        m.description, m.dimensions_info, m.thicknesses, m.composition, m.usage_area, m.pros, m.cons,
        m.approx_price, m.uzb_market_availability, m.architect_notes, m.standards_info, m.lifespan,
        m.moisture_resistance, m.fire_rating, m.standard_sizes, m.scope, m.purpose_tag,
        m.status, m.verification_status, m.access_type, m.last_verified_at, m.created_at,
        c.id AS category_id, c.name AS category_name, c.slug AS category_slug, c.icon AS category_icon, c.scope AS category_scope,
        mfg.id AS manufacturer_id, mfg.name AS manufacturer_name, mfg.slug AS manufacturer_slug, mfg.logo AS manufacturer_logo, mfg.country AS manufacturer_country,
        COALESCE(m.view_count, 0) AS view_count,
        (SELECT COUNT(*)::int FROM material_likes ml WHERE ml.material_id = m.id) AS like_count,
        (SELECT COUNT(*)::int FROM material_saves msv WHERE msv.material_id = m.id) AS save_count,
        0 AS specs_count,
        0 AS docs_count,
        (SELECT COUNT(msrc.id)::int FROM material_sources msrc WHERE msrc.material_id = m.id) AS sources_count,
        (SELECT COUNT(mt.id)::int FROM material_types mt WHERE mt.material_id = m.id) AS types_count
      FROM materials m
      LEFT JOIN material_categories c ON c.id = m.category_id
      LEFT JOIN material_manufacturers mfg ON mfg.id = m.manufacturer_id
      ${whereSql}
      ${orderSql}
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `;

    var listRes = await pool.query(listQuery, listParams);

    var returnedMaterials = listRes.rows || [];
    if (!returnedMaterials.length && materialsModule.SEED_MATERIALS) {
      returnedMaterials = materialsModule.SEED_MATERIALS.map(function(sm, idx) {
        return Object.assign({
          id: idx + 1,
          title: sm.name_uz || sm.name,
          name: sm.name_uz || sm.name,
          name_uz: sm.name_uz || sm.name,
          name_ru: sm.name_ru || sm.original_name,
          name_en: sm.name_en || sm.english_name || sm.name_ru || sm.name,
          cover_image: sm.image_url || sm.cover_image,
          image_url: sm.image_url || sm.cover_image,
          featured_image: sm.image_url || sm.cover_image,
          types_count: (sm.types || []).length,
          sources_count: (sm.sources || []).length
        }, sm);
      });

      if (scope && scope !== 'all' && scope !== 'barchasi') {
        if (scope === 'architecture' || scope === 'arxitektura' || scope === 'qurilish') {
          returnedMaterials = returnedMaterials.filter(function(m) { return m.scope === 'architecture' || m.scope === 'both'; });
        } else if (scope === 'interior' || scope === 'interyer' || scope === 'dizayn') {
          returnedMaterials = returnedMaterials.filter(function(m) { return m.scope === 'interior' || m.scope === 'both'; });
        }
      }

      if (categorySlug && categorySlug !== 'all' && categorySlug !== 'barchasi') {
        returnedMaterials = returnedMaterials.filter(function(m) { return m.category_slug === categorySlug; });
      }

      if (subcategory && subcategory !== 'all') {
        returnedMaterials = returnedMaterials.filter(function(m) {
          return (m.subcategory_name || '').toLowerCase().includes(subcategory.toLowerCase());
        });
      }

      if (isFrequent) {
        returnedMaterials = returnedMaterials.filter(function(m) { return m.is_frequent === true; });
      }

      if (search) {
        returnedMaterials = returnedMaterials.filter(function(m) {
          var text = (
            (m.name || '') + ' ' + (m.name_uz || '') + ' ' + (m.name_ru || '') + ' ' +
            (m.description_uz || '') + ' ' + (m.description_ru || '') + ' ' +
            (m.subcategory_name || '') + ' ' + (m.material_type || '')
          ).toLowerCase();
          return text.includes(search);
        });
      }

      total = returnedMaterials.length;
    }

        returnedMaterials.forEach(function(rm) {
      var gImages = Array.isArray(rm.gallery_images) && rm.gallery_images.length ? rm.gallery_images : (Array.isArray(rm.images) && rm.images.length ? rm.images : []);
      if (!gImages.length && (rm.image_url || rm.cover_image)) {
        gImages = [rm.image_url || rm.cover_image];
      }
      rm.images = gImages;
      rm.image_url = gImages[0] || rm.image_url || rm.cover_image || '';
      rm.cover_image = rm.image_url;
      rm.featured_image = rm.image_url;
    });

    return res.json({
      ok: true,
      materials: returnedMaterials,
      total: total,
      limit: limit,
      offset: offset
    });
  } catch (error) {
    console.error('GET MATERIALS LIST ERROR:', error);
    var fallbackSeed = (materialsModule.SEED_MATERIALS || []).map(function(sm, idx) {
      return Object.assign({
        id: idx + 1,
        title: sm.name_uz || sm.name,
        name: sm.name_uz || sm.name,
        name_uz: sm.name_uz || sm.name,
        name_ru: sm.name_ru || sm.original_name,
        name_en: sm.name_en || sm.english_name || sm.name_ru || sm.name,
        cover_image: sm.image_url || sm.cover_image,
        image_url: sm.image_url || sm.cover_image,
        featured_image: sm.image_url || sm.cover_image,
        types_count: (sm.types || []).length,
        sources_count: (sm.sources || []).length
      }, sm);
    });
        fallbackSeed.forEach(function(rm) {
      var gImages = Array.isArray(rm.gallery_images) && rm.gallery_images.length ? rm.gallery_images : (Array.isArray(rm.images) && rm.images.length ? rm.images : []);
      if (!gImages.length && (rm.image_url || rm.cover_image)) {
        gImages = [rm.image_url || rm.cover_image];
      }
      rm.images = gImages;
      rm.image_url = gImages[0] || rm.image_url || rm.cover_image || '';
      rm.cover_image = rm.image_url;
      rm.featured_image = rm.image_url;
    });

    return res.json({
      ok: true,
      materials: fallbackSeed,
      total: fallbackSeed.length,
      limit: limit || 30,
      offset: 0
    });
  }
});

// 3. Materialning batafsil sahifasi (Detail View - GET & POST)
app.all('/api/materials/detail', async function (req, res) {
  try {
    var b = Object.assign({}, req.query, req.body);
    var id = parseInt(b.id, 10);
    var slug = (b.slug || '').trim();

    if (!id && !slug) {
      return res.status(400).json({ error: 'Material ID yoki slug talab qilinadi' });
    }

    var matQuery = `
      SELECT
        m.*,
        c.id AS category_id, c.name AS category_name, c.slug AS category_slug, c.icon AS category_icon,
        mfg.id AS manufacturer_id, mfg.name AS manufacturer_name, mfg.slug AS manufacturer_slug,
        mfg.logo AS manufacturer_logo, mfg.country AS manufacturer_country, mfg.website AS manufacturer_website,
        mfg.description AS manufacturer_description
      FROM materials m
      LEFT JOIN material_categories c ON c.id = m.category_id
      LEFT JOIN material_manufacturers mfg ON mfg.id = m.manufacturer_id
      WHERE ${id ? 'm.id = $1' : 'm.slug = $1'}
      LIMIT 1
    `;
    var matRes = await pool.query(matQuery, [id || slug]);
    if (!matRes.rows.length) {
      return res.status(404).json({ error: 'Material topilmadi' });
    }

    var mat = matRes.rows[0];
    var materialId = mat.id;

    // Multilingual Translations (ru, uz, en)
    var transRes = await pool.query(`
      SELECT language_code, name, short_description, description, application, installation, advantages, disadvantages, notes
      FROM material_translations
      WHERE material_id = $1
    `, [materialId]).catch(function() { return { rows: [] }; });

    var translations = {};
    (transRes.rows || []).forEach(function(tr) {
      translations[tr.language_code] = tr;
    });

    if (!translations.ru) {
      translations.ru = {
        name: mat.name_ru || mat.name,
        description: mat.description_ru || mat.description,
        short_description: mat.short_description_ru,
        application: mat.usage_area_ru || mat.application_area || mat.usage_area,
        installation: mat.mounting_instructions_ru || mat.installation_method,
        advantages: mat.pros_ru || mat.pros,
        disadvantages: mat.cons_ru || mat.cons,
        notes: mat.architect_notes_ru || mat.architect_notes
      };
    }
    if (!translations.uz) {
      translations.uz = {
        name: mat.name_uz || mat.name,
        description: mat.description_uz || mat.description,
        short_description: mat.short_description_uz,
        application: mat.usage_area_uz || mat.application_area || mat.usage_area,
        installation: mat.mounting_instructions_uz || mat.installation_method,
        advantages: mat.pros_uz || mat.pros,
        disadvantages: mat.cons_uz || mat.cons,
        notes: mat.architect_notes_uz || mat.architect_notes
      };
    }
    if (!translations.en) {
      translations.en = {
        name: mat.name_en || mat.english_name || mat.name_ru || mat.name,
        description: mat.description_en || mat.description_ru || mat.description,
        short_description: mat.short_description_en,
        application: mat.usage_area_en || mat.usage_area_ru || mat.usage_area,
        installation: mat.mounting_instructions_en || mat.mounting_instructions_ru,
        advantages: mat.pros_en || mat.pros_ru || mat.pros,
        disadvantages: mat.cons_en || mat.cons_ru || mat.cons,
        notes: mat.architect_notes_en || mat.architect_notes_ru || mat.architect_notes
      };
    }
    mat.translations = translations;

    // Types / Variants
    var typesRes = await pool.query(`
      SELECT *
      FROM material_types
      WHERE material_id = $1
      ORDER BY sort_order ASC, id ASC
    `, [materialId]);

    // Specifications (graceful fallback if table missing)
    var specsRes = await pool.query(`
      SELECT
        ms.*,
        msrc.title AS source_title, msrc.url AS source_url
      FROM material_specifications ms
      LEFT JOIN material_sources msrc ON msrc.id = ms.source_id
      WHERE ms.material_id = $1
      ORDER BY ms.order_index ASC, ms.id ASC
    `, [materialId]).catch(function() { return { rows: [] }; });

    // Sources (Verified catalogs / official pages)
    var sourcesRes = await pool.query(`
      SELECT *
      FROM material_sources
      WHERE material_id = $1
      ORDER BY sort_order ASC, id ASC
    `, [materialId]).catch(function() { return { rows: [] }; });

    // Related materials in the same category
    var relatedRes = await pool.query(`
      SELECT id, name, name_uz, name_ru, slug, cover_image, image_url, subcategory_name, approx_price
      FROM materials
      WHERE category_id = $1 AND id != $2 AND status = 'published'
      ORDER BY is_frequent DESC, id DESC
      LIMIT 4
    `, [mat.category_id, materialId]).catch(function() { return { rows: [] }; });

    // Documents (graceful fallback if table missing)
    var docsRes = await pool.query(`
      SELECT *
      FROM material_documents
      WHERE material_id = $1
      ORDER BY order_index ASC, id ASC
    `, [materialId]).catch(function() { return { rows: [] }; });

    // Applications (graceful fallback if table missing)
    var appsRes = await pool.query(`
      SELECT *
      FROM material_applications
      WHERE material_id = $1
      ORDER BY id ASC
    `, [materialId]).catch(function() { return { rows: [] }; });

    // Requirements & installation (graceful fallback if table missing)
    var reqsRes = await pool.query(`
      SELECT *
      FROM material_requirements
      WHERE material_id = $1
      ORDER BY order_index ASC, id ASC
    `, [materialId]).catch(function() { return { rows: [] }; });

    mat.title = mat.name_uz || mat.name;
    mat.cover_image = mat.image_url || mat.cover_image;
    mat.featured_image = mat.cover_image;
    var gDetailImages = Array.isArray(mat.gallery_images) && mat.gallery_images.length ? mat.gallery_images : (Array.isArray(mat.images) && mat.images.length ? mat.images : []);
    if (!gDetailImages.length && (mat.image_url || mat.cover_image)) {
      gDetailImages = [mat.image_url || mat.cover_image];
    }
    mat.images = gDetailImages;
    mat.image_url = gDetailImages[0] || mat.image_url || '';
    mat.cover_image = mat.image_url;
    mat.featured_image = mat.image_url;

    // Statistika: bir foydalanuvchi bir kunda bir marta hisoblanadi
    var matStats = { view_count: Number(mat.view_count) || 0, like_count: 0, save_count: 0, liked: false, saved: false };
    try {
      await ensureMatStats();
      var detUser = await matUserFromReq(req);
      if (detUser) {
        var ins = await pool.query('INSERT INTO material_view_log (user_id, material_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1', [detUser.id, materialId]);
        if (ins.rows.length) { await pool.query('UPDATE materials SET view_count = COALESCE(view_count, 0) + 1 WHERE id = $1', [materialId]); matStats.view_count += 1; }
        matStats.liked = (await pool.query('SELECT 1 FROM material_likes WHERE user_id = $1 AND material_id = $2', [detUser.id, materialId])).rows.length > 0;
        matStats.saved = (await pool.query('SELECT 1 FROM material_saves WHERE user_id = $1 AND material_id = $2', [detUser.id, materialId])).rows.length > 0;
      }
      matStats.like_count = (await pool.query('SELECT COUNT(*)::int AS c FROM material_likes WHERE material_id = $1', [materialId])).rows[0].c;
      matStats.save_count = (await pool.query('SELECT COUNT(*)::int AS c FROM material_saves WHERE material_id = $1', [materialId])).rows[0].c;
    } catch (stErr) { console.warn('material stats:', stErr.message); }

    return res.json({
      ok: true,
      stats: matStats,
      material: mat,
      types: typesRes.rows || [],
      sources: sourcesRes.rows || [],
      specifications: specsRes.rows || [],
      documents: docsRes.rows || [],
      applications: appsRes.rows || [],
      requirements: reqsRes.rows || [],
      related_materials: relatedRes.rows || []
    });
  } catch (error) {
    console.error('GET MATERIAL DETAIL ERROR:', error);
    var bFallback = Object.assign({}, req.query, req.body);
    var idFb = parseInt(bFallback.id, 10);
    var slugFb = (bFallback.slug || '').trim();
    var seedMatch = (materialsModule.SEED_MATERIALS || []).find(function(sm, idx) {
      return (idx + 1) === idFb || sm.slug === slugFb || sm.name === slugFb;
    });
    if (seedMatch) {
      var seedObj = Object.assign({
        id: idFb || 1,
        title: seedMatch.name_uz || seedMatch.name,
        name: seedMatch.name_uz || seedMatch.name,
        cover_image: seedMatch.image_url || seedMatch.cover_image,
        image_url: seedMatch.image_url || seedMatch.cover_image,
        featured_image: seedMatch.image_url || seedMatch.cover_image
      }, seedMatch);
      return res.json({
        ok: true,
        material: seedObj,
        types: seedMatch.types || [],
        sources: seedMatch.sources || [],
        specifications: seedMatch.specifications || [],
        documents: seedMatch.documents || [],
        applications: seedMatch.applications || [],
        requirements: seedMatch.requirements || [],
        related_materials: []
      });
    }
    return res.status(500).json({ error: 'Material ma\'lumotlarini olishda xatolik yuz berdi' });
  }
});

// 4. Admin: Statistika (Analytics overview)
app.post('/api/admin/materials/stats', requireAdmin, async function (req, res) {
  try {
    var countsRes = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(CASE WHEN status = 'published' THEN 1 END)::int AS published,
        COUNT(CASE WHEN status = 'pending_review' THEN 1 END)::int AS pending,
        COUNT(CASE WHEN status = 'archived' THEN 1 END)::int AS archived,
        MAX(updated_at) AS last_update
      FROM materials
    `);

    var sourcesRes = await pool.query(`
      SELECT
        COUNT(*)::int AS total_sources,
        COUNT(CASE WHEN status = 'broken_unavailable' THEN 1 END)::int AS broken_sources
      FROM material_sources
    `);

    var mfgCountRes = await pool.query('SELECT COUNT(*)::int AS total_mfg FROM material_manufacturers');
    var catCountRes = await pool.query('SELECT COUNT(*)::int AS total_cats FROM material_categories');

    var s = countsRes.rows[0] || {};
    var src = sourcesRes.rows[0] || {};

    return res.json({
      ok: true,
      stats: {
        total: s.total || 0,
        published: s.published || 0,
        pending: s.pending || 0,
        archived: s.archived || 0,
        sources: src.total_sources || 0,
        broken_sources: src.broken_sources || 0,
        manufacturers: mfgCountRes.rows[0]?.total_mfg || 0,
        categories: catCountRes.rows[0]?.total_cats || 0,
        last_update: s.last_update || new Date()
      }
    });
  } catch (error) {
    console.error('ADMIN MATERIALS STATS ERROR:', error);
    return res.status(500).json({ error: 'Statistika olishda xatolik' });
  }
});

// 5. Admin: Material yaratish yoki tahrirlash (Save with history & audit & pre-publish validation)
app.post('/api/admin/materials/save', requireAdmin, async function (req, res) {
  try {
    var b = req.body || {};
    var id = parseInt(b.id, 10) || null;
    var name = (b.name || b.title || '').trim();
    var nameUz = (b.name_uz || name).trim();
    var nameRu = (b.name_ru || b.original_name || name).trim();
    var slug = (b.slug || (nameUz || name).toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-')).trim();
    var originalName = (b.original_name || nameRu).trim();
    var nameEn = (b.name_en || b.english_name || '').trim();
    var shortDescEn = (b.short_description_en || '').trim();
    var descEn = (b.description_en || '').trim();
    var englishName = (b.english_name || '').trim();
    var aliases = Array.isArray(b.aliases) ? b.aliases : (b.aliases ? String(b.aliases).split(',').map(s => s.trim()).filter(Boolean) : []);
    var categoryId = parseInt(b.category_id, 10) || null;
    var subcategoryName = (b.subcategory_name || '').trim();
    var manufacturerId = parseInt(b.manufacturer_id, 10) || null;
    var productCode = (b.product_code || '').trim();
    var materialType = (b.material_type || '').trim();
    var galleryImages = Array.isArray(b.images) && b.images.length ? b.images : [];
    if (!galleryImages.length) {
      var rawImgList = [b.image_1 || b.image1, b.image_2 || b.image2, b.image_3 || b.image3, b.featured_image, b.image_url, b.cover_image];
      galleryImages = rawImgList.map(function(s) { return (s || '').trim(); }).filter(Boolean);
      galleryImages = Array.from(new Set(galleryImages));
    }
    var coverImage = (galleryImages[0] || b.image_url || b.cover_image || '').trim();
    var imageUrl = (b.image_url || b.cover_image || '').trim();
    var imageSource = (b.image_source || '').trim();
    var imageSourceUrl = (b.image_source_url || '').trim();
    var imageAlt = (b.image_alt || nameUz).trim();
    var imageVerified = Boolean(b.image_verified !== false);
    var imageVerificationNote = (b.image_verification_note || '').trim();
    var shortDescUz = (b.short_description_uz || '').trim();
    var shortDescRu = (b.short_description_ru || '').trim();
    var descUz = (b.description_uz || b.description || '').trim();
    var descRu = (b.description_ru || b.description || '').trim();
    var usageAreaUz = (b.usage_area_uz || b.usage_area || '').trim();
    var usageAreaRu = (b.usage_area_ru || b.usage_area || '').trim();
    var prosUz = (b.pros_uz || b.pros || '').trim();
    var prosRu = (b.pros_ru || b.pros || '').trim();
    var consUz = (b.cons_uz || b.cons || '').trim();
    var consRu = (b.cons_ru || b.cons || '').trim();
    var notesUz = (b.architect_notes_uz || b.architect_notes || '').trim();
    var notesRu = (b.architect_notes_ru || b.architect_notes || '').trim();
    var mountUz = (b.mounting_instructions_uz || '').trim();
    var mountRu = (b.mounting_instructions_ru || '').trim();
    var dimUz = (b.dimensions_info_uz || b.dimensions_info || '').trim();
    var dimRu = (b.dimensions_info_ru || b.dimensions_info || '').trim();
    var isFrequent = Boolean(b.is_frequent === true || b.is_frequent === 'true');
    var status = b.status || 'published';
    var verificationStatus = b.verification_status || 'verified';
    var accessType = b.access_type || 'free';
    var adminUser = req.user || {};
    var adminId = adminUser.id || null;
    var adminName = adminUser.first_name || 'Admin';

    if (!nameUz && !name) return res.status(400).json({ error: 'Material nomi (O\'zbekcha) majburiy' });

    // PRE-PUBLISH VALIDATOR:
    // If status is published, enforce required image, sources, and translations
    if (status === 'published') {
      var missing = [];
      if (!nameUz && !name) missing.push("O'zbekcha nom (name_uz)");
      if (!nameRu && !originalName) missing.push("Ruscha nom (name_ru)");
      if (!coverImage && !imageUrl) missing.push("Tasdiqlangan rasm (cover_image / image_url)");
      if (!descUz && !b.description) missing.push("O'zbekcha tavsif (description_uz)");
      if (!descRu && !b.description) missing.push("Ruscha tavsif (description_ru)");

      var sourcesArr = Array.isArray(b.sources) ? b.sources : [];
      if (!sourcesArr.length) {
        if (id) {
          var exSources = await pool.query('SELECT COUNT(*)::int AS cnt FROM material_sources WHERE material_id = $1', [id]);
          if ((exSources.rows[0]?.cnt || 0) === 0) {
            missing.push("Kamida 1 ta rasmiy ishlab chiqaruvchi yoki katalog havolasi");
          }
        } else {
          missing.push("Kamida 1 ta rasmiy ishlab chiqaruvchi yoki katalog havolasi");
        }
      }

      if (missing.length > 0) {
        return res.status(400).json({
          ok: false,
          error: "Nashr qilish bloklandi! Quyidagi talablar to'ldirilmagan: " + missing.join(", ")
        });
      }
    }

    var materialId = id;

    if (id) {
      await pool.query(`
        UPDATE materials
        SET name = $1, slug = $2, original_name = $3, english_name = $4, aliases = $5,
            category_id = $6, subcategory_name = $7, manufacturer_id = $8, product_code = $9,
            material_type = $10, cover_image = $11, description = $12, dimensions_info = $13,
            status = $14, verification_status = $15, access_type = $16,
            name_uz = $17, name_ru = $18, short_description_uz = $19, short_description_ru = $20,
            description_uz = $21, description_ru = $22, usage_area_uz = $23, usage_area_ru = $24,
            pros_uz = $25, pros_ru = $26, cons_uz = $27, cons_ru = $28,
            architect_notes_uz = $29, architect_notes_ru = $30, mounting_instructions_uz = $31, mounting_instructions_ru = $32,
            dimensions_info_uz = $33, dimensions_info_ru = $34, is_frequent = $35,
            image_url = $36, image_source = $37, image_source_url = $38, image_alt = $39, image_verified = $40, image_verification_note = $41,
            last_verified_at = NOW(), updated_at = NOW(),
            gallery_images = $42
        WHERE id = $43
      `, [
        nameUz || name, slug, originalName || nameRu, englishName, aliases,
        categoryId, subcategoryName, manufacturerId, productCode,
        materialType, coverImage, descUz || b.description || '', dimUz || b.dimensions_info || '',
        status, verificationStatus, accessType,
        nameUz || name, nameRu || originalName || name, shortDescUz, shortDescRu,
        descUz || b.description || '', descRu || b.description || '',
        usageAreaUz, usageAreaRu,
        prosUz, prosRu, consUz, consRu,
        notesUz, notesRu, mountUz, mountRu,
        dimUz, dimRu, isFrequent,
        imageUrl, imageSource, imageSourceUrl, imageAlt, imageVerified, imageVerificationNote,
        galleryImages,
        id
      ]);

      await pool.query(`
        INSERT INTO material_audit_logs (material_id, admin_id, admin_name, action, details)
        VALUES ($1, $2, $3, 'update_material', $4)
      `, [id, adminId, adminName, JSON.stringify({ name: nameUz || name, status, verificationStatus })]);
    } else {
      var insRes = await pool.query(`
        INSERT INTO materials (
          name, slug, original_name, english_name, aliases, category_id, subcategory_name, manufacturer_id, product_code,
          material_type, cover_image, description, dimensions_info, status, verification_status, access_type,
          name_uz, name_ru, short_description_uz, short_description_ru, description_uz, description_ru,
          usage_area_uz, usage_area_ru, pros_uz, pros_ru, cons_uz, cons_ru,
          architect_notes_uz, architect_notes_ru, mounting_instructions_uz, mounting_instructions_ru,
          dimensions_info_uz, dimensions_info_ru, is_frequent,
          image_url, image_source, image_source_url, image_alt, image_verified, image_verification_note,
          gallery_images, last_verified_at, created_at, updated_at
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9,
          $10, $11, $12, $13, $14, $15, $16,
          $17, $18, $19, $20, $21, $22,
          $23, $24, $25, $26, $27, $28,
          $29, $30, $31, $32,
          $33, $34, $35,
          $36, $37, $38, $39, $40, $41,
          $42, NOW(), NOW(), NOW()
        )
        RETURNING id
      `, [
        nameUz || name, slug, originalName || nameRu, englishName, aliases, categoryId, subcategoryName, manufacturerId, productCode,
        materialType, coverImage, descUz || b.description || '', dimUz || b.dimensions_info || '', status, verificationStatus, accessType,
        nameUz || name, nameRu || originalName || name, shortDescUz, shortDescRu, descUz || b.description || '', descRu || b.description || '',
        usageAreaUz, usageAreaRu, prosUz, prosRu, consUz, consRu,
        notesUz, notesRu, mountUz, mountRu,
        dimUz, dimRu, isFrequent,
        imageUrl, imageSource, imageSourceUrl, imageAlt, imageVerified, imageVerificationNote, galleryImages
      ]);
      materialId = insRes.rows[0].id;

      await pool.query(`
        INSERT INTO material_audit_logs (material_id, admin_id, admin_name, action, details)
        VALUES ($1, $2, $3, 'create_material', $4)
      `, [materialId, adminId, adminName, JSON.stringify({ name: nameUz || name, slug })]);
    }

    // Save Types / Variants
    if (Array.isArray(b.types)) {
      await pool.query('DELETE FROM material_types WHERE material_id = $1', [materialId]);
      for (var ti = 0; ti < b.types.length; ti++) {
        var t = b.types[ti];
        if (t.name_uz || t.name_ru || t.name) {
          await pool.query(`
            INSERT INTO material_types (
              material_id, slug, name_uz, name_ru, description_uz, description_ru, photo_url, dimensions, approx_price, sort_order
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          `, [
            materialId, t.slug || ('type-' + (ti + 1)),
            t.name_uz || t.name, t.name_ru || t.name_uz || t.name,
            t.description_uz || null, t.description_ru || null,
            t.photo_url || null, t.dimensions || null, t.approx_price || null, ti + 1
          ]);
        }
      }
    }

    // Save sources
    if (Array.isArray(b.sources)) {
      await pool.query('DELETE FROM material_sources WHERE material_id = $1', [materialId]);
      for (var s of b.sources) {
        if (s.title && s.url) {
          await pool.query(`
            INSERT INTO material_sources (material_id, source_type, title, url, publisher, document_name, document_version, published_date, status, is_primary)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          `, [materialId, s.source_type || 'official_product_page', s.title, s.url, s.publisher || '', s.document_name || '', s.document_version || '', s.published_date || '', s.status || 'verified', Boolean(s.is_primary)]);
        }
      }
    }

    // Sync multilingual translations in material_translations
    try {
      if (nameEn || descEn || shortDescEn) {
        await pool.query(`
          UPDATE materials
          SET name_en = COALESCE(NULLIF($1, ''), name_en),
              short_description_en = COALESCE(NULLIF($2, ''), short_description_en),
              description_en = COALESCE(NULLIF($3, ''), description_en)
          WHERE id = $4
        `, [nameEn, shortDescEn, descEn, materialId]);
      }
      if (nameUz || descUz) {
        await pool.query(`
          INSERT INTO material_translations (material_id, language_code, name, short_description, description, updated_at)
          VALUES ($1, 'uz', $2, $3, $4, NOW())
          ON CONFLICT (material_id, language_code) DO UPDATE
          SET name = EXCLUDED.name, short_description = EXCLUDED.short_description, description = EXCLUDED.description, updated_at = NOW()
        `, [materialId, nameUz || name, shortDescUz, descUz || b.description || '']);
      }
      if (nameRu || descRu) {
        await pool.query(`
          INSERT INTO material_translations (material_id, language_code, name, short_description, description, updated_at)
          VALUES ($1, 'ru', $2, $3, $4, NOW())
          ON CONFLICT (material_id, language_code) DO UPDATE
          SET name = EXCLUDED.name, short_description = EXCLUDED.short_description, description = EXCLUDED.description, updated_at = NOW()
        `, [materialId, nameRu || name, shortDescRu, descRu || b.description || '']);
      }
      if (nameEn || descEn) {
        await pool.query(`
          INSERT INTO material_translations (material_id, language_code, name, short_description, description, updated_at)
          VALUES ($1, 'en', $2, $3, $4, NOW())
          ON CONFLICT (material_id, language_code) DO UPDATE
          SET name = EXCLUDED.name, short_description = EXCLUDED.short_description, description = EXCLUDED.description, updated_at = NOW()
        `, [materialId, nameEn || name, shortDescEn, descEn || '']);
      }
    } catch (e) {
      console.warn('Translation sync warning:', e.message);
    }

    return res.json({ ok: true, material_id: materialId, message: 'Material muvaffaqiyatli saqlandi' });
  } catch (error) {
    console.error('ADMIN MATERIAL SAVE ERROR:', error);
    return res.status(500).json({ error: error.message || 'Materialni saqlashda xatolik yuz berdi' });
  }
});

// 6. Admin: Material statusini o'zgartirish (Approve / Reject / Archive with pre-publish check)
app.post('/api/admin/materials/status', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.body.id, 10);
    var status = (req.body.status || '').trim();
    var verificationStatus = (req.body.verification_status || '').trim();
    var adminUser = req.user || {};

    if (!id) return res.status(400).json({ error: 'ID topilmadi' });

    // Pre-publish validation check
    if (status === 'published') {
      var chk = await pool.query('SELECT name, name_uz, name_ru, cover_image, image_url, description, description_uz, description_ru FROM materials WHERE id = $1', [id]);
      var matRow = chk.rows[0];
      if (matRow) {
        var miss = [];
        if (!matRow.name_uz && !matRow.name) miss.push("O'zbekcha nom");
        if (!matRow.name_ru) miss.push("Ruscha nom");
        if (!matRow.cover_image && !matRow.image_url) miss.push("Rasm");
        if (!matRow.description_uz && !matRow.description) miss.push("Tavsif");
        var sCnt = await pool.query('SELECT COUNT(*)::int AS cnt FROM material_sources WHERE material_id = $1', [id]);
        if ((sCnt.rows[0]?.cnt || 0) === 0) miss.push("Kamida 1 ta rasmiy havola");
        if (miss.length > 0) {
          return res.status(400).json({ ok: false, error: "Nashr qilish bloklandi: " + miss.join(", ") });
        }
      }
    }

    var updates = [];
    var params = [];
    var pIdx = 1;

    if (status) {
      updates.push('status = $' + pIdx++);
      params.push(status);
    }
    if (verificationStatus) {
      updates.push('verification_status = $' + pIdx++);
      params.push(verificationStatus);
    }
    updates.push('updated_at = NOW()');
    params.push(id);

    await pool.query(`
      UPDATE materials
      SET ${updates.join(', ')}
      WHERE id = $${pIdx}
    `, params);

    await pool.query(`
      INSERT INTO material_audit_logs (material_id, admin_id, admin_name, action, details)
      VALUES ($1, $2, $3, 'change_status', $4)
    `, [id, adminUser.id || null, adminUser.first_name || 'Admin', JSON.stringify({ status, verificationStatus })]);

    return res.json({ ok: true, message: 'Material holati yangilandi' });
  } catch (error) {
    console.error('ADMIN MATERIAL STATUS ERROR:', error);
    return res.status(500).json({ error: error.message });
  }
});

// 6.1 Admin: Havolani tekshirish (Link Validation Engine)
app.post('/api/admin/materials/validate-link', requireAdmin, async function (req, res) {
  try {
    var url = (req.body.url || '').trim();
    var materialName = (req.body.material_name || '').trim();
    if (!url) return res.status(400).json({ ok: false, error: 'URL talab qilinadi' });

    var controller = new AbortController();
    var timeoutId = setTimeout(() => controller.abort(), 7000);

    var response = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      },
      signal: controller.signal,
      redirect: 'follow'
    });
    clearTimeout(timeoutId);

    var html = await response.text();
    var titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    var pageTitle = titleMatch ? titleMatch[1].trim() : '';

    var isValidStatus = response.ok || response.status === 200 || response.status === 301 || response.status === 302;
    var keywords = materialName.toLowerCase().split(/[\s,–—\-_/]+/).filter(w => w.length > 2);
    var contentMatches = false;
    var lowerHtml = (pageTitle + ' ' + html.slice(0, 20000)).toLowerCase();

    if (keywords.length > 0) {
      contentMatches = keywords.some(k => lowerHtml.includes(k));
    } else {
      contentMatches = true;
    }

    return res.json({
      ok: true,
      url: url,
      http_status: response.status,
      is_valid: isValidStatus && contentMatches,
      page_title: pageTitle,
      content_matched: contentMatches,
      error_message: !isValidStatus ? `HTTP Status ${response.status}` : (!contentMatches ? "Havola sahifasida ushbu materialga oid ma'lumot topilmadi" : null)
    });
  } catch (err) {
    return res.json({
      ok: false,
      url: req.body.url,
      http_status: 500,
      is_valid: false,
      error_message: 'Havolaga ulanib bo‘lmadi: ' + err.message
    });
  }
});

// 6.2 Admin: Audit ro'yxati (Material Audit View)
app.all('/api/admin/materials/audit', requireAdmin, async function (req, res) {
  try {
    var rows = await pool.query(`
      SELECT
        m.id, m.name, m.name_uz, m.name_ru, m.slug, m.subcategory_name,
        COALESCE(m.image_url, m.cover_image) AS image_url,
        m.image_verified, m.image_source,
        m.status, m.verification_status, m.last_verified_at, m.updated_at,
        c.name AS category_name,
        (SELECT COUNT(mt.id)::int FROM material_types mt WHERE mt.material_id = m.id) AS types_count,
        (SELECT COUNT(msrc.id)::int FROM material_sources msrc WHERE msrc.material_id = m.id) AS sources_count,
        (
          m.name_uz IS NOT NULL AND m.name_ru IS NOT NULL AND
          m.description_uz IS NOT NULL AND m.description_ru IS NOT NULL
        ) AS has_full_translation
      FROM materials m
      LEFT JOIN material_categories c ON c.id = m.category_id
      ORDER BY m.id DESC
    `);

    // Also get all sources mapped by material_id
    var srcRows = await pool.query(`
      SELECT id, material_id, title, url, status, http_status, content_matched
      FROM material_sources
      ORDER BY sort_order ASC, id ASC
    `);
    var srcMap = {};
    for (var s of srcRows.rows) {
      if (!srcMap[s.material_id]) srcMap[s.material_id] = [];
      srcMap[s.material_id].push(s);
    }

    var auditList = rows.rows.map(function (item) {
      var itemSources = srcMap[item.id] || [];
      var hasWorkingLink = itemSources.some(function(s) {
        return s.status === 'verified' || s.http_status === 200;
      });
      return Object.assign({}, item, {
        sources: itemSources,
        has_working_link: hasWorkingLink
      });
    });

    return res.json({
      ok: true,
      audit: auditList,
      total: auditList.length
    });
  } catch (err) {
    console.error('ADMIN MATERIALS AUDIT ERROR:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 7. Admin: Materialni o'chirish
app.post('/api/admin/materials/delete', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.body.id, 10);
    if (!id) return res.status(400).json({ error: 'ID topilmadi' });
    var adminUser = req.user || {};

    await pool.query('DELETE FROM materials WHERE id = $1', [id]);

    await pool.query(`
      INSERT INTO material_audit_logs (material_id, admin_id, admin_name, action, details)
      VALUES ($1, $2, $3, 'delete_material', $4)
    `, [null, adminUser.id || null, adminUser.first_name || 'Admin', JSON.stringify({ deleted_id: id })]);

    return res.json({ ok: true, message: 'Material butunlay o\'chirildi' });
  } catch (error) {
    console.error('ADMIN MATERIAL DELETE ERROR:', error);
    return res.status(500).json({ error: error.message });
  }
});

// 8. Admin: Avtomatlashtirilgan Manbalarni Tekshirish (Update & Verification Engine)
app.post('/api/admin/materials/verify-sources', requireAdmin, async function (req, res) {
  try {
    var sourcesRes = await pool.query(`
      SELECT id, material_id, title, url, status
      FROM material_sources
      ORDER BY id ASC
      LIMIT 100
    `);

    var totalChecked = 0;
    var verifiedCount = 0;
    var brokenCount = 0;
    var unchangedCount = 0;

    for (var s of sourcesRes.rows) {
      totalChecked++;
      try {
        var isOk = false;
        var controller = new AbortController();
        var timeoutId = setTimeout(() => controller.abort(), 6000);

        try {
          var response = await fetch(s.url, {
            method: 'HEAD',
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            signal: controller.signal
          });
          clearTimeout(timeoutId);
          if (response.ok || response.status < 400 || response.status === 403) {
            isOk = true;
          }
        } catch (headErr) {
          clearTimeout(timeoutId);
          // If HEAD fails, test with lightweight GET
          var getCtrl = new AbortController();
          var getTimeout = setTimeout(() => getCtrl.abort(), 6000);
          try {
            var getRes = await fetch(s.url, {
              method: 'GET',
              headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
              signal: getCtrl.signal
            });
            clearTimeout(getTimeout);
            if (getRes.ok || getRes.status < 400 || getRes.status === 403) {
              isOk = true;
            }
          } catch (e2) {
            clearTimeout(getTimeout);
            isOk = false;
          }
        }

        if (isOk) {
          verifiedCount++;
          await pool.query(`
            UPDATE material_sources
            SET status = 'verified', last_checked_at = NOW()
            WHERE id = $1
          `, [s.id]);
        } else {
          brokenCount++;
          await pool.query(`
            UPDATE material_sources
            SET status = 'broken_unavailable', last_checked_at = NOW()
            WHERE id = $1
          `, [s.id]);
          await pool.query(`
            UPDATE materials
            SET verification_status = 'broken_source'
            WHERE id = $1
          `, [s.material_id]);
        }
      } catch (err) {
        unchangedCount++;
      }
    }

    var adminUser = req.user || {};
    await pool.query(`
      INSERT INTO material_audit_logs (material_id, admin_id, admin_name, action, details)
      VALUES (NULL, $1, $2, 'verify_sources_batch', $3)
    `, [adminUser.id || null, adminUser.first_name || 'Admin', JSON.stringify({
      totalChecked, verifiedCount, brokenCount, timestamp: new Date()
    })]);

    return res.json({
      ok: true,
      results: {
        checked: totalChecked,
        verified: verifiedCount,
        broken: brokenCount,
        unchanged: unchangedCount,
        timestamp: new Date()
      }
    });
  } catch (error) {
    console.error('VERIFY SOURCES ENGINE ERROR:', error);
    return res.status(500).json({ error: 'Manbalarni tekshirishda xatolik yuz berdi' });
  }
});

// 9. Admin: Kategoriya va Ishlab chiqaruvchi qo'shish/tahrirlash
app.post('/api/admin/materials/category/save', requireAdmin, async function (req, res) {
  try {
    var b = req.body || {};
    var id = parseInt(b.id, 10);
    var name = (b.name || '').trim();
    var slug = (b.slug || name.toLowerCase().replace(/[^a-z0-9]/g, '-')).trim();
    var icon = (b.icon || '🧱').trim();
    var description = (b.description || '').trim();
    var sortOrder = parseInt(b.sort_order, 10) || 0;

    if (!name || !slug) return res.status(400).json({ error: 'Nomi va slugi majburiy' });

    if (id) {
      await pool.query(`
        UPDATE material_categories
        SET name = $1, slug = $2, icon = $3, description = $4, sort_order = $5
        WHERE id = $6
      `, [name, slug, icon, description, sortOrder, id]);
    } else {
      await pool.query(`
        INSERT INTO material_categories (name, slug, icon, description, sort_order)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (slug) DO UPDATE
        SET name = EXCLUDED.name, icon = EXCLUDED.icon, description = EXCLUDED.description, sort_order = EXCLUDED.sort_order
      `, [name, slug, icon, description, sortOrder]);
    }

    return res.json({ ok: true, message: 'Kategoriya saqlandi' });
  } catch (error) {
    console.error('ADMIN CATEGORY SAVE ERROR:', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/materials/manufacturer/save', requireAdmin, async function (req, res) {
  try {
    var b = req.body || {};
    var id = parseInt(b.id, 10);
    var name = (b.name || '').trim();
    var slug = (b.slug || name.toLowerCase().replace(/[^a-z0-9]/g, '-')).trim();
    var logo = (b.logo || '').trim();
    var website = (b.website || '').trim();
    var country = (b.country || '').trim();
    var description = (b.description || '').trim();

    if (!name || !slug) return res.status(400).json({ error: 'Nomi va slugi majburiy' });

    if (id) {
      await pool.query(`
        UPDATE material_manufacturers
        SET name = $1, slug = $2, logo = $3, website = $4, country = $5, description = $6
        WHERE id = $7
      `, [name, slug, logo, website, country, description, id]);
    } else {
      await pool.query(`
        INSERT INTO material_manufacturers (name, slug, logo, website, country, description)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (slug) DO UPDATE
        SET name = EXCLUDED.name, logo = EXCLUDED.logo, website = EXCLUDED.website, country = EXCLUDED.country, description = EXCLUDED.description
      `, [name, slug, logo, website, country, description]);
    }

    return res.json({ ok: true, message: 'Ishlab chiqaruvchi saqlandi' });
  } catch (error) {
    console.error('ADMIN MANUFACTURER SAVE ERROR:', error);
    return res.status(500).json({ error: error.message });
  }
});

// ======================================================
// KUTUBXONA V2: ADMIN API
// ======================================================

// Admin: Bo'limlar ro'yxati (Sections)
app.post('/api/admin/library/sections', requireAdmin, async function (req, res) {
  try {
    var result = await pool.query('SELECT * FROM library_sections ORDER BY order_index ASC, id ASC');
    return res.json({ ok: true, sections: result.rows });
  } catch (error) {
    console.error('ADMIN LIBRARY SECTIONS ERROR:', error);
    return res.status(500).json({ error: 'Bo\'limlarni yuklashda xatolik' });
  }
});

// Admin: Yangi bo'lim qo'shish (Sections Add)
app.post('/api/admin/library/section/add', requireAdmin, async function (req, res) {
  try {
    var b = req.body;
    var name = (b.name || '').trim();
    var slug = (b.slug || name.toLowerCase().replace(/[^a-z0-9]/g, '_')).trim();
    var subtitle = (b.subtitle || '').trim();
    var icon = (b.icon || '📁').trim();
    var description = (b.description || '').trim();

    if (!name || !slug) return res.status(400).json({ error: 'Bo\'lim nomi va slugi majburiy' });

    var maxOrder = await pool.query('SELECT COALESCE(MAX(order_index), 0) + 1 AS next FROM library_sections');
    var result = await pool.query(`
      INSERT INTO library_sections (slug, name, subtitle, icon, description, order_index, is_active, is_visible)
      VALUES ($1, $2, $3, $4, $5, $6, true, true)
      RETURNING *
    `, [slug, name, subtitle, icon, description, maxOrder.rows[0].next]);

    // Also add "Barchasi" category for this new section
    try {
      await pool.query('INSERT INTO library_categories (section_slug, name, icon, order_index) VALUES ($1, $2, $3, 0)', [slug, 'Barchasi', '🌐']);
    } catch(e) {}

    return res.json({ ok: true, section: result.rows[0], message: 'Yangi bo\'lim qo\'shildi' });
  } catch (error) {
    if (error.code === '23505') return res.status(400).json({ error: 'Bunday identifikatorli (slug) bo\'lim allaqachon mavjud' });
    console.error('ADMIN LIBRARY SECTION ADD ERROR:', error);
    return res.status(500).json({ error: 'Bo\'lim qo\'shishda xatolik: ' + error.message });
  }
});

// Admin: Bo'limni tahrirlash (Section Update)
app.post('/api/admin/library/section/:id/update', requireAdmin, async function (req, res) {
  try {
    var sectionId = parseInt(req.params.id);
    var b = req.body;

    var result = await pool.query(`
      UPDATE library_sections SET
        name = COALESCE($1, name),
        subtitle = COALESCE($2, subtitle),
        icon = COALESCE($3, icon),
        description = COALESCE($4, description),
        order_index = COALESCE($5, order_index),
        is_active = COALESCE($6, is_active),
        is_visible = COALESCE($7, is_visible)
      WHERE id = $8
      RETURNING *
    `, [b.name, b.subtitle, b.icon, b.description, b.order_index, b.is_active, b.is_visible, sectionId]);

    if (!result.rows.length) return res.status(404).json({ error: 'Bo\'lim topilmadi' });
    return res.json({ ok: true, section: result.rows[0], message: 'Bo\'lim muvaffaqiyatli yangilandi' });
  } catch (error) {
    console.error('ADMIN LIBRARY SECTION UPDATE ERROR:', error);
    return res.status(500).json({ error: 'Bo\'limni yangilashda xatolik' });
  }
});

// Admin: Bo'limni o'chirish / arxivlash
app.post('/api/admin/library/section/:id/delete', requireAdmin, async function (req, res) {
  try {
    var sectionId = parseInt(req.params.id);
    var secRes = await pool.query('SELECT slug FROM library_sections WHERE id = $1', [sectionId]);
    if (!secRes.rows.length) return res.status(404).json({ error: 'Bo\'lim topilmadi' });

    var slug = secRes.rows[0].slug;
    if (['books', 'sources', 'tests', 'materials'].includes(slug)) {
      // 4 ta asosiy tizimli bo'limni o'chirib yubormaslik, faqat yashirish
      await pool.query('UPDATE library_sections SET is_visible = false WHERE id = $1', [sectionId]);
      return res.json({ ok: true, message: 'Asosiy bo\'lim yashirildi (arxivlandi)' });
    }

    await pool.query('DELETE FROM library_categories WHERE section_slug = $1', [slug]);
    await pool.query('DELETE FROM library_sections WHERE id = $1', [sectionId]);
    return res.json({ ok: true, message: 'Bo\'lim muvaffaqiyatli o\'chirildi' });
  } catch (error) {
    console.error('ADMIN LIBRARY SECTION DELETE ERROR:', error);
    return res.status(500).json({ error: 'Bo\'limni o\'chirishda xatolik' });
  }
});

// Admin: Bo'limlar tartibini o'zgartirish (Reorder)
app.post('/api/admin/library/sections/reorder', requireAdmin, async function (req, res) {
  try {
    var ids = req.body.ids || [];
    for (var i = 0; i < ids.length; i++) {
      await pool.query('UPDATE library_sections SET order_index = $1 WHERE id = $2', [i + 1, parseInt(ids[i])]);
    }
    return res.json({ ok: true, message: 'Bo\'limlar tartibi saqlandi' });
  } catch (error) {
    console.error('ADMIN LIBRARY SECTIONS REORDER ERROR:', error);
    return res.status(500).json({ error: 'Tartibni saqlashda xatolik' });
  }
});

// Admin: barcha resurslar (ixtiyoriy bo'lim filtri bilan)
app.post('/api/admin/library-v2/resources', requireAdmin, async function (req, res) {
  try {
    var section = req.body.section || req.body.section_slug || null;
    var query = 'SELECT * FROM library_resources';
    var params = [];
    if (section && section !== 'all') {
      query += ' WHERE section_slug = $1';
      params.push(section);
    }
    query += ' ORDER BY order_index ASC, id DESC';
    var result = await pool.query(query, params);
    return res.json({ ok: true, resources: result.rows });
  } catch (error) {
    console.error('ADMIN LIBRARY V2 LIST ERROR:', error);
    return res.status(500).json({ error: 'Resurslar ro\'yxatini yuklashda xatolik' });
  }
});

// Admin: resurs qo'shish (Kitob, Manba, Test, Material)
app.post('/api/admin/library-v2/resource/add', requireAdmin, async function (req, res) {
  try {
    var b = req.body;
    if (!b.title || !b.type) return res.status(400).json({ error: 'Nomi va turi majburiy' });

    var section_slug = b.section_slug || (b.type === 'book' ? 'books' : b.type === 'test' ? 'tests' : b.type === 'material' ? 'materials' : 'sources');

    if (b.file_size && !/^\d/.test(String(b.file_size))) b.file_size = null;
    if (b.content_url && (isGoogleDriveUrl(b.content_url) || parseTelegramLink(b.content_url))) {
      var autoSize = await resolveAnySize(b.content_url, req.user.telegram_id);
      if (autoSize.ok) { b.file_size = formatBytesUz(autoSize.bytes); b._size_bytes = autoSize.bytes; if (!b.file_format) b.file_format = extToFormat(autoSize.name); } else { b._size_warning = autoSize.error || 'Hajm aniqlanmadi'; }
      if (parseTelegramLink(b.content_url)) b.storage_provider = 'telegram';
    }

    var result = await pool.query(`
      INSERT INTO library_resources (
        type, section_slug, title, subtitle, description, category, sub_category, tags,
        content_url, content_type, content_data, preview_image_url, storage_provider, storage_id,
        author, file_size, page_count, language, version, versions, course_id, source_label,
        difficulty, time_limit_min, status, order_index, is_featured, software, file_format
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,
        $9,$10,$11,$12,$13,$14,
        $15,$16,$17,$18,$19,$20,$21,$22,
        $23,$24,$25,$26,$27,$28,$29
      )
      RETURNING *
    `, [
      b.type, section_slug, b.title, b.subtitle || null, b.description || null,
      b.category || 'Boshqa', b.sub_category || null, b.tags || '{}',
      b.content_url || null, b.content_type || null,
      b.content_data ? (typeof b.content_data === 'string' ? b.content_data : JSON.stringify(b.content_data)) : null,
      b.preview_image_url ? formatDirectImageUrl(b.preview_image_url) : null,
      b.storage_provider || 'url', b.storage_id || null,
      b.author || null, b.file_size || null, b.page_count || null,
      b.language || 'uz', b.version || null,
      b.versions ? (typeof b.versions === 'string' ? b.versions : JSON.stringify(b.versions)) : '[]',
      b.course_id || null, b.source_label || null,
      b.difficulty || 'medium', b.time_limit_min || 15,
      b.status || 'published', b.order_index || 0, b.is_featured || false,
      b.software || softwareFromFormat(b.file_format) || null, b.file_format ? String(b.file_format).toUpperCase() : null
    ]);

    if (b._size_bytes) { try { await pool.query('UPDATE library_resources SET size_bytes = $1, size_checked_at = NOW() WHERE id = $2', [b._size_bytes, result.rows[0].id]); } catch (e) {} }
    return res.json({ ok: true, resource: result.rows[0], size_warning: b._size_warning || null, message: 'Resurs muvaffaqiyatli qo\'shildi' });
  } catch (error) {
    console.error('ADMIN LIBRARY V2 ADD ERROR:', error);
    return res.status(500).json({ error: 'Resurs qo\'shishda xatolik: ' + error.message });
  }
});

// Admin: resurs tahrirlash
app.post('/api/admin/library-v2/resource/:id/update', requireAdmin, async function (req, res) {
  try {
    var resourceId = parseInt(req.params.id);
    var b = req.body;

    if (b.file_size && !/^\d/.test(String(b.file_size))) b.file_size = null;
    if (b.content_url && (isGoogleDriveUrl(b.content_url) || parseTelegramLink(b.content_url))) {
      var autoSize2 = await resolveAnySize(b.content_url, req.user.telegram_id);
      if (autoSize2.ok) { b.file_size = formatBytesUz(autoSize2.bytes); b._size_bytes = autoSize2.bytes; if (!b.file_format) b.file_format = extToFormat(autoSize2.name); } else { b._size_warning = autoSize2.error || 'Hajm aniqlanmadi'; }
    }

    var result = await pool.query(`
      UPDATE library_resources SET
        type = COALESCE($1, type),
        section_slug = COALESCE($2, section_slug),
        title = COALESCE($3, title),
        subtitle = $4,
        description = $5,
        category = COALESCE($6, category),
        sub_category = $7,
        tags = COALESCE($8, tags),
        content_url = $9,
        content_type = $10,
        content_data = $11,
        preview_image_url = $12,
        author = $13,
        file_size = COALESCE($14, file_size),
        page_count = $15,
        language = COALESCE($16, language),
        version = $17,
        versions = $18,
        course_id = $19,
        source_label = $20,
        difficulty = COALESCE($21, difficulty),
        time_limit_min = COALESCE($22, time_limit_min),
        status = COALESCE($23, status),
        order_index = COALESCE($24, order_index),
        is_featured = COALESCE($25, is_featured),
        software = COALESCE($27, software),
        file_format = COALESCE($28, file_format),
        updated_at = NOW()
      WHERE id = $26
      RETURNING *
    `, [
      b.type, b.section_slug, b.title, b.subtitle || null, b.description || null,
      b.category, b.sub_category || null, b.tags || '{}',
      b.content_url || null, b.content_type || null,
      b.content_data ? (typeof b.content_data === 'string' ? b.content_data : JSON.stringify(b.content_data)) : null,
      b.preview_image_url ? formatDirectImageUrl(b.preview_image_url) : null,
      b.author || null, b.file_size || null, b.page_count || null,
      b.language, b.version || null,
      b.versions ? (typeof b.versions === 'string' ? b.versions : JSON.stringify(b.versions)) : '[]',
      b.course_id || null, b.source_label || null,
      b.difficulty, b.time_limit_min,
      b.status, b.order_index, b.is_featured,
      resourceId
    ,
      b.software || softwareFromFormat(b.file_format) || null, b.file_format ? String(b.file_format).toUpperCase() : null
    ]);

    if (!result.rows.length) return res.status(404).json({ error: 'Resurs topilmadi' });
    try { await pool.query('UPDATE library_resources SET size_bytes = $1, size_checked_at = NOW() WHERE id = $2', [b._size_bytes || null, resourceId]); } catch (e) {}
    return res.json({ ok: true, resource: result.rows[0], size_warning: b._size_warning || null, message: 'Resurs yangilandi' });
  } catch (error) {
    console.error('ADMIN LIBRARY V2 UPDATE ERROR:', error);
    return res.status(500).json({ error: 'Resursni yangilashda xatolik: ' + error.message });
  }
});

// Admin: tavsiya holatini o'zgartirish (Toggle Recommend)
app.post('/api/admin/library-v2/resource/:id/toggle-recommend', requireAdmin, async function (req, res) {
  try {
    var resourceId = parseInt(req.params.id);
    var cur = await pool.query('SELECT is_featured FROM library_resources WHERE id = $1', [resourceId]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Resurs topilmadi' });

    var nextFeatured = !cur.rows[0].is_featured;
    await pool.query('UPDATE library_resources SET is_featured = $1, updated_at = NOW() WHERE id = $2', [nextFeatured, resourceId]);
    return res.json({ ok: true, is_featured: nextFeatured, message: nextFeatured ? 'Tavsiya etilganlarga qo\'shildi' : 'Tavsiyalardan olindi' });
  } catch (error) {
    console.error('ADMIN LIBRARY V2 TOGGLE RECOMMEND ERROR:', error);
    return res.status(500).json({ error: 'Tavsiya holatini o\'zgartirishda xatolik' });
  }
});

// Admin: resurs o'chirish
app.post('/api/admin/library-v2/resource/:id/delete', requireAdmin, async function (req, res) {
  try {
    var resourceId = parseInt(req.params.id);
    await pool.query('DELETE FROM library_bookmarks WHERE resource_id = $1', [resourceId]);
    await pool.query('DELETE FROM library_views WHERE resource_id = $1', [resourceId]);
    var result = await pool.query('DELETE FROM library_resources WHERE id = $1 RETURNING id', [resourceId]);
    if (!result.rows.length) return res.status(404).json({ error: 'Resurs topilmadi' });
    return res.json({ ok: true, message: 'Resurs o\'chirildi' });
  } catch (error) {
    console.error('ADMIN LIBRARY V2 DELETE ERROR:', error);
    return res.status(500).json({ error: 'Resursni o\'chirishda xatolik' });
  }
});

// Admin: resurs status o'zgartirish
app.post('/api/admin/library-v2/resource/:id/status', requireAdmin, async function (req, res) {
  try {
    var resourceId = parseInt(req.params.id);
    var status = req.body.status || 'published';
    var result = await pool.query('UPDATE library_resources SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *', [status, resourceId]);
    if (!result.rows.length) return res.status(404).json({ error: 'Resurs topilmadi' });
    return res.json({ ok: true, resource: result.rows[0], message: 'Status yangilandi: ' + status });
  } catch (error) {
    console.error('ADMIN LIBRARY V2 STATUS ERROR:', error);
    return res.status(500).json({ error: 'Status o\'zgartirishda xatolik' });
  }
});

// Admin: kategoriyalar (bo'lim bo'yicha)
app.post('/api/admin/library-v2/categories', requireAdmin, async function (req, res) {
  try {
    var section = req.body.section || req.body.section_slug || null;
    var query = 'SELECT * FROM library_categories';
    var params = [];
    if (section && section !== 'all') {
      query += ' WHERE section_slug = $1';
      params.push(section);
    }
    query += ' ORDER BY order_index ASC, id ASC';
    var result = await pool.query(query, params);
    return res.json({ ok: true, categories: result.rows });
  } catch (error) {
    console.error('ADMIN LIBRARY V2 CATEGORIES ERROR:', error);
    return res.status(500).json({ error: 'Kategoriyalarni yuklashda xatolik' });
  }
});

app.post('/api/admin/library-v2/category/add', requireAdmin, async function (req, res) {
  try {
    var name = (req.body.name || '').trim();
    var icon = (req.body.icon || '📁').trim();
    var section_slug = (req.body.section_slug || req.body.section || 'books').trim();
    if (!name) return res.status(400).json({ error: 'Kategoriya nomi majburiy' });

    var maxOrder = await pool.query('SELECT COALESCE(MAX(order_index), 0) + 1 AS next FROM library_categories WHERE section_slug = $1', [section_slug]);
    var result = await pool.query(
      'INSERT INTO library_categories (name, icon, section_slug, order_index) VALUES ($1, $2, $3, $4) RETURNING *',
      [name, icon, section_slug, maxOrder.rows[0].next]
    );
    return res.json({ ok: true, category: result.rows[0], message: 'Kategoriya qo\'shildi' });
  } catch (error) {
    if (error.code === '23505') return res.status(400).json({ error: 'Ushbu bo\'limda bunday kategoriya mavjud' });
    console.error('ADMIN LIBRARY V2 CAT ADD ERROR:', error);
    return res.status(500).json({ error: 'Kategoriya qo\'shishda xatolik' });
  }
});

app.post('/api/admin/library-v2/category/:id/delete', requireAdmin, async function (req, res) {
  try {
    var catId = parseInt(req.params.id);
    await pool.query('DELETE FROM library_categories WHERE id = $1', [catId]);
    return res.json({ ok: true, message: 'Kategoriya o\'chirildi' });
  } catch (error) {
    console.error('ADMIN LIBRARY V2 CAT DELETE ERROR:', error);
    return res.status(500).json({ error: 'Kategoriya o\'chirishda xatolik' });
  }
});

// Admin: Qo'llab-quvvatlash sozlamalarini yangilash (Support / Donation update)
app.post('/api/admin/support/update', requireAdmin, async function (req, res) {
  try {
    var b = req.body;
    var firstName = (b.first_name || b.support_first_name || '').trim();
    var lastName = (b.last_name || b.support_last_name || '').trim();
    var holder = (b.card_holder || b.support_card_holder || [firstName, lastName].filter(Boolean).join(' ') || 'Abdulloh S.').trim();
    var cardNum = (b.card_number || b.donate_card_number || b.support_card_number || '8600 5304 1234 5678').trim();
    var paymentType = (b.payment_type || b.donate_payment_type || b.support_payment_type || 'UZCARD / HUMO').trim();
    var tgContact = (b.telegram_contact || b.support_telegram_contact || b.support_contact || '@texnik_uzb').trim();
    if (tgContact && !tgContact.startsWith('@') && !tgContact.startsWith('http')) {
      tgContact = '@' + tgContact;
    }
    var title = (b.title || b.support_title || 'Qo‘llab-quvvatlash').trim();
    var desc = (b.description || b.subtitle || b.support_description || b.support_subtitle || 'Platforma rivojiga o‘z xohishingiz bilan hissa qo‘shishingiz mumkin.').trim();

    var keys = [
      ['support_title', title],
      ['support_subtitle', desc],
      ['support_description', desc],
      ['donate_card_number', cardNum],
      ['support_card_number', cardNum],
      ['support_first_name', firstName],
      ['support_last_name', lastName],
      ['donate_card_holder', holder],
      ['support_card_holder', holder],
      ['donate_payment_type', paymentType],
      ['support_payment_type', paymentType],
      ['support_telegram_contact', tgContact]
    ];

    for (var k of keys) {
      await pool.query(`
        INSERT INTO academy_settings (key, value) VALUES ($1, $2)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
      `, [k[0], k[1]]);
    }

    return res.json({ ok: true, message: 'Qo\'llab-quvvatlash sozlamalari muvaffaqiyatli saqlandi' });
  } catch (error) {
    console.error('ADMIN SUPPORT UPDATE ERROR:', error);
    return res.status(500).json({ error: 'Sozlamalarni saqlashda xatolik' });
  }
});

// ======================================================
// ADMIN BOOKS & LIBRARY INSPECT API
// ======================================================

function formatReadingTime(minutes) {
  if (!minutes || minutes <= 0) return '30 daqiqa';
  var h = Math.floor(minutes / 60);
  var m = minutes % 60;
  if (h > 0 && m > 0) return '~' + h + ' soat ' + m + ' daqiqa';
  if (h > 0) return '~' + h + ' soat';
  return '~' + m + ' daqiqa';
}

app.post('/api/admin/library/inspect-pdf', requireAdmin, async function (req, res) {
  try {
    var pdfUrl = (req.body.pdf_url || req.body.url || '').trim();
    var coverUrl = (req.body.cover_url || '').trim();
    if (!pdfUrl) {
      return res.status(400).json({ error: 'PDF havolasi kiritilmadi' });
    }

    var driveId = null;
    var m = pdfUrl.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    if (m && m[1]) driveId = m[1];
    if (!driveId) {
      m = pdfUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);
      if (m && m[1]) driveId = m[1];
    }
    if (!driveId) {
      m = pdfUrl.match(/drive\.google\.com\/thumbnail\?id=([a-zA-Z0-9_-]+)/);
      if (m && m[1]) driveId = m[1];
    }

    var generatedCover = coverUrl;
    if (!generatedCover && driveId) {
      generatedCover = 'https://drive.google.com/thumbnail?id=' + driveId + '&sz=w800';
    }

    var pageCount = parseInt(req.body.page_count) || 0;
    var readingMinutes = pageCount > 0 ? pageCount * 2 : 30;
    var readingTimeFormatted = formatReadingTime(readingMinutes);

    return res.json({
      ok: true,
      drive_id: driveId,
      page_count: pageCount,
      reading_time_minutes: readingMinutes,
      reading_time_formatted: readingTimeFormatted,
      generated_cover_url: generatedCover
    });
  } catch (err) {
    console.error('INSPECT PDF ERROR:', err);
    return res.status(500).json({ error: 'PDF tekshirishda xatolik: ' + err.message });
  }
});

// ======================================================
// GOOGLE DRIVE SCANNER & AI METADATA HELPER FUNCTIONS
// ======================================================

// ======================================================
// GOOGLE DRIVE SCANNER & AI METADATA HELPER FUNCTIONS
// ======================================================

function extractGoogleDriveFolderId(raw) {
  if (!raw || typeof raw !== 'string') return null;
  var str = raw.trim().replace(/^[\"\'<(\s]+|[\"\'>)\s]+$/g, '');
  if (!str) return null;

  // 1. Agar to'liq URL bo'lsa:
  // Masalan: https://drive.google.com/drive/folders/1aBcDeFg... yoki /drive/u/0/folders/... yoki /drive/mobile/folders/...
  var m = str.match(/\/folders\/([a-zA-Z0-9_-]{10,})/i);
  if (m && m[1]) return m[1];

  // Masalan: drive.google.com/open?id=1aBcDeFg... yoki ?id=...
  m = str.match(/[?&]id=([a-zA-Z0-9_-]{10,})/i);
  if (m && m[1]) return m[1];

  // 2. Agar to'g'ridan-to'g'ri folder ID kiritilgan bo'lsa (kamida 10 ta belgi)
  if (/^[a-zA-Z0-9_-]{10,}$/.test(str) && !str.includes('/') && !str.includes('.') && !str.includes('?') && !str.includes('&')) {
    return str;
  }

  return null;
}

// Google Drive papkasini tekshirish (Standartlashtirilgan xatolik kodlari va diagnostika)
async function testGoogleDriveFolderAccess(folderId, apiKey) {
  if (!folderId || typeof folderId !== 'string' || folderId.length < 15) {
    return {
      ok: false,
      code: "INVALID_FOLDER_ID",
      case: 6,
      error: "Google Drive papka manzili yoki ID formati noto'g'ri. Iltimos, havola 'https://drive.google.com/drive/folders/...' ko'rinishida ekanini tekshiring.",
      suggestion: "Google Drive-da papkaga kiring va brauzer manzil qatoridagi havolani to'liq nusxalab oling."
    };
  }

  var key = (apiKey || process.env.GOOGLE_DRIVE_API_KEY || '').trim();
  if (!key) {
    return {
      ok: false,
      code: "API_KEY_MISSING",
      case: 4,
      needs_api_key: true,
      error: "Serverda Google Drive API kaliti (GOOGLE_DRIVE_API_KEY) belgilanmagan.",
      suggestion: "Railway boshqaruv panelida (Variables bo'limida) GOOGLE_DRIVE_API_KEY o'zgaruvchisini qo'shing. Google Drive REST API hatto ochiq ('Anyone with the link') papkalardagi fayllarni dasturiy o'qish uchun ham Google Cloud API kalitini talab qiladi."
    };
  }

  try {
    // 1. Papka mavjudligi va ruxsatlarini tekshirish
    var metaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed&key=${encodeURIComponent(key)}`;
    var metaRes = await fetch(metaUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
    var metaData = await metaRes.json().catch(() => ({}));

    if (!metaRes.ok) {
      var errObj = metaData.error || {};
      var code = metaRes.status;
      var reason = (errObj.errors && errObj.errors[0] && errObj.errors[0].reason) || '';
      var msg = (errObj.message || '').toLowerCase();

      if (code === 404) {
        return {
          ok: false,
          code: "FOLDER_NOT_FOUND",
          case: 2,
          error: "Google Drive papkasi topilmadi yoki papka yopiq (Private).",
          suggestion: "Google Drive'da ushbu papka havolasini 'Anyone with the link' (Havolaga ega bo'lgan har kim) ko'rishi mumkin (Viewer) qilib sozlang."
        };
      }
      if (reason === 'accessNotConfigured' || msg.includes('has not been used') || msg.includes('disabled')) {
        return {
          ok: false,
          code: "DRIVE_API_DISABLED",
          case: 5,
          error: "Google Cloud loyihangizda Google Drive API yoqilmagan (Disabled).",
          suggestion: "Google Cloud Console -> APIs & Services -> Library bo'limiga kiring, 'Google Drive API' ni qidiring va 'Enable' tugmasini bosing."
        };
      }
      if (reason === 'keyInvalid' || code === 400 || msg.includes('api key not valid') || msg.includes('bad request')) {
        return {
          ok: false,
          code: "API_KEY_INVALID",
          case: 4,
          needs_api_key: true,
          error: "Google Drive API kaliti yaroqsiz (Invalid API Key).",
          suggestion: "Railway Variables'dagi GOOGLE_DRIVE_API_KEY qiymatini Google Cloud Console'dagi haqiqiy kalit bilan yangilang."
        };
      }
      if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded' || reason === 'dailyLimitExceeded' || code === 429 || msg.includes('quota')) {
        return {
          ok: false,
          code: "QUOTA_EXCEEDED",
          case: 8,
          error: "Google Drive API so'rovlar chegarasi (Quota) to'ldi.",
          suggestion: "Biroz kuting yoki Google Cloud loyihangizning kvotalarini tekshiring."
        };
      }
      return {
        ok: false,
        code: "PERMISSION_DENIED",
        case: 3,
        error: "Google Drive papkasiga kirish huquqi berilmagan.",
        suggestion: "Papkani Google Drive'da 'Anyone with the link' (Viewer) qilib sozlang."
      };
    }

    if (metaData.trashed) {
      return {
        ok: false,
        code: "FOLDER_NOT_FOUND",
        case: 1,
        error: "Ushbu Google Drive papkasi savatchaga (Trash) tashlangan.",
        suggestion: "Google Drive savatchasidan papkani qayta tiklang."
      };
    }

    var folderName = metaData.name || 'Google Drive Papkasi';

    // 2. Ichidagi PDF fayllarni (ichki papkalarni ham hisobga olib) qidirish
    var foundPdfs = [];
    var visitedFolders = new Set();

    async function collectPdfs(fId, depth) {
      if (depth > 4 || visitedFolders.has(fId) || foundPdfs.length >= 1000) return;
      visitedFolders.add(fId);

      var q = encodeURIComponent(`'${fId}' in parents and trashed = false`);
      var listUrl = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType,size,webViewLink)&pageSize=1000&key=${encodeURIComponent(key)}`;
      var listRes = await fetch(listUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!listRes.ok) return;

      var listData = await listRes.json().catch(() => ({}));
      var items = listData.files || [];

      for (var it of items) {
        if (it.mimeType === 'application/vnd.google-apps.folder') {
          await collectPdfs(it.id, depth + 1);
        } else if (it.mimeType === 'application/pdf' || (it.name && it.name.toLowerCase().endsWith('.pdf'))) {
          foundPdfs.push({
            fileId: it.id,
            fileName: it.name,
            mimeType: it.mimeType || 'application/pdf',
            webViewLink: it.webViewLink || `https://drive.google.com/file/d/${it.id}/view`,
            size: parseInt(it.size) || 0
          });
        }
      }
    }

    await collectPdfs(folderId, 0);

    if (foundPdfs.length === 0) {
      return {
        ok: false,
        code: "NO_PDFS_FOUND",
        case: 7,
        folder_id: folderId,
        folder_name: folderName,
        total_items: 0,
        error: `Ushbu papkada yoki uning ichki papkalarida PDF fayllar topilmadi.`,
        suggestion: "Papka ichida .pdf kengaytmali kitoblar mavjudligini tekshiring."
      };
    }

    return {
      ok: true,
      folder_id: folderId,
      folder_name: folderName,
      pdf_count: foundPdfs.length,
      sample_files: foundPdfs.slice(0, 10).map(f => ({
        fileId: f.fileId,
        fileName: f.fileName,
        mimeType: f.mimeType,
        webViewLink: f.webViewLink,
        size: f.size,
        id: f.fileId,
        name: f.fileName
      })),
      pdf_files: foundPdfs.slice(0, 50),
      message: `✓ Google Drive papkasi muvaffaqiyatli ulandi! ${foundPdfs.length} ta PDF kitob topildi.`
    };
  } catch (netErr) {
    console.warn("testGoogleDriveFolderAccess error:", netErr);
    return {
      ok: false,
      code: "NETWORK_ERROR",
      case: 8,
      error: "Google Drive serveriga ulanishda tarmoq xatoligi yuz berdi: " + netErr.message,
      suggestion: "Server internet aloqasini tekshiring."
    };
  }
}

async function scanGoogleDriveFolder(folderId, apiKey, sourceName) {
  var results = [];
  var visited = new Set();
  var key = (apiKey || '').trim() || (await getDriveApiKey());
  if (!key) {
    throw new Error("Google Drive API kaliti topilmadi. Railway Variables'ga GOOGLE_DRIVE_API_KEY qo'shing yoki Drive manbasida kalitni kiriting.");
  }

  async function traverse(fId, currentCategory, depth) {
    if (depth > 6 || visited.has(fId)) return;
    visited.add(fId);
    var pageToken = '';
    do {
      var query = encodeURIComponent("'" + fId + "' in parents and trashed = false");
      var apiUrl = 'https://www.googleapis.com/drive/v3/files?q=' + query +
        '&fields=nextPageToken,files(id,name,mimeType,size,webViewLink,modifiedTime)&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true&key=' + encodeURIComponent(key) +
        (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
      var res = await fetch(apiUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) {
        var ej = {};
        try { ej = await res.json(); } catch (e) {}
        var em = (ej.error && ej.error.message) || 'xatolik';
        var hint = res.status === 404 ? " Papka topilmadi yoki ochiq emas ('Anyone with the link')."
          : (res.status === 400 || res.status === 403) ? " API kalit noto'g'ri, Google Cloud'da 'Google Drive API' yoqilmagan yoki papka ochiq emas."
          : '';
        throw new Error('Google Drive (' + res.status + '): ' + em + '.' + hint);
      }
      var data = await res.json();
      for (var item of (data.files || [])) {
        if (item.mimeType === 'application/vnd.google-apps.folder') {
          await traverse(item.id, item.name.trim(), depth + 1);
        } else if (item.mimeType === 'application/pdf' || (item.name && item.name.toLowerCase().endsWith('.pdf'))) {
          results.push({
            id: item.id,
            fileId: item.id,
            name: item.name,
            fileName: item.name,
            size: parseInt(item.size) || 0,
            mimeType: item.mimeType || 'application/pdf',
            webViewLink: item.webViewLink || ('https://drive.google.com/file/d/' + item.id + '/view'),
            category: currentCategory || 'Arxitektura'
          });
        }
      }
      pageToken = data.nextPageToken || '';
    } while (pageToken && results.length < 5000);
  }

  await traverse(folderId, sourceName || 'Arxitektura', 0);
  return results;
}

// Fayl nomidan sarlavha, muallif va yilni ajratish
function parseBookFileName(name) {
  var base = String(name || '').replace(/\.pdf$/i, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  var year = null;
  var ym = base.match(/\b(19[5-9]\d|20[0-3]\d)\b/);
  if (ym) year = ym[1];
  var title = base, author = '';
  var m = base.match(/^(.{3,60}?)\s+[-–—]\s+(.{3,})$/);
  if (m) {
    var left = m[1].trim(), right = m[2].trim();
    var looksName = function (t) { var w = t.split(/\s+/); return w.length >= 1 && w.length <= 4 && w.every(function (x) { return /^[A-ZА-ЯЁ][\p{L}.'’-]+$/u.test(x); }); };
    var topicWord = /revit|autodesk|guide|manual|bim|design|architect|handbook|course|standard|shnq|kmk|gost|snip|autocad|max|data|construction/i;
    var isPerson = function (t) { return looksName(t) && t.split(/\s+/).length >= 2 && !topicWord.test(t); };
    if (isPerson(left)) { author = left; title = right; }
    else if (isPerson(right)) { author = right; title = left; }
  }
  var pm = title.match(/^(.*?)\s*\(([^()]{3,60})\)\s*$/);
  if (pm && !/^\d{4}$/.test(pm[2].trim()) && !author && /^[\p{L}.,'’ -]+(\d{4})?$/u.test(pm[2])) {
    author = pm[2].replace(/[,\s]*\d{4}\s*$/, '').trim();
    title = pm[1].trim();
  }
  title = title.replace(/\[[^\]]*\]/g, '').replace(/\((?:19|20)\d\d\)/g, '').replace(/\s+/g, ' ').replace(/^\d+[\s.)-]+/, '').trim();
  return { title: title || base, author: author, year: year };
}

// PDF ichidan sahifalar soni va muallifni o'qish (boshi va oxiridan qisman)
async function probePdfInfo(fileId, key, size) {
  var info = { pages: 0, title: '', author: '' };
  async function range(a, b) {
    var r = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media&supportsAllDrives=true&key=' + encodeURIComponent(key), { headers: { Range: 'bytes=' + a + '-' + b } });
    if (r.status !== 206) { try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) {} return ''; }
    return Buffer.from(await r.arrayBuffer()).toString('latin1');
  }
  try {
    var head = await range(0, 1048575);
    var tail = (size && size > 2097152) ? await range(size - 1048576, size - 1) : '';
    var txt = head + '\n' + tail;
    var best = 0, mm, re = /\/Type\s*\/Pages\b[\s\S]{0,300}?\/Count\s+(\d+)|\/Count\s+(\d+)[\s\S]{0,300}?\/Type\s*\/Pages\b/g;
    while ((mm = re.exec(txt)) !== null) { var n = parseInt(mm[1] || mm[2], 10); if (n > best && n < 20000) best = n; }
    info.pages = best;
    var clean = function (v) { v = String(v || '').replace(/\\([()\\])/g, '$1').trim(); return /^[\x20-\x7E]{2,150}$/.test(v) ? v : ''; };
    var am = txt.match(/\/Author\s*\(([^)]{2,150})\)/); if (am) info.author = clean(am[1]);
    var tm = txt.match(/\/Title\s*\(([^)]{3,200})\)/); if (tm) info.title = clean(tm[1]);
  } catch (e) { console.warn('probePdfInfo:', e.message); }
  return info;
}

var bookEnrichRunning = false;
async function enrichBooksInBackground(bookIds, key) {
  if (bookEnrichRunning || !bookIds.length) return;
  bookEnrichRunning = true;
  try {
    for (var id of bookIds) {
      try {
        var br = await pool.query('SELECT * FROM library_books WHERE id = $1', [id]);
        if (!br.rows.length) continue;
        var book = br.rows[0];
        var meta = await generateBookAiMetadata(book);
        var parsed = parseBookFileName(book.drive_file_name || book.title);
        var pdf = key ? await probePdfInfo(book.drive_file_id, key, Number(book.drive_file_size) || 0) : { pages: 0, title: '', author: '' };
        var author = pdf.author || parsed.author || meta.author;
        var pages = pdf.pages || book.page_count || 0;
        await pool.query(
          `UPDATE library_books SET title = $1, author = $2, short_description = $3, what_you_learn = $4, categories = $5, tags = $6,
             language = $7, publication_year = COALESCE($8, publication_year), page_count = $9, reading_time_minutes = $10,
             ai_generated = true, updated_at = NOW() WHERE id = $11`,
          [meta.title || parsed.title, author, meta.short_description, Array.isArray(meta.what_you_learn) ? meta.what_you_learn.join('\n') : String(meta.what_you_learn || ''),
           [meta.category], meta.tags, meta.language, parsed.year || meta.publication_year || null, pages, pages ? Math.max(5, pages * 2) : (book.reading_time_minutes || 30), id]
        );
      } catch (e) {
        console.warn('[BOOK ENRICH]', id, e.message);
        try { await pool.query('UPDATE library_books SET sync_error = $1 WHERE id = $2', [e.message, id]); } catch (e2) {}
      }
    }
  } finally { bookEnrichRunning = false; }
}

async function generateBookAiMetadata(book) {
  var fileName = book.drive_file_name || book.title || '';
  var rawCategory = (Array.isArray(book.categories) ? book.categories[0] : book.category) || 'Arxitektura';
  var apiKey = process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY;

  if (apiKey && process.env.GEMINI_API_KEY) {
    try {
      var prompt = `Siz arxitektura, qurilish va Revit BIM sohasi bo'yicha professional kutubxonachisiz.
Ushbu kitob fayli haqidagi ma'lumotni tahlil qiling va o'zbek tilida toza JSON formatida metadata tayyorlang:
Fayl nomi: "${fileName}"
Dastlabki kategoriya: "${rawCategory}"

Qat'iy faqat quyidagi JSON formatida javob bering, ortiqcha belgisiz:
{
  "title": "Toza kitob nomi (.pdf va belgilar olinadi)",
  "author": "Muallif yoki tashkilot (aniq bo'lmasa 'Autodesk BIM & Architecture')",
  "short_description": "Kitob mazmuni haqida o'zbek tilida 2-3 ta ixcham, tushunarli va qiziqarli gap",
  "what_you_learn": [
    "Ushbu kitobdan o'rganiladigan 1-amaliy bilim",
    "Ushbu kitobdan o'rganiladigan 2-amaliy bilim",
    "Ushbu kitobdan o'rganiladigan 3-amaliy bilim",
    "Ushbu kitobdan o'rganiladigan 4-amaliy bilim"
  ],
  "category": "Quyidagilardan eng mos bittasi: Arxitektura, Interyer, Revit, BIM, Qurilish, Dizayn, Mebel, Yoritish, Normativ hujjatlar, Materiallar, Terminlar, Loyihalash, Boshqa",
  "tags": ["3-5 ta kichik harflarda teglar"],
  "language": "uz",
  "publication_year": "2023"
}`;

      var geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`;
      var aiRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' }
        })
      });
      if (aiRes.ok) {
        var aiData = await aiRes.json();
        var txt = aiData.candidates?.[0]?.content?.parts?.[0]?.text;
        if (txt) {
          var parsed = JSON.parse(txt.trim());
          if (parsed && parsed.title) {
            return {
              title: parsed.title,
              author: parsed.author || 'Autodesk BIM & Architecture',
              short_description: parsed.short_description || '',
              what_you_learn: Array.isArray(parsed.what_you_learn) ? parsed.what_you_learn : [],
              category: parsed.category || rawCategory,
              tags: Array.isArray(parsed.tags) ? parsed.tags : [],
              language: parsed.language || 'uz',
              publication_year: parsed.publication_year ? String(parsed.publication_year) : null,
              ai_generated: true
            };
          }
        }
      }
    } catch (gErr) {
      console.warn('Gemini API call warning:', gErr.message);
    }
  }

  // 100% ishonchli offline heuristik algoritm
  var cleanTitle = fileName
    .replace(/\.pdf$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\([^\)]*\)/g, '')
    .replace(/^\d+[\s.-]+/, '')
    .trim();
  if (!cleanTitle) cleanTitle = 'Arxitektura va BIM Qo‘llanmasi';

  var lang = 'uz';
  if (/[а-яёА-ЯЁ]/.test(cleanTitle)) {
    lang = 'ru';
  } else if (/architect|design|building|guide|manual|revit|bim|interior|construction/i.test(cleanTitle)) {
    lang = 'en';
  }

  var detectedCat = rawCategory || 'Arxitektura';
  var lower = cleanTitle.toLowerCase();
  if (lower.includes('interyer') || lower.includes('interior')) detectedCat = 'Interyer';
  else if (lower.includes('revit')) detectedCat = 'Revit';
  else if (lower.includes('bim')) detectedCat = 'BIM';
  else if (lower.includes('qurilish') || lower.includes('stroy') || lower.includes('construction') || lower.includes('beton')) detectedCat = 'Qurilish';
  else if (lower.includes('mebel') || lower.includes('furniture')) detectedCat = 'Mebel';
  else if (lower.includes('yoritish') || lower.includes('lighting')) detectedCat = 'Yoritish';
  else if (lower.includes('shnq') || lower.includes('kmk') || lower.includes('standart') || lower.includes('snip') || lower.includes('gost')) detectedCat = 'Normativ hujjatlar';
  else if (lower.includes('loyiha') || lower.includes('design') || lower.includes('project')) detectedCat = 'Loyihalash';

  var shortDesc = `${cleanTitle} — ${detectedCat.toLowerCase()} sohasida nazariy va amaliy bilimlarni chuqurlashtirish uchun maxsus qo'llanma. Loyihalash jarayonida professional usullardan foydalanish va xalqaro standartlarni o'rganishga mo'ljallangan.`;
  var whatLearn = [
    `${detectedCat} sohasidagi zamonaviy tamoyillar va ilg'or metodikalar`,
    `Amaliy loyihalash jarayonida uchraydigan texnik vazifalar yechimi`,
    `Chizmalar va hujjatlarni standartlarga mos rasmiylashtirish tartibi`,
    `Ish unumdorligini oshiruvchi samarali usullar va tavsiyalar`
  ];

  return {
    title: cleanTitle,
    author: 'Autodesk BIM & Architecture',
    short_description: shortDesc,
    what_you_learn: whatLearn,
    category: detectedCat,
    tags: [detectedCat.toLowerCase(), 'arxitektura', 'kutubxona', lang],
    language: lang,
    publication_year: (parseBookFileName(fileName).year) || null,
    ai_generated: true
  };
}

// Admin: Kitoblar ro'yxati (kengaytirilgan filtrlar va statistika bilan)
app.post('/api/admin/books/list', requireAdmin, async function (req, res) {
  try {
    if (!libraryBooksTableReady) {
      await ensureLibraryBooksTable();
    }
    var search = (req.body.search || '').trim().toLowerCase();
    var filter = req.body.filter || 'all';
    var category = req.body.category || null;

    var conditions = [];
    var params = [];
    var pIdx = 1;

    if (search) {
      conditions.push('(LOWER(title) LIKE $' + pIdx + ' OR LOWER(COALESCE(author, \'\')) LIKE $' + pIdx + ' OR LOWER(COALESCE(short_description, \'\')) LIKE $' + pIdx + ' OR LOWER(COALESCE(drive_file_name, \'\')) LIKE $' + pIdx + ' OR array_to_string(categories, \' \') ILIKE $' + pIdx + ')');
      params.push('%' + search + '%');
      pIdx++;
    }

    if (filter === 'needs_review' || filter === 'pending') {
      conditions.push("(status IN ('NEEDS_REVIEW', 'needs_review', 'pending', 'draft'))");
    } else if (filter === 'published') {
      conditions.push("status = 'published'");
    } else if (filter === 'discovered') {
      conditions.push("status IN ('DISCOVERED', 'discovered')");
    } else if (filter === 'failed') {
      conditions.push("status IN ('FAILED', 'failed')");
    } else if (filter === 'archived') {
      conditions.push("status IN ('ARCHIVED', 'archived')");
    } else if (filter === 'free') {
      conditions.push("access_type = 'free'");
    } else if (filter === 'pro') {
      conditions.push("access_type = 'pro'");
    } else if (filter === 'recommended') {
      conditions.push("is_recommended = true");
    } else if (filter === 'uncategorized') {
      conditions.push("(categories IS NULL OR cardinality(categories) = 0)");
    }

    if (category && category !== 'Barchasi') {
      conditions.push('$' + pIdx + ' = ANY(categories)');
      params.push(category);
      pIdx++;
    }

    var where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    var q = 'SELECT lb.*, COALESCE((SELECT COUNT(*)::int FROM saved_books sb WHERE sb.book_id = lb.id), 0) AS saved_count FROM library_books lb ' + where + ' ORDER BY lb.is_recommended DESC, lb.id DESC';
    var result = await pool.query(q, params);

    // Umumiy statistika hisoblash
    var statsResult = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(CASE WHEN status = 'published' THEN 1 END)::int AS published,
        COUNT(CASE WHEN status IN ('NEEDS_REVIEW', 'needs_review', 'pending', 'draft') THEN 1 END)::int AS needs_review,
        COUNT(CASE WHEN status IN ('DISCOVERED', 'discovered') THEN 1 END)::int AS discovered,
        COUNT(CASE WHEN status IN ('PROCESSING', 'processing') THEN 1 END)::int AS processing,
        COUNT(CASE WHEN status IN ('FAILED', 'failed') THEN 1 END)::int AS failed,
        COUNT(CASE WHEN status IN ('ARCHIVED', 'archived') THEN 1 END)::int AS archived
      FROM library_books
    `);

    // Drive manbalarini ham jo'natish
    var sourcesResult = await pool.query('SELECT * FROM drive_sources ORDER BY id ASC');

    return res.json({
      ok: true,
      books: result.rows,
      stats: statsResult.rows[0] || {},
      sources: sourcesResult.rows
    });
  } catch (err) {
    console.error('ADMIN BOOKS LIST ERROR:', err);
    return res.status(500).json({ error: 'Kitoblar ro\'yxatini yuklashda xatolik' });
  }
});

// Admin: Google Drive papkasini tekshirish (Test & Diagnostics - CASE 1 - CASE 9)
app.post('/api/admin/drive/test-folder', requireAdmin, async function (req, res) {
  try {
    if (!libraryBooksTableReady) await ensureLibraryBooksTable();

    var rawUrl = (req.body.folder_url || req.body.root_folder_id || '').trim();
    if (!rawUrl) {
      // Agar bo'sh bo'lsa, saqlangan oxirgi manbani tekshirish
      var savedSrc = await pool.query('SELECT * FROM drive_sources WHERE is_active = true ORDER BY id DESC LIMIT 1');
      if (savedSrc.rows.length && savedSrc.rows[0].root_folder_id) {
        rawUrl = savedSrc.rows[0].root_folder_id;
      } else {
        return res.status(400).json({ ok: false, case: 6, error: 'Google Drive papka manzili kiritilmadi' });
      }
    }

    var folderId = extractGoogleDriveFolderId(rawUrl);
    if (!folderId) {
      return res.status(400).json({
        ok: false,
        case: 6,
        error: "Google Drive papka manzili noto'g'ri. Iltimos, havola 'https://drive.google.com/drive/folders/...' ko'rinishida ekanini tekshiring."
      });
    }

    var apiKey = (req.body.api_key || process.env.GOOGLE_DRIVE_API_KEY || '').trim();
    if (!apiKey) {
      var saved = await pool.query('SELECT api_key FROM drive_sources WHERE is_active = true AND api_key IS NOT NULL AND api_key != \'\' ORDER BY id DESC LIMIT 1');
      if (saved.rows.length && saved.rows[0].api_key) {
        apiKey = saved.rows[0].api_key;
      }
    }

    var checkResult = await testGoogleDriveFolderAccess(folderId, apiKey);
    if (checkResult.ok) {
      // Saqlangan drive_sources ga kiritish yoki yangilash
      try {
        var existing = await pool.query('SELECT id FROM drive_sources WHERE root_folder_id = $1 LIMIT 1', [folderId]);
        if (existing.rows.length) {
          await pool.query('UPDATE drive_sources SET name = $1, api_key = COALESCE(NULLIF($2, \'\'), api_key), is_active = true, updated_at = NOW() WHERE id = $3', [checkResult.folder_name, apiKey, existing.rows[0].id]);
        } else {
          await pool.query('INSERT INTO drive_sources (name, root_folder_id, api_key, is_active) VALUES ($1, $2, $3, true)', [checkResult.folder_name, folderId, apiKey]);
        }
      } catch (sErr) {}
    }

    return res.json(checkResult);
  } catch (err) {
    console.error('DRIVE TEST FOLDER ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Papkani tekshirishda server xatoligi: ' + err.message });
  }
});

// Admin: Hozirgi ulangan Google Drive holatini olish
app.get('/api/admin/drive/status', requireAdmin, async function (req, res) {
  try {
    if (!libraryBooksTableReady) await ensureLibraryBooksTable();
    var result = await pool.query('SELECT * FROM drive_sources WHERE is_active = true ORDER BY id DESC LIMIT 1');
    var activeSource = result.rows.length ? result.rows[0] : null;

    var hasEnvKey = Boolean(process.env.GOOGLE_DRIVE_API_KEY);
    return res.json({
      ok: true,
      active_source: activeSource,
      has_env_key: hasEnvKey
    });
  } catch (err) {
    return res.status(500).json({ error: 'Drive holatini olishda xatolik' });
  }
});

// Admin: Google Drive papkasini skanerlash va yangi kitoblarni import qilish (Incremental Sync)
app.post('/api/admin/books/sync-drive', requireAdmin, async function (req, res) {
  try {
    if (!libraryBooksTableReady) await ensureLibraryBooksTable();

    var folderIdInput = (req.body.folder_id || req.body.root_folder_id || '').trim();
    var sourceId = req.body.source_id ? parseInt(req.body.source_id) : null;
    var apiKey = (req.body.api_key || '').trim();
    var sourceName = 'Google Drive';

    if (!folderIdInput || !apiKey || sourceId) {
      var sRes = sourceId
        ? await pool.query('SELECT * FROM drive_sources WHERE id = $1', [sourceId])
        : await pool.query('SELECT * FROM drive_sources WHERE is_active = true ORDER BY id DESC LIMIT 1');
      if (sRes.rows.length) {
        var src = sRes.rows[0];
        sourceId = src.id;
        if (!folderIdInput) folderIdInput = src.root_folder_id;
        if (!apiKey) apiKey = src.api_key || '';
        sourceName = src.name || 'Google Drive';
      }
    }
    if (!apiKey) apiKey = await getDriveApiKey();

    var targetFolderId = extractGoogleDriveFolderId(folderIdInput);
    if (!targetFolderId) {
      return res.status(400).json({ error: "Google Drive papka havolasi noto'g'ri. Havola https://drive.google.com/drive/folders/... ko'rinishida bo'lsin." });
    }

    var scannedFiles;
    try {
      scannedFiles = await scanGoogleDriveFolder(targetFolderId, apiKey, sourceName);
    } catch (scanErr) {
      return res.status(400).json({ error: scanErr.message });
    }
    if (!scannedFiles.length) {
      return res.status(400).json({ error: "Papka ochildi, lekin ichidan PDF kitob topilmadi (ichki papkalar ham tekshirildi). Papkada .pdf fayllar borligini va papka 'Anyone with the link' ekanini tekshiring." });
    }

    var stats = { found: scannedFiles.length, new: 0, existing: 0, failed: 0 };
    var toEnrich = [];

    for (var file of scannedFiles) {
      try {
        var existing = await pool.query(
          'SELECT id, drive_file_id, status FROM library_books WHERE drive_file_id = $1 OR pdf_url LIKE $2 LIMIT 1',
          [file.id, '%' + file.id + '%']
        );
        if (existing.rows.length) {
          stats.existing++;
          var ex = existing.rows[0];
          if (!ex.drive_file_id) {
            await pool.query('UPDATE library_books SET drive_file_id = $1, drive_source_id = $2, drive_file_name = $3, drive_file_size = $4 WHERE id = $5', [file.id, sourceId, file.name, file.size, ex.id]);
          }
          if (/^(needs_review|discovered)$/i.test(ex.status || '')) {
            await pool.query("UPDATE library_books SET status = 'published', admin_approved = true, published_at = NOW(), drive_file_size = COALESCE(NULLIF(drive_file_size, 0), $2) WHERE id = $1", [ex.id, file.size]);
            toEnrich.push(ex.id);
          }
        } else {
          var parsed = parseBookFileName(file.name);
          var coverThumb = 'https://drive.google.com/thumbnail?id=' + file.id + '&sz=w800';
          var viewUrl = 'https://drive.google.com/file/d/' + file.id + '/view';
          var category = file.category && file.category !== 'Boshqa' ? file.category : 'Arxitektura';
          var ins = await pool.query(`
            INSERT INTO library_books (
              title, author, short_description, what_you_learn, categories,
              pdf_url, cover_url, generated_cover_url, page_count, reading_time_minutes,
              access_type, is_recommended, status, drive_source_id, drive_file_id,
              drive_file_name, drive_web_view_url, drive_file_size, language, publication_year,
              ai_generated, admin_approved, published_at, created_at
            ) VALUES (
              $1, $2, $3, $4, $5,
              $6, $7, $7, 0, 30,
              'free', false, 'published', $8, $9,
              $10, $11, $12, 'uz', $13,
              false, true, NOW(), NOW()
            ) RETURNING id
          `, [
            parsed.title,
            parsed.author || 'Muallif ko\'rsatilmagan',
            parsed.title + " bo'yicha o'quv materiali.",
            '',
            [category],
            viewUrl, coverThumb, sourceId, file.id, file.name, viewUrl, file.size, parsed.year
          ]);
          toEnrich.push(ins.rows[0].id);
          stats.new++;
        }
      } catch (itemErr) {
        console.warn('[DRIVE SYNC ITEM ERROR] ' + file.name + ':', itemErr.message);
        stats.failed++;
      }
    }

    if (sourceId) {
      await pool.query('UPDATE drive_sources SET last_sync_at = NOW(), last_sync_stats = $1, root_folder_id = $2 WHERE id = $3', [JSON.stringify(stats), targetFolderId, sourceId]);
    }

    // Metadata (muallif, sahifalar, tavsif) fonda to'ldiriladi
    enrichBooksInBackground(toEnrich, apiKey).catch(function (e) { console.warn('enrich:', e.message); });

    return res.json({
      ok: true,
      stats: stats,
      message: 'Papkadan ' + stats.found + ' ta PDF topildi: ' + stats.new + ' ta yangi kitob qo\'shildi va nashr qilindi, ' + stats.existing + ' tasi avvaldan bor. Muallif, sahifalar soni va tavsif birozdan keyin avtomatik to\'ladi.'
    });
  } catch (err) {
    console.error('DRIVE SYNC ERROR:', err);
    return res.status(500).json({ error: 'Google Drive sinxronizatsiyasida xatolik: ' + err.message });
  }
});

// Admin: AI orqali kitoblarga metadata yaratish (Batch yoki tanlanganlar)
app.post('/api/admin/books/generate-ai-metadata', requireAdmin, async function (req, res) {
  try {
    if (!libraryBooksTableReady) {
      await ensureLibraryBooksTable();
    }

    var bookIds = Array.isArray(req.body.book_ids) ? req.body.book_ids.map(Number).filter(Boolean) : [];
    var allNeedsReview = !!req.body.all_needs_review;
    var batchSize = Math.min(50, Math.max(1, parseInt(req.body.batch_size) || 25));

    var query = '';
    var params = [];

    if (bookIds.length > 0) {
      query = 'SELECT * FROM library_books WHERE id = ANY($1) ORDER BY id ASC LIMIT $2';
      params = [bookIds, batchSize];
    } else if (allNeedsReview) {
      query = "SELECT * FROM library_books WHERE (status IN ('NEEDS_REVIEW', 'DISCOVERED', 'needs_review', 'discovered') OR ai_generated = false) AND status != 'published' ORDER BY id ASC LIMIT $1";
      params = [batchSize];
    } else {
      return res.status(400).json({ error: 'Qayta ishlanadigan kitoblar tanlanmadi' });
    }

    var booksRes = await pool.query(query, params);
    var targetBooks = booksRes.rows;

    if (!targetBooks.length) {
      return res.json({ ok: true, processed_count: 0, failed_count: 0, message: 'AI qayta ishlashi uchun kitob topilmadi' });
    }

    var processed = 0;
    var failed = 0;

    for (var book of targetBooks) {
      try {
        var meta = await generateBookAiMetadata(book);
        var whatLearnStr = Array.isArray(meta.what_you_learn)
          ? meta.what_you_learn.join('\n')
          : String(meta.what_you_learn || '');

        await pool.query(`
          UPDATE library_books SET
            title = $1,
            author = $2,
            short_description = $3,
            what_you_learn = $4,
            categories = $5,
            tags = $6,
            language = $7,
            publication_year = $8,
            ai_generated = true,
            status = 'NEEDS_REVIEW',
            updated_at = NOW()
          WHERE id = $9
        `, [
          meta.title,
          meta.author,
          meta.short_description,
          whatLearnStr,
          [meta.category],
          meta.tags,
          meta.language,
          meta.publication_year,
          book.id
        ]);

        processed++;
      } catch (aiErr) {
        console.warn(`[AI METADATA ERROR] Book ID ${book.id}:`, aiErr.message);
        await pool.query('UPDATE library_books SET sync_error = $1, retry_count = retry_count + 1 WHERE id = $2', [aiErr.message, book.id]);
        failed++;
      }
    }

    return res.json({
      ok: true,
      processed_count: processed,
      failed_count: failed,
      message: `${processed} ta kitob uchun AI metadata muvaffaqiyatli tayyorlandi`
    });
  } catch (err) {
    console.error('AI GENERATE METADATA ERROR:', err);
    return res.status(500).json({ error: 'AI metadata yaratishda xatolik: ' + err.message });
  }
});

// Admin: Kitobni tasdiqlash va nashr qilish (Approve & Publish)
app.post('/api/admin/books/:id/approve', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id);
    var b = req.body;

    var updateFields = [];
    var params = [];
    var pIdx = 1;

    updateFields.push("status = 'published'");
    updateFields.push("admin_approved = true");
    updateFields.push("published_at = NOW()");
    updateFields.push("updated_at = NOW()");

    if (b.title) {
      updateFields.push('title = $' + pIdx);
      params.push(b.title.trim());
      pIdx++;
    }
    if (b.author !== undefined) {
      updateFields.push('author = $' + pIdx);
      params.push(String(b.author || '').trim());
      pIdx++;
    }
    if (b.short_description) {
      updateFields.push('short_description = $' + pIdx);
      params.push(b.short_description.trim());
      pIdx++;
    }
    if (b.what_you_learn) {
      updateFields.push('what_you_learn = $' + pIdx);
      params.push(b.what_you_learn.trim());
      pIdx++;
    }
    if (Array.isArray(b.categories) && b.categories.length) {
      updateFields.push('categories = $' + pIdx);
      params.push(b.categories);
      pIdx++;
    }
    if (b.access_type) {
      updateFields.push('access_type = $' + pIdx);
      params.push(b.access_type === 'pro' ? 'pro' : 'free');
      pIdx++;
    }
    if (b.cover_url) {
      updateFields.push('cover_url = $' + pIdx);
      params.push(b.cover_url.trim());
      pIdx++;
    }

    params.push(id);
    var query = `UPDATE library_books SET ${updateFields.join(', ')} WHERE id = $${pIdx} RETURNING *`;
    var result = await pool.query(query, params);

    if (!result.rows.length) return res.status(404).json({ error: 'Kitob topilmadi' });
    var book = result.rows[0];

    // library_resources ga ham aks ettirish
    try {
      var primaryCat = (book.categories && book.categories[0]) || 'Arxitektura';
      var contentData = {
        what_you_learn: book.what_you_learn,
        reading_time_minutes: book.reading_time_minutes,
        access_type: book.access_type,
        book_id: book.id
      };
      // library_resources ga ham aks ettirish (agar mavjud bo'lsa yangilash, bo'lmasa yaratish)
      var existingLr = await pool.query(
        "SELECT id FROM library_resources WHERE (content_data->>'book_id' = $1::text) OR (title = $2 AND section_slug = 'books')",
        [book.id.toString(), book.title]
      );
      if (existingLr.rows.length) {
        await pool.query(`
          UPDATE library_resources SET
            title = $1, subtitle = $2, description = $3, category = $4, tags = $5,
            content_url = $6, content_data = $7, preview_image_url = $8, author = $9,
            page_count = $10, status = 'published', is_featured = $11
          WHERE id = $12
        `, [
          book.title, book.author ? ('Muallif: ' + book.author) : '', book.short_description, primaryCat, book.categories || [],
          book.pdf_url, JSON.stringify(contentData), book.cover_url || book.generated_cover_url || null,
          book.author, book.page_count, book.is_recommended, existingLr.rows[0].id
        ]);
      } else {
        await pool.query(`
          INSERT INTO library_resources (
            type, section_slug, title, subtitle, description, category, tags,
            content_url, content_type, content_data, preview_image_url,
            author, page_count, status, is_featured, order_index
          ) VALUES (
            'book', 'books', $1, $2, $3, $4, $5,
            $6, 'pdf', $7, $8,
            $9, $10, 'published', $11, 1
          )
        `, [
          book.title, book.author ? ('Muallif: ' + book.author) : '', book.short_description, primaryCat, book.categories || [],
          book.pdf_url, JSON.stringify(contentData), book.cover_url || book.generated_cover_url || null,
          book.author, book.page_count, book.is_recommended
        ]);
      }
    } catch (mErr) {
      console.warn("library_resources sync error:", mErr.message);
    }

    return res.json({ ok: true, book: book, message: 'Kitob muvaffaqiyatli tasdiqlandi va nashr qilindi' });
  } catch (err) {
    console.error('BOOK APPROVE ERROR:', err);
    return res.status(500).json({ error: 'Kitobni tasdiqlashda xatolik' });
  }
});

// Admin: Kitobni rad etish (Reject)
app.post('/api/admin/books/:id/reject', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id);
    var result = await pool.query("UPDATE library_books SET status = 'rejected', updated_at = NOW() WHERE id = $1 RETURNING *", [id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Kitob topilmadi' });
    return res.json({ ok: true, book: result.rows[0], message: 'Kitob rad etildi' });
  } catch (err) {
    console.error('BOOK REJECT ERROR:', err);
    return res.status(500).json({ error: 'Kitobni rad etishda xatolik' });
  }
});

// Admin: Bir nechta kitoblarni ommaviy tasdiqlash (Batch Approve)
app.post('/api/admin/books/batch-approve', requireAdmin, async function (req, res) {
  try {
    var ids = Array.isArray(req.body.book_ids) ? req.body.book_ids.map(Number).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'Kitoblar tanlanmadi' });

    var result = await pool.query(`
      UPDATE library_books SET
        status = 'published',
        admin_approved = true,
        published_at = NOW(),
        updated_at = NOW()
      WHERE id = ANY($1)
      RETURNING id, title
    `, [ids]);

    return res.json({
      ok: true,
      approved_count: result.rows.length,
      message: `${result.rows.length} ta kitob nashr qilindi`
    });
  } catch (err) {
    console.error('BATCH APPROVE ERROR:', err);
    return res.status(500).json({ error: 'Ommaviy tasdiqlashda xatolik' });
  }
});

// Admin: Google Drive manbalari (Multi-account CRUD)
app.get('/api/admin/drive-sources', requireAdmin, async function (req, res) {
  try {
    if (!libraryBooksTableReady) await ensureLibraryBooksTable();
    var result = await pool.query('SELECT * FROM drive_sources ORDER BY id ASC');
    return res.json({ ok: true, sources: result.rows });
  } catch (err) {
    return res.status(500).json({ error: 'Manbalarni yuklashda xatolik' });
  }
});

app.post('/api/admin/drive-sources/save', requireAdmin, async function (req, res) {
  try {
    var b = req.body;
    var name = (b.name || '').trim();
    var rootFolderId = extractGoogleDriveFolderId(b.root_folder_id || '');
    if (!name || !rootFolderId) {
      return res.status(400).json({ error: 'Manba nomi va Google Drive papka ID si majburiy' });
    }
    var apiKey = (b.api_key || '').trim();
    var id = b.id ? parseInt(b.id) : null;

    if (id) {
      var updateRes = await pool.query(`
        UPDATE drive_sources SET
          name = $1, root_folder_id = $2, api_key = $3, is_active = $4, updated_at = NOW()
        WHERE id = $5 RETURNING *
      `, [name, rootFolderId, apiKey, b.is_active !== false, id]);
      return res.json({ ok: true, source: updateRes.rows[0], message: 'Manba yangilandi' });
    } else {
      var insertRes = await pool.query(`
        INSERT INTO drive_sources (name, root_folder_id, api_key, is_active)
        VALUES ($1, $2, $3, $4) RETURNING *
      `, [name, rootFolderId, apiKey, b.is_active !== false]);
      return res.json({ ok: true, source: insertRes.rows[0], message: 'Yangi manba qo\'shildi' });
    }
  } catch (err) {
    return res.status(500).json({ error: 'Manbani saqlashda xatolik: ' + err.message });
  }
});

app.post('/api/admin/drive-sources/:id/delete', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id);
    await pool.query('DELETE FROM drive_sources WHERE id = $1', [id]);
    return res.json({ ok: true, message: 'Manba o\'chirildi' });
  } catch (err) {
    return res.status(500).json({ error: 'Manbani o\'chirishda xatolik' });
  }
});

// Foydalanuvchilar uchun: 500+ kitoblarni qidirish va sahifalab olish (Faqat published)
app.post('/api/library/v2/books/search', async function (req, res) {
  try {
    var user = req.body.initData ? await getOrCreateUser(req.body.initData).catch(() => null) : null;
    var search = (req.body.search || '').trim().toLowerCase();
    var category = req.body.category || 'all';
    var accessType = req.body.access_type || 'all'; // all, free, pro
    var page = Math.max(1, parseInt(req.body.page) || 1);
    var limit = Math.min(60, Math.max(6, parseInt(req.body.limit) || 24));
    var offset = (page - 1) * limit;

    var conditions = ["lb.status = 'published'"];
    var params = [];
    var pIdx = 1;

    if (search) {
      conditions.push('(LOWER(lb.title) LIKE $' + pIdx + ' OR LOWER(COALESCE(lb.author, \'\')) LIKE $' + pIdx + ' OR LOWER(COALESCE(lb.short_description, \'\')) LIKE $' + pIdx + ' OR array_to_string(lb.categories, \' \') ILIKE $' + pIdx + ')');
      params.push('%' + search + '%');
      pIdx++;
    }

    if (category && category !== 'all' && category !== 'Barchasi') {
      conditions.push('$' + pIdx + ' = ANY(lb.categories)');
      params.push(category);
      pIdx++;
    }

    if (accessType && accessType !== 'all') {
      conditions.push('lb.access_type = $' + pIdx);
      params.push(accessType);
      pIdx++;
    }

    var where = 'WHERE ' + conditions.join(' AND ');
    var countRes = await pool.query('SELECT COUNT(*)::int AS total FROM library_books lb ' + where, params);
    var total = countRes.rows[0].total || 0;

    var query = `
      SELECT lb.*,
             COALESCE((SELECT COUNT(*)::int FROM saved_books sb WHERE sb.book_id = lb.id), 0) AS saved_count,
             ${user ? `EXISTS(SELECT 1 FROM saved_books usb WHERE usb.book_id = lb.id AND usb.user_id = ${user.id})` : 'false'} AS is_saved,
             ${user ? `COALESCE((SELECT rp.page_number FROM reading_progress rp WHERE rp.book_id = lb.id AND rp.user_id = ${user.id}), 1)` : '1'} AS last_page
      FROM library_books lb
      ${where}
      ORDER BY lb.is_recommended DESC, lb.id DESC
      LIMIT $${pIdx} OFFSET $${pIdx + 1}
    `;
    params.push(limit, offset);

    var booksRes = await pool.query(query, params);

    return res.json({
      ok: true,
      books: booksRes.rows,
      total: total,
      page: page,
      limit: limit,
      total_pages: Math.ceil(total / limit)
    });
  } catch (err) {
    console.error('BOOKS SEARCH ERROR:', err);
    return res.status(500).json({ error: 'Kitoblarni qidirishda xatolik' });
  }
});

// Admin: Kitob qo'shish (Faqat kitob parametrlari, avtomatik muqova va page count)
app.post('/api/admin/books/add', requireAdmin, async function (req, res) {
  try {
    if (!libraryBooksTableReady) {
      await ensureLibraryBooksTable();
    }
    var b = req.body;
    var title = (b.title || '').trim();
    if (!title) return res.status(400).json({ error: 'Kitob nomi majburiy' });
    var shortDesc = (b.short_description || '').trim();
    if (!shortDesc) return res.status(400).json({ error: 'Qisqa tavsif majburiy' });
    var whatYouLearn = (b.what_you_learn || '').trim();
    if (!whatYouLearn) return res.status(400).json({ error: 'Nima o\'rganiladi maydoni majburiy' });
    var pdfUrl = (b.pdf_url || '').trim();
    if (!pdfUrl) return res.status(400).json({ error: 'PDF fayl yoki havola majburiy' });

    var author = (b.author || '').trim();
    var categories = Array.isArray(b.categories) ? b.categories.filter(Boolean) : [];
    if (!categories.length && b.category) categories = [b.category];

    var pageCount = parseInt(b.page_count) || 0;
    var readingMinutes = parseInt(b.reading_time_minutes) || (pageCount > 0 ? pageCount * 2 : 30);
    var accessType = b.access_type === 'pro' ? 'pro' : 'free';
    var isRecommended = !!b.is_recommended;
    var status = b.status || 'published';
    var coverUrl = (b.cover_url || '').trim();

    // Auto drive thumbnail fallback
    var generatedCover = coverUrl;
    if (!generatedCover) {
      var m = pdfUrl.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || pdfUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);
      if (m && m[1]) {
        generatedCover = 'https://drive.google.com/thumbnail?id=' + m[1] + '&sz=w800';
      }
    }

    var insertResult = await pool.query(`
      INSERT INTO library_books (
        title, author, short_description, what_you_learn, categories,
        pdf_url, cover_url, generated_cover_url, page_count, reading_time_minutes,
        access_type, is_recommended, status, published_at
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10,
        $11, $12, $13, NOW()
      ) RETURNING *
    `, [
      title, author, shortDesc, whatYouLearn, categories,
      pdfUrl, coverUrl || null, generatedCover || null, pageCount, readingMinutes,
      accessType, isRecommended, status
    ]);

    var book = insertResult.rows[0];

    // Mirror to library_resources for Mini App backwards compatibility
    try {
      var primaryCat = categories[0] || 'Arxitektura';
      var contentData = {
        what_you_learn: whatYouLearn,
        reading_time_minutes: readingMinutes,
        access_type: accessType,
        book_id: book.id
      };
      await pool.query(`
        INSERT INTO library_resources (
          type, section_slug, title, subtitle, description, category, tags,
          content_url, content_type, content_data, preview_image_url,
          author, page_count, status, is_featured, order_index
        ) VALUES (
          'book', 'books', $1, $2, $3, $4, $5,
          $6, 'pdf', $7, $8,
          $9, $10, $11, $12, 1
        )
      `, [
        title, author ? ('Muallif: ' + author) : '', shortDesc, primaryCat, categories,
        pdfUrl, JSON.stringify(contentData), coverUrl || generatedCover || null,
        author, pageCount, status, isRecommended
      ]);
    } catch (mirrorErr) {
      console.warn('Mirror book to library_resources warning:', mirrorErr.message);
    }

    return res.json({ ok: true, book: book, message: 'Kitob muvaffaqiyatli saqlandi' });
  } catch (err) {
    console.error('ADMIN BOOKS ADD ERROR:', err);
    return res.status(500).json({ error: 'Kitob qo\'shishda xatolik: ' + err.message });
  }
});

// Admin: Kitob yangilash
app.post('/api/admin/books/:id/update', requireAdmin, async function (req, res) {
  try {
    if (!libraryBooksTableReady) {
      await ensureLibraryBooksTable();
    }
    var id = parseInt(req.params.id);
    var b = req.body;
    var title = (b.title || '').trim();
    if (!title) return res.status(400).json({ error: 'Kitob nomi majburiy' });
    var shortDesc = (b.short_description || '').trim();
    if (!shortDesc) return res.status(400).json({ error: 'Qisqa tavsif majburiy' });
    var whatYouLearn = (b.what_you_learn || '').trim();
    if (!whatYouLearn) return res.status(400).json({ error: 'Nima o\'rganiladi maydoni majburiy' });
    var pdfUrl = (b.pdf_url || '').trim();
    if (!pdfUrl) return res.status(400).json({ error: 'PDF fayl yoki havola majburiy' });

    var author = (b.author || '').trim();
    var categories = Array.isArray(b.categories) ? b.categories.filter(Boolean) : [];
    if (!categories.length && b.category) categories = [b.category];

    var pageCount = parseInt(b.page_count) || 0;
    var readingMinutes = parseInt(b.reading_time_minutes) || (pageCount > 0 ? pageCount * 2 : 30);
    var accessType = b.access_type === 'pro' ? 'pro' : 'free';
    var isRecommended = !!b.is_recommended;
    var status = b.status || 'published';
    var coverUrl = (b.cover_url || '').trim();

    var generatedCover = coverUrl;
    if (!generatedCover) {
      var m = pdfUrl.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || pdfUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/);
      if (m && m[1]) {
        generatedCover = 'https://drive.google.com/thumbnail?id=' + m[1] + '&sz=w800';
      }
    }

    var updateResult = await pool.query(`
      UPDATE library_books SET
        title = $1, author = $2, short_description = $3, what_you_learn = $4, categories = $5,
        pdf_url = $6, cover_url = $7, generated_cover_url = $8, page_count = $9, reading_time_minutes = $10,
        access_type = $11, is_recommended = $12, status = $13, updated_at = NOW()
      WHERE id = $14
      RETURNING *
    `, [
      title, author, shortDesc, whatYouLearn, categories,
      pdfUrl, coverUrl || null, generatedCover || null, pageCount, readingMinutes,
      accessType, isRecommended, status, id
    ]);

    if (!updateResult.rows.length) return res.status(404).json({ error: 'Kitob topilmadi' });
    var book = updateResult.rows[0];

    // Mirror update to library_resources
    try {
      var primaryCat = categories[0] || 'Arxitektura';
      var contentData = {
        what_you_learn: whatYouLearn,
        reading_time_minutes: readingMinutes,
        access_type: accessType,
        book_id: book.id
      };
      await pool.query(`
        UPDATE library_resources SET
          title = $1, subtitle = $2, description = $3, category = $4, tags = $5,
          content_url = $6, content_data = $7, preview_image_url = $8,
          author = $9, page_count = $10, status = $11, is_featured = $12, updated_at = NOW()
        WHERE (content_data->>'book_id' = $13::text) OR (title = $1 AND section_slug = 'books')
      `, [
        title, author ? ('Muallif: ' + author) : '', shortDesc, primaryCat, categories,
        pdfUrl, JSON.stringify(contentData), coverUrl || generatedCover || null,
        author, pageCount, status, isRecommended, id.toString()
      ]);
    } catch (mErr) {
      console.warn('Mirror book update error:', mErr.message);
    }

    return res.json({ ok: true, book: book, message: 'Kitob muvaffaqiyatli yangilandi' });
  } catch (err) {
    console.error('ADMIN BOOKS UPDATE ERROR:', err);
    return res.status(500).json({ error: 'Kitobni yangilashda xatolik' });
  }
});

// Admin: Kitob statusini nashr qilish / o'zgartirish
app.post('/api/admin/books/:id/publish', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id);
    var status = req.body.status || 'published';
    var result = await pool.query(
      'UPDATE library_books SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
      [status, id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Kitob topilmadi' });
    var book = result.rows[0];

    await pool.query(
      "UPDATE library_resources SET status = $1, updated_at = NOW() WHERE (content_data->>'book_id' = $2::text) OR (title = $3 AND section_slug = 'books')",
      [status, id.toString(), book.title]
    );

    return res.json({ ok: true, book: book, message: 'Kitob statusi: ' + status });
  } catch (err) {
    console.error('ADMIN BOOKS PUBLISH ERROR:', err);
    return res.status(500).json({ error: 'Status o\'zgartirishda xatolik' });
  }
});

// Admin: Kitobni o'chirish (Soft-delete / Arxivlash — Google Drive fayliga ziyon yetkazmaydi)
app.post('/api/admin/books/:id/delete', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id);
    var cur = await pool.query('SELECT title FROM library_books WHERE id = $1', [id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Kitob topilmadi' });
    var title = cur.rows[0].title;

    // library_books jadvalida statusini 'archived' qilish (Google Drive fayliga ziyon yetmaydi, talaba kutubxonasidan yo'qoladi)
    await pool.query("UPDATE library_books SET status = 'archived', updated_at = NOW() WHERE id = $1", [id]);

    // library_resources dagi barcha bog'liq nusxalarni to'liq tozalash
    // (avvalgi: faqat book_id mos kelsa yoki title+section_slug='books' bo'lsa o'chirilardi -
    // bu ko'p holatlarda mos kelmay, "arxivlangan" kitobning eski nusxasi
    // library_resources'da published holida qolib ketardi va talaba tomonida
    // qayta ko'rinardi. Endi sarlavha bo'yicha (katta-kichik harf va bo'shliqlarga
    // e'tibor bermay) TURIGA QARAMASDAN barcha mos nusxalar tozalanadi.)
    if (title) {
      await pool.query(
        `DELETE FROM library_resources
         WHERE (content_data->>'book_id' = $1::text)
            OR (TRIM(LOWER(title)) = TRIM(LOWER($2)))`,
        [id.toString(), title]
      );
    }

    return res.json({ ok: true, message: 'Kitob kutubxonadan muvaffaqiyatli olib tashlandi' });
  } catch (err) {
    console.error('ADMIN BOOKS DELETE ERROR:', err);
    return res.status(500).json({ error: 'Kitobni o\'chirishda xatolik: ' + err.message });
  }
});

// Admin: Tavsiya holatini o'zgartirish
app.post('/api/admin/books/:id/toggle-recommend', requireAdmin, async function (req, res) {
  try {
    if (!libraryBooksTableReady) {
      await ensureLibraryBooksTable();
    }
    var id = parseInt(req.params.id);
    var cur = await pool.query('SELECT is_recommended, title FROM library_books WHERE id = $1', [id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Kitob topilmadi' });

    var nextRec = !cur.rows[0].is_recommended;
    var result = await pool.query(
      'UPDATE library_books SET is_recommended = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
      [nextRec, id]
    );

    await pool.query(
      "UPDATE library_resources SET is_featured = $1, updated_at = NOW() WHERE (content_data->>'book_id' = $2::text) OR (title = $3 AND section_slug = 'books')",
      [nextRec, id.toString(), cur.rows[0].title]
    );

    return res.json({ ok: true, is_recommended: nextRec, message: nextRec ? 'Tavsiya etildi' : 'Tavsiyalardan olindi' });
  } catch (err) {
    console.error('ADMIN BOOKS TOGGLE RECOMMEND ERROR:', err);
    return res.status(500).json({ error: 'Tavsiya holatini o\'zgartirishda xatolik' });
  }
});


// ======================================================

// ======================================================
// NORMATIVLAR VA AMALIY YECHIMLAR API (PUBLIC & ADMIN)
// ======================================================

async function normOptionalUserId(req) {
  try {
    var init = (req.body && req.body.initData) || (req.query && req.query.initData);
    if (!init) return 0;
    var u = await getOrCreateUser(init);
    return u ? u.id : 0;
  } catch (e) { return 0; }
}

function decorateNormDoc(d) {
  var links = urlValidator.buildDocLinks(d, { pdf: d.pdf_check, official: d.official_check });
  d.links = { pdf: links.pdf, official: links.official, search: links.search };
  d.link_issues = links.issues;
  return d;
}

app.all('/api/normatives/list', async function (req, res) {
  try {
    var p = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    var uid = await normOptionalUserId(req);
    var data = await getNormativesList(pool, {
      category: p.category,
      document_type: p.document_type || p.type,
      status: p.status,
      content_type: p.content_type,
      source_type: p.source_type,
      search: p.search || p.q,
      limit: parseInt(p.limit, 10) || 100,
      offset: parseInt(p.offset, 10) || 0,
      sort: p.sort || 'newest',
      userId: uid
    });
    var items = (data.items || []).map(decorateNormDoc);
    return res.json({
      ok: true,
      items: items,
      documents: items,
      total: data.total !== undefined ? data.total : items.length,
      limit: data.limit || 100,
      offset: data.offset || 0
    });
  } catch (err) {
    console.error('NORMATIVES LIST ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Normativlarni yuklashda xatolik', items: [], documents: [] });
  }
});

app.all('/api/normatives/detail/:id', async function (req, res) {
  try {
    var id = parseInt(req.params.id, 10);
    var uid = await normOptionalUserId(req);
    var doc = await getNormativeDetail(pool, id, uid);
    if (!doc) return res.status(404).json({ ok: false, error: 'Hujjat topilmadi' });
    return res.json({ ok: true, document: decorateNormDoc(doc.document), cases: doc.cases || [] });
  } catch (err) {
    console.error('NORMATIVE DETAIL ERROR:', err);
    return res.status(500).json({ ok: false, error: "Hujjat ma'lumotini yuklashda xatolik" });
  }
});

// ======================================================
// NORMATIV HUJJAT MATNI — ilova ichida o'qish (lex.uz dan olinadi, bazada keshlanadi)
// ======================================================
var lexText = require('./services/lexText');
var NORM_TEXT_TTL_MS = 14 * 24 * 3600 * 1000; // 14 kun: o'zgartirishlar kiritilgan bo'lsa yangilanadi
var normTextInflight = new Map();
var normTextTableReady = null;

function ensureNormTextTable() {
  if (!normTextTableReady) {
    normTextTableReady = pool.query(
      'CREATE TABLE IF NOT EXISTS normative_texts (' +
      '  url TEXT PRIMARY KEY,' +
      '  title TEXT,' +
      '  blocks JSONB NOT NULL,' +
      '  block_count INT DEFAULT 0,' +
      '  fetched_at TIMESTAMPTZ DEFAULT NOW(),' +
      '  last_error TEXT,' +
      '  last_error_at TIMESTAMPTZ' +
      ')'
    ).catch(function (e) { normTextTableReady = null; throw e; });
  }
  return normTextTableReady;
}

function normTextSourceUrl(doc) {
  var cands = [doc && doc.official_source_url, doc && doc.pdf_url];
  for (var i = 0; i < cands.length; i++) {
    var u = String(cands[i] || '').trim();
    if (lexText.isLexUrl(u) && lexText.lexDocId(u)) return u.split('#')[0];
  }
  return null;
}

// Keshdan yoki lex.uz dan; bir xil hujjat uchun parallel so'rovlar bitta yuklashni kutadi
async function getNormativeText(url, opts) {
  opts = opts || {};
  await ensureNormTextTable();
  var cached = (await pool.query('SELECT title, blocks, fetched_at FROM normative_texts WHERE url = $1', [url])).rows[0] || null;
  var fresh = cached && (Date.now() - new Date(cached.fetched_at).getTime() < NORM_TEXT_TTL_MS);
  if (cached && (fresh || opts.preferCache)) return { title: cached.title, blocks: cached.blocks, fetched_at: cached.fetched_at, cached: true };
  if (!normTextInflight.has(url)) {
    normTextInflight.set(url, (async function () {
      try {
        var r = await lexText.fetchLexDocument(url);
        var row = (await pool.query(
          'INSERT INTO normative_texts (url, title, blocks, block_count, fetched_at, last_error, last_error_at) ' +
          'VALUES ($1, $2, $3::jsonb, $4, NOW(), NULL, NULL) ' +
          'ON CONFLICT (url) DO UPDATE SET title = EXCLUDED.title, blocks = EXCLUDED.blocks, block_count = EXCLUDED.block_count, ' +
          '  fetched_at = NOW(), last_error = NULL, last_error_at = NULL RETURNING fetched_at',
          [url, r.title, JSON.stringify(r.blocks), r.blocks.length]
        )).rows[0];
        return { title: r.title, blocks: r.blocks, fetched_at: row.fetched_at, cached: false };
      } catch (e) {
        pool.query(
          'UPDATE normative_texts SET last_error = $2, last_error_at = NOW() WHERE url = $1',
          [url, String(e && e.message || e).slice(0, 300)]
        ).catch(function () {});
        throw e;
      } finally {
        normTextInflight.delete(url);
      }
    })());
  }
  try {
    return await normTextInflight.get(url);
  } catch (e) {
    // lex.uz vaqtincha ishlamasa — eskirgan bo'lsa ham keshdagi matn ko'rsatiladi
    if (cached) return { title: cached.title, blocks: cached.blocks, fetched_at: cached.fetched_at, cached: true, stale: true };
    throw e;
  }
}

app.all('/api/normatives/text/:id', async function (req, res) {
  try {
    var id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ ok: false, error: 'Noto‘g‘ri hujjat' });
    var docRes = await pool.query(
      'SELECT id, title, document_number, official_source_url, pdf_url FROM normative_documents WHERE id = $1',
      [id]
    );
    var doc = docRes.rows[0];
    if (!doc) return res.status(404).json({ ok: false, error: 'Hujjat topilmadi' });
    var url = normTextSourceUrl(doc);
    if (!url) return res.status(404).json({ ok: false, error: 'Bu hujjat uchun lex.uz matni ulanmagan', code: 'no_source' });
    var t = await getNormativeText(url);
    res.set('Cache-Control', 'private, max-age=600');
    return res.json({
      ok: true,
      document_id: doc.id,
      document_number: doc.document_number,
      title: doc.title,
      source_title: t.title,
      source_url: url,
      fetched_at: t.fetched_at,
      stale: !!t.stale,
      blocks: t.blocks
    });
  } catch (err) {
    console.error('NORMATIVE TEXT ERROR:', err && err.message);
    return res.status(502).json({
      ok: false,
      code: (err && err.code) || 'error',
      error: 'Rasmiy matnni hozir yuklab bo‘lmadi. Pastdagi tugma orqali lex.uz saytida o‘qing.'
    });
  }
});

// Ishga tushganda barcha lex.uz hujjatlarini fonda keshga olish (ketma-ket, sekin — saytga yuk bermaslik uchun)
async function warmNormativeTexts() {
  try {
    await ensureNormTextTable();
    var rows = (await pool.query(
      "SELECT d.official_source_url, d.pdf_url FROM normative_documents d WHERE d.official_source_url ILIKE '%lex.uz%' OR d.pdf_url ILIKE '%lex.uz%'"
    )).rows;
    var urls = Array.from(new Set(rows.map(normTextSourceUrl).filter(Boolean)));
    var have = (await pool.query(
      'SELECT url FROM normative_texts WHERE fetched_at > NOW() - ($1 || \' milliseconds\')::interval',
      [String(NORM_TEXT_TTL_MS)]
    )).rows.map(function (r) { return r.url; });
    var todo = urls.filter(function (u) { return have.indexOf(u) === -1; });
    var ok = 0, fail = 0;
    for (var i = 0; i < todo.length; i++) {
      try { await getNormativeText(todo[i]); ok++; } catch (e) { fail++; }
      await new Promise(function (r) { setTimeout(r, 2500); });
    }
    if (todo.length) console.log('[normative-texts] keshlandi: ' + ok + ', xato: ' + fail + ' (jami lex.uz hujjat: ' + urls.length + ')');
  } catch (e) {
    console.warn('[normative-texts] warm xatosi:', e.message);
  }
}

app.all('/api/normatives/cases', async function (req, res) {
  try {
    var p = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    var uid = await normOptionalUserId(req);
    var cases = await getPracticalCasesList(pool, {
      category: p.category,
      search: p.search || p.q,
      userId: uid
    });
    return res.json({ ok: true, cases: cases, items: cases });
  } catch (err) {
    console.error('NORMATIVE CASES LIST ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Amaliy vaziyatlarni yuklashda xatolik', cases: [], items: [] });
  }
});

// Like / saqlash (normativ yoki amaliy yechim)
app.post('/api/normatives/toggle', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ ok: false, error: 'Avtorizatsiya kerak' });
    var kind = req.body.kind === 'case' ? 'case' : 'doc';
    var reaction = req.body.reaction === 'save' ? 'save' : 'like';
    var itemId = parseInt(req.body.id, 10);
    if (!itemId) return res.status(400).json({ ok: false, error: 'ID kerak' });
    var ex = await pool.query('SELECT 1 FROM norm_reactions WHERE user_id = $1 AND item_kind = $2 AND item_id = $3 AND reaction = $4', [user.id, kind, itemId, reaction]);
    var on;
    if (ex.rows.length) { await pool.query('DELETE FROM norm_reactions WHERE user_id = $1 AND item_kind = $2 AND item_id = $3 AND reaction = $4', [user.id, kind, itemId, reaction]); on = false; }
    else { await pool.query('INSERT INTO norm_reactions (user_id, item_kind, item_id, reaction) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [user.id, kind, itemId, reaction]); on = true; }
    var c = await pool.query('SELECT COUNT(*)::int AS c FROM norm_reactions WHERE item_kind = $1 AND item_id = $2 AND reaction = $3', [kind, itemId, reaction]);
    return res.json({ ok: true, active: on, count: c.rows[0].c });
  } catch (err) {
    console.error('NORMATIVES TOGGLE ERROR:', err.message);
    return res.status(500).json({ ok: false, error: 'Saqlashda xatolik' });
  }
});

app.all('/api/normatives/cases/:id', async function (req, res) {
  try {
    var idOrSlug = req.params.id;
    var cs = await getPracticalCaseDetail(pool, idOrSlug);
    if (!cs) return res.status(404).json({ ok: false, error: 'Vaziyat topilmadi' });
    var checklist = cs.checklist;
    if (typeof checklist === 'string') {
      try { checklist = JSON.parse(checklist); } catch (e) { checklist = []; }
    }
    var steps = (Array.isArray(checklist) ? checklist : []).map(function(st, idx) {
      var step = Object.assign({}, st);
      step.step_order = step.step_order || (idx + 1);
      if (step.document_numbers && Array.isArray(step.document_numbers) && step.document_numbers.length && Array.isArray(cs.documents)) {
        var foundDoc = cs.documents.find(function(d) {
          return step.document_numbers.some(function(num) {
            return (d.document_number || '').trim().toLowerCase() === num.trim().toLowerCase();
          });
        });
        if (foundDoc) step.document = foundDoc;
      }
      return step;
    });
    return res.json({ ok: true, case: cs, steps: steps });
  } catch (err) {
    console.error('NORMATIVE CASE DETAIL ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Amaliy vaziyatni yuklashda xatolik' });
  }
});

app.all('/api/normatives/stats', async function (req, res) {
  try {
    var stats = await getNormativesStats(pool);
    return res.json({ ok: true, stats: stats });
  } catch (err) {
    console.error('NORMATIVES STATS ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Statistikani yuklashda xatolik' });
  }
});

app.all('/api/normatives/diagnostic', async function (req, res) {
  try {
    // If table count is 0, trigger initNormativesTables to self-heal immediately
    var cntDocs = await pool.query('SELECT COUNT(*)::int AS cnt FROM normative_documents');
    if ((cntDocs.rows[0]?.cnt || 0) === 0) {
      await initNormativesTables(pool);
    }

    var [docsRes, casesRes, linksRes, statsRes] = await Promise.all([
      pool.query('SELECT id, document_number, title, status, category, adopted_date, official_source_url FROM normative_documents ORDER BY id ASC'),
      pool.query('SELECT id, title, slug, icon, category, jsonb_array_length(COALESCE(checklist, \'[]\'::jsonb)) AS step_count FROM practical_cases ORDER BY id ASC'),
      pool.query(`
        SELECT cd.id, pc.title AS case_title, nd.document_number, nd.title AS doc_title, cd.stage_name
        FROM case_documents cd
        JOIN practical_cases pc ON pc.id = cd.case_id
        JOIN normative_documents nd ON nd.id = cd.document_id
        ORDER BY cd.id ASC
      `),
      getNormativesStats(pool)
    ]);

    return res.json({
      ok: true,
      database: {
        normative_documents_count: docsRes.rows.length,
        practical_cases_count: casesRes.rows.length,
        case_documents_count: linksRes.rows.length
      },
      stats: statsRes,
      seed_errors: (normativesModule.getNormativeSeedErrors ? normativesModule.getNormativeSeedErrors() : []),
      documents: docsRes.rows,
      cases: casesRes.rows,
      links: linksRes.rows
    });
  } catch (err) {
    console.error('NORMATIVES DIAGNOSTIC ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/normatives/save', requireAdmin, async function (req, res) {
  try {
    var b = req.body || {};
    var id = parseInt(b.id, 10) || null;
    var title = (b.title || '').trim();
    var docNumber = (b.document_number || '').trim();
    var docType = (b.document_type || 'SHNQ').trim();
    var category = (b.category || 'design').trim();
    var description = (b.description || '').trim();
    var requirements = (b.requirements || '').trim();
    var targetAudience = (b.target_audience || '').trim();
    var applicationScope = (b.application_scope || '').trim();
    var status = (b.status || 'AMALDA').trim();
    var adoptedDate = b.adopted_date || null;
    var effectiveDate = b.effective_date || null;
    var repealedDate = b.repealed_date || null;
    var issuingAuthority = (b.issuing_authority || '').trim();
    var officialUrl = (b.official_source_url || '').trim();
    var pdfUrl = (b.pdf_url || '').trim();
    var oldEdition = (b.old_edition_note || '').trim();
    var newEdition = (b.new_edition_note || '').trim();
    var changeDate = b.change_date || null;
    var contentType = (b.content_type || 'normative').trim();
    var sourceType = (b.source_type || 'lex').trim();
    var sourceTitle = (b.source_title || 'Lex.uz').trim();
    var sources = b.sources ? (typeof b.sources === 'string' ? b.sources : JSON.stringify(b.sources)) : '[]';
    var practicalExample = (b.practical_example || '').trim() || null;
    var bookReference = (b.book_reference || '').trim() || null;

    if (!title || !docNumber) {
      return res.status(400).json({ ok: false, error: 'Hujjat raqami va nomi kiritilishi shart' });
    }

    // URL tekshiruvi: PDF va rasmiy sayt alohida maydonlar; noto'g'ri havola bazaga tushmaydi
    var pdfCheck = null, officialCheck = null;
    if (pdfUrl) {
      if (!urlValidator.classifyUrl(pdfUrl).valid) return res.status(400).json({ ok: false, field: 'pdf_url', error: "PDF havolasi noto'g'ri (https://... ko'rinishida bo'lishi kerak)." });
      pdfCheck = await urlValidator.validatePdfUrl(pdfUrl);
    }
    if (officialUrl) {
      if (!urlValidator.classifyUrl(officialUrl).valid) return res.status(400).json({ ok: false, field: 'official_source_url', error: "Rasmiy sayt havolasi noto'g'ri (https://... ko'rinishida bo'lishi kerak)." });
      officialCheck = await urlValidator.validateSourceUrl(officialUrl);
    }
    if (!b.skip_url_check) {
      if (pdfCheck && (pdfCheck.status === 'not_found' || pdfCheck.status === 'not_pdf')) {
        return res.status(400).json({ ok: false, field: 'pdf_url', url_check: pdfCheck, can_override: true, error: pdfCheck.status === 'not_pdf' ? "Bu PDF emas: havola " + (pdfCheck.content_type || 'veb-sahifa') + " ga olib boradi. Veb-sahifa bo'lsa, 'Rasmiy sayt' maydoniga kiriting." : "PDF manbasi mavjud emas (404)." });
      }
      if (officialCheck && (officialCheck.status === 'not_found' || officialCheck.status === 'dns_error')) {
        return res.status(400).json({ ok: false, field: 'official_source_url', url_check: officialCheck, can_override: true, error: "URL noto'g'ri yoki manba mavjud emas." });
      }
    }

    var result;
    if (id) {
      result = await pool.query(`
        UPDATE normative_documents SET
          title = $1, document_number = $2, document_type = $3, category = $4,
          description = $5, requirements = $6, target_audience = $7, application_scope = $8,
          status = $9, adopted_date = $10, effective_date = $11, repealed_date = $12,
          issuing_authority = $13, official_source_url = $14, pdf_url = $15,
          old_edition_note = $16, new_edition_note = $17, change_date = $18,
          last_verified_at = NOW(), updated_at = NOW(),
          is_admin_edited = true, pdf_check = $20::jsonb, official_check = $21::jsonb
        WHERE id = $19
        RETURNING *
      `, [
        title, docNumber, docType, category, description, requirements,
        targetAudience, applicationScope, status, adoptedDate, effectiveDate, repealedDate,
        issuingAuthority, officialUrl, pdfUrl, oldEdition, newEdition, changeDate, id,
        pdfCheck ? JSON.stringify(pdfCheck) : null, officialCheck ? JSON.stringify(officialCheck) : null,
        contentType, sourceType, sourceTitle, sources, practicalExample, bookReference
      ]);
    } else {
      result = await pool.query(`
        INSERT INTO normative_documents (
          title, document_number, document_type, category, description,
          requirements, target_audience, application_scope, status,
          adopted_date, effective_date, repealed_date, issuing_authority,
          official_source_url, pdf_url, old_edition_note, new_edition_note,
          change_date, last_verified_at, is_admin_edited, pdf_check, official_check,
          content_type, source_type, source_title, sources, practical_example, book_reference
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9,
          $10, $11, $12, $13, $14, $15, $16, $17,
          $18, NOW(), true, $19::jsonb, $20::jsonb
        )
        RETURNING *
      `, [
        title, docNumber, docType, category, description, requirements,
        targetAudience, applicationScope, status, adoptedDate, effectiveDate, repealedDate,
        issuingAuthority, officialUrl, pdfUrl, oldEdition, newEdition, changeDate,
        pdfCheck ? JSON.stringify(pdfCheck) : null, officialCheck ? JSON.stringify(officialCheck) : null,
        contentType, sourceType, sourceTitle, sources, practicalExample, bookReference
      ]);
    }

    return res.json({ ok: true, document: result.rows[0], url_warnings: [pdfCheck && pdfCheck.note, officialCheck && officialCheck.note].filter(Boolean), message: id ? 'Hujjat yangilandi' : 'Yangi normativ qo\'shildi' });
  } catch (err) {
    console.error('ADMIN NORMATIVE SAVE ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message || 'Normativni saqlashda xatolik' });
  }
});

// Admin: bitta URL ni tekshirish (forma ichida)
app.post('/api/admin/normatives/validate-url', requireAdmin, async function (req, res) {
  try {
    var url = String(req.body.url || '').trim();
    var kind = req.body.kind === 'pdf' ? 'pdf' : 'official';
    if (!url) return res.json({ ok: true, result: { status: 'missing', ok: false, url: '' } });
    var r = kind === 'pdf' ? await urlValidator.validatePdfUrl(url) : await urlValidator.validateSourceUrl(url);
    var msg = '';
    if (r.status === 'invalid') msg = "URL noto'g'ri formatda.";
    else if (r.status === 'not_found') msg = "URL noto'g'ri yoki manba mavjud emas (404).";
    else if (r.status === 'not_pdf') msg = "Bu PDF emas: " + (r.content_type || 'veb-sahifa') + ". Veb-sahifa bo'lsa 'Rasmiy sayt' maydoniga kiriting.";
    else if (r.status === 'dns_error' || r.status === 'network_error') msg = "Sayt ochilmadi (domen yoki tarmoq xatosi).";
    else if (r.status === 'timeout') msg = "Sayt javob bermadi (timeout).";
    else if (r.status === 'blocked') msg = "Sayt so'rovni rad etdi (bot himoyasi). Brauzerda qo'lda tekshiring.";
    else if (r.status === 'unverifiable') msg = r.note;
    else if (r.ok) msg = kind === 'pdf' ? 'Haqiqiy PDF ✓' : 'Sahifa ochiladi ✓';
    else msg = 'Holat: ' + r.status;
    return res.json({ ok: true, result: r, message: msg });
  } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
});

// Admin: barcha normativlarning PDF / rasmiy sayt havolalarini audit qilish (ma'lumot o'chirilmaydi; faqat natija saqlanadi)
var normAuditRunning = false;
app.post('/api/admin/normatives/audit', requireAdmin, async function (req, res) {
  if (normAuditRunning) return res.status(409).json({ ok: false, error: 'Audit allaqachon bajarilmoqda' });
  normAuditRunning = true;
  try {
    var rows = (await pool.query('SELECT id, document_number, title, pdf_url, official_source_url FROM normative_documents ORDER BY id ASC')).rows;
    var report = [];
    var idx = 0;
    var started = Date.now();
    async function worker() {
      while (idx < rows.length && Date.now() - started < 110000) {
        var d = rows[idx++];
        var pdfRes = d.pdf_url ? await urlValidator.validatePdfUrl(d.pdf_url) : null;
        var offRes = d.official_source_url ? await urlValidator.validateSourceUrl(d.official_source_url) : null;
        try { await pool.query('UPDATE normative_documents SET pdf_check = $1::jsonb, official_check = $2::jsonb WHERE id = $3', [pdfRes ? JSON.stringify(pdfRes) : null, offRes ? JSON.stringify(offRes) : null, d.id]); } catch (e) {}
        var links = urlValidator.buildDocLinks(d, { pdf: pdfRes, official: offRes });
        report.push({ id: d.id, document_number: d.document_number, title: d.title, pdf_url: d.pdf_url || null, pdf_status: pdfRes ? pdfRes.status : 'missing', pdf_kind: urlValidator.classifyUrl(d.pdf_url).kind, official_url: d.official_source_url || null, official_status: offRes ? offRes.status : 'missing', official_kind: urlValidator.classifyUrl(d.official_source_url).kind, official_final_url: offRes ? offRes.final_url : '', issues: links.issues, working_pdf: !!links.pdf, working_official: !!links.official });
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    report.sort(function (a, b) { return a.id - b.id; });
    var cnt = function (f) { return report.filter(f).length; };
    var summary = {
      total: rows.length,
      checked: report.length,
      pdf: {
        valid: cnt(function (r) { return r.pdf_status === 'ok'; }),
        unverifiable_drive_telegram: cnt(function (r) { return r.pdf_status === 'unverifiable'; }),
        not_a_pdf: cnt(function (r) { return r.pdf_status === 'not_pdf'; }),
        broken: cnt(function (r) { return ['not_found', 'invalid', 'dns_error', 'network_error', 'timeout', 'too_many_redirects', 'blocked'].indexOf(r.pdf_status) !== -1 || /^http_/.test(r.pdf_status); }),
        missing: cnt(function (r) { return r.pdf_status === 'missing'; }),
        search_page_in_pdf_field: cnt(function (r) { return r.pdf_kind === 'search'; })
      },
      official: {
        valid: cnt(function (r) { return r.official_status === 'ok'; }),
        generic_home_page: cnt(function (r) { return r.official_kind === 'home'; }),
        search_page: cnt(function (r) { return r.official_kind === 'search'; }),
        broken: cnt(function (r) { return ['not_found', 'invalid', 'dns_error', 'network_error', 'timeout', 'too_many_redirects'].indexOf(r.official_status) !== -1 || /^http_/.test(r.official_status); }),
        blocked_by_site: cnt(function (r) { return r.official_status === 'blocked'; }),
        missing: cnt(function (r) { return r.official_status === 'missing'; })
      }
    };
    return res.json({ ok: true, summary: summary, report: report });
  } catch (e) {
    console.error('NORMATIVES AUDIT ERROR:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally { normAuditRunning = false; }
});

app.post('/api/admin/normatives/delete/:id', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ ok: false, error: 'Noto\'g\'ri ID' });
    await pool.query('DELETE FROM normative_documents WHERE id = $1', [id]);
    return res.json({ ok: true, message: 'Normativ hujjat o\'chirildi' });
  } catch (err) {
    console.error('ADMIN NORMATIVE DELETE ERROR:', err);
    return res.status(500).json({ ok: false, error: 'O\'chirishda xatolik yuz berdi' });
  }
});

app.post('/api/admin/normatives/case/save', requireAdmin, async function (req, res) {
  try {
    var b = req.body || {};
    var id = parseInt(b.id, 10) || null;
    var title = (b.title || '').trim();
    var slug = String(b.slug || title).normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || ('yechim-' + Date.now().toString(36));
    var icon = (b.icon || '🏠').trim();
    var category = (b.category || 'construction_docs').trim();
    var subtitle = (b.subtitle || '').trim();
    var description = (b.description || '').trim();
    var targetUser = (b.target_user || '').trim();
    var checklist = Array.isArray(b.checklist) ? JSON.stringify(b.checklist) : (typeof b.checklist === 'string' ? b.checklist : '[]');

    if (!title) return res.status(400).json({ ok: false, error: 'Vaziyat sarlavhasi kiritilishi shart' });

    var result;
    if (id) {
      result = await pool.query(`
        UPDATE practical_cases SET
          title = $1, slug = $2, icon = $3, category = $4,
          subtitle = $5, description = $6, target_user = $7,
          checklist = $8::jsonb, updated_at = NOW(), is_admin_edited = true
        WHERE id = $9
        RETURNING *
      `, [title, slug, icon, category, subtitle, description, targetUser, checklist, id]);
    } else {
      result = await pool.query(`
        INSERT INTO practical_cases (
          title, slug, icon, category, subtitle, description, target_user, checklist
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
        RETURNING *
      `, [title, slug, icon, category, subtitle, description, targetUser, checklist]);
    }

    return res.json({ ok: true, case: result.rows[0], message: 'Amaliy vaziyat saqlandi' });
  } catch (err) {
    console.error('ADMIN CASE SAVE ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message || 'Saqlashda xatolik' });
  }
});

app.post('/api/admin/normatives/case/delete/:id', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ ok: false, error: 'Noto\'g\'ri ID' });
    await pool.query('DELETE FROM practical_cases WHERE id = $1', [id]);
    return res.json({ ok: true, message: 'Amaliy vaziyat o\'chirildi' });
  } catch (err) {
    console.error('ADMIN CASE DELETE ERROR:', err);
    return res.status(500).json({ ok: false, error: 'O\'chirishda xatolik' });
  }
});

// ======================================================
// NORMATIVE TOPICS (ME'YORIY MA'LUMOTNOMA) API
// ======================================================

app.all('/api/normatives/topics', async function (req, res) {
  try {
    var p = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    var data = await getNormativeTopicsList(pool, {
      category: p.category,
      data_type: p.data_type || p.type,
      content_type: p.content_type,
      source_type: p.source_type,
      search: p.search || p.q,
      limit: parseInt(p.limit, 10) || 200,
      offset: parseInt(p.offset, 10) || 0,
      sort: p.sort || 'order'
    });
    return res.json({
      ok: true,
      items: data.items,
      total: data.total,
      categories: data.categories,
      limit: data.limit,
      offset: data.offset
    });
  } catch (err) {
    console.error('NORMATIVE TOPICS LIST ERROR:', err);
    return res.status(500).json({ ok: false, error: "Me'yoriy mavzularni yuklashda xatolik", items: [], categories: [] });
  }
});

app.all('/api/normatives/topics/:id', async function (req, res) {
  try {
    var idOrSlug = req.params.id;
    var result = await getNormativeTopicDetail(pool, idOrSlug);
    if (!result) return res.status(404).json({ ok: false, error: 'Mavzu topilmadi' });
    return res.json({
      ok: true,
      topic: result.topic,
      relatedDocument: result.relatedDocument,
      relatedTopics: result.relatedTopics
    });
  } catch (err) {
    console.error('NORMATIVE TOPIC DETAIL ERROR:', err);
    return res.status(500).json({ ok: false, error: "Mavzu ma'lumotini yuklashda xatolik" });
  }
});

app.all('/api/normatives/topic-categories', async function (req, res) {
  try {
    var categories = await getNormativeTopicCategories(pool);
    return res.json({ ok: true, categories: categories });
  } catch (err) {
    console.error('NORMATIVE TOPIC CATEGORIES ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Kategoriyalarni yuklashda xatolik', categories: [] });
  }
});

// ======================================================
// JARAYON (INTERYER VA REMONT BOSQICHLARI) API
// ======================================================

app.all(['/api/process/hubs'], async function (req, res) {
  try {
    return res.json({
      ok: true,
      hubs: [
        {
          id: 'remont',
          title: 'REMONT JARAYONI',
          subtitle: 'Boshlang‘ich tayyorgarlikdan yakuniy topshirishgacha',
          description: 'Remont ishlarining boshlang‘ich tayyorgarlikdan yakuniy topshirishgacha bo‘lgan ketma-ketligi.',
          badge: '23 ta bosqich • 220 ta texnik jarayon',
          icon: 'hammer-outline'
        },
        {
          id: 'design',
          title: 'INTERYER DIZAYN QILISH JARAYONI',
          subtitle: 'G‘oyadan 3D vizualizatsiyagacha',
          description: 'Interyer g‘oyasidan tayyor dizayn konsepsiyasi va 3D vizualizatsiyagacha bo‘lgan jarayon.',
          badge: '9 ta asosiy bosqich',
          icon: 'color-palette-outline'
        },
        {
          id: 'rabochka',
          title: 'INTERYER RABOCHKA QILISH JARAYONI',
          subtitle: 'Tasdiqlangan dizayndan ishchi chizmalargacha',
          description: 'Tasdiqlangan interyer dizaynidan qurilish uchun tayyor ishchi hujjatlar va spetsifikatsiyalargacha bo‘lgan jarayon.',
          badge: '21 ta varaq / chizma',
          icon: 'document-text-outline'
        }
      ]
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Xatolik yuz berdi' });
  }
});

app.all(['/api/process/design/steps'], async function (req, res) {
  try {
    return res.json({
      ok: true,
      steps: designProcessModule.getDesignSteps()
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Xatolik yuz berdi' });
  }
});

app.all(['/api/process/design/steps/:id'], async function (req, res) {
  try {
    var step = designProcessModule.getDesignStep(req.params.id);
    if (!step) return res.status(404).json({ ok: false, error: 'Dizayn bosqichi topilmadi' });
    return res.json({ ok: true, step: step });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Xatolik yuz berdi' });
  }
});

app.all(['/api/process/rabochka/steps'], async function (req, res) {
  try {
    return res.json({
      ok: true,
      steps: rabochkaProcessModule.getRabochkaSteps()
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Xatolik yuz berdi' });
  }
});

app.all(['/api/process/rabochka/steps/:id'], async function (req, res) {
  try {
    var step = rabochkaProcessModule.getRabochkaStep(req.params.id);
    if (!step) return res.status(404).json({ ok: false, error: 'Rabochka bosqichi topilmadi' });
    return res.json({ ok: true, step: step });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Xatolik yuz berdi' });
  }
});

app.all(['/api/process/categories'], async function (req, res) {
  try {
    var cats = await getProcessCategories(pool);
    return res.json({ ok: true, categories: cats });
  } catch (err) {
    console.error('PROCESS CATEGORIES ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Kategoriyalarni yuklashda xatolik', categories: [] });
  }
});

app.all(['/api/process/categories/:id'], async function (req, res) {
  try {
    var cat = await getProcessCategory(pool, req.params.id);
    if (!cat) return res.status(404).json({ ok: false, error: 'Kategoriya topilmadi' });
    return res.json({ ok: true, category: cat });
  } catch (err) {
    console.error('PROCESS CATEGORY DETAIL ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Xatolik yuz berdi' });
  }
});

app.all(['/api/process/items'], async function (req, res) {
  try {
    var p = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    var items = await getProcessItems(pool, {
      category_id: p.category_id,
      category_slug: p.category_slug,
      search: p.search || p.q,
      limit: parseInt(p.limit, 10) || 300,
      offset: parseInt(p.offset, 10) || 0
    });
    return res.json({ ok: true, items: items, total: items.length });
  } catch (err) {
    console.error('PROCESS ITEMS ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Jarayonlarni yuklashda xatolik', items: [] });
  }
});

app.all(['/api/process/items/:id'], async function (req, res) {
  try {
    var item = await getProcessItemDetail(pool, req.params.id);
    if (!item) return res.status(404).json({ ok: false, error: 'Jarayon topilmadi' });
    return res.json({ ok: true, item: item });
  } catch (err) {
    console.error('PROCESS ITEM DETAIL ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Xatolik yuz berdi' });
  }
});

app.all(['/api/process/user-progress'], async function (req, res) {
  try {
    var p = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    var user = null;
    if (p.initData) user = await getOrCreateUser(p.initData);
    if (!user) {
      return res.json({ ok: true, viewed_ids: [], saved_ids: [], checklists: {} });
    }
    var rows = [];
    if (pool && typeof pool.query === 'function') {
      try {
        var r = await pool.query('SELECT item_id, is_viewed, is_saved, completed_checklist FROM user_process_activity WHERE user_id = $1', [user.id]);
        rows = r.rows || [];
      } catch (e) {}
    }
    var viewed = [];
    var saved = [];
    var checklists = {};
    rows.forEach(function (rw) {
      if (rw.is_viewed) viewed.push(rw.item_id);
      if (rw.is_saved) saved.push(rw.item_id);
      if (rw.completed_checklist) checklists[rw.item_id] = rw.completed_checklist;
    });
    return res.json({ ok: true, viewed_ids: viewed, saved_ids: saved, checklists: checklists });
  } catch (err) {
    console.error('PROCESS PROGRESS ERROR:', err);
    return res.json({ ok: true, viewed_ids: [], saved_ids: [], checklists: {} });
  }
});

app.post('/api/process/mark-viewed', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    var itemId = parseInt(req.body.item_id, 10);
    if (!itemId) return res.status(400).json({ ok: false, error: 'item_id kerak' });
    if (user && pool && typeof pool.query === 'function') {
      await pool.query(`
        INSERT INTO user_process_activity (user_id, item_id, is_viewed, updated_at)
        VALUES ($1, $2, true, NOW())
        ON CONFLICT (user_id, item_id) DO UPDATE SET is_viewed = true, updated_at = NOW()
      `, [user.id, itemId]);
    }
    return res.json({ ok: true });
  } catch (err) {
    return res.json({ ok: true });
  }
});

app.post('/api/process/toggle-save', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    if (!user) return res.status(401).json({ ok: false, error: 'Avtorizatsiya talab qilinadi' });
    var itemId = parseInt(req.body.item_id, 10);
    if (!itemId) return res.status(400).json({ ok: false, error: 'item_id kerak' });
    var isSaved = false;
    if (pool && typeof pool.query === 'function') {
      var cur = await pool.query('SELECT is_saved FROM user_process_activity WHERE user_id = $1 AND item_id = $2', [user.id, itemId]);
      if (cur.rows && cur.rows.length) {
        isSaved = !cur.rows[0].is_saved;
        await pool.query('UPDATE user_process_activity SET is_saved = $1, updated_at = NOW() WHERE user_id = $2 AND item_id = $3', [isSaved, user.id, itemId]);
      } else {
        isSaved = true;
        await pool.query('INSERT INTO user_process_activity (user_id, item_id, is_saved, updated_at) VALUES ($1, $2, true, NOW())', [user.id, itemId]);
      }
    }
    return res.json({ ok: true, is_saved: isSaved });
  } catch (err) {
    console.error('PROCESS TOGGLE SAVE ERROR:', err);
    return res.status(500).json({ ok: false, error: 'Saqlashda xatolik' });
  }
});

app.post('/api/process/toggle-checklist', async function (req, res) {
  try {
    var user = await getOrCreateUser(req.body.initData);
    var itemId = parseInt(req.body.item_id, 10);
    var checklistIdx = parseInt(req.body.index, 10);
    if (!itemId || isNaN(checklistIdx)) return res.status(400).json({ ok: false, error: 'item_id va index kerak' });
    var completed = [];
    if (user && pool && typeof pool.query === 'function') {
      var cur = await pool.query('SELECT completed_checklist FROM user_process_activity WHERE user_id = $1 AND item_id = $2', [user.id, itemId]);
      if (cur.rows && cur.rows.length && cur.rows[0].completed_checklist) {
        completed = Array.isArray(cur.rows[0].completed_checklist) ? cur.rows[0].completed_checklist : [];
      }
      var idxInArr = completed.indexOf(checklistIdx);
      if (idxInArr > -1) {
        completed.splice(idxInArr, 1);
      } else {
        completed.push(checklistIdx);
      }
      await pool.query(`
        INSERT INTO user_process_activity (user_id, item_id, completed_checklist, updated_at)
        VALUES ($1, $2, $3::jsonb, NOW())
        ON CONFLICT (user_id, item_id) DO UPDATE SET completed_checklist = $3::jsonb, updated_at = NOW()
      `, [user.id, itemId, JSON.stringify(completed)]);
    }
    return res.json({ ok: true, completed: completed });
  } catch (err) {
    console.error('PROCESS TOGGLE CHECKLIST ERROR:', err);
    return res.json({ ok: true, completed: [] });
  }
});

// Admin endpoints
app.post('/api/admin/process/category/save', requireAdmin, async function (req, res) {
  try {
    var data = req.body || {};
    var saved = await saveProcessCategory(pool, data);
    return res.json({ ok: true, category: saved });
  } catch (err) {
    console.error('ADMIN PROCESS CAT SAVE ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message || 'Xatolik' });
  }
});

app.post('/api/admin/process/category/delete/:id', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id, 10);
    await deleteProcessCategory(pool, id);
    return res.json({ ok: true });
  } catch (err) {
    console.error('ADMIN PROCESS CAT DELETE ERROR:', err);
    return res.status(500).json({ ok: false, error: 'O‘chirishda xatolik' });
  }
});

app.post('/api/admin/process/item/save', requireAdmin, async function (req, res) {
  try {
    var data = req.body || {};
    var saved = await saveProcessItem(pool, data);
    return res.json({ ok: true, item: saved });
  } catch (err) {
    console.error('ADMIN PROCESS ITEM SAVE ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message || 'Xatolik' });
  }
});

app.post('/api/admin/process/item/delete/:id', requireAdmin, async function (req, res) {
  try {
    var id = parseInt(req.params.id, 10);
    await deleteProcessItem(pool, id);
    return res.json({ ok: true });
  } catch (err) {
    console.error('ADMIN PROCESS ITEM DELETE ERROR:', err);
    return res.status(500).json({ ok: false, error: 'O‘chirishda xatolik' });
  }
});

// HEALTH CHECK
// ======================================================

app.get('/api/health', async function (req, res) {
  try {
    await pool.query('SELECT 1');
    return res.json({
      ok: true, message: 'Server ishlayapti',
      database: 'connected'
    });
  } catch (error) {
    console.error('HEALTH DATABASE ERROR:', error);
    return res.status(500).json({
      ok: false, message: 'Server ishlayapti, lekin database bilan aloqa yoq', database: 'error'
    });
  }
});

// ======================================================
// AI MATERIAL AGENT (Kutubxona → Materiallar avtomatik to'ldirish)
// ======================================================
// Alohida modul (services/materialAgent) — mavjud material endpointlariga tegmaydi.
// Rasmlar yopiq Telegram kanalda saqlanadi va shu proxy orqali ko'rsatiladi (bot tokeni brauzerga chiqmaydi).
var materialAgent = require('./services/materialAgent');
app.get('/api/media/tg/:id', materialAgent.mediaHandler(pool));
Promise.resolve(materialsTablesReady)
  .catch(function () {})
  .then(function () { return materialAgent.start({ pool: pool, bot: botModule.bot }); })
  .catch(function (e) { console.error('  [ERROR] MaterialAgent ishga tushmadi:', e.message); });

// ======================================================
// EQUIPMENT (JIHOZLAR) API MOUNT
// ======================================================
// Alohida modul (equipmentApi.js) — mavjud endpointlarni tegimaydi.
// Joylashuv: /api/health dan keyin, app.listen() dan OLDIN
// (Express route'lar server tinglanishidan oldin ro'yxatga olinishi kerak).
var mountEquipmentApi = require('./equipmentApi');
try {
  mountEquipmentApi(app, { pool: pool, requireAdmin: requireAdmin, getOrCreateUser: getOrCreateUser });
  console.log('  [OK] Equipment API mount qilindi (/api/equipment/*)');
} catch (equipmentMountError) {
  console.error('  [ERROR] Equipment API mount qilinmadi:', equipmentMountError.message);
}

// ======================================================
// ELEKTRON SHARTNOMALAR MOUNT (services/contracts)
// ======================================================
// Alohida modul — CONTRACTS_ENABLED=true bo'lmasa hech narsa qo'shmaydi (route ham, jadval ham).
// Kursga kirish faqat admin tugmasi bilan va faqat CONTRACTS_MODE=live bo'lganda beriladi;
// grantCourseAccess mavjud "1 yillik ruxsat" (/api/admin/student/:id/access, grant_1year) bilan bir xil ustunlarni yangilaydi.
try {
  require('./services/contracts').mount(app, {
    pool: pool,
    adminTelegramId: ADMIN_TELEGRAM_ID,
    requireAdmin: requireAdmin,
    getOrCreateUser: getOrCreateUser,
    notifyAdmin: function (text) { return Promise.resolve(notifyAdmin(text)); },
    sendTelegram: function (telegramId, text, extra) { return botModule.bot.telegram.sendMessage(telegramId, text, extra || {}); },
    bot: botModule.bot,
    // Pul qaytarilganda kirishni yopish. Mavjud "Revoke"dan farqli: progress va test natijalari O'CHIRILMAYDI.
    revokeCourseAccess: async function (userId) {
      var st = (await pool.query('SELECT id, telegram_id FROM users WHERE id = $1', [userId])).rows[0];
      if (!st) return;
      await pool.query('UPDATE users SET access_until = NULL, access_expires_at = NOW(), access_revoked_at = NOW(), active_device_id = NULL, device_last_seen = NULL WHERE id = $1', [userId]);
      await pool.query("UPDATE payment_requests SET status = 'cancelled' WHERE user_id = $1 AND status = 'pending'", [userId]);
      if (st.telegram_id) botModule.sendAccessLimitedMessage(st.telegram_id).catch(function () {});
    },
    grantCourseAccess: async function (userId) {
      var st = (await pool.query('SELECT id, telegram_id, access_expires_at, access_revoked_at FROM users WHERE id = $1', [userId])).rows[0];
      if (!st) throw new Error('Foydalanuvchi topilmadi');
      var wasActive = Boolean(st.access_expires_at && new Date(st.access_expires_at) > new Date() && !st.access_revoked_at);
      var until = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
      await pool.query('UPDATE users SET access_until = $1, access_expires_at = $1, access_started_at = $2, access_revoked_at = NULL WHERE id = $3', [until, new Date(), userId]);
      await pool.query("UPDATE payment_requests SET status = 'approved', approved_at = NOW() WHERE user_id = $1 AND status = 'pending'", [userId]);
      if (st.telegram_id) botModule.sendAccessGrantedMessage(st.telegram_id, until, wasActive).catch(function () {});
      return { access_until: until };
    }
  });
} catch (contractsMountError) {
  console.error('  [ERROR] Shartnoma moduli mount qilinmadi:', contractsMountError.message);
}

// ======================================================
// SERVER START
// ======================================================

app.listen(PORT, function () {
  console.log('==========================================');
  console.log('Server ' + PORT + '-portda ishga tushdi');
  console.log('Admin Telegram ID: ' + ADMIN_TELEGRAM_ID);
  console.log('==========================================');
  // Natijalar PDF'larini fonda keshga yuklash (jadvallar tayyor bo'lishi uchun biroz kutiladi)
  setTimeout(warmShowcasePdfCache, 15000);
  // Normativ hujjatlar matnini (lex.uz) fonda keshlash
  setTimeout(warmNormativeTexts, 45000);
});
