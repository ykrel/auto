'use strict';

/**
 * PDKS Telegram bildirim botu (AI yok, yalnizca bildirim + buton).
 * - Kayit: bota erisim kodunu (TELEGRAM_JOIN_CODE) gonderen sohbet aboneligi alir.
 * - 08:33 yoklamasi: hala gelmeyen aktif personel listesi abonelere gider (pazar haric);
 *   izinli personel ayri bolumde "izinli" etiketiyle listelenir, gelmeyen sayilmaz.
 * - Gec gelen giris yapinca "X geldi (Y dk gec)" + "Mucbir sebep isaretle" butonu.
 *   Ilk basan gecerli; ikinci basana "Ilk kisi secti zaten" denir.
 *   Mucbir isaretli girisin gecikmesi raporda 0 sayilir (maas kesintisine yansimaz).
 * - Erken cikis: mesai bitisinden once cikan olunca aninda bildirim + "Saati duzelt" butonu.
 * - Aksam yoklamasi: mesai bitisinden 5 dk sonra hala cikis yapmayanlar listelenir; her kisi icin
 *   tek dokunusla mesai bitis saati girilir ya da klavye butonuyla baska saat yazilir.
 * - Birden cok lokasyon (2026-10-22, Uretim): yoklamalar lokasyon basina ayri mesajdir, saatleri
 *   lokasyonun mesaisine gore isler. Lokasyonun kendi botu olabilir (env TELEGRAM_BOT_TOKEN_<SLUG>,
 *   orn. TELEGRAM_BOT_TOKEN_URETIM): o lokasyonun bildirimleri yalniz o bottan, o botun abonelerine gider.
 *   Botu olmayan lokasyonlar ana bottan gider. Abonelik her botta ayri (ayni erisim kodu).
 *
 * TELEGRAM_BOT_TOKEN_IZIN tanımlıysa tüm lokasyonların izin ve imza mesajları ile onaycılara giden
 * rapor mesajları izin botundan gider; IZIN_RAPOR_ALICILAR alıcısı kendi yazılı botundan alır. Bu bot izin düğmelerini ve /panel komutunu işler. Eski mesajlar gönderildikleri botla
 * güncellenir. İzin botu bir kişiye gönderemezse (Başlat'a basmamış) mesaj lokasyonun eski botundan
 * gider (sendLeave). Token verilmezse izin bildirimleri mevcut botlardan gönderilir.
 */

const { db, logAction } = require('./db');
const T = require('./time');

const panelAuth = require('./panel-auth');
const service = require('./service');
const belge = require('./belge');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const JOIN_CODE = (process.env.TELEGRAM_JOIN_CODE || '').trim();
const MAIN = { key: 'main', token: TOKEN, location: null, offset: 0 };
const IZIN = { key: 'izin', token: process.env.TELEGRAM_BOT_TOKEN_IZIN || '', location: null, offset: 0 };

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function api(method, payload, bot = MAIN) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${bot.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {})
    });
    return await r.json();
  } catch (e) {
    console.error('telegram api hatasi:', method, e.message);
    return null;
  }
}

// --- Botlar: ana bot + kendi tokeni tanimli lokasyonlarin botlari ---
const locationBots = new Map(); // slug -> bot (offset korunur)

function locationBot(location) {
  if (!location || !location.slug || location.slug.toUpperCase() === 'IZIN') return null;
  const token = process.env['TELEGRAM_BOT_TOKEN_' + location.slug.toUpperCase().replace(/-/g, '_')] || '';
  if (!token) return null;
  let bot = locationBots.get(location.slug);
  if (!bot || bot.token !== token) {
    bot = { key: location.slug, token, location, offset: 0 };
    locationBots.set(location.slug, bot);
  }
  bot.location = location;
  return bot;
}

// Lokasyonun bildirimleri hangi bottan gider (kendi botu yoksa ana bot)
function botFor(locationId) {
  if (!locationId) return MAIN;
  const loc = db.prepare('SELECT * FROM locations WHERE id = ?').get(locationId);
  return locationBot(loc) || MAIN;
}

function leaveBotFor(locationId) {
  return IZIN.token ? IZIN : botFor(locationId);
}

// İzin botu bir sohbete gönderemezse (kişi Başlat'a basmamış: 403/400) aynı mesaj lokasyonun eski
// botundan gider; kopya hangi bottan gittiyse o botla kaydedilir, düğmeler orada çalışır (Yönetici 07.12).
async function sendLeave(chatId, payload, bot, locationId) {
  const sent = await api('sendMessage', { chat_id: chatId, ...payload }, bot);
  if (sent && sent.ok) return { sent, bot };
  if (bot !== IZIN || !sent || ![400, 403].includes(sent.error_code)) return null;
  const fallback = botFor(locationId);
  if (!fallback.token) return null;
  logAction('telegram', 'izin_bot_yedek', `${chatId} — ${sent.error_code} ${sent.description || ''} → bot: ${fallback.key}`);
  const again = await api('sendMessage', { chat_id: chatId, ...payload }, fallback);
  return again && again.ok ? { sent: again, bot: fallback } : null;
}

function botByKey(key) {
  if (key === 'main') return MAIN;
  if (key === 'izin') return IZIN;
  return locationBot(service.getLocationBySlug(key));
}

function allBots() {
  const bots = MAIN.token ? [MAIN] : [];
  if (IZIN.token) bots.push(IZIN);
  for (const loc of db.prepare('SELECT * FROM locations WHERE active = 1').all()) {
    const b = locationBot(loc);
    if (b) bots.push(b);
  }
  return bots;
}

function subscribers(bot) {
  return db.prepare('SELECT * FROM telegram_subs WHERE bot = ?').all(bot.key);
}

async function broadcast(text, inlineKeyboard, locationId) {
  const bot = botFor(locationId);
  if (!bot.token) return;
  const extra = { parse_mode: 'HTML' };
  if (inlineKeyboard) extra.reply_markup = { inline_keyboard: inlineKeyboard };
  for (const s of subscribers(bot)) {
    await api('sendMessage', { chat_id: s.chat_id, text, ...extra }, bot);
  }
}

