// NODE_PATH=$PWD/node_modules node test-izinbot.js "$PWD"
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

test('Telegram izin botu', async (t) => {
  const repo = path.resolve(process.argv[2] || __dirname);
  const dir = fs.mkdtempSync(path.join(repo, '.test-izinbot-'));
  Object.assign(process.env, {
    DATA_DIR: dir, NODE_ENV: 'test', SESSION_SECRET: 'izinbot-test', BASE_URL: 'https://pdks.test',
    TELEGRAM_BOT_TOKEN: 'T_MAIN', TELEGRAM_BOT_TOKEN_URETIM: 'T_URETIM', TELEGRAM_BOT_TOKEN_IZIN: 'T_IZIN',
    TELEGRAM_JOIN_CODE: 'test-kodu', IZIN_ONAYCILAR: '101,202', IZIN_SEFLER: '',
    IZIN_IMZACILAR: 'uretim:303:Ali', IZIN_RAPOR_ALICILAR: 'main:404:Aslı, main:202:Onaycı'
  });
  const { db } = require(path.join(repo, 'src/db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const telegramPath = require.resolve(path.join(repo, 'src/telegram'));
  const tg = require(telegramPath);
  const service = require(path.join(repo, 'src/service'));
  const panel = require(path.join(repo, 'src/panel-auth'));
  t.mock.method(require(path.join(repo, 'src/time')), 'todayBusinessDay', () => '2026-12-07');

  db.exec(`INSERT INTO locations(id, slug, name, created_at) VALUES
    (1,'umraniye','Merkez','2026-01-01'),(2,'uretim','Üretim','2026-01-01');
    INSERT INTO employees(id,name,phone,location_id,status,created_at) VALUES
    (1,'Can','111',1,'active','2026-01-01'),(2,'Ece','222',2,'active','2026-01-01'),
    (3,'Ali','333',2,'active','2026-01-01');
    INSERT INTO telegram_subs(chat_id,bot,name,employee_id,created_at) VALUES
    ('101','main','Kağan',NULL,'2026-01-01'),('303','main','Ali',NULL,'2026-01-01'),
    ('303','uretim','Ali',3,'2026-01-01');`);

  const calls = [];
  const blocked = new Set();
  let messageId = 0;
  t.beforeEach(() => { calls.length = 0; });
  t.mock.method(global, 'fetch', async (url, options) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, 'https://api.telegram.org');
    const [, bot, method] = pathname.split('/');
    assert.ok(bot.startsWith('bot'));
    const body = JSON.parse(options.body);
    calls.push({ token: bot.slice(3), method, ...body });
    if (bot === 'botT_IZIN' && method === 'sendMessage' && blocked.has(String(body.chat_id))) {
      return { json: async () => ({ ok: false, error_code: 403, description: "Forbidden: bot can't initiate conversation with a user" }) };
    }
    const result = method === 'getUpdates' ? [] : { message_id: ++messageId };
    return { json: async () => ({ ok: true, result }) };
  });

  const main = tg.botFor(1);
  const izin = tg.leaveBotFor(2);
  const state = (id) => db.prepare('SELECT * FROM leave_requests WHERE id=?').get(id);
  const copies = (id) => JSON.parse(state(id).tg_msgs);
  function request(employee, day) {
    const person = db.prepare('SELECT * FROM employees WHERE id=?').get(employee);
    const result = service.createLeaveRequest(person, { type: 'mazeret', start: day, end: day });
    assert.equal(result.ok, true, result.error);
    return result.id;
  }
  function routes(events, method) {
    return events.filter((c) => c.method === method).map((c) => [c.chat_id, c.token]).sort();
  }
  async function press(data, chat, bot = izin) {
    const before = calls.length;
    await tg.handleUpdate({ callback_query: { id: 'q', data, from: { id: chat, first_name: 'Test' },
      message: { chat: { id: chat }, message_id: 1 } } }, bot);
    return calls.slice(before);
  }
  function answer(events, text, token = 'T_IZIN') {
    assert.deepEqual(events, [{ token, method: 'answerCallbackQuery', callback_query_id: 'q', text }]);
  }
  async function message(chat, body) {
    const before = calls.length;
    await tg.handleUpdate({ message: { chat: { id: chat }, from: { id: chat, first_name: 'Deneme' }, ...body } }, izin);
    assert.equal(calls.length, before + 1);
    const result = calls[before];
    assert.deepEqual([result.method, result.token, result.chat_id], ['sendMessage', 'T_IZIN', String(chat)]);
    return result.text;
  }

  await t.test('Merkez ve Üretim talepleri, onay, ret ve imza izin botundan geçer', async () => {
    for (const employee of [1, 2]) {
      const id = request(employee, '2026-12-08');
      const begin = calls.length;
      await tg.notifyLeaveRequest(id);
      const targets = [['101', 'T_IZIN'], ['202', 'T_IZIN']];
      assert.deepEqual(routes(calls.slice(begin), 'sendMessage'), targets);
      assert.deepEqual(copies(id).map((c) => [c.chat_id, c.bot]).sort(), [['101', 'izin'], ['202', 'izin']]);
      if (employee === 1) {
        answer(await press('izin:red:' + id, 404), 'Bu işlem için yetkiniz yok');
        const reject = await press('izin:red:' + id, 101);
        assert.equal(state(id).status, 'rejected');
        assert.deepEqual(routes(reject, 'editMessageText'), targets);
        continue;
      }
      const approve = await press('izin:onay:' + id, 101);
      assert.equal(state(id).decided_by, 'Kağan');
      assert.deepEqual(routes(approve, 'editMessageText'), targets);
      assert.deepEqual(routes(approve, 'sendMessage'), [['303', 'T_IZIN']]);
      assert.equal(service.signerCopy(state(id)).bot, 'izin');
      const button = approve.find((c) => c.method === 'sendMessage').reply_markup.inline_keyboard[0][0].callback_data;
      answer(await press(button, 303, main), 'Bu düğme size ait değil.', 'T_MAIN');
      assert.equal(state(id).signed_at, null);
      const signed = await press(button, 303);
      assert.ok(state(id).signed_at);
      assert.deepEqual(routes(signed, 'editMessageText'), [...targets, ['303', 'T_IZIN']]);
    }
  });

  await t.test('Rapor kaydı onaycılara izin botundan, main yapılandırmalı rapor alıcısına kendi botundan gider', async () => {
    const day = '2026-12-07';
    const r = service.registerReport({ n: 'test-rapor', by: null, emp: 2, s: day, e: day }, 'a'.repeat(32));
    assert.equal(r.ok, true, r.error);
    await tg.notifyLeaveRequest(r.id);
    assert.deepEqual(routes(calls, 'sendMessage'), [['101', 'T_IZIN'], ['202', 'T_IZIN'], ['404', 'T_MAIN']]);
    assert.deepEqual(copies(r.id).map((c) => [c.chat_id, c.bot]).sort(), [['101', 'izin'], ['202', 'izin'], ['404', 'main']]);
    assert.equal(copies(r.id).find((c) => c.chat_id === '404').role, 'rapor');
  });

  await t.test('Her iki bottan eski onay düğmesi çalışır ve eski kopyalar kendi botundan düzenlenir', async () => {
    for (const [day, bot] of [['2026-12-09', izin], ['2026-12-10', main]]) {
      const id = request(1, day);
      const old = [{ chat_id: '101', bot: 'main', message_id: 42 }, { chat_id: '202', bot: 'uretim', message_id: 42 }];
      db.prepare('UPDATE leave_requests SET tg_msgs=? WHERE id=?').run(JSON.stringify(old), id);
      const events = await press('izin:onay:' + id, 101, bot);
      assert.equal(state(id).status, 'approved');
      assert.deepEqual(routes(events, 'editMessageText'), [['101', 'T_MAIN'], ['202', 'T_URETIM']]);
      assert.ok(events.filter((c) => c.method === 'editMessageText').every((c) => c.message_id === 42));
    }
  });

  await t.test('İmzacı kendi iznini başka bottaki personel eşlemesiyle de imzalayamaz', async () => {
    const id = request(3, '2026-12-09');
    await press('izin:onay:' + id, 101);
    answer(await press('izin:imza:' + id, 303), 'err: person cannot be same');
    assert.equal(state(id).signed_at, null);
  });

  await t.test('Bot alanı henüz yazılmamış imzacı kopyası izin botunu bekler', async () => {
    const id = request(2, '2026-12-11');
    service.decideLeaveRequest(id, true, 'Kağan', 'panel');
    assert.equal(service.signerCopy(state(id)).bot, undefined);
    answer(await press('izin:imza:' + id, 303, tg.botFor(2)), 'Bu düğme size ait değil.', 'T_URETIM');
    await press('izin:imza:' + id, 303);
    assert.ok(state(id).signed_at);
  });

  await t.test('İzin dışı düğmeler, erişim kodu, içtima ve saat cevabı işlem yapmaz', async () => {
    for (const data of ['excuse:1', 'fixout:1', 'out:1:2026-12-07', 'outask:1:2026-12-07', 'izin:başka:1']) {
      answer(await press(data, 505), 'Bu düğme bu botta çalışmaz.');
    }
    for (const body of [{ text: 'test-kodu' }, { text: '/start test-kodu' }, { text: '/ictima' },
      { text: '18:00', reply_to_message: { text: 'Saat? #1/2026-12-07' } }, { photo: [] }]) {
      assert.equal(await message(505, body), 'Şile Bezi izin bildirim botu.');
    }
    assert.equal(db.prepare("SELECT count(*) n FROM telegram_subs WHERE bot='izin'").get().n, 0);
  });

  await t.test('/start rolü karşılar ve sohbeti kaydeder, /panel onaycıya geçerli bağlantı verir', async () => {
    for (const [chat, greeting] of [[202, 'İzin talepleri bu sohbete gelir ✓ Panel: /panel'],
      [303, 'İmza bildirimleri bu sohbete gelir ✓'], [404, 'Şile Bezi izin bildirim botu.'],
      [606, 'Şile Bezi izin bildirim botu.']]) {
      assert.equal(await message(chat, { text: '/start' }), greeting);
      assert.deepEqual(db.prepare('SELECT actor,action,detail FROM audit_log ORDER BY id DESC LIMIT 1').get(),
        { actor: 'telegram', action: 'unknown_chat', detail: 'Deneme (' + chat + ') — bot: izin' });
    }
    const link = new URL((await message(101, { text: '/panel' })).split('\n')[1]);
    assert.equal(link.pathname, '/yonetim/giris');
    assert.equal(panel.sessionOf(panel.consume(link.searchParams.get('t'))).name, 'Kağan');
    assert.equal(await message(404, { text: '/panel' }), 'Bu komut yalnız yöneticiler için');
  });

  await t.test('İzin botu gönderemezse (Başlat yok) mesaj lokasyonun eski botundan gider', async () => {
    blocked.add('202'); blocked.add('303');
    try {
      const uretim = tg.botFor(2);
      const id = request(2, '2026-12-15');
      const begin = calls.length;
      await tg.notifyLeaveRequest(id);
      assert.deepEqual(routes(calls.slice(begin), 'sendMessage'), [['101', 'T_IZIN'], ['202', 'T_IZIN'], ['202', 'T_URETIM']]);
      assert.deepEqual(copies(id).map((c) => [c.chat_id, c.bot]).sort(), [['101', 'izin'], ['202', 'uretim']]);
      const approve = await press('izin:onay:' + id, 202, uretim);
      assert.equal(state(id).status, 'approved');
      assert.deepEqual(routes(approve, 'editMessageText'), [['101', 'T_IZIN'], ['202', 'T_URETIM']]);
      assert.deepEqual(routes(approve, 'sendMessage'), [['303', 'T_IZIN'], ['303', 'T_URETIM']]);
      assert.equal(service.signerCopy(state(id)).bot, 'uretim');
      const button = approve.filter((c) => c.method === 'sendMessage').pop().reply_markup.inline_keyboard[0][0].callback_data;
      answer(await press(button, 303), 'Bu düğme size ait değil.');
      const signed = await press(button, 303, uretim);
      assert.ok(state(id).signed_at);
      assert.deepEqual(routes(signed, 'editMessageText'), [['101', 'T_IZIN'], ['202', 'T_URETIM'], ['303', 'T_URETIM']]);
      assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE action='izin_bot_yedek'").get().n, 2);
    } finally { blocked.clear(); }
  });

  await t.test('Geç giriş bildirimleri lokasyon abonelerine kendi botundan gider', async () => {
    for (const id of [1, 2]) {
      await tg.notifyLate(db.prepare('SELECT * FROM employees WHERE id=?').get(id), 1, '2026-12-07T07:00:00Z', 10);
    }
    assert.deepEqual(routes(calls, 'sendMessage'), [['101', 'T_MAIN'], ['303', 'T_MAIN'], ['303', 'T_URETIM']]);
  });

  await t.test('Üç bot da dinlenir, yalnız izin botunun menüsünde tek komut vardır', async (sub) => {
    sub.mock.method(global, 'setTimeout', () => {});
    sub.mock.method(global, 'setInterval', () => {});
    tg.start();
    await new Promise(setImmediate);
    assert.deepEqual(calls.filter((c) => c.method === 'getUpdates').map((c) => c.token).sort(), ['T_IZIN', 'T_MAIN', 'T_URETIM']);
    const menus = calls.filter((c) => c.method === 'setMyCommands');
    assert.equal(menus.length, 3);
    for (const c of menus) {
      const panelCommand = { command: 'panel', description: 'İzin yönetim paneli' };
      assert.deepEqual(c.commands, c.token === 'T_IZIN' ? [panelCommand]
        : [{ command: 'ictima', description: 'Şu an içeride kimler var' }, panelCommand]);
    }
  });

  await t.test('İzin tokenı kaldırılınca lokasyon yönlendirmesi geri gelir, izin kopyası atlanır', async () => {
    delete process.env.TELEGRAM_BOT_TOKEN_IZIN;
    delete require.cache[telegramPath];
    const legacy = require(telegramPath);
    for (const [employee, token] of [[1, 'T_MAIN'], [2, 'T_URETIM']]) {
      const id = request(employee, '2026-12-14');
      const begin = calls.length;
      await legacy.notifyLeaveRequest(id);
      assert.deepEqual(routes(calls.slice(begin), 'sendMessage'), [['101', token], ['202', token]]);
      const old = [...copies(id), { chat_id: '909', bot: 'izin', message_id: 9 }];
      db.prepare('UPDATE leave_requests SET tg_msgs=? WHERE id=?').run(JSON.stringify(old), id);
      const before = calls.length;
      await legacy.updateLeaveMessages(id);
      assert.deepEqual(routes(calls.slice(before), 'editMessageText'), [['101', token], ['202', token]]);
    }
  });
});
