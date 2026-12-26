// NODE_PATH=<repo>/node_modules node test-imza.js <repo>
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

test('İzin defteri imzası', async (t) => {
  const repo = path.resolve(process.argv[2] || __dirname);
  const dir = fs.mkdtempSync(path.join(repo, '.test-imza-'));
  const signers = 'umraniye:101:Umut Bey, uretim:303:Ali Bey';
  Object.assign(process.env, {
    DATA_DIR: dir, NODE_ENV: 'test', ADMIN_PASSWORD: 'test', SESSION_SECRET: 'imza-test',
    IZIN_SEFLER: '24', IZIN_ONAYCILAR: '101,202', IZIN_IMZACILAR: signers,
    TELEGRAM_BOT_TOKEN: 'test-main', TELEGRAM_BOT_TOKEN_URETIM: 'test-uretim'
  });

  // Göçten önceki şemada onaylanmış bir izin bırak.
  execFileSync(process.execPath, ['-e', `
    const {db} = require('./src/db');
    db.exec("INSERT INTO locations(id,slug,name,created_at) VALUES (1,'uretim','Üretim','2026-01-01'),(2,'umraniye','Ümraniye','2026-01-01')");
    db.exec("INSERT INTO employees(id,name,phone,location_id,status,created_at) VALUES (1,'Ayşe','111',1,'active','2026-01-01'),(24,'Şef','222',1,'active','2026-01-01')");
    db.exec("INSERT INTO leave_requests(employee_id,leave_type,start_day,end_day,work_days,status,created_at) VALUES (1,'mazeret','2025-01-01','2025-01-01',1,'approved','2025-01-01')");
    db.exec("ALTER TABLE leave_requests DROP COLUMN signed_at");
    db.exec("ALTER TABLE leave_requests DROP COLUMN signed_by");
    db.close();
  `], { cwd: repo });
  const { db } = require(path.join(repo, 'src/db'));
  const tg = require(path.join(repo, 'src/telegram'));
  const panel = require(path.join(repo, 'src/panel-auth'));
  const T = require(path.join(repo, 'src/time'));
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
    assert.equal(u.origin, 'https://api.telegram.org');
    const [, bot, method] = u.pathname.split('/');
    calls.push({ bot, method, ...JSON.parse(options.body) });
    return { json: async () => ({ ok: true, result: { message_id: calls.length } }) };
  };
  db.exec("INSERT INTO devices(employee_id,token,active,created_at) VALUES (1,'ayse',1,'2026-01-01'),(24,'sef',1,'2026-01-01')");
  const session = panel.consume(new URL(panel.issueLink('101', 'Umut')).searchParams.get('t'));
  const cookie = 'yonetim=' + session;
  async function panelPost(route, values = {}) {
    const res = await realFetch(base + '/yonetim/' + route, { method: 'POST', redirect: 'manual',
      headers: { cookie }, body: new URLSearchParams({ ...values, csrf: panel.sessionOf(session).csrf }) });
    assert.equal(res.status, 302);
  }
  const panelPage = () => realFetch(base + '/yonetim', { headers: { cookie } }).then((r) => r.text());
  const list = (token = 'ayse') => realFetch(base + '/api/izin', { headers: { 'X-PDKS-Token': token } }).then((r) => r.json());
  const get = (id) => db.prepare('SELECT * FROM leave_requests WHERE id=?').get(id);
  const today = T.fmtDate(new Date());
  function pending(type = 'yillik', day = today, end = day) {
    return db.prepare(`INSERT INTO leave_requests(employee_id,opened_by,kind,leave_type,start_day,end_day,work_days,created_at)
      VALUES (1,24,?,?,?,?,?,?)`).run(type === 'rapor' ? 'rapor' : 'izin', type, day, end, day === end ? 1 : 2, new Date().toISOString()).lastInsertRowid;
  }
  async function press(action, id, chat, bot = tg.botFor(1), from = chat) {
    const index = calls.length;
    await tg.handleUpdate({ callback_query: { id: 'q', data: 'izin:' + action + ':' + id,
      from: { id: from, first_name: 'Ali' }, message: { chat: { id: chat }, message_id: 1 } } }, bot);
    return calls.slice(index);
  }
  function assertRefusal(events, text) {
    assert.deepEqual(events.map((c) => [c.method, c.text]), [['answerCallbackQuery', text]]);
  }
  let id;
  await t.test('Eski onaylı kayıt korunur ve iki boş TEXT alanı kazanır', () => {
    const cols = db.prepare('PRAGMA table_info(leave_requests)').all();
    assert.deepEqual(cols.filter((c) => ['signed_at', 'signed_by'].includes(c.name)).map((c) => c.type), ['TEXT', 'TEXT']);
    const old = get(1);
    assert.deepEqual([old.status, old.tg_msgs, old.signed_at, old.signed_by], ['approved', '[]', null, null]);
  });
  await t.test('Telegram onayında doğru bottan imzacıya ve her iki onaycı kopyasına', async () => {
    id = pending('yillik', today, T.addDays(today, 1));
    await tg.notifyLeaveRequest(id);
    const events = await press('onay', id, 101);
    const sends = events.filter((c) => c.method === 'sendMessage');
    assert.equal(sends.length, 1);
    const [msg] = sends;
    assert.deepEqual([msg.bot, msg.chat_id], ['bottest-uretim', '303']);
    assert.deepEqual(msg.reply_markup.inline_keyboard, [[{ text: '✍️ İmza atıldı', callback_data: 'izin:imza:' + id }]]);
    assert.equal(msg.text, '✍️ İmza · İzin #' + id + '\nAyşe · Yıllık izin\n' + T.fmtDateTR(today) + ' – ' +
      T.fmtDateTR(T.addDays(today, 1)) + ' (2 iş günü)\nİzin defterinde imzalatın.');
    const edits = events.filter((c) => c.method === 'editMessageText');
    assert.deepEqual(edits.map((c) => c.chat_id).sort(), ['101', '202']);
    assert.ok(edits.every((c) => c.text.includes('✍️ İmza bekliyor (Ali Bey)')));
    const employee = await list();
    assert.equal(employee.talepler[0].signed_at, null);
    assert.equal(employee.talepler[0].imza, 'Ali Bey');
    assert.deepEqual(employee.imzaBekleyen.map((r) => r.id), [id]);
    assert.equal((await list('sef')).imzaBekleyen, undefined);
    assert.match(await panelPage(), /✍️ İmza bekliyor/);
  });
  await t.test('Yanlış sohbet, bot, kullanıcı ve personelin kendi imzası reddedilir', async () => {
    for (const [chat, bot, from] of [[101, tg.botFor(1), 101], [303, tg.botFor(2), 303], [303, tg.botFor(1), 404]]) {
      assertRefusal(await press('imza', id, chat, bot, from), 'Bu düğme size ait değil.');
    }
    db.exec("INSERT INTO telegram_subs(chat_id,bot,name,employee_id,created_at) VALUES ('303','uretim','Ali',1,'2026-01-01')");
    assertRefusal(await press('imza', id, 303), 'err: person cannot be same');
    assert.equal(get(id).signed_at, null);
    db.exec("UPDATE telegram_subs SET employee_id=NULL WHERE chat_id='303'");
  });
  await t.test('İmza tek işlemde kaydedilir, üç kopya düğmesiz düzenlenir', async () => {
    const events = await press('imza', id, 303);
    const row = get(id);
    assert.equal(row.signed_by, 'telegram:Ali');
    assert.equal(new Date(row.signed_at).toISOString(), row.signed_at);
    const edits = events.filter((c) => c.method === 'editMessageText');
    const when = new Date(row.signed_at);
    const stamp = T.fmtDateTR(T.fmtDate(when)).slice(0, 5) + ' ' + T.fmtTime(when);
    const copies = JSON.parse(row.tg_msgs);
    assert.equal(edits.length, 3);
    for (const copy of copies) {
      const edit = edits.find((c) => c.chat_id === copy.chat_id && c.message_id === copy.message_id);
      assert.equal(edit.bot, 'bottest-uretim');
      assert.deepEqual(edit.reply_markup.inline_keyboard, []);
      assert.ok(edit.text.endsWith(copy.role === 'signer' ? '✍️ İmza atıldı — Ali, ' + stamp : '✍️ İmzalandı (Ali Bey, ' + stamp + ')'));
    }
    const response = await list();
    assert.equal(response.imzaBekleyen, undefined);
    assert.equal(response.talepler[0].signed_at, row.signed_at);
    assert.equal(response.talepler[0].imza, 'Ali Bey');
    assert.ok((await panelPage()).includes('✍️ İmzalandı ' + stamp.slice(0, 5) + ' (Ali)'));
  });
  await t.test('İkinci basış kaydı, günlüğü ve mesajları değiştirmez', async () => {
    const before = get(id);
    assertRefusal(await press('imza', id, 303), 'Zaten işaretlendi.');
    assert.deepEqual(get(id), before);
    assert.deepEqual(db.prepare("SELECT actor,detail FROM audit_log WHERE action='leave_signed'").all(),
      [{ actor: 'telegram:Ali', detail: 'talep #' + id }]);
  });
  await t.test('Rapor, eksik env ve eşleşmeyen lokasyon imza başlatmaz', async () => {
    for (const [type, setting] of [['rapor', signers], ['ucretsiz', null], ['mazeret', 'umraniye:101:Umut Bey']]) {
      if (setting === null) delete process.env.IZIN_IMZACILAR;
      else process.env.IZIN_IMZACILAR = setting;
      const rid = pending(type);
      const events = await press('onay', rid, 101);
      assert.equal(get(rid).status, 'approved');
      assert.equal((await list()).talepler[0].imza, null);
      assert.equal(events.some((c) => c.method === 'sendMessage'), false);
    }
    process.env.IZIN_IMZACILAR = signers;
  });
  await t.test('Ücretsiz izin imzaya gitmez (Kağan 15.12): Telegram onayı ve panelden ekleme', async () => {
    const rid = pending('ucretsiz');
    await tg.notifyLeaveRequest(rid);
    const events = await press('onay', rid, 101);
    const row = get(rid);
    assert.equal(row.status, 'approved');
    assert.equal(row.tg_msgs.includes('signer'), false);
    assert.equal(events.some((c) => c.method === 'sendMessage'), false);
    const edits = events.filter((c) => c.method === 'editMessageText');
    assert.equal(edits.length, 2);
    assert.ok(edits.every((c) => !c.text.includes('İmza')));
    const data = await list();
    assert.equal(data.talepler[0].imza, null);
    assert.ok(!(data.imzaBekleyen || []).some((r) => r.id === rid));
    let day = T.addDays(today, 15);
    while (!T.worksOn(day, { saturday: 0 })) day = T.addDays(day, 1);
    const start = calls.length;
    await panelPost('izin-ekle', { employee_id: '1', type: 'ucretsiz', start: day, end: day });
    assert.equal((await list()).talepler[0].imza, null);
    assert.equal(calls.slice(start).some((c) => c.method === 'sendMessage'), false);
  });
  await t.test('Red veya iptal sonrası düğme geçersizdir', async () => {
    for (const status of ['rejected', 'cancelled']) {
      db.prepare('UPDATE leave_requests SET status=? WHERE id=?').run(status, id);
      assertRefusal(await press('imza', id, 303), 'Bu izin artık geçerli değil.');
    }
  });
  await t.test('Panel kararı ve doğrudan izin ekleme imzacıya gider, addaki iki nokta korunur', async () => {
    process.env.IZIN_IMZACILAR = 'uretim:303:Ali Bey: Üretim';
    const rid = pending('mazeret');
    let start = calls.length;
    await panelPost('talep/' + rid + '/onayla');
    assert.equal(calls[start].chat_id, '303');
    assert.match(calls[start].text, /Ayşe · Mazeret izni/);
    let day = T.addDays(today, 8);
    while (!T.worksOn(day, { saturday: 0 })) day = T.addDays(day, 1);
    start = calls.length;
    await panelPost('izin-ekle', { employee_id: '1', type: 'mazeret', start: day, end: day });
    const row = (await list()).talepler[0];
    assert.equal(row.imza, 'Ali Bey: Üretim');
    assert.equal(row.status, 'approved');
    assert.deepEqual(calls.slice(start).map((c) => [c.method, c.bot, c.chat_id]), [['sendMessage', 'bottest-uretim', '303']]);
    assert.equal(calls[start].text.split('\n')[2], T.fmtDateTR(day));
  });
  await t.test('Kutular 30. günü içerir, 31. günü dışlar ve 10 kayıt sınırından etkilenmez', async () => {
    const within = pending('mazeret', T.addDays(today, -30));
    const outside = pending('mazeret', T.addDays(today, -31));
    await panelPost('talep/' + within + '/onayla');
    await panelPost('talep/' + outside + '/onayla');
    for (let i = 0; i < 11; i++) pending();
    const data = await list();
    assert.equal(data.talepler.length, 10);
    assert.ok(data.talepler.every((r) => r.id !== within));
    assert.ok(data.imzaBekleyen.some((r) => r.id === within));
    assert.ok(data.imzaBekleyen.every((r) => r.id !== outside));
  });
  await t.test('İmza atılana kadar onaylı izin iptal edilir, günleri silinir, mesajlar düzenlenir', async () => {
    const cancel = (rid, token) => realFetch(base + '/api/izin/' + rid + '/iptal', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-PDKS-Token': token }, body: '{}' });
    let day = T.addDays(today, 20);
    while (!T.worksOn(day, { saturday: 0 })) day = T.addDays(day, 1);
    const leaveCount = (rid) => db.prepare('SELECT count(*) n FROM leaves WHERE request_id=?').get(rid).n;
    const rid = pending('yillik', day);
    await tg.notifyLeaveRequest(rid);
    await press('onay', rid, 101);
    assert.equal(get(rid).status, 'approved');
    assert.equal(leaveCount(rid), 1);
    assert.equal((await cancel(rid, 'ayse')).status, 409);
    const start = calls.length;
    assert.equal((await cancel(rid, 'sef')).status, 200);
    assert.deepEqual([get(rid).status, get(rid).decided_by], ['cancelled', 'Şef']);
    assert.equal(leaveCount(rid), 0);
    const edits = calls.slice(start).filter((c) => c.method === 'editMessageText');
    assert.equal(edits.length, 3);
    for (const e of edits) {
      assert.deepEqual(e.reply_markup.inline_keyboard, []);
      assert.match(e.text, /🚫 İptal edildi — Şef/);
    }
    assert.ok(edits.some((e) => e.text.endsWith('🚫 İptal edildi — Şef. İmza gerekmez.')));
    assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE action='leave_request_cancel'").get().n, 1);
    assert.ok(!((await list()).imzaBekleyen || []).some((r) => r.id === rid));
    assertRefusal(await press('imza', rid, 303), 'Bu izin artık geçerli değil.');
    assert.equal((await cancel(id, 'sef')).status, 409);
    const report = pending('rapor', day);
    db.prepare("UPDATE leave_requests SET status='approved' WHERE id=?").run(report);
    assert.equal((await cancel(report, 'sef')).status, 409);
    const own = db.prepare(`INSERT INTO leave_requests(employee_id,kind,leave_type,start_day,end_day,work_days,created_at)
      VALUES (1,'izin','mazeret',?,?,1,?)`).run(day, day, new Date().toISOString()).lastInsertRowid;
    await tg.notifyLeaveRequest(own);
    await press('onay', own, 101);
    assert.equal(get(own).status, 'approved');
    assert.equal(leaveCount(own), 1);
    assert.equal((await cancel(own, 'sef')).status, 409);
    assert.equal((await cancel(own, 'ayse')).status, 200);
    assert.deepEqual([get(own).status, leaveCount(own)], ['cancelled', 0]);
  });
});