function leaveRequest(id) {
  return db.prepare(`SELECT r.*, e.name, e.location_id, l.name AS location_name, opener.name AS acan FROM leave_requests r
    JOIN employees e ON e.id = r.employee_id LEFT JOIN employees opener ON opener.id = r.opened_by
    LEFT JOIN locations l ON l.id = e.location_id WHERE r.id = ?`).get(id);
}

function grantDate(day) {
  // Tarihin son eki yılın okunuşuna göre değişir (2026'da, 2027'de, 2030'da).
  const year = Number(day.slice(0, 4));
  const units = ['', 'de', 'de', 'te', 'te', 'te', 'da', 'de', 'de', 'da'];
  const tens = ['de', 'da', 'de', 'da', 'ta', 'de', 'ta', 'te', 'de', 'da'];
  return T.fmtDateTR(day) + "'" + (units[year % 10] || tens[Math.floor(year / 10) % 10]);
}

function leaveBalanceLine(r) {
  if (r.leave_type !== 'yillik') return '';
  try {
    const status = service.annualLeaveStatus(r.employee_id);
    if (!status?.hasOpening) return '';
    const { formatDays } = service;
    let line = `\n🗓 Kalan ${formatDays(status.remaining)} gün`;
    if (status.planned) line += ` (onaylı ileri tarihli ${formatDays(status.planned)})`;
    if (r.status === 'pending') {
      const after = service.afterRequest(status, r);
      line += ` · bu talepten sonra ${formatDays(after.remaining)} gün`;
      if (after.anniversaries.length) {
        const grants = after.anniversaries.map(({ day, grant }) => grantDate(day) + ' +' + formatDays(grant));
        line += ' (' + grants.join(', ') + ' dahil)';
      }
      if (after.remaining < 0) line += ' ⚠️ hakkı aşıyor';
    }
    return line;
  } catch (err) {
    console.error('İzin bakiyesi hesaplanamadı, talep #' + r.id, err.message);
    return '';
  }
}

function leaveText(r) {
  const weekdays = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'];
  const dayLabel = (day) => T.fmtDateTR(day).slice(0, 5) + ' ' + weekdays[T.weekdayOf(day)];
  let text = `${r.kind === 'rapor' ? '📎 Rapor' : '📝 İzin talebi'} #${r.id}\n${r.name} · ${r.location_name || 'Lokasyon belirtilmemiş'}\n` +
    (r.opened_by != null ? `Açan: ${r.acan} (şef)\n` : '') +
    `${dayLabel(r.start_day)} – ${dayLabel(r.end_day)} (${r.work_days} iş günü)\n${service.leaveLabels[r.leave_type]}`;
  text += leaveBalanceLine(r);
  if (r.note) text += '\nNot: ' + r.note;
  if (r.file_ref) text += '\n📎 Rapor ekli';
  if (r.status === 'cancelled') return text + '\n🚫 İptal edildi — ' + (r.decided_by || 'personel');
  if (r.status === 'approved' || r.status === 'rejected') {
    const when = new Date(r.decided_at);
    if (r.status === 'approved' && r.decided_by === service.REPORT_AUTO) {
      return text + `\n✅ Kaydedildi — ${T.fmtDateTR(T.fmtDate(when)).slice(0, 5)} ${T.fmtTime(when)}`;
    }
    const result = r.status === 'approved' ? '✅ Onaylandı' : '❌ Reddedildi';
    text += `\n${result} — ${r.decided_by} ${T.fmtDateTR(T.fmtDate(when)).slice(0, 5)} ${T.fmtTime(when)}`;
    const signer = service.signerCopy(r);
    if (r.status === 'approved' && signer) {
      text += r.signed_at ? `\n✍️ İmzalandı (${signer.name}, ${signatureTime(r.signed_at)})`
        : `\n✍️ İmza bekliyor (${signer.name})`;
    }
  }
  return text;
}

function signatureTime(iso) {
  const date = new Date(iso);
  return T.fmtDateTR(T.fmtDate(date)).slice(0, 5) + ' ' + T.fmtTime(date);
}

function signerMessage(r) {
  let dates = T.fmtDateTR(r.start_day);
  if (r.end_day !== r.start_day) dates += ` – ${T.fmtDateTR(r.end_day)} (${r.work_days} iş günü)`;
  let text = `✍️ İmza · İzin #${r.id}\n${r.name} · ${service.leaveLabels[r.leave_type]}\n${dates}\nİzin defterinde imzalatın.`;
  if (r.signed_at) text += `\n✍️ İmza atıldı — ${r.signed_by.replace(/^telegram:/, '')}, ${signatureTime(r.signed_at)}`;
  if (r.status === 'cancelled') text += `\n🚫 İptal edildi — ${r.decided_by || 'personel'}. İmza gerekmez.`;
  const keyboard = r.status === 'approved' && !r.signed_at ? [[{ text: '✍️ İmza atıldı', callback_data: 'izin:imza:' + r.id }]] : [];
  return { text, reply_markup: { inline_keyboard: keyboard } };
}

function leaveKeyboard(r) {
  const rows = [];
  const url = belge.viewUrl(r.file_ref, 30 * 24 * 3600);
  if (url) rows.push([{ text: '📎 Raporu aç', url }]);
  if (r.status === 'pending') rows.push([{ text: '✅ Onayla', callback_data: 'izin:onay:' + r.id },
    { text: '❌ Reddet', callback_data: 'izin:red:' + r.id }]);
  return rows;
}

async function editLeaveCopy(r, copy) {
  if (copy.message_id == null) return;
  const bot = botByKey(copy.bot);
  if (bot && bot.token) {
    const message = copy.role === 'signer' ? signerMessage(r)
      : { text: leaveText(r), reply_markup: { inline_keyboard: leaveKeyboard(r) } };
    await api('editMessageText', { chat_id: copy.chat_id, message_id: copy.message_id, ...message }, bot);
    const latest = leaveRequest(r.id);
    if (latest && (latest.status !== r.status || latest.signed_at !== r.signed_at)) await editLeaveCopy(latest, copy);
  }
}

async function updateLeaveMessages(id) {
  const r = leaveRequest(id);
  if (r) await Promise.all(JSON.parse(r.tg_msgs).map((copy) => editLeaveCopy(r, copy)));
}

