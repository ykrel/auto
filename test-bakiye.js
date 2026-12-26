// NODE_PATH=<repo>/node_modules node test-bakiye.js <repo>
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

test('Yıllık izin bakiyesi', async (t) => {
  const repo = path.resolve(process.argv[2] || __dirname);
  const dir = fs.mkdtempSync(path.join(repo, '.test-bakiye-'));
  Object.assign(process.env, {
    DATA_DIR: dir, NODE_ENV: 'test', ADMIN_PASSWORD: 'bakiye-test', SESSION_SECRET: 'bakiye-test',
    TELEGRAM_BOT_TOKEN: 'test-bakiye', IZIN_ONAYCILAR: '101,202', IZIN_IMZACILAR: '', IZIN_SEFLER: ''
  });
  const realFetch = global.fetch;
  let db, server;
  t.after(async () => {
    if (server?.listening) await new Promise((done) => server.close(done));
    if (db?.open) db.close();
    global.fetch = realFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const Database = require(path.join(repo, 'node_modules/better-sqlite3'));
  const old = new Database(path.join(dir, 'pdks.sqlite'));
  old.exec(`CREATE TABLE employees (id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE,
    location_id INTEGER, status TEXT NOT NULL DEFAULT 'active', shift_start TEXT, hire_date TEXT, created_at TEXT NOT NULL);
    INSERT INTO employees(id,name,phone,hire_date,created_at) VALUES (1,'Deniz Örnek','05550000001','2018-06-04','2020-01-01');`);
  old.close();

  db = require(path.join(repo, 'src/db')).db;
  const S = require(path.join(repo, 'src/service'));
  const tg = require(path.join(repo, 'src/telegram'));
  const T = require(path.join(repo, 'src/time'));
  const auth = require(path.join(repo, 'src/panel-auth'));
  const today = t.mock.method(T, 'todayBusinessDay', () => '2026-12-02');
  server = require(path.join(repo, 'src/server')).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const calls = [];
  global.fetch = async (url, options) => {
    const u = new URL(url);
    assert.equal(u.origin, 'https://api.telegram.org');
    calls.push({ method: u.pathname.split('/').pop(), ...JSON.parse(options.body) });
    return { json: async () => ({ ok: true, result: { message_id: calls.length } }) };
  };
  const token = new URL(auth.issueLink('101', 'Test')).searchParams.get('t');
  const cookie = 'yonetim=' + auth.consume(token);
  async function page(route) {
    const res = await realFetch(base + '/yonetim' + route, { headers: { cookie } });
    assert.equal(res.status, 200);
    return res.text();
  }
  const addPerson = db.prepare("INSERT INTO employees(id,name,phone,hire_date,created_at) VALUES (?,?,?,?,'2026-01-01')");
  addPerson.run(2, 'Ece Örnek', '05550000002', '2023-01-27');
  addPerson.run(3, 'Can Örnek', '05550000003', '2025-02-01');
  addPerson.run(4, 'Ali Örnek', '05550000004', null);
  function request(employeeId, start, end, type = 'yillik', decider = null) {
    const employee = db.prepare('SELECT * FROM employees WHERE id = ?').get(employeeId);
    const result = S.createLeaveRequest(employee, { start, end, type }, decider);
    assert.equal(result.ok, true, result.error);
    return result.id;
  }
  function checkCopies(method, line) {
    assert.deepEqual(calls.map((c) => c.chat_id).sort(), ['101', '202']);
    for (const c of calls) {
      assert.equal(c.method, method);
      assert.doesNotMatch(c.text, /maaş|kesinti|bordro/iu);
      const lines = c.text.split('\n');
      assert.deepEqual(lines.filter((x) => x.startsWith('🗓')), line ? [line] : []);
      if (line) assert.equal(lines[lines.indexOf('Yıllık izin') + 1], line);
    }
    calls.length = 0;
  }

  await t.test('Eski şemanın göçü personeli ve işe giriş tarihini korur', () => {
    assert.deepEqual(db.prepare('SELECT name, hire_date, birth_date FROM employees WHERE id=1').get(),
      { name: 'Deniz Örnek', hire_date: '2018-06-04', birth_date: null });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leave_openings').get().n, 0);
    assert.deepEqual(S.annualLeaveStatus(1), { hasOpening: false, hire: '2018-06-04', years: 8,
      grant: 20, nextAnniversary: '2027-06-04', nextGrant: 20 });
    assert.equal(S.annualLeaveStatus(4), null);
  });

  await t.test('Kıdem ve yaş eşikleri hak gününde değerlendirilir', () => {
    for (const [years, grant] of [[0, 0], [1, 14], [5, 14], [6, 20], [14, 20], [15, 26]]) {
      assert.equal(S.annualEntitlement((2026 - years) + '-06-04', '2026-06-04'), grant);
    }
    const grant = (hire, birth, day = '2026-06-04') => S.annualEntitlement(hire + '-06-04', day, birth);
    assert.equal(grant(2024, '1976-06-04', '2026-06-03'), 14);
    assert.equal(grant(2024, '1976-06-04'), 20);
    assert.equal(grant(2020, '1971-06-04'), 20);
    assert.equal(grant(2011, '1971-06-04'), 26);
    assert.equal(grant(2026, '1971-06-04'), 0);
    assert.equal(grant(2024, '2008-06-04'), 20);
    assert.equal(grant(2024, '2007-06-04'), 14);
  });

  await t.test('29 Şubat girişinde ilk yıldönümü, iki sınır ve sonraki artık yıl', () => {
    const hire = '2024-02-29';
    assert.deepEqual(S.anniversaries(hire, hire, '2025-02-27'), []);
    assert.deepEqual(S.anniversaries(hire, '2025-02-28', '2028-02-29'),
      ['2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
    assert.equal(S.annualEntitlement(hire, '2025-02-27'), 0);
    assert.equal(S.annualEntitlement(hire, '2025-02-28'), 14);
  });

  await t.test('Açılış düzeltmesi önceki ve yeni tutarı işlem günlüğünde saklar', () => {
    S.setLeaveOpening(1, '2026-11-30', 2.5, 'İlk sayım', 'test-a');
    S.setLeaveOpening(1, '2026-12-01', 18, 'Defter', 'test-b');
    const saved = db.prepare('SELECT * FROM leave_openings WHERE employee_id=1').all();
    assert.equal(saved.length, 1);
    const logs = db.prepare("SELECT actor, detail FROM audit_log WHERE action='leave_opening' ORDER BY id").all();
    assert.deepEqual(logs.map((l) => l.actor), ['test-a', 'test-b']);
    const [first, second] = logs.map((l) => JSON.parse(l.detail));
    assert.equal(first.previous, null);
    assert.equal(first.current.days, 2.5);
    assert.equal(second.current.days, 18);
    assert.equal(second.current.note, 'Defter');
    assert.deepEqual(second.previous, first.current);
    assert.deepEqual(second.current, saved[0]);
  });

  await t.test('Tarihi gelen onaylar ve yıldönümü kalan bakiyeye işlenir', () => {
    const add = db.prepare('INSERT INTO leaves(employee_id,day,type,created_at) VALUES (1,?,?,?)');
    for (const [day, type] of [['2026-11-30', 'yillik'], ['2026-12-01', 'mazeret'], ['2026-12-02', 'ucretsiz'],
      ['2026-12-03', 'rapor'], ['2026-12-04', null], ['2026-12-05', '']]) add.run(day, type, '2026-12-01');
    assert.equal(S.annualLeaveStatus(1).remaining, 18);
    request(1, '2026-12-09', '2026-12-14', 'yillik', 'Yönetici');
    for (const [day, used, planned, granted, remaining] of [
      ['2026-12-02', 0, 5, 0, 18], ['2026-12-09', 1, 4, 0, 17],
      ['2026-12-15', 5, 0, 0, 13], ['2027-06-04', 5, 0, 20, 33]
    ]) {
      const b = S.annualLeaveStatus(1, day);
      assert.deepEqual([b.used, b.planned, b.granted, b.remaining], [used, planned, granted, remaining]);
    }
  });

  await t.test('Açılış günündeki izin ve yıldönümü dahil, her hak o günkü yaşla hesaplanır', () => {
    addPerson.run(5, 'Oya Örnek', '05550000005', '2024-12-02');
    db.exec("UPDATE employees SET birth_date='1977-12-02' WHERE id=5");
    S.setLeaveOpening(5, '2026-12-02', -15.5, null, 'test');
    db.exec("INSERT INTO leaves(employee_id,day,type,created_at) VALUES (5,'2026-12-02','yillik','2026-12-02')");
    const b = S.annualLeaveStatus(5);
    assert.deepEqual([b.granted, b.used, b.remaining, b.nextGrant], [14, 1, -2.5, 20]);
    const long = S.afterRequest(b, { employee_id: 5, end_day: '2028-12-02', work_days: 4 });
    assert.deepEqual(long, { remaining: 33.5, anniversaries: [
      { day: '2027-12-02', grant: 20 }, { day: '2028-12-02', grant: 20 }] });
    assert.equal(S.annualLeaveStatus(5, '2028-12-02').granted, 54);
  });

  let janRequest;
  await t.test('Talep projeksiyonuna bitiş gününe kadar kazanılan hak eklenir', () => {
    S.setLeaveOpening(2, '2026-12-01', 2, null, 'test');
    janRequest = request(2, '2027-01-25', '2027-01-30');
    const r = db.prepare('SELECT * FROM leave_requests WHERE id=?').get(janRequest);
    assert.equal(r.work_days, 6);
    const b = S.annualLeaveStatus(2);
    assert.deepEqual(S.afterRequest(b, r), { remaining: 10, anniversaries: [{ day: '2027-01-27', grant: 14 }] });
    assert.equal(S.afterRequest(b, { ...r, end_day: '2027-01-27' }).remaining, 10);
    assert.equal(S.afterRequest(b, { ...r, end_day: '2027-01-26' }).remaining, -4);
  });

  await t.test('Kişiler ve Talepler sayfaları bakiyeyi, planlananı ve eksik açılışı gösterir', async () => {
    const html = await page('/kisiler');
    for (const value of ['İşe giriş 04.06.2018 · Kıdem 8 yıl · Yıllık hak 20 gün', 'Kalan 18 gün',
      'onaylı ileri tarihli 5 gün', 'Sonraki hak 04.06.2027 (+20) · Açılış 01.12.2026: 18 gün',
      'class="late">Kalan -2,5 gün', 'Kalan: defterden açılış girilmedi', 'İşe giriş tarihi girilmemiş.']) {
      assert.ok(html.includes(value), value);
    }
    assert.match(await page('/'), /Kalan 2 → talepten sonra 10/);
  });

  await t.test('Telegram iki kopyada bekleyen projeksiyonu ve karardan sonra güncel bakiyeyi gösterir', async () => {
    await tg.notifyLeaveRequest(janRequest);
    checkCopies('sendMessage', "🗓 Kalan 2 gün · bu talepten sonra 10 gün (27.01.2027'de +14 dahil)");
    S.decideLeaveRequest(janRequest, true, 'Test', 'panel');
    await tg.notifyLeaveDecision(janRequest);
    checkCopies('editMessageText', '🗓 Kalan 2 gün (onaylı ileri tarihli 6)');
    today.mock.mockImplementation(() => '2027-02-01');
    try {
      await tg.updateLeaveMessages(janRequest);
      checkCopies('editMessageText', '🗓 Kalan 10 gün');
    } finally {
      today.mock.mockImplementation(() => '2026-12-02');
    }
  });

  await t.test('Telegram ileri tarihli onayları ve eksiye düşen talebi gösterir', async () => {
    const id = request(1, '2026-12-16', '2026-12-21');
    await tg.notifyLeaveRequest(id);
    checkCopies('sendMessage', '🗓 Kalan 18 gün (onaylı ileri tarihli 5) · bu talepten sonra 8 gün');
    S.setLeaveOpening(1, '2026-12-01', 2.5, null, 'test');
    await tg.updateLeaveMessages(id);
    checkCopies('editMessageText', '🗓 Kalan 2,5 gün (onaylı ileri tarihli 5) · bu talepten sonra -7,5 gün ⚠️ hakkı aşıyor');
    S.decideLeaveRequest(id, false, 'Test', 'panel');
    await tg.notifyLeaveDecision(id);
    checkCopies('editMessageText', '🗓 Kalan 2,5 gün (onaylı ileri tarihli 5)');
  });

  await t.test('Telegram mazerette ve açılışsız yıllık talepte bakiye satırı eklemez', async () => {
    for (const [employee, type] of [[1, 'mazeret'], [3, 'yillik']]) {
      await tg.notifyLeaveRequest(request(employee, '2026-12-22', '2026-12-22', type));
      checkCopies('sendMessage', null);
    }
  });

  await t.test('Bakiye hesabı başarısız olsa da Telegram talebi gönderir', async (sub) => {
    sub.mock.method(S, 'annualLeaveStatus', () => { throw new Error('Test hatası'); });
    sub.mock.method(console, 'error', () => {});
    await tg.notifyLeaveRequest(request(1, '2026-12-24', '2026-12-24'));
    checkCopies('sendMessage', null);
  });

  await t.test('Admin doğum tarihini kaydeder, eksik alanı korur ve boş alanı temizler', async () => {
    const login = await realFetch(base + '/admin/giris', { method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ password: 'bakiye-test' }) });
    assert.equal(login.status, 302);
    const headers = { cookie: login.headers.getSetCookie()[0].split(';')[0] };
    const read = db.prepare('SELECT birth_date FROM employees WHERE id=3');
    for (const [form, expected] of [
      [{ birth_date: '1976-11-30' }, '1976-11-30'], [{ birth_date: '1976-02-30' }, '1976-11-30'],
      [{}, '1976-11-30'], [{ birth_date: '' }, null]
    ]) {
      const res = await realFetch(base + '/admin/personel/3/guncelle', { method: 'POST', redirect: 'manual',
        headers, body: new URLSearchParams(form) });
      assert.equal(res.status, 302);
      assert.equal(read.get().birth_date, expected);
      const html = await (await realFetch(base + '/admin/personel', { headers })).text();
      assert.ok(html.includes('Doğum tarihi <input type="date" name="birth_date" value="' + (expected || '') + '"'));
    }
  });
  await t.test('Personel izin formunda kendi kalan iznini görür (Kağan 24.12)', async () => {
    const text = (status) => S.balanceText(status);
    assert.equal(text(null), null);
    assert.equal(text({ hasOpening: false }), null);
    assert.equal(text({ hasOpening: true, remaining: 12, planned: 0 }), 'Kalan yıllık izniniz: 12 gün.');
    assert.equal(text({ hasOpening: true, remaining: 12.5, planned: 2 }),
      'Kalan yıllık izniniz: 12,5 gün (2 günü onaylı ileri tarihli izninizde).');
    assert.equal(text({ hasOpening: true, remaining: -1.5, planned: 0 }), 'Yıllık izninizi 1,5 gün fazla kullandınız.');
    // Kağan 26.12: yeni hakkın tarihi de yazar.
    assert.equal(text({ hasOpening: true, remaining: 3, planned: 0, nextAnniversary: '2027-03-01', nextGrant: 20 }),
      'Kalan yıllık izniniz: 3 gün. 01.03.2027 tarihinde 20 gün yeni izin hakkınız eklenecek.');
    assert.equal(text({ hasOpening: true, remaining: -2, planned: 0, nextAnniversary: '2027-06-04', nextGrant: 14 }),
      'Yıllık izninizi 2 gün fazla kullandınız. 04.06.2027 tarihinde 14 gün yeni izin hakkınız eklenecek.');
    db.exec("INSERT INTO devices(employee_id,token,active,created_at) VALUES (1,'bakiye-1',1,'2026-01-01'),(4,'bakiye-4',1,'2026-01-01')");
    const get = (tok) => realFetch(base + '/api/izin', { headers: { 'X-PDKS-Token': tok } }).then((r) => r.json());
    const own = await get('bakiye-1');
    assert.equal(own.bakiye, S.balanceText(S.annualLeaveStatus(1)));
    assert.match(own.bakiye, /gün/);
    assert.match(own.bakiye, /tarihinde \d+ gün yeni izin hakkınız eklenecek\.$/);
    assert.equal((await get('bakiye-4')).bakiye, undefined);
  });
});
