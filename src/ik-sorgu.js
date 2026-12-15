'use strict';

// İK MCP'si (ik-belge, DL380) için salt okuma sorgu ucu (Kağan 08.12, Yönetici #1162).
// POST /api/ik/sorgu, gövde {arac, ...}; X-Ik-Zaman + X-Ik-Nonce + X-Ik-Imza = HMAC-SHA256(IK_BELGE_SECRET,
// 'sorgu.<zaman>.<nonce>.' + gövde). Nonce tek kullanımlık (10 dk bellekte), zaman ±5 dk.
// 'kayit.' önekli belge çağrısından ayrı önek: biri diğerinin yerine kullanılamaz. Hiçbir şey yazılmaz.
// Dönen veri: ad, lokasyon, saatler, izin türü ve tarihleri. Telefon, açıklama, belge ve maaş DÖNMEZ.

const crypto = require('crypto');
const { db } = require('./db');
const service = require('./service');
const T = require('./time');

const MAX_RANGE_DAYS = 93;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const seen = new Map(); // nonce → bitiş (ms)

function verify(zaman, nonce, imza, raw) {
  const secret = process.env.IK_BELGE_SECRET;
  if (!secret || typeof zaman !== 'string' || !/^\d+$/.test(zaman) ||
      Math.abs(Math.floor(Date.now() / 1000) - Number(zaman)) > 300 ||
      typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce) ||
      typeof imza !== 'string' || !/^[a-fA-F0-9]{64}$/.test(imza)) return false;
  const want = crypto.createHmac('sha256', secret).update('sorgu.' + zaman + '.' + nonce + '.').update(raw).digest();
  const got = Buffer.from(imza, 'hex');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return false;
  const now = Date.now();
  for (const [k, exp] of seen) if (exp < now) seen.delete(k);
  if (seen.has(nonce) || seen.size >= 10000) return false;
  seen.set(nonce, now + 600000);
  return true;
}

class QueryError extends Error {}

const fold = (s) => String(s || '').toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();
const label = (type) => service.leaveLabels[type] || 'İzin';

function validDay(value, name) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !DAY_RE.test(value) || T.addDays(value, 0) !== value) {
    throw new QueryError(`${name} YYYY-AA-GG biçiminde olmalı`);
  }
  return value;
}

function locationsFor(filter) {
  const all = db.prepare(`SELECT l.* FROM locations l WHERE l.active = 1 AND EXISTS
    (SELECT 1 FROM employees e WHERE e.location_id = l.id AND e.status = 'active') ORDER BY l.id`).all();
  if (!filter) return all;
  const f = fold(filter);
  const hit = all.filter((l) => fold(l.slug) === f || fold(l.name).includes(f) ||
    (f === 'merkez' && l.slug === 'umraniye'));
  if (!hit.length) throw new QueryError(`Lokasyon bulunamadı. Seçenekler: ${all.map((l) => l.name).join(', ')}`);
  return hit;
}

function anlikDurum({ lokasyon } = {}) {
  const now = new Date();
  const day = T.businessDay(now);
  return {
    zaman: T.fmtDateTime(now),
    gun: T.fmtDateTR(day),
    lokasyonlar: locationsFor(lokasyon).map((loc) => {
      const ov = service.dayOverview(day, loc.id);
      const works = T.worksOn(day, loc);
      const holiday = T.holidayFor(day, loc);
      return {
        lokasyon: loc.name,
        calisma_gunu: works,
        ...(holiday ? { tatil: holiday.note || (holiday.shift_end ? `yarım gün (${holiday.shift_end})` : 'tam gün') } : {}),
        mesai: works ? `${loc.shift_start || '08:30'}–${T.shiftEndFor(day, loc)}` : null,
        icerde_sayi: ov.present.length,
        icerde: ov.present.map((r) => ({ ad: r.employee.name, giris: r.inTime,
          ...(r.late ? { gec_dk: r.lateMinutes } : {}) })),
        cikti: ov.left.map((r) => ({ ad: r.employee.name, giris: r.inTime, cikis: r.outTime })),
        gelmedi: ov.absent.map((r) => r.employee.name),
        izinli: ov.onLeave.map((r) => ({ ad: r.employee.name, tur: label(r.leaveType) }))
      };
    })
  };
}