async function notifyLeaveDecision(id) {
  await updateLeaveMessages(id);
  const r = leaveRequest(id);
  const copies = JSON.parse(r.tg_msgs);
  const index = copies.findIndex((copy) => copy.role === 'signer');
  const copy = copies[index];
  if (!copy || copy.message_id != null || r.status !== 'approved' || r.signed_at) return;
  const bot = leaveBotFor(copy.location_id);
  if (!bot.token) return;
  const out = await sendLeave(copy.chat_id, signerMessage(r), bot, copy.location_id);
  if (!out) return;
  // Diğer kopyalar yalnızca sona eklenir. Eşzamanlı kayıtları koruyarak bu kopyayı tamamla.
  Object.assign(copy, { bot: out.bot.key, message_id: out.sent.result.message_id });
  db.prepare('UPDATE leave_requests SET tg_msgs = json_set(tg_msgs, ?, json(?)) WHERE id = ?')
    .run(`$[${index}]`, JSON.stringify(copy), id);
  const latest = leaveRequest(id);
  if (latest.signed_at || latest.status !== 'approved') await editLeaveCopy(latest, copy);
}

async function notifyLeaveRequest(id) {
  const r = leaveRequest(id);
  const bot = leaveBotFor(r.location_id);
  if (!bot.token) return;
  const keyboard = leaveKeyboard(r);
  const approvers = [...panelAuth.approvers()];
  const targets = approvers.map((chatId) => ({ chatId, bot }));
  if (r.kind === 'rapor') {
    // Rapor alıcısı her zaman yapılandırmadaki botundan alır (Aslı eski bottan, Kağan 07.12);
    // izin botundan alması istenirse IZIN_RAPOR_ALICILAR'da bot alanı 'izin' yazılır.
    for (const recipient of service.reportRecipients()) {
      if (approvers.includes(recipient.chat_id)) continue;
      const via = botByKey(recipient.bot);
      if (via && via.token) targets.push({ chatId: recipient.chat_id, bot: via, role: 'rapor', name: recipient.name });
    }
  }
  await Promise.all(targets.map(async (target) => {
    const out = await sendLeave(target.chatId, { text: leaveText(r), reply_markup: { inline_keyboard: keyboard } }, target.bot, r.location_id);
    if (!out) return;
    const copy = { chat_id: target.chatId, bot: out.bot.key, message_id: out.sent.result.message_id,
      ...(target.role ? { role: target.role, name: target.name } : {}) };
    db.prepare("UPDATE leave_requests SET tg_msgs = json_insert(tg_msgs, '$[#]', json(?)) WHERE id = ?").run(JSON.stringify(copy), id);
    // Gonderim surerken panelden veya diger kopyadan karar verilmis olabilir.
    const current = leaveRequest(id);
    if (current.status !== r.status) await editLeaveCopy(current, copy);
  }));
}

// Kağan 14.12: izinliyken giriş yapanın o günkü izni iptal edilir (service.cancelLeaveOnArrival);
// onaycılara izin botundan bilgi gider. Talep defterde imzalıysa imzacıya da gider (defter düzeltilsin).
async function notifyLeaveArrival(employee, info, ts) {
  const bot = leaveBotFor(employee.location_id);
  if (!bot.token || !info) return;
  const dayShort = T.fmtDateTR(info.day).slice(0, 5);
  const when = `${dayShort} ${T.fmtTime(new Date(ts))}`;
  const r = info.requestId ? leaveRequest(info.requestId) : null;
  let text;
  if (info.report) {
    text = `⚠️ ${employee.name} raporluyken giriş yaptı — ${when}\nRapor günü olduğu gibi kaldı.`;
  } else {
    const label = service.leaveLabels[info.type] || 'İzin';
    text = `ℹ️ ${employee.name} izinliyken giriş yaptı — ${when}\n${dayShort} ${label.toLocaleLowerCase('tr')} günü iptal edildi.`;
    if (r) {
      if (info.cancelled) text += `\nİzin #${r.id} tamamen iptal oldu.`;
      else {
        const range = r.start_day === r.end_day ? T.fmtDateTR(r.start_day).slice(0, 5)
          : `${T.fmtDateTR(r.start_day).slice(0, 5)} – ${T.fmtDateTR(r.end_day).slice(0, 5)}`;
        text += `\nİzin #${r.id} artık ${range} (${r.work_days} iş günü).`;
      }
      text += leaveBalanceLine(r);
      if (info.signed) text += '\n✍️ Defterde imzalı; defterde de düzeltilmeli.';
    }
  }
  const chats = [...panelAuth.approvers()];
  const signer = r && info.signed ? service.signerCopy(r) : null;
  if (signer && !chats.includes(String(signer.chat_id))) chats.push(String(signer.chat_id));
  await Promise.all(chats.map((chatId) => sendLeave(chatId, { text }, bot, employee.location_id)));
  if (r) await updateLeaveMessages(r.id);
}

// --- Lokasyon yardimcilari ---
// Aktif personeli olan acik lokasyonlar (yoklamalar bunlar icin gider)
function activeLocations() {
  return db
    .prepare(
      `SELECT DISTINCT l.* FROM locations l JOIN employees e ON e.location_id = l.id
       WHERE l.active = 1 AND e.status = 'active' ORDER BY l.id`
    )
    .all();
}

function locationOf(employee) {
  return employee && employee.location_id
    ? db.prepare('SELECT * FROM locations WHERE id = ?').get(employee.location_id)
    : null;
}

// Ana botu birden cok lokasyon paylasiyorsa mesaja " · <lokasyon>" eklenir. Tek lokasyonda ya da
// lokasyonun kendi botu varsa (bot adi zaten soyler) metin eskisi gibi kalir.
function locTag(location) {
  if (!location || locationBot(location)) return '';
  const shared = activeLocations().filter((l) => !locationBot(l));
  if (shared.length < 2) return '';
  return ' · ' + esc(location.name);
}

// Yoklama o gun o lokasyon icin gonderildi mi? (Eski kayitlar detail = gun: tum lokasyonlar icin sayilir)
function reportSent(action, day, locationId) {
  return !!db
    .prepare('SELECT 1 FROM audit_log WHERE action = ? AND (detail = ? OR detail = ?) LIMIT 1')
    .get(action, day, `${day} #${locationId || 0}`);
}

