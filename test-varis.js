// İzinliyken giriş yapınca o günün izni iptal olur (Kağan 14.12).
// NODE_PATH=<repo>/node_modules node test-varis.js <repo>
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('İzinliyken giriş: izin günü iptal', async (t) => {
  const repo = path.resolve(process.argv[2] || __dirname);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdks-varis-'));
  for (const k of Object.keys(process.env)) if (/^TELEGRAM_|^IZIN_|^IK_BELGE/.test(k)) delete process.env[k];
  Object.assign(process.env, {
    DATA_DIR: dir, NODE_ENV: 'test', ADMIN_PASSWORD: 'test', SESSION_SECRET: 'varis-test',
    IZIN_ONAYCILAR: '101,202', IZIN_IMZACILAR: 'umraniye:303:Umut Bey',
    TELEGRAM_BOT_TOKEN: 'test-main', TELEGRAM_BOT_TOKEN_IZIN: 'test-izin'
  });
  const { db } = require(path.join(repo, 'src/db'));
  const T = require(path.join(repo, 'src/time'));
  const service = require(path.join(repo, 'src/service'));
  const { qrContent } = require(path.join(repo, 'src/qr'));
  const app = require(path.join(repo, 'src/server'));
  const server = app.listen(0, '127.0.0.1');
  const realFetch = global.fetch;
  t.after(async () => {
    await new Promise((done) => server.close(done));
    db.close();
    global.fetch = realFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const calls = [];
  global.fetch = async (url, options) => {
    const u = new URL(url);
    if (u.origin !== 'https://api.telegram.org') return realFetch(url, options);
    const [, bot, method] = u.pathname.split('/');
    calls.push({ bot, method, ...JSON.parse(options.body) });
    return { json: async () => ({ ok: true, result: { message_id: 1000 + calls.length } }) };
  };
  const settle = () => new Promise((done) => setTimeout(done, 150));

  const now = new Date().toISOString();
  const today = T.todayBusinessDay();
  const d1 = T.addDays(today, 1);
  const d2 = T.addDays(today, 2);
  db.exec(`INSERT INTO locations(id,slug,name,lat,lng,radius_m,active,created_at)
    VALUES (1,'umraniye','Merkez',41.0208,29.1094,350,1,'2026-01-01')`);
  const people = ['Ayşe', 'Mehmet', 'Zeynep', 'Ali', 'Can', 'Bora'];
  people.forEach((name, i) => {
    db.prepare("INSERT INTO employees(id,name,phone,location_id,status,created_at) VALUES (?,?,?,1,'active',?)")
      .run(i + 1, name, '0500000000' + i, now);
    db.prepare("INSERT INTO devices(employee_id,token,active,user_agent,created_at) VALUES (?,?,1,'test',?)")
      .run(i + 1, 'tok' + (i + 1), now);
  });
  db.prepare("UPDATE employees SET hire_date='2018-01-01' WHERE id=1").run();
  db.prepare("INSERT INTO leave_openings(employee_id,as_of,days,set_by,set_at) VALUES (1,'2026-06-01',10,'test',?)").run(now);
  const copies = (signed) => JSON.stringify([
    { chat_id: '101', bot: 'izin', message_id: 1 }, { chat_id: '202', bot: 'izin', message_id: 2 },
    { role: 'signer', chat_id: '303', name: 'Umut Bey', location_id: 1, bot: 'izin', message_id: 3 }
  ].slice(0, signed === null ? 2 : 3));
  const addRequest = (id, emp, kind, type, start, end, days, signed) => {
    db.prepare(`INSERT INTO leave_requests(id,employee_id,kind,leave_type,start_day,end_day,work_days,status,
      created_at,decided_by,decided_at,tg_msgs,signed_at,signed_by) VALUES (?,?,?,?,?,?,?,'approved',?,?,?,?,?,?)`)
      .run(id, emp, kind, type, start, end, days.length, now, 'Kağan', now, copies(signed),
        signed ? now : null, signed ? 'telegram:Umut' : null);
    for (const day of days) {
      db.prepare('INSERT INTO leaves(employee_id,day,note,type,request_id,created_by,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(emp, day, 'talep #' + id, type, id, 'test', now);
    }
  };
  addRequest(1, 1, 'izin', 'yillik', today, d2, [today, d1, d2], true); // Ayşe: 3 gün, imzalı
  addRequest(2, 2, 'izin', 'mazeret', today, today, [today], false); // Mehmet: tek gün
  addRequest(3, 3, 'rapor', 'rapor', today, d1, [today, d1], null); // Zeynep: rapor
  db.prepare("INSERT INTO leaves(employee_id,day,note,type,created_by,created_at) VALUES (4,?,'elle',NULL,'admin',?)").run(today, now); // Ali
  db.prepare("INSERT INTO leaves(employee_id,day,note,type,created_by,created_at) VALUES (5,?,'elle','yillik','admin',?)").run(today, now); // Can

  const qr = qrContent('umraniye');
  const checkin = (emp) => realFetch(base + '/api/checkin', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'tok' + emp, qr, slug: 'umraniye', lat: 41.0209, lng: 29.1094, accuracy: 10 }) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  const sends = (re) => calls.filter((c) => c.method === 'sendMessage' && re.test(c.text));
  const leaveDays = (emp) => db.prepare('SELECT day FROM leaves WHERE employee_id = ? ORDER BY day').all(emp).map((r) => r.day);

  // Ayşe: 3 günlük imzalı izinden bugün düşer, talep yarın–öbür gün olur; imzacıya da gider.
  let r = await checkin(1);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.type, 'in');
  await settle();
  assert.deepEqual(leaveDays(1), [d1, d2]);
  let req = db.prepare('SELECT * FROM leave_requests WHERE id = 1').get();
  assert.equal(req.status, 'approved');
  assert.equal(req.start_day, d1);
  assert.equal(req.end_day, d2);
  assert.equal(req.work_days, 2);
  let msgs = sends(/Ayşe izinliyken giriş yaptı/);
  assert.deepEqual(msgs.map((m) => m.chat_id).sort(), ['101', '202', '303']);
  assert.ok(msgs.every((m) => m.bot === 'bottest-izin'));
  assert.match(msgs[0].text, /yıllık izin günü iptal edildi/);
  assert.match(msgs[0].text, /İzin #1 artık .* \(2 iş günü\)/);
  assert.match(msgs[0].text, /Kalan 10 gün \(onaylı ileri tarihli 2\)/);
  assert.match(msgs[0].text, /Defterde imzalı/);
  const edits = calls.filter((c) => c.method === 'editMessageText' && [1, 2, 3].includes(c.message_id));
  assert.equal(edits.length, 3);
  assert.ok(edits.some((c) => /\(2 iş günü\)/.test(c.text)));
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action='leave_cancel_arrival' AND detail LIKE 'personel #1 %'").get());
  // Aynı gün ikinci kez: izin yok, bir şey olmaz.
  assert.equal(service.cancelLeaveOnArrival(1, today), null);

  // Mehmet: tek günlük izin tamamen iptal.
  r = await checkin(2);
  assert.equal(r.status, 200);
  await settle();
  assert.deepEqual(leaveDays(2), []);
  req = db.prepare('SELECT * FROM leave_requests WHERE id = 2').get();
  assert.equal(req.status, 'cancelled');
  assert.equal(req.decided_by, service.ARRIVAL_CANCEL);
  assert.equal(req.work_days, 1);
  msgs = sends(/Mehmet izinliyken/);
  assert.deepEqual(msgs.map((m) => m.chat_id).sort(), ['101', '202'], 'imzasız: imzacıya gitmez');
  assert.match(msgs[0].text, /mazeret izni günü iptal edildi/);
  assert.match(msgs[0].text, /İzin #2 tamamen iptal oldu/);
  assert.ok(calls.some((c) => c.method === 'editMessageText' && /İptal edildi — Otomatik \(işe geldi\)/.test(c.text || '')));

  // Zeynep: rapor silinmez, günde bir kez bildirilir.
  r = await checkin(3);
  assert.equal(r.status, 200);
  await settle();
  assert.deepEqual(leaveDays(3), [today, d1]);
  assert.equal(db.prepare('SELECT status FROM leave_requests WHERE id = 3').get().status, 'approved');
  msgs = sends(/Zeynep raporluyken giriş yaptı/);
  assert.equal(msgs.length, 2);
  assert.match(msgs[0].text, /Rapor günü olduğu gibi kaldı/);
  assert.equal(service.cancelLeaveOnArrival(3, today), null, 'rapor ikinci kez bildirilmez');

  // Ali: talepsiz elle girilmiş izin silinir, talep satırı yok.
  r = await checkin(4);
  assert.equal(r.status, 200);
  await settle();
  assert.deepEqual(leaveDays(4), []);
  msgs = sends(/Ali izinliyken/);
  assert.equal(msgs.length, 2);
  assert.match(msgs[0].text, /izin günü iptal edildi\.$/);

  // Bora: izinsiz giriş, izin mesajı yok.
  const before = calls.length;
  r = await checkin(6);
  assert.equal(r.status, 200);
  await settle();
  assert.equal(sends(/Bora/).filter((m) => /izinliyken|raporluyken/.test(m.text)).length, 0);
  assert.ok(calls.slice(before).every((c) => !/izinliyken/.test(c.text || '')));

  // Can: panelden elle giriş eklenince izin silinir, Telegram'a izin mesajı gitmez.
  const login = await realFetch(base + '/admin/giris', { method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ password: 'test' }) });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie, 'admin girişi');
  const local = T.fmtDate(new Date()) + 'T' + '08:30';
  const add = await realFetch(base + '/admin/kayitlar/ekle', { method: 'POST', redirect: 'manual', headers: { cookie },
    body: new URLSearchParams({ employee_id: '5', location_id: '1', type: 'in', ts: local }) });
  assert.equal(add.status, 302);
  await settle();
  assert.deepEqual(leaveDays(5), []);
  assert.equal(sends(/Can izinliyken/).length, 0);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action='leave_cancel_arrival' AND actor='admin' AND detail LIKE 'personel #5 %'").get());
});