function izinliler({ baslangic, bitis } = {}) {
  const start = validDay(baslangic, 'baslangic') || T.todayBusinessDay();
  const end = validDay(bitis, 'bitis') || start;
  if (end < start) throw new QueryError('bitis, baslangic tarihinden önce olamaz');
  if (T.addDays(start, MAX_RANGE_DAYS) < end) throw new QueryError(`En çok ${MAX_RANGE_DAYS} günlük aralık sorulabilir`);

  const rows = db.prepare(`SELECT l.day, l.type, l.request_id, e.id AS emp, e.name, loc.name AS location
    FROM leaves l JOIN employees e ON e.id = l.employee_id LEFT JOIN locations loc ON loc.id = e.location_id
    WHERE l.day BETWEEN ? AND ? ORDER BY e.name COLLATE NOCASE, l.day`).all(start, end);
  const requests = new Map();
  const reqStmt = db.prepare('SELECT * FROM leave_requests WHERE id = ?');
  const groups = [];
  let last = null;
  for (const r of rows) {
    const key = r.request_id ? `r${r.request_id}` : `e${r.emp}:${r.type || ''}`;
    // Elle girilen izinlerde arada en çok bir gün (pazar) boşluk varsa aynı izin sayılır.
    if (last && last.key === key && last.emp === r.emp && (r.request_id || T.addDays(last.bitis, 2) >= r.day)) {
      last.bitis = r.day; last.gun += 1; continue;
    }
    last = { key, emp: r.emp, ad: r.name, lokasyon: r.location, tur: label(r.type), baslangic: r.day, bitis: r.day, gun: 1,
      durum: 'onaylı', request_id: r.request_id };
    groups.push(last);
  }
  for (const g of groups) {
    if (!g.request_id) continue;
    const q = requests.get(g.request_id) || reqStmt.get(g.request_id);
    requests.set(g.request_id, q);
    if (!q) continue;
    g.talep = `#${q.id}`;
    g.talep_araligi = `${T.fmtDateTR(q.start_day)}–${T.fmtDateTR(q.end_day)}`;
    if (service.signerCopy(q)) g.imza = q.signed_at ? 'imzalandı' : 'imza bekliyor';
  }
  const pending = db.prepare(`SELECT lr.*, e.name, loc.name AS location FROM leave_requests lr
    JOIN employees e ON e.id = lr.employee_id LEFT JOIN locations loc ON loc.id = e.location_id
    WHERE lr.status = 'pending' AND lr.start_day <= ? AND lr.end_day >= ? ORDER BY lr.start_day`).all(end, start);
  const list = groups.map((g) => ({ ad: g.ad, lokasyon: g.lokasyon, tur: g.tur, baslangic: T.fmtDateTR(g.baslangic),
    bitis: T.fmtDateTR(g.bitis), aralikta_gun: g.gun, durum: g.durum,
    ...(g.talep ? { talep: g.talep, talep_araligi: g.talep_araligi } : {}), ...(g.imza ? { imza: g.imza } : {}),
    _s: g.baslangic }));
  for (const p of pending) {
    list.push({ ad: p.name, lokasyon: p.location, tur: label(p.leave_type || (p.kind === 'rapor' ? 'rapor' : null)),
      baslangic: T.fmtDateTR(p.start_day), bitis: T.fmtDateTR(p.end_day), is_gunu: p.work_days, durum: 'onay bekliyor',
      talep: `#${p.id}`, _s: p.start_day });
  }
  list.sort((a, b) => (a._s < b._s ? -1 : a._s > b._s ? 1 : a.ad.localeCompare(b.ad, 'tr')));
  for (const x of list) delete x._s;
  return { aralik: `${T.fmtDateTR(start)}–${T.fmtDateTR(end)}`, sayi: list.length, izinler: list };
}

function personelGun({ ad, tarih } = {}) {
  if (typeof ad !== 'string' || fold(ad).length < 2) throw new QueryError('ad en az 2 harf olmalı');
  const day = validDay(tarih, 'tarih') || T.todayBusinessDay();
  const f = fold(ad);
  const people = db.prepare(`SELECT e.id, e.name, e.status, e.location_id, loc.name AS location
    FROM employees e LEFT JOIN locations loc ON loc.id = e.location_id`).all()
    .filter((e) => fold(e.name).includes(f) || f.split(' ').every((w) => fold(e.name).includes(w)));
  const active = people.filter((e) => e.status === 'active');
  const pick = active.length ? active : people; // önce aktif personel; yoksa pasifler
  if (!pick.length) throw new QueryError(`"${ad}" adında personel bulunamadı`);
  if (pick.length > 1) return { eslesen: pick.map((e) => e.name), not: 'Birden çok kişi eşleşti, tam adı yazın' };
  const emp = pick[0];
  const range = T.businessDayRange(day);
  const checks = db.prepare('SELECT ts, type, source, excused FROM checkins WHERE employee_id = ? AND ts >= ? AND ts < ? ORDER BY ts')
    .all(emp.id, range.start, range.end);
  const row = emp.status === 'active' && emp.location_id
    ? service.dayOverview(day, emp.location_id).all.find((r) => r.employee.id === emp.id) : null;
  const leave = db.prepare('SELECT type FROM leaves WHERE employee_id = ? AND day = ?').get(emp.id, day);
  const loc = emp.location_id ? db.prepare('SELECT * FROM locations WHERE id = ?').get(emp.location_id) : null;
  return {
    ad: emp.name, lokasyon: emp.location, gun: T.fmtDateTR(day),
    ...(emp.status !== 'active' ? { not: 'Personel pasif (işten ayrılmış)' } : {}),
    calisma_gunu: loc ? T.worksOn(day, loc) : null,
    ...(leave ? { izin: label(leave.type) } : {}),
    okutmalar: checks.map((c) => ({ saat: T.fmtTime(new Date(c.ts)), tur: c.type === 'in' ? 'giriş' : 'çıkış',
      kaynak: c.source === 'manual' ? 'elle' : 'QR', ...(c.excused ? { mucbir: true } : {}) })),
    // Süre yalnız kapanan giriş-çıkış çiftlerinden; içerideyken eksik olacağı için verilmez.
    ...(row ? { ...(row.inside ? {} : { toplam_sure: row.workText || null }), gec_dk: row.lateMinutes || 0, icerde: !!row.inside } : {})
  };
}

const TOOLS = { anlik_durum: anlikDurum, izinliler, personel_gun: personelGun };

function run(body) {
  const fn = body && typeof body.arac === 'string' && Object.prototype.hasOwnProperty.call(TOOLS, body.arac) ? TOOLS[body.arac] : null;
  if (!fn) throw new QueryError('Bilinmeyen araç');
  return fn(body);
}

module.exports = { verify, run, QueryError };