// --- Gec gelen bildirimi ---
async function notifyLate(employee, checkinId, ts, lateMinutes) {
  const text = `⏰ <b>${esc(employee.name)}</b> geldi — giriş ${T.fmtTime(new Date(ts))} (${lateMinutes} dk geç)${locTag(locationOf(employee))}`;
  await broadcast(text, [[{ text: 'Mücbir sebep işaretle', callback_data: 'excuse:' + checkinId }]], employee.location_id);
}

// --- Yoklamadan sonra gelen / cikan bildirimi ---
// 08:33 yoklamasinda "gelmedi" gorunup sonradan (tolerans icinde, gec sayilmadan) gelen kisi icin.
async function notifyArrivedAfterReport(employee, ts) {
  await broadcast(
    `✅ <b>${esc(employee.name)}</b> geldi — giriş ${T.fmtTime(new Date(ts))} (yoklamadan sonra)${locTag(locationOf(employee))}`,
    null,
    employee.location_id
  );
}

// Aksam yoklamasinda "cikis okutmayan" listesindeyken sonradan QR ile cikan kisi icin.
async function notifyLeftAfterReport(employee, ts) {
  await broadcast(
    `🚪 <b>${esc(employee.name)}</b> çıkış yaptı — ${T.fmtTime(new Date(ts))} (akşam yoklamasından sonra)${locTag(locationOf(employee))}`,
    null,
    employee.location_id
  );
}

// --- Gun ici geri donus: cikis okuttuktan sonra yeniden giris (Kagan 22.10: gun icinde giren cikan bilinsin) ---
async function notifyReturned(employee, ts, outTs) {
  const dk = T.minutesBetween(outTs, ts);
  await broadcast(
    `↩️ <b>${esc(employee.name)}</b> geri geldi — ${T.fmtTime(new Date(ts))} (çıkış ${T.fmtTime(new Date(outTs))}, ${dk} dk dışarıda)${locTag(locationOf(employee))}`,
    null,
    employee.location_id
  );
}

// --- Erken cikis bildirimi ---
async function notifyEarlyExit(employee, checkin, shiftEnd, earlyMinutes) {
  const text =
    `🚪 <b>${esc(employee.name)}</b> çıkış yaptı — ${T.fmtTime(new Date(checkin.ts))}${locTag(locationOf(employee))}\n` +
    `Mesai bitişi ${shiftEnd}, <b>${earlyMinutes} dk erken</b>.`;
  await broadcast(text, [[{ text: '🕐 Saati düzelt', callback_data: 'fixout:' + checkin.id }]], employee.location_id);
}

// --- Telegram'dan cikis kaydi yazma/duzeltme ---
// Cikisi hic olmayan gune yeni kayit ekler.
function addExit(employeeId, day, hhmm, who) {
  const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(employeeId);
  if (!emp) return { ok: false, msg: 'Personel bulunamadı.' };
  const range = T.businessDayRange(day);
  const last = db
    .prepare('SELECT * FROM checkins WHERE employee_id = ? AND ts >= ? AND ts < ? ORDER BY ts DESC, id DESC LIMIT 1')
    .get(employeeId, range.start, range.end);
  if (!last) return { ok: false, msg: `${emp.name} o gün hiç giriş yapmamış — panelden girilmeli.` };
  if (last.type === 'out') {
    return { ok: false, msg: `${emp.name} için çıkış zaten var (${T.fmtTime(new Date(last.ts))}).` };
  }
  const when = T.dayTimeUtc(day, hhmm);
  if (!when) return { ok: false, msg: 'Saat geçersiz.' };
  if (when.getTime() <= new Date(last.ts).getTime()) {
    return { ok: false, msg: `Çıkış, girişten (${T.fmtTime(new Date(last.ts))}) sonra olmalı.` };
  }
  const now = new Date().toISOString();
  const res = db
    .prepare(
      `INSERT INTO checkins (employee_id, location_id, type, ts, business_day, flagged, flag_reason, source, created_at, edited_by, edited_at)
       VALUES (?, ?, 'out', ?, ?, 0, NULL, 'manual', ?, ?, ?)`
    )
    .run(employeeId, emp.location_id, when.toISOString(), T.businessDay(when), now, 'telegram:' + who, now);
  logAction('telegram', 'checkin_manual_add', `personel #${employeeId} out ${T.fmtDateTime(when)} — ${who}`);
  return { ok: true, id: res.lastInsertRowid, msg: `✓ ${emp.name} — ${T.fmtDateTR(day)} çıkış ${hhmm} kaydedildi.` };
}

// Var olan cikis kaydinin saatini degistirir (erken cikis duzeltmesi).
function fixExit(checkinId, hhmm, who) {
  const row = db
    .prepare('SELECT c.*, e.name AS emp_name FROM checkins c JOIN employees e ON e.id = c.employee_id WHERE c.id = ?')
    .get(checkinId);
  if (!row) return { ok: false, msg: 'Kayıt bulunamadı.' };
  if (row.type !== 'out') return { ok: false, msg: 'Bu bir çıkış kaydı değil.' };
  const when = T.dayTimeUtc(row.business_day, hhmm);
  if (!when) return { ok: false, msg: 'Saat geçersiz.' };
  const range = T.businessDayRange(row.business_day);
  const prevIn = db
    .prepare("SELECT * FROM checkins WHERE employee_id = ? AND type = 'in' AND ts >= ? AND ts < ? AND ts < ? ORDER BY ts DESC LIMIT 1")
    .get(row.employee_id, range.start, range.end, row.ts);
  if (prevIn && when.getTime() <= new Date(prevIn.ts).getTime()) {
    return { ok: false, msg: `Çıkış, girişten (${T.fmtTime(new Date(prevIn.ts))}) sonra olmalı.` };
  }
  const eski = T.fmtTime(new Date(row.ts));
  const now = new Date().toISOString();
  db.prepare("UPDATE checkins SET ts = ?, business_day = ?, edited_by = ?, edited_at = ? WHERE id = ?")
    .run(when.toISOString(), T.businessDay(when), 'telegram:' + who, now, row.id);
  logAction('telegram', 'checkin_edit', `kayit #${row.id}: ${eski} -> ${hhmm} (out) — ${who}`);
  return { ok: true, msg: `✓ ${row.emp_name} — ${T.fmtDateTR(row.business_day)} çıkış ${eski} → <b>${hhmm}</b> düzeltildi.` };
}

