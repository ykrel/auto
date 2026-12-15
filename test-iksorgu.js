// Kullanim: NODE_PATH=<repo>/node_modules node test-iksorgu.js <repo>
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

test('İK MCP salt okuma sorgu ucu', async (t) => {
  const repo = path.resolve(process.argv[2] || __dirname);
  const dir = fs.mkdtempSync(path.join(repo, '.test-iksorgu-'));
  const secret = 'ab12'.repeat(16);
  Object.assign(process.env, {
    DATA_DIR: dir, NODE_ENV: 'test', ADMIN_PASSWORD: 'test', SESSION_SECRET: 'iksorgu-test',
    IK_BELGE_SECRET: secret, IK_BELGE_URL: 'https://ik.example.test'
  });
  delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_BOT_TOKEN_URETIM; delete process.env.TELEGRAM_BOT_TOKEN_IZIN;
  const RealDate = Date;
  const clock = Date.parse('2026-12-08T07:00:00Z'); // Salı 10:00 İstanbul
  global.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  };
  const { db } = require(path.join(repo, 'src/db'));
  const app = require(path.join(repo, 'src/server'));
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((done) => server.close(done));
    db.close();
    global.Date = RealDate;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;

  const now = new Date().toISOString();
  db.exec(`INSERT INTO locations(id,slug,name,shift_start,saturday,created_at) VALUES
    (1,'umraniye','Merkez','08:30',1,'2026-01-01'),(2,'uretim','Üretim','08:25',0,'2026-01-01'),(3,'kadikoy','Kadıköy','08:30',1,'2026-01-01')`);
  const people = [[1, 'Ayşe Demir', 1], [2, 'Bora Kaya', 1], [3, 'Cem Işık', 1], [4, 'Deniz Öz', 1], [5, 'Eda Şahin', 2],
    [6, 'Fikret Demir', 2], [7, 'Gül Ak', 2]];
  for (const [id, name, loc] of people) {
    db.prepare("INSERT INTO employees(id,name,phone,status,location_id,created_at) VALUES (?,?,?,'active',?,?)")
      .run(id, name, '0555000' + id, loc, now);
  }
  db.prepare("INSERT INTO employees(id,name,phone,status,location_id,created_at) VALUES (8,'Hakan Demir','05559','inactive',1,?)").run(now);
  const check = (emp, type, utc, extra = {}) => db.prepare(`INSERT INTO checkins(employee_id,location_id,type,ts,business_day,source,excused,created_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(emp, 1, type, utc, utc.slice(0, 10), extra.source || 'qr', extra.excused ? 1 : 0, now);
  check(1, 'in', '2026-12-08T05:20:00Z');                         // Ayşe 08:20 içeride
  check(2, 'in', '2026-12-08T05:25:00Z'); check(2, 'out', '2026-12-08T06:30:00Z'); // Bora çıktı 09:30
  check(5, 'in', '2026-12-08T05:50:00Z');                         // Eda 08:50 geç (25 dk)
  check(6, 'in', '2026-12-08T05:45:00Z', { excused: true });      // Fikret geç ama mücbir
  check(1, 'in', '2026-12-07T05:28:00Z'); check(1, 'out', '2026-12-07T15:30:00Z', { source: 'manual' });
  // Deniz: onaylı yıllık talep 07–09.12, imzasız; Gül: elle girilmiş mazeret 05.12 (cmt) + 07.12 (pazar boşluklu)
  db.prepare(`INSERT INTO leave_requests(id,employee_id,kind,leave_type,start_day,end_day,work_days,note,status,created_at,tg_msgs)
    VALUES (1,4,'izin','yillik','2026-12-07','2026-12-09',3,'gizli açıklama','approved',?,?)`)
    .run(now, JSON.stringify([{ role: 'signer', chat_id: '101', name: 'Umut Bey', location_id: 1 }]));
  for (const d of ['2026-12-07', '2026-12-08', '2026-12-09']) {
    db.prepare("INSERT INTO leaves(employee_id,day,note,type,request_id,created_at) VALUES (4,?,'talep #1','yillik',1,?)").run(d, now);
  }
  for (const d of ['2026-12-05', '2026-12-07']) {
    db.prepare("INSERT INTO leaves(employee_id,day,note,type,created_at) VALUES (7,?,'gizli not','mazeret',?)").run(d, now);
  }
  db.prepare(`INSERT INTO leave_requests(id,employee_id,kind,leave_type,start_day,end_day,work_days,note,status,created_at)
    VALUES (2,3,'izin','mazeret','2026-12-10','2026-12-11',2,'gizli sebep','pending',?)`).run(now);

  function sign(raw, zaman = String(Math.floor(Date.now() / 1000)), prefix = 'sorgu.', nonce = crypto.randomBytes(16).toString('hex')) {
    return { zaman, nonce, imza: crypto.createHmac('sha256', secret).update(prefix + zaman + '.' + nonce + '.' + raw).digest('hex') };
  }
  async function ask(body, opts = {}) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const s = sign(raw, opts.zaman, opts.prefix, opts.nonce);
    const headers = { 'Content-Type': 'application/json' };
    if (!opts.unsigned) Object.assign(headers, { 'X-Ik-Zaman': s.zaman, 'X-Ik-Nonce': s.nonce, 'X-Ik-Imza': s.imza });
    const r = await fetch(base + '/api/ik/sorgu', { method: 'POST', headers, body: raw });
    const text = await r.text();
    assert.ok(!/0555|gizli/.test(text), 'telefon ya da açıklama sızmamalı: ' + text);
    return { status: r.status, body: JSON.parse(text) };
  }

  await t.test('imzasız, yanlış önekli ya da eski istek reddedilir', async () => {
    assert.equal((await ask({ arac: 'anlik_durum' }, { unsigned: true })).status, 401);
    assert.equal((await ask({ arac: 'anlik_durum' }, { prefix: 'kayit.' })).status, 401);
    assert.equal((await ask({ arac: 'anlik_durum' }, { zaman: String(Math.floor(Date.now() / 1000) - 400) })).status, 401);
    const raw = JSON.stringify({ arac: 'anlik_durum' });
    const s = sign(raw);
    const r = await fetch(base + '/api/ik/sorgu', { method: 'POST', body: JSON.stringify({ arac: 'izinliler' }),
      headers: { 'Content-Type': 'application/json', 'X-Ik-Zaman': s.zaman, 'X-Ik-Nonce': s.nonce, 'X-Ik-Imza': s.imza } });
    assert.equal(r.status, 401, 'başka gövdeye ait imza geçmemeli');
    const nonce = crypto.randomBytes(16).toString('hex');
    assert.equal((await ask({ arac: 'anlik_durum' }, { nonce })).status, 200);
    assert.equal((await ask({ arac: 'anlik_durum' }, { nonce })).status, 401, 'aynı nonce ikinci kez geçmez');
    assert.equal((await ask({ arac: 'constructor' })).status, 400, 'nesne alanı araç sayılmaz');
  });

  await t.test('anlık durum: içeride, çıktı, gelmedi, izinli; lokasyon süzgeci', async () => {
    const { status, body } = await ask({ arac: 'anlik_durum' });
    assert.equal(status, 200);
    assert.equal(body.gun, '08.12.2026');
    assert.deepEqual(body.lokasyonlar.map((l) => l.lokasyon), ['Merkez', 'Üretim'], 'personelsiz Kadıköy görünmez');
    const [m, u] = body.lokasyonlar;
    assert.deepEqual(m.icerde, [{ ad: 'Ayşe Demir', giris: '08:20' }]);
    assert.deepEqual(m.cikti, [{ ad: 'Bora Kaya', giris: '08:25', cikis: '09:30' }]);
    assert.deepEqual(m.gelmedi, ['Cem Işık']);
    assert.deepEqual(m.izinli, [{ ad: 'Deniz Öz', tur: 'Yıllık izin' }]);
    assert.equal(m.mesai, '08:30–18:30');
    assert.deepEqual(u.icerde, [{ ad: 'Eda Şahin', giris: '08:50', gec_dk: 25 }, { ad: 'Fikret Demir', giris: '08:45' }]);
    assert.deepEqual(u.gelmedi, ['Gül Ak']);
    const only = await ask({ arac: 'anlik_durum', lokasyon: 'üretim' });
    assert.deepEqual(only.body.lokasyonlar.map((l) => l.lokasyon), ['Üretim']);
    assert.deepEqual((await ask({ arac: 'anlik_durum', lokasyon: 'merkez' })).body.lokasyonlar.map((l) => l.lokasyon), ['Merkez']);
    assert.equal((await ask({ arac: 'anlik_durum', lokasyon: 'ankara' })).status, 400);
  });

  await t.test('izinliler: talepli onaylı, elle girilen ve bekleyen; açıklama yok', async () => {
    const { status, body } = await ask({ arac: 'izinliler', baslangic: '2026-12-01', bitis: '2026-12-31' });
    assert.equal(status, 200);
    assert.deepEqual(body.izinler, [
      { ad: 'Gül Ak', lokasyon: 'Üretim', tur: 'Mazeret izni', baslangic: '05.12.2026', bitis: '07.12.2026', aralikta_gun: 2, durum: 'onaylı' },
      { ad: 'Deniz Öz', lokasyon: 'Merkez', tur: 'Yıllık izin', baslangic: '07.12.2026', bitis: '09.12.2026', aralikta_gun: 3,
        durum: 'onaylı', talep: '#1', talep_araligi: '07.12.2026–09.12.2026', imza: 'imza bekliyor' },
      { ad: 'Cem Işık', lokasyon: 'Merkez', tur: 'Mazeret izni', baslangic: '10.12.2026', bitis: '11.12.2026', is_gunu: 2,
        durum: 'onay bekliyor', talep: '#2' }
    ]);
    const today = await ask({ arac: 'izinliler' });
    assert.deepEqual(today.body.izinler.map((x) => [x.ad, x.aralikta_gun]), [['Deniz Öz', 1]]);
    assert.equal((await ask({ arac: 'izinliler', baslangic: '2026-01-01', bitis: '2026-12-31' })).status, 400);
    assert.equal((await ask({ arac: 'izinliler', baslangic: '2026-02-30' })).status, 400);
    assert.equal((await ask({ arac: 'izinliler', baslangic: '2026-12-09', bitis: '2026-12-01' })).status, 400);
  });

  await t.test('personel günü: kısmi ad, çoklu eşleşme, geçmiş gün, pasif personel', async () => {
    const one = await ask({ arac: 'personel_gun', ad: 'eda' });
    assert.deepEqual(one.body, { ad: 'Eda Şahin', lokasyon: 'Üretim', gun: '08.12.2026', calisma_gunu: true,
      okutmalar: [{ saat: '08:50', tur: 'giriş', kaynak: 'QR' }], gec_dk: 25, icerde: true });
    const many = await ask({ arac: 'personel_gun', ad: 'demir' });
    assert.deepEqual(many.body.eslesen, ['Ayşe Demir', 'Fikret Demir']);
    const past = await ask({ arac: 'personel_gun', ad: 'AYŞE', tarih: '2026-12-07' });
    assert.deepEqual(past.body.okutmalar, [{ saat: '08:28', tur: 'giriş', kaynak: 'QR' }, { saat: '18:30', tur: 'çıkış', kaynak: 'elle' }]);
    assert.equal(past.body.toplam_sure, '10:02');
    const leave = await ask({ arac: 'personel_gun', ad: 'Deniz' });
    assert.equal(leave.body.izin, 'Yıllık izin');
    const gone = await ask({ arac: 'personel_gun', ad: 'Hakan' });
    assert.equal(gone.body.not, 'Personel pasif (işten ayrılmış)');
    assert.equal((await ask({ arac: 'personel_gun', ad: 'zzz' })).status, 400);
    assert.equal((await ask({ arac: 'personel_gun', ad: 'a' })).status, 400);
  });

  await t.test('bilinmeyen araç ve bozuk gövde', async () => {
    assert.equal((await ask({ arac: 'sil' })).status, 400);
    assert.equal((await ask('{bozuk')).status, 400);
  });
});