// --- Cihaz bildirimleri (otomatik cihaz onayi, 2026-09-09) ---
async function notifyDeviceAdded(employee, label, activeCount) {
  await broadcast(
    `📱 <b>${esc(employee.name)}</b> yeni cihaz ekledi (${esc(label)}) — aktif cihaz: ${activeCount}`,
    null,
    employee.location_id
  );
}

async function notifyDeviceHeld(employee, label, reason) {
  await broadcast(
    `⏸ <b>${esc(employee.name)}</b> cihaz talebi onaya düştü (${esc(label)}): ${esc(reason)}. Panel → Personel.`,
    null,
    employee.location_id
  );
}

async function notifySharedDevice(employee, others, label) {
  await broadcast(
    `⚠️ <b>Ortak telefon:</b> ${esc(employee.name)} okuttu (${esc(label)}); aynı telefon şu personelde de kayıtlı: <b>${esc(others.join(', '))}</b>`,
    null,
    employee.location_id
  );
}

// --- Gelen mesaj / buton islemleri ---
function whoOf(from) {
  return (from && (from.first_name || from.username)) || 'biri';
}

// Abone personele bagliysa (telegram_subs.employee_id) kendi kaydi uzerinde islem yapamaz.
// Uyari bilerek kisa ve sistem mesaji gibi (Kagan 24.10).
const SELF_ERROR = 'err: person cannot be same';

function isSelf(chatId, bot, employeeId) {
  if (!chatId || !employeeId) return false;
  if (bot.key === 'izin') {
    return !!db.prepare('SELECT 1 FROM telegram_subs WHERE chat_id = ? AND employee_id = ? LIMIT 1')
      .get(String(chatId), Number(employeeId));
  }
  const sub = db.prepare('SELECT employee_id FROM telegram_subs WHERE chat_id = ? AND bot = ?').get(String(chatId), bot.key);
  return !!(sub && sub.employee_id && sub.employee_id === Number(employeeId));
}

// Saat soran mesaj: cevabi yakalayabilmek icin metne kayit isareti gomulur
//   "@<checkinId>"        -> var olan cikisin saatini duzelt
//   "#<empId>/<gun>"      -> o gune cikis kaydi ekle
async function askTime(chatId, text, bot = MAIN) {
  return api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: { force_reply: true } }, bot);
}

const markLeaveSigned = db.transaction((id, chatId, from, bot) => {
  const r = leaveRequest(id);
  const signer = r && service.signerCopy(r);
  const chat = String(chatId);
  if (!from || (signer && (signer.chat_id !== chat || (chatId > 0 && String(from.id) !== chat) ||
      (signer.bot || leaveBotFor(signer.location_id).key) !== bot.key))) return 'Bu düğme size ait değil.';
  if (!r || r.status !== 'approved') return 'Bu izin artık geçerli değil.';
  if (!signer) return 'Bu düğme size ait değil.';
  if (isSelf(chat, bot, r.employee_id) || (chatId < 0 && isSelf(from.id, bot, r.employee_id))) return SELF_ERROR;
  if (r.signed_at) return 'Zaten işaretlendi.';
  const name = from.first_name || from.username || signer.name;
  const actor = 'telegram:' + name;
  db.prepare('UPDATE leave_requests SET signed_at = ?, signed_by = ? WHERE id = ?')
    .run(new Date().toISOString(), actor, id);
  logAction(actor, 'leave_signed', 'talep #' + id);
  return null;
}).immediate;

async function handleCallback(cq, bot = MAIN) {
  const data = cq.data || '';
  const who = whoOf(cq.from);
  const chatId = cq.message && cq.message.chat && cq.message.chat.id;
  let m;

  if ((m = /^izin:imza:(\d+)$/.exec(data))) {
    const answer = (text) => api('answerCallbackQuery', { callback_query_id: cq.id, text }, bot);
    const id = Number(m[1]);
    const error = markLeaveSigned(id, chatId, cq.from, bot);
    if (error) return answer(error);
    await Promise.all([answer('İmza atıldı.'), updateLeaveMessages(id)]);
    return;
  }

  if ((m = /^izin:(onay|red):(\d+)$/.exec(data))) {
    const chat = String(chatId);
    const answer = (text) => api('answerCallbackQuery', { callback_query_id: cq.id, text }, bot);
    if (!panelAuth.approvers().has(chat) || String(cq.from && cq.from.id) !== chat) return answer('Bu işlem için yetkiniz yok');
    const name = panelAuth.approverName(chat, bot.key);
    const id = Number(m[2]);
    const approve = m[1] === 'onay';
    const result = service.decideLeaveRequest(id, approve, name, 'telegram');
    if (!result.ok) return answer(result.already ? 'Bu talebe zaten karar verildi — ' + result.already.decided_by : 'Talep bulunamadı.');
    await Promise.all([answer(approve ? 'Onaylandı' : 'Reddedildi'), notifyLeaveDecision(id)]);
    return null;
  }

  if (bot.key === 'izin') {
    return api('answerCallbackQuery', { callback_query_id: cq.id, text: 'Bu düğme bu botta çalışmaz.' }, bot);
  }

  if ((m = /^excuse:(\d+)$/.exec(data))) {
    const row = db.prepare('SELECT * FROM checkins WHERE id = ?').get(Number(m[1]));
    if (!row) return api('answerCallbackQuery', { callback_query_id: cq.id, text: 'Kayıt bulunamadı.' }, bot);
    if (isSelf(chatId, bot, row.employee_id)) return api('answerCallbackQuery', { callback_query_id: cq.id, text: SELF_ERROR }, bot);
    if (row.excused) {
      return api(
        'answerCallbackQuery',
        { callback_query_id: cq.id, text: `İlk kişi seçti zaten (${row.excused_by || 'bilinmiyor'}).`, show_alert: true },
        bot
      );
    }
    db.prepare('UPDATE checkins SET excused = 1, excused_by = ? WHERE id = ?').run(who, row.id);
    logAction('telegram', 'late_excused', `kayit #${row.id} mucbir — ${who}`);
    await api('answerCallbackQuery', { callback_query_id: cq.id, text: 'Mücbir sebep işaretlendi ✓' }, bot);
    if (cq.message) {
      await api(
        'editMessageText',
        {
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: (cq.message.text || '') + `\n✅ Mücbir sebep işaretlendi — ${who}.`
        },
        bot
      );
    }
    return null;
  }

  // Erken cikisin saatini duzelt
  if ((m = /^fixout:(\d+)$/.exec(data))) {
    const row = db
      .prepare('SELECT c.*, e.name AS emp_name FROM checkins c JOIN employees e ON e.id = c.employee_id WHERE c.id = ?')
      .get(Number(m[1]));
    if (!row) return api('answerCallbackQuery', { callback_query_id: cq.id, text: 'Kayıt bulunamadı.' }, bot);
    if (isSelf(chatId, bot, row.employee_id)) return api('answerCallbackQuery', { callback_query_id: cq.id, text: SELF_ERROR }, bot);
    await api('answerCallbackQuery', { callback_query_id: cq.id }, bot);
    return askTime(
      chatId,
      `🕐 <b>${esc(row.emp_name)}</b> — ${T.fmtDateTR(row.business_day)} çıkışı şu an <b>${T.fmtTime(new Date(row.ts))}</b>.\n` +
        `Doğru saati yazın (örn. 18:30). @${row.id}`,
      bot
    );
  }

  // Cikis yapmayana tek dokunusla mesai bitis saati
  if ((m = /^out:(\d+):(\d{4}-\d{2}-\d{2})$/.exec(data))) {
    const day = m[2];
    if (isSelf(chatId, bot, m[1])) return api('answerCallbackQuery', { callback_query_id: cq.id, text: SELF_ERROR }, bot);
    const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(Number(m[1]));
    const r = addExit(Number(m[1]), day, T.shiftEndFor(day, locationOf(emp)), who);
    await api(
      'answerCallbackQuery',
      { callback_query_id: cq.id, text: r.msg.replace(/<[^>]+>/g, ''), show_alert: !r.ok },
      bot
    );
    if (r.ok && chatId) await api('sendMessage', { chat_id: chatId, text: r.msg + ` (${who})`, parse_mode: 'HTML' }, bot);
    return null;
  }

  // Cikis yapmayana elle saat
  if ((m = /^outask:(\d+):(\d{4}-\d{2}-\d{2})$/.exec(data))) {
    const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(Number(m[1]));
    if (!emp) return api('answerCallbackQuery', { callback_query_id: cq.id, text: 'Personel bulunamadı.' }, bot);
    if (isSelf(chatId, bot, emp.id)) return api('answerCallbackQuery', { callback_query_id: cq.id, text: SELF_ERROR }, bot);
    const day = m[2];
    await api('answerCallbackQuery', { callback_query_id: cq.id }, bot);
    return askTime(
      chatId,
      `🕐 <b>${esc(emp.name)}</b> — ${T.fmtDateTR(day)} çıkış saatini yazın.\n` +
        `Mesai bitişi ${T.shiftEndFor(day, locationOf(emp))}. #${emp.id}/${day}`,
      bot
    );
  }

  return api('answerCallbackQuery', { callback_query_id: cq.id }, bot);
}

// force_reply ile sorulan saate gelen cevap
async function handleTimeReply(u, bot = MAIN) {
  const src = (u.message.reply_to_message && u.message.reply_to_message.text) || '';
  const fix = /@(\d+)/.exec(src);
  const add = /#(\d+)\/(\d{4}-\d{2}-\d{2})/.exec(src);
  if (!fix && !add) return false;
  const chatId = String(u.message.chat.id);
  const hhmm = T.parseHM(u.message.text);
  if (!hhmm) {
    await api('sendMessage', { chat_id: chatId, text: 'Saati anlayamadım. Örnek: 18:30' }, bot);
    return true;
  }
  const who = whoOf(u.message.from);
  const hedef = fix
    ? (db.prepare('SELECT employee_id FROM checkins WHERE id = ?').get(Number(fix[1])) || {}).employee_id
    : Number(add[1]);
  if (isSelf(chatId, bot, hedef)) {
    await api('sendMessage', { chat_id: chatId, text: SELF_ERROR }, bot);
    return true;
  }
  const r = fix ? fixExit(Number(fix[1]), hhmm, who) : addExit(Number(add[1]), add[2], hhmm, who);
  await api('sendMessage', { chat_id: chatId, text: r.ok ? r.msg + ` (${who})` : '⚠️ ' + r.msg, parse_mode: 'HTML' }, bot);
  return true;
}

function logUnknownChat(from, chatId, bot) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || '-';
  logAction('telegram', 'unknown_chat', `${name} (${chatId}) — bot: ${bot.key}`);
}

function leaveGreeting(chatId) {
  if (panelAuth.approvers().has(chatId)) return 'İzin talepleri bu sohbete gelir ✓ Panel: /panel';
  if (service.configuredSigners().some((s) => s.chat_id === chatId)) return 'İmza bildirimleri bu sohbete gelir ✓';
  if (service.reportRecipients().some((r) => r.chat_id === chatId && r.bot === IZIN.key)) return 'Rapor bildirimleri bu sohbete gelir ✓';
  return 'Şile Bezi izin bildirim botu.';
}

async function handleUpdate(u, bot = MAIN) {
  if (u.callback_query) return handleCallback(u.callback_query, bot);

  if (u.message && u.message.chat && (typeof u.message.text === 'string' || bot.key === 'izin')) {
    const chatId = String(u.message.chat.id);
    const text = (u.message.text || '').trim();
    if (/^\/panel(@\w+)?$/i.test(text)) {
      let message = 'Bu komut yalnız yöneticiler için';
      if (panelAuth.approvers().has(chatId) && String(u.message.from && u.message.from.id) === chatId) {
        const link = panelAuth.issueLink(chatId, panelAuth.approverName(chatId, bot.key));
        message = 'Yönetici paneli (10 dakika geçerli, tek kullanımlık)\n' + link;
      }
      return api('sendMessage', { chat_id: chatId, text: message, link_preview_options: { is_disabled: true } }, bot);
    }
    if (bot.key === 'izin') {
      logUnknownChat(u.message.from || {}, chatId, bot);
      return api('sendMessage', { chat_id: chatId, text: leaveGreeting(chatId) }, bot);
    }
    if (u.message.reply_to_message && (await handleTimeReply(u, bot))) return null;
    const known = db.prepare('SELECT 1 FROM telegram_subs WHERE chat_id = ? AND bot = ?').get(chatId, bot.key);
    if (known && ICTIMA_RE.test(text)) {
      return api('sendMessage', { chat_id: chatId, text: ictimaText(bot), parse_mode: 'HTML' }, bot);
    }
    if (known) {
      return api(
        'sendMessage',
        {
          chat_id: chatId,
          text: 'Kayıtlısınız ✓ Bildirimler otomatik gelir; mesaj yazmanız gerekmez.\nŞu an içeride kimler var: /ictima'
        },
        bot
      );
    }
    const aday = text.replace(/^\/start\s*/i, '').trim();
    if (JOIN_CODE && (aday === JOIN_CODE || text === JOIN_CODE)) {
      const from = u.message.from || {};
      const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || chatId;
      const yer = bot.location ? ` (${bot.location.name})` : '';
      db.prepare('INSERT OR REPLACE INTO telegram_subs (chat_id, bot, name, created_at) VALUES (?, ?, ?, ?)')
        .run(chatId, bot.key, name, new Date().toISOString());
      logAction('telegram', 'sub_added', `${name} (${chatId}) — bot: ${bot.key}`);
      return api(
        'sendMessage',
        {
          chat_id: chatId,
          text:
            `Kayıt tamam, ${name} ✓\nPDKS bildirimleri${yer} bu sohbete gelecek:\n` +
            `• Sabah yoklaması (gelmeyenler)\n• Geç gelen personel + mücbir sebep butonu\n` +
            `• Erken çıkan personel + saat düzeltme\n• Akşam yoklaması (çıkış okutmayanlar)\n` +
            `İstediğiniz an içeride kimler var: /ictima`
        },
        bot
      );
    }
    if (service.reportRecipients().some((x) => x.chat_id === chatId && x.bot === bot.key)) {
      return api('sendMessage', { chat_id: chatId, text: 'Rapor bildirimleri bu sohbete gelir ✓ Mesaj yazmanız gerekmez.' }, bot);
    }
    // Rapor alıcısı gibi abone olmayan sohbetlerin kimliği buradan bulunur.
    logUnknownChat(u.message.from || {}, chatId, bot);
    return api(
      'sendMessage',
      { chat_id: chatId, text: 'PDKS bildirim botu. Kayıt olmak için erişim kodunu gönderin.' },
      bot
    );
  }
  return null;
}

// --- /ictima: o an iceride kimler var (Kagan 06.11). Telegram komut adinda yalniz a-z kabul ettigi icin
// menude /ictima; elle yazilan /içtima, /iştima ve noktasiz "içtima" da calisir. Yalniz abonelere cevap verir.
// Botun lokasyonlari: lokasyon botuysa kendi lokasyonu, ana botsa kendi botu olmayan lokasyonlar ---
const ICTIMA_RE = /^\/?(ictima|içtima|iştima|istima)(@\w+)?$/i;

function botLocations(bot) {
  if (bot.location) return [bot.location];
  return activeLocations().filter((l) => !locationBot(l));
}

function ictimaText(bot, now = new Date()) {
  const service = require('./service');
  const day = T.businessDay(now);
  const parts = botLocations(bot).map((loc) => {
    const ov = service.dayOverview(day, loc.id);
    const yer = bot.location ? '' : locTag(loc);
    let t = `🪖 <b>İçtima ${T.fmtTime(now)}</b>${yer} — içeride ${ov.present.length} kişi`;
    if (ov.present.length) {
      t += ':\n' + ov.present.map((r) => `• ${esc(r.employee.name)} — giriş ${r.inTime || '—'}`).join('\n');
    }
    if (ov.left.length) {
      t += `\n\n🚪 <b>Çıktı</b> (${ov.left.length}):\n` +
        ov.left.map((r) => `• ${esc(r.employee.name)} — ${r.outTime || '—'}`).join('\n');
    }
    if (ov.absent.length) {
      t += `\n\n❌ <b>Gelmedi</b> (${ov.absent.length}):\n` + ov.absent.map((r) => '• ' + esc(r.employee.name)).join('\n');
    }
    if (ov.onLeave.length) {
      t += `\n\n🏖 <b>İzinli</b> (${ov.onLeave.length}):\n` + ov.onLeave.map((r) => '• ' + esc(r.employee.name)).join('\n');
    }
    return t;
  });
  return parts.length ? parts.join('\n\n— — —\n\n') : '🪖 İçtima: bu botun lokasyonunda aktif personel yok.';
}

// Komut menusu (botun "/" listesinde gorunur)
function setCommands(bot) {
  const commands = [{ command: 'panel', description: 'İzin yönetim paneli' }];
  if (bot.key !== 'izin') commands.unshift({ command: 'ictima', description: 'Şu an içeride kimler var' });
  return api('setMyCommands', { commands }, bot);
}

// --- Uzun sorgulama dongusu ---
// Her bot kendi dongusunde dinlenir; butonlar ve cevaplar geldigi bottan yanitlanir.
async function poll(bot) {
  const r = await api('getUpdates', { timeout: 25, offset: bot.offset, allowed_updates: ['message', 'callback_query'] }, bot);
  if (r && r.ok) {
    for (const u of r.result) {
      bot.offset = u.update_id + 1;
      try { await handleUpdate(u, bot); } catch (e) { console.error('telegram update hatasi:', bot.key, e.message); }
    }
  }
  setTimeout(() => poll(bot), r && r.ok ? 300 : 5000);
}

// --- Sabah yoklamasi: lokasyon basina, mesai baslangici + 3 dk (Merkez 08:33). Lokasyonun calismadigi
// gun (pazar, cumartesi calismayan bina) gitmez; gunde bir kez, tekrar deploy'da mukerrer gondermez ---
const MORNING_DELAY_MIN = 3;

function morningTick() {
  const now = new Date();
  const hm = T.fmtTime(now);
  const day = T.businessDay(now);
  const service = require('./service');
  for (const loc of activeLocations()) {
    if (!T.worksOn(day, loc)) continue;
    const trigger = T.addMinutesHM(loc.shift_start || '08:30', MORNING_DELAY_MIN);
    // Gec acilan konteyner ogleden sonra eski yoklamayi atmasin diye ust sinir
    if (hm < trigger || hm > T.addMinutesHM(trigger, 240)) continue;
    if (reportSent('morning_report', day, loc.id)) continue;
    logAction('telegram', 'morning_report', `${day} #${loc.id}`);
    const text = morningText(service.dayOverview(day, loc.id), loc, trigger);
    broadcast(text, null, loc.id).catch((e) => console.error('yoklama gonderilemedi:', e.message));
  }
}

// Yoklama metni: gelmeyenler (aranacaklar) + izinliler ayri, "izinli" etiketiyle
function morningText(ov, location, trigger = '08:33') {
  const yok = ov.absent.map((r) => r.employee.name);
  const izin = (ov.onLeave || []).map((r) => {
    const label = r.leaveType === 'rapor' ? 'raporlu' : (service.leaveLabels[r.leaveType] || 'izinli').toLocaleLowerCase('tr');
    return '• ' + esc(r.employee.name) + ' — ' + label;
  });
  const baslik = `📋 <b>${trigger} yoklaması</b>${locTag(location)}`;
  let text = yok.length
    ? `${baslik} — henüz gelmeyenler (${yok.length}):\n` + yok.map((n) => '• ' + esc(n)).join('\n')
    : `${baslik} — ${izin.length ? 'izinliler hariç ' : ''}herkes geldi ✅`;
  if (izin.length) {
    text += `\n\n🏖 <b>İzinli</b> (${izin.length}):\n` + izin.join('\n');
  }
  return text;
}

// --- Aksam yoklamasi: lokasyon basina mesai bitisi + 5 dk, hala cikis yapmayanlar (gunde bir kez) ---
function eveningTick() {
  const now = new Date();
  const day = T.businessDay(now);
  const hm = T.fmtTime(now);
  const service = require('./service');
  for (const loc of activeLocations()) {
    if (!T.worksOn(day, loc)) continue;
    const end = T.shiftEndFor(day, loc);
    // Lokasyonun kendi aksam yoklama saati varsa o (hafta ici), yoksa mesai bitisi + 5 dk
    // Yarim gun tatilde (arife) yoklama tatil bitisinden 5 dk sonra
    const halfDay = !!(T.holidayFor(day, loc) || {}).shift_end;
    const trigger = loc.evening_at && T.weekdayOf(day) !== 6 && !halfDay ? loc.evening_at : T.addMinutesHM(end, 5);
    // Gec baslayan konteyner gece yarisi eski gunun raporunu atmasin diye ust sinir
    if (hm < trigger || hm > T.addMinutesHM(trigger, 180)) continue;
    if (reportSent('evening_report', day, loc.id)) continue;
    logAction('telegram', 'evening_report', `${day} #${loc.id}`);
    eveningSend(service.dayOverview(day, loc.id), day, end, trigger, loc).catch((e) =>
      console.error('aksam yoklamasi gonderilemedi:', e.message)
    );
  }
}

const EVENING_MAX_BUTTONS = 40; // satir basina 2 dugme; Telegram siniri 100 dugme

async function eveningSend(ov, day, end, trigger, location) {
  const locId = location ? location.id : null;
  const baslik = `🌙 <b>${trigger} akşam yoklaması</b>${locTag(location)}`;
  const inside = ov.present;
  const girdi = inside.length + ov.left.length; // bugun giris yapanlar
  if (!girdi) {
    await broadcast(`${baslik} — bugün giriş yapan olmadı`, null, locId);
    return;
  }
  if (!inside.length) {
    await broadcast(`${baslik} — giriş yapan herkes çıkış yaptı ✅ (${girdi} kişi)`, null, locId);
    return;
  }
  const lines = inside.map((r) => `• <b>${esc(r.employee.name)}</b> — giriş ${r.inTime || '—'}`);
  const text =
    `${baslik} — giriş yapan ${girdi} kişiden ${inside.length} kişi çıkış okutmadı:\n` +
    lines.join('\n') +
    `\n\nİsme basınca çıkış <b>${end}</b> olarak kaydedilir; başka saat için ⌨ düğmesini kullanın.`;
  const kb = inside.slice(0, EVENING_MAX_BUTTONS).map((r) => [
    { text: `${r.employee.name} → ${end}`, callback_data: `out:${r.employee.id}:${day}` },
    { text: '⌨', callback_data: `outask:${r.employee.id}:${day}` }
  ]);
  await broadcast(text, kb, locId);
}

function start() {
  const bots = allBots();
  if (!bots.length) {
    console.log('Telegram botu kapali (TELEGRAM_BOT_TOKEN yok).');
    return;
  }
  for (const bot of bots) {
    setCommands(bot);
    poll(bot);
  }
  if (bots.some((bot) => bot.key !== 'izin')) {
    setInterval(morningTick, 30000);
    setInterval(eveningTick, 30000);
  }
  console.log(`Telegram botu aktif (bildirim + mucbir/cikis butonlari): ${bots.map((b) => b.key).join(', ')}`);
}

module.exports = {
  notifyLeaveDecision,
  notifyLeaveArrival,
  start,
  notifyLeaveRequest,
  updateLeaveMessages,
  notifyLate,
  notifyArrivedAfterReport,
  notifyLeftAfterReport,
  notifyReturned,
  handleUpdate,
  eveningSend,
  notifyEarlyExit,
  morningText,
  ictimaText,
  morningTick,
  eveningTick,
  addExit,
  fixExit,
  notifyDeviceAdded,
  notifyDeviceHeld,
  notifySharedDevice,
  reportSent,
  activeLocations,
  leaveBotFor,
  botFor
};
