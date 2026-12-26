'use strict';

const { db, logAction } = require('./db');
const T = require('./time');
const { haversineMeters } = require('./util');

const DUPLICATE_WINDOW_MS = 2 * 60 * 1000; // cift okutma koruma penceresi

function shiftStartOf(employee, location) {
  return (employee && employee.shift_start) || (location && location.shift_start) || null;
}

function getLocationBySlug(slug) {
  return db.prepare('SELECT * FROM locations WHERE slug = ?').get(slug);
}

function getLocation(id) {
  return db.prepare('SELECT * FROM locations WHERE id = ?').get(id);
}

function evaluatePosition(location, coords) {
  if (!coords || coords.lat == null || coords.lng == null) {
    return { flagged: 1, flag_reason: 'no_gps', distance: null };
  }
  if (location.lat == null || location.lng == null) {
    // Lokasyon koordinati henuz girilmemis: mesafe dogrulanamaz
    return { flagged: 1, flag_reason: 'no_gps', distance: null };
  }
  const distance = haversineMeters(coords.lat, coords.lng, location.lat, location.lng);
  const radius = location.radius_m || 150;
  if (distance > radius) return { flagged: 1, flag_reason: 'out_of_range', distance };
  return { flagged: 0, flag_reason: null, distance };
}

/**
 * Okutmayi kaydeder.
 * Kayitlar donusumludur: giris → cikis → giris → ... (ayni gun cik-gir desteklenir).
 * Son okutmadan sonraki 2 dk icindeki tekrarlar yok sayilir.
 */
function recordCheckin({ employee, location, coords, source = 'qr', now = new Date(), device = null }) {
  const ts = now.toISOString();
  const day = T.businessDay(now);
  const range = T.businessDayRange(day);
  const pos = evaluatePosition(location, coords);

  const last = db
    .prepare(
      'SELECT * FROM checkins WHERE employee_id = ? AND ts >= ? AND ts < ? ORDER BY ts DESC, id DESC LIMIT 1'
    )
    .get(employee.id, range.start, range.end);

  if (last && now.getTime() - new Date(last.ts).getTime() < DUPLICATE_WINDOW_MS) {
    return {
      duplicate: true,
      type: last.type,
      ts: last.ts,
      time: T.fmtTime(new Date(last.ts)),
      flagged: !!last.flagged,
      flag_reason: last.flag_reason,
      day
    };
  }

  // Donusumlu tur: ilk okutma giris; son kayit giris ise cikis, cikis ise yeni giris
  const type = !last ? 'in' : last.type === 'in' ? 'out' : 'in';
  const id = db
    .prepare(
      `INSERT INTO checkins
       (employee_id, location_id, type, ts, business_day, lat, lng, accuracy, distance_m, flagged, flag_reason, source, created_at, device_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      employee.id,
      location.id,
      type,
      ts,
      day,
      coords ? coords.lat : null,
      coords ? coords.lng : null,
      coords ? coords.accuracy : null,
      pos.distance,
      pos.flagged,
      pos.flag_reason,
      source,
      ts,
      device ? device.id : null
    ).lastInsertRowid;

  return {
    duplicate: false,
    id,
    type,
    ts,
    time: T.fmtTime(now),
    flagged: !!pos.flagged,
    flag_reason: pos.flag_reason,
    distance: pos.distance,
    day
  };
}

// Ardisik giris→cikis ciftlerinin toplam suresi (dk). Acik kalan giris sureye katilmaz.
function pairedMinutes(checks) {
  let total = 0;
  let openIn = null;
  for (const c of checks) {
    if (c.type === 'in') openIn = c;
    else if (c.type === 'out' && openIn) {
      total += T.minutesBetween(openIn.ts, c.ts);
      openIn = null;
    }
  }
  return { total, inside: !!openIn };
}

// Bir is gunu icin personel bazli ozet (admin "Bugun" ekrani)
function dayOverview(day, locationId = null) {
  const range = T.businessDayRange(day);
  let sql = `SELECT e.*, l.name AS location_name, l.shift_start AS location_shift, l.saturday AS location_saturday
             FROM employees e LEFT JOIN locations l ON l.id = e.location_id
             WHERE e.status = 'active'`;
  const params = [];
  if (locationId) {
    sql += ' AND e.location_id = ?';
    params.push(locationId);
  }
  sql += ' ORDER BY e.name COLLATE NOCASE';
  const employees = db.prepare(sql).all(...params);
  const leaveTypes = new Map(db.prepare('SELECT employee_id, type FROM leaves WHERE day = ?').all(day).map((r) => [r.employee_id, r.type]));

  const rows = employees.map((emp) => {
    const checks = db
      .prepare('SELECT * FROM checkins WHERE employee_id = ? AND ts >= ? AND ts < ? ORDER BY ts ASC')
      .all(emp.id, range.start, range.end);
    const first = checks.find((c) => c.type === 'in') || null;
    const lastOut = [...checks].reverse().find((c) => c.type === 'out') || null;
    const paired = pairedMinutes(checks);
    const shift = emp.shift_start || emp.location_shift || null;
    // Lokasyonun calismadigi gun (pazar, tatil, cumartesi calismayan bina): gelmeyen ve gec sayilmaz
    const offDay = !T.worksOn(day, { id: emp.location_id, saturday: emp.location_saturday });
    let lateMinutes = null;
    if (first && shift && !first.excused && !offDay) {
      lateMinutes = T.lateMinutesFor(day, shift, first.ts);
    }
    const workMinutes = checks.length ? paired.total : null;
    return {
      employee: emp,
      shift,
      onLeave: leaveTypes.has(emp.id),
      leaveType: leaveTypes.get(emp.id),
      offDay,
      inCheck: first,
      outCheck: lastOut,
      inside: paired.inside,
      inTime: first ? T.fmtTime(new Date(first.ts)) : null,
      outTime: lastOut ? T.fmtTime(new Date(lastOut.ts)) : null,
      lateMinutes,
      late: !!(lateMinutes && lateMinutes > 0),
      workMinutes,
      workText: workMinutes != null ? T.fmtDuration(workMinutes) : '',
      flagged: checks.some((c) => c.flagged),
      checks
    };
  });

  return {
    present: rows.filter((r) => r.inside),
    left: rows.filter((r) => r.inCheck && !r.inside),
    absent: rows.filter((r) => !r.inCheck && !r.onLeave && !r.offDay),
    onLeave: rows.filter((r) => r.onLeave),
    all: rows
  };
}

// Rapor / kayit listesi icin gun x personel satirlari
function dailyRows(fromDay, toDay, employeeId = null, locationId = null) {
  const range = T.rangeToUtc(fromDay, toDay);
  let sql = `SELECT c.*, e.name AS employee_name, e.shift_start AS emp_shift, e.location_id AS emp_location,
                    l.name AS location_name, l.shift_start AS loc_shift, el.saturday AS emp_loc_saturday
             FROM checkins c
             JOIN employees e ON e.id = c.employee_id
             LEFT JOIN locations l ON l.id = c.location_id
             LEFT JOIN locations el ON el.id = e.location_id
             WHERE c.ts >= ? AND c.ts < ?`;
  const params = [range.start, range.end];
  if (employeeId) {
    sql += ' AND c.employee_id = ?';
    params.push(employeeId);
  }
  // Lokasyon filtresi personelin kendi lokasyonuna gore: baska binada okuttugu giris/cikis da
  // ayni gunde kalir (Merkez'den girip Uretim'den cikan gun bolunmez)
  if (locationId) {
    sql += ' AND e.location_id = ?';
    params.push(locationId);
  }
  sql += ' ORDER BY c.ts ASC';
  const checks = db.prepare(sql).all(...params);

  const map = new Map();
  for (const c of checks) {
    const key = `${c.business_day}|${c.employee_id}`;
    if (!map.has(key)) {
      map.set(key, {
        day: c.business_day,
        employeeId: c.employee_id,
        employeeName: c.employee_name,
        locationName: c.location_name,
        empLocation: c.emp_location,
        empLocSaturday: c.emp_loc_saturday,
        shift: c.emp_shift || c.loc_shift || null,
        inCheck: null,
        outCheck: null,
        checks: [],
        flagged: false
      });
    }
    const row = map.get(key);
    row.checks.push(c);
    if (c.type === 'in' && !row.inCheck) row.inCheck = c;
    if (c.type === 'out') row.outCheck = c;
    if (c.flagged) row.flagged = true;
    if (c.location_name) row.locationName = c.location_name;
  }

  // Izin gunleri: kaydi olmayan gune "Izinli" satiri eklenir; kaydi varsa satir izinli olarak isaretlenir
  let lsql = `SELECT lv.*, e.name AS employee_name, e.shift_start AS emp_shift, e.location_id AS emp_location,
                     l.name AS location_name, l.shift_start AS loc_shift, l.saturday AS emp_loc_saturday
              FROM leaves lv
              JOIN employees e ON e.id = lv.employee_id
              LEFT JOIN locations l ON l.id = e.location_id
              WHERE lv.day >= ? AND lv.day <= ?`;
  const lparams = [fromDay, toDay];
  if (employeeId) {
    lsql += ' AND lv.employee_id = ?';
    lparams.push(employeeId);
  }
  if (locationId) {
    lsql += ' AND e.location_id = ?';
    lparams.push(locationId);
  }
  for (const lv of db.prepare(lsql).all(...lparams)) {
    const key = `${lv.day}|${lv.employee_id}`;
    if (!map.has(key)) {
      map.set(key, {
        day: lv.day,
        employeeId: lv.employee_id,
        employeeName: lv.employee_name,
        locationName: lv.location_name,
        empLocation: lv.emp_location,
        empLocSaturday: lv.emp_loc_saturday,
        shift: lv.emp_shift || lv.loc_shift || null,
        inCheck: null,
        outCheck: null,
        checks: [],
        flagged: false
      });
    }
    const row = map.get(key);
    row.leave = true;
    row.leaveType = lv.type;
    const shortType = { yillik: 'yıllık', mazeret: 'mazeret', ucretsiz: 'ücretsiz', rapor: 'rapor' }[lv.type];
    row.leaveLabel = shortType ? `İzinli (${shortType})` : 'İzinli';
    row.leaveNote = lv.note || '';
  }

  const rows = [...map.values()].map((row) => {
    // Personelin kendi lokasyonunun takvimi: tatil ve calisilmayan gunde gecikme yok, calisma "tatilde" sayilir
    const loc = { id: row.empLocation, saturday: row.empLocSaturday };
    const holiday = T.holidayFor(row.day, loc);
    const offDay = !T.worksOn(row.day, loc);
    let lateMinutes = 0;
    if (row.inCheck && row.shift && !row.inCheck.excused && !offDay) {
      lateMinutes = T.lateMinutesFor(row.day, row.shift, row.inCheck.ts);
    }
    const paired = pairedMinutes(row.checks);
    const workMinutes = row.checks.length ? paired.total : null;
    return {
      ...row,
      leave: !!row.leave,
      leaveNote: row.leaveNote || '',
      offDay,
      holiday: holiday ? (holiday.note || 'Tatil') + (holiday.shift_end ? ` (yarım gün, ${holiday.shift_end})` : '') : '',
      inTime: row.inCheck ? T.fmtTime(new Date(row.inCheck.ts)) : '',
      outTime: row.outCheck ? T.fmtTime(new Date(row.outCheck.ts)) : '',
      lateMinutes,
      workMinutes,
      workText: workMinutes != null ? T.fmtDuration(workMinutes) : '',
      missingOut: paired.inside
    };
  });

  rows.sort((a, b) => (a.day === b.day ? a.employeeName.localeCompare(b.employeeName, 'tr') : a.day.localeCompare(b.day)));
  return rows;
}

function employeeTotals(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.employeeId)) {
      map.set(r.employeeId, {
        employeeId: r.employeeId,
        employeeName: r.employeeName,
        days: 0,
        leaveDays: 0,
        reportDays: 0,
        offDayWork: 0,
        workMinutes: 0,
        lateCount: 0,
        lateMinutes: 0,
        missingOutCount: 0
      });
    }
    const t = map.get(r.employeeId);
    if (r.checks.length) t.days += 1;
    if (r.leave) t.leaveDays += 1;
    if (r.leaveType === 'rapor') t.reportDays += 1;
    if (r.offDay && r.checks.length) t.offDayWork += 1;
    if (r.workMinutes) t.workMinutes += r.workMinutes;
    if (r.lateMinutes > 0) {
      t.lateCount += 1;
      t.lateMinutes += r.lateMinutes;
    }
    if (r.missingOut) t.missingOutCount += 1;
  }
  return [...map.values()].sort((a, b) => a.employeeName.localeCompare(b.employeeName, 'tr'));
}

// --- Izin gunleri (izinli personel yoklamada "gelmedi" sayilmaz, raporda "Izinli" gorunur) ---
function leavesBetween(fromDay, toDay, employeeId = null) {
  let sql = `SELECT lv.*, e.name AS employee_name, l.name AS location_name
             FROM leaves lv
             JOIN employees e ON e.id = lv.employee_id
             LEFT JOIN locations l ON l.id = e.location_id
             WHERE lv.day >= ? AND lv.day <= ?`;
  const params = [fromDay, toDay];
  if (employeeId) {
    sql += ' AND lv.employee_id = ?';
    params.push(employeeId);
  }
  sql += ' ORDER BY lv.day ASC, e.name COLLATE NOCASE';
  return db.prepare(sql).all(...params);
}

function addLeave({ employeeId, fromDay, toDay, note = '', type = null, actor = 'admin' }) {
  const days = T.eachDay(fromDay, toDay);
  const now = new Date().toISOString();
  const ins = db.prepare(
    'INSERT OR IGNORE INTO leaves (employee_id, day, note, type, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  let n = 0;
  db.transaction(() => {
    for (const d of days) n += ins.run(employeeId, d, note || null, type, actor, now).changes;
  })();
  logAction(actor, 'leave_add', `personel #${employeeId} ${fromDay}..${toDay} (${n} gun)${note ? ' - ' + note : ''}`);
  return n;
}

function removeLeave(id, actor = 'admin') {
  const row = db.prepare('SELECT * FROM leaves WHERE id = ?').get(id);
  if (!row) return false;
  db.prepare('DELETE FROM leaves WHERE id = ?').run(id);
  logAction(actor, 'leave_delete', `personel #${row.employee_id} ${row.day}`);
  return true;
}

// --- Tatil gunleri (resmi tatil, arife, toplu izin): yoklama gitmez, kimse "gelmedi" ya da gec sayilmaz ---
function holidaysBetween(fromDay, toDay) {
  return db
    .prepare(
      `SELECT h.*, l.name AS location_name FROM holidays h LEFT JOIN locations l ON l.id = h.location_id
       WHERE h.day >= ? AND h.day <= ? ORDER BY h.day ASC, h.location_id IS NOT NULL, l.name`
    )
    .all(fromDay, toDay);
}

// Ayni gun ve lokasyon icin var olan tatil yeni bilgiyle degistirilir
function addHoliday({ fromDay, toDay, locationId = null, shiftEnd = null, note = '', actor = 'admin' }) {
  const days = T.eachDay(fromDay, toDay);
  const now = new Date().toISOString();
  const del = db.prepare('DELETE FROM holidays WHERE day = ? AND IFNULL(location_id, 0) = ?');
  const ins = db.prepare(
    'INSERT INTO holidays (day, location_id, shift_end, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  db.transaction(() => {
    for (const d of days) {
      del.run(d, locationId || 0);
      ins.run(d, locationId || null, shiftEnd || null, note || null, actor, now);
    }
  })();
  logAction(
    actor,
    'holiday_add',
    `${fromDay}${toDay !== fromDay ? '..' + toDay : ''} ${locationId ? 'lokasyon #' + locationId : 'tum lokasyonlar'}` +
      `${shiftEnd ? ' yarim gun ' + shiftEnd : ''}${note ? ' ' + note : ''}`
  );
  return days.length;
}

function removeHoliday(id, actor = 'admin') {
  const row = db.prepare('SELECT * FROM holidays WHERE id = ?').get(id);
  if (!row) return false;
  db.prepare('DELETE FROM holidays WHERE id = ?').run(id);
  logAction(actor, 'holiday_delete', `${row.day} ${row.location_id ? 'lokasyon #' + row.location_id : 'tum lokasyonlar'}`);
  return true;
}

function pendingRequests() {
  return db
    .prepare(
      `SELECT r.*, e.name AS employee_name, e.status AS employee_status, l.name AS location_name
       FROM device_requests r
       LEFT JOIN employees e ON e.id = r.employee_id
       LEFT JOIN locations l ON l.id = r.location_id
       WHERE r.status = 'pending'
       ORDER BY r.created_at ASC`
    )
    .all();
}

function approveRequest(requestId, actor = 'admin') {
  const req = db.prepare('SELECT * FROM device_requests WHERE id = ?').get(requestId);
  if (!req || req.status !== 'pending') return { ok: false, error: 'Talep bulunamadi' };

  const tx = db.transaction(() => {
    const now = new Date().toISOString();
    if (req.device_id) {
      // Ayni personelin diger cihazlarini iptal et, bu cihazi aktive et
      db.prepare('UPDATE devices SET active = 0, revoked_at = ? WHERE employee_id = ? AND id != ? AND active = 1')
        .run(now, req.employee_id, req.device_id);
      db.prepare('UPDATE devices SET active = 1, revoked_at = NULL WHERE id = ?').run(req.device_id);
    }
    if (req.type === 'new') {
      db.prepare("UPDATE employees SET status = 'active' WHERE id = ? AND status = 'pending'").run(req.employee_id);
    }
    db.prepare("UPDATE device_requests SET status = 'approved', decided_at = ?, decided_by = ? WHERE id = ?")
      .run(now, actor, requestId);
  });
  tx();
  logAction(actor, 'request_approve', `talep #${requestId} (${req.type}) ${req.name} ${req.phone}`);
  return { ok: true };
}

// --- Cihaz yardimcilari (otomatik cihaz onayi + ortak telefon tespiti, 2026-09-09) ---
const AUTO_DEVICE_MAX_PER_WEEK = 3; // 7 gunde bu kadar talepten sonrasi elle onaya duser

function activeDeviceCount(employeeId) {
  return db.prepare('SELECT COUNT(*) AS n FROM devices WHERE employee_id = ? AND active = 1').get(employeeId).n;
}

function recentDeviceRequestCount(employeeId, days = 7) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return db
    .prepare('SELECT COUNT(*) AS n FROM device_requests WHERE employee_id = ? AND created_at >= ?')
    .get(employeeId, since).n;
}

// Ayni tarayici kimligi (ayni telefon) baska bir aktif personelin aktif cihazinda kayitli mi?
function browserIdOtherOwners(browserId, employeeId) {
  if (!browserId) return [];
  return db
    .prepare(
      `SELECT DISTINCT e.id, e.name FROM devices d JOIN employees e ON e.id = d.employee_id
       WHERE d.browser_id = ? AND d.active = 1 AND d.employee_id != ? AND e.status = 'active'
       ORDER BY e.name COLLATE NOCASE`
    )
    .all(browserId, employeeId);
}

/**
 * Aktif personelin "Daha once kayitliyim" talebi: guvenli gorunuyorsa cihaz aninda aktif edilir
 * (eski cihazlar KAPATILMAZ; Safari + uygulama ici tarayici birlikte calisabilsin).
 * Elle onaya dusme sebepleri: haftalik talep siniri asildi, ya da ayni telefon baska personele kayitli.
 */
function autoDeviceDecision(employee, browserId) {
  if (employee.status !== 'active') return { auto: false, reason: 'personel aktif değil' };
  const recent = recentDeviceRequestCount(employee.id, 7);
  if (recent >= AUTO_DEVICE_MAX_PER_WEEK) {
    return { auto: false, reason: `7 günde ${recent + 1}. cihaz talebi` };
  }
  const others = browserIdOtherOwners(browserId, employee.id);
  if (others.length) {
    return { auto: false, reason: `aynı telefon ${others.map((o) => o.name).join(', ')} adına kayıtlı`, others };
  }
  return { auto: true };
}

function rejectRequest(requestId, actor = 'admin') {
  const req = db.prepare('SELECT * FROM device_requests WHERE id = ?').get(requestId);
  if (!req || req.status !== 'pending') return { ok: false, error: 'Talep bulunamadi' };
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    db.prepare("UPDATE device_requests SET status = 'rejected', decided_at = ?, decided_by = ? WHERE id = ?")
      .run(now, actor, requestId);
    if (req.device_id) {
      db.prepare('UPDATE devices SET active = 0, revoked_at = ? WHERE id = ?').run(now, req.device_id);
    }
    if (req.type === 'new') {
      const other = db
        .prepare("SELECT COUNT(*) AS n FROM checkins WHERE employee_id = ?")
        .get(req.employee_id);
      if (other.n === 0) {
        db.prepare("UPDATE employees SET status = 'passive' WHERE id = ? AND status = 'pending'").run(req.employee_id);
      }
    }
  });
  tx();
  logAction(actor, 'request_reject', `talep #${requestId} (${req.type}) ${req.name} ${req.phone}`);
  return { ok: true };
}

const leaveLabels = { yillik: 'Yıllık izin', mazeret: 'Mazeret izni', ucretsiz: 'Ücretsiz izin', rapor: 'Rapor' };
const leaveStatuses = { pending: 'Bekliyor', approved: 'Onaylandı', rejected: 'Reddedildi', cancelled: 'İptal edildi' };

const REPORT_AUTO = 'otomatik';

// Rapor alıcılarında ilk alan bot anahtarı, imzacılarda lokasyon slug'ıdır.
function configuredRecipients(setting, scopeKey) {
  const list = [];
  for (const entry of (setting || '').split(',')) {
    const match = /^([^:]+):([^:]+):(.+)$/.exec(entry.trim());
    if (match && /^-?\d+$/.test(match[2].trim()) && match[3].trim()) {
      list.push({ [scopeKey]: match[1].trim(), chat_id: match[2].trim(), name: match[3].trim() });
    }
  }
  return list;
}

function reportRecipients() {
  return configuredRecipients(process.env.IZIN_RAPOR_ALICILAR, 'bot');
}

function configuredSigners() {
  return configuredRecipients(process.env.IZIN_IMZACILAR, 'slug');
}

function configuredSigner(slug) {
  const signer = configuredSigners().find((s) => s.slug === slug);
  return signer && { chat_id: signer.chat_id, name: signer.name };
}

// İzin defterine giren türler: yıllık ve mazeret. Rapor ve ücretsiz izin imzaya gitmez (Kağan 15.12).
function needsSignature(r) {
  return r.kind !== 'rapor' && r.leave_type !== 'rapor' && r.leave_type !== 'ucretsiz';
}

function signerCopy(request) {
  return JSON.parse(request.tg_msgs).find((copy) => copy.role === 'signer');
}

function isLeaveSupervisor(employeeId) {
  return (process.env.IZIN_SEFLER || '').split(',').some((id) => id.trim() === String(employeeId));
}

const teamFilter = "location_id = ? AND status = 'active' AND id != ?";

function leaveTeam(supervisor) {
  return db.prepare('SELECT id, name FROM employees WHERE ' + teamFilter)
    .all(supervisor.location_id, supervisor.id).sort((a, b) => a.name.localeCompare(b.name, 'tr') || a.id - b.id);
}

function validDay(day) {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && T.addDays(day, 0) === day;
}

function anniversaryInYear(start, year) {
  const day = year + start.slice(4);
  return start.endsWith('-02-29') && !validDay(day) ? year + '-02-28' : day;
}

function completedYears(start, day) {
  const year = Number(day.slice(0, 4));
  const years = year - Number(start.slice(0, 4));
  return Math.max(0, day < anniversaryInYear(start, year) ? years - 1 : years);
}

function annualEntitlement(hireDay, onDay, birthDay) {
  const years = completedYears(hireDay, onDay);
  if (!years) return 0;
  if (years >= 15) return 26;
  if (years >= 6) return 20;
  if (birthDay) {
    const age = completedYears(birthDay, onDay);
    if (age <= 18 || age >= 50) return 20;
  }
  return 14;
}

function anniversaries(hireDay, fromDay, toDay) {
  const firstYear = Math.max(Number(hireDay.slice(0, 4)) + 1, Number(fromDay.slice(0, 4)));
  const lastYear = Number(toDay.slice(0, 4));
  const days = [];
  for (let year = firstYear; year <= lastYear; year++) {
    const day = anniversaryInYear(hireDay, year);
    if (fromDay <= day && day <= toDay) days.push(day);
  }
  return days;
}

function annualLeaveStatus(employeeId, today = T.todayBusinessDay()) {
  const row = db.prepare(`SELECT e.hire_date AS hire, e.birth_date AS birth, o.as_of AS asOf, o.days
    FROM employees e LEFT JOIN leave_openings o ON o.employee_id = e.id WHERE e.id = ?`).get(employeeId);
  if (!row?.hire) return null;
  const { hire, birth, asOf, days } = row;
  const years = completedYears(hire, today);
  const nextAnniversary = anniversaryInYear(hire, Number(hire.slice(0, 4)) + years + 1);
  const status = { hasOpening: asOf != null, hire, years, grant: annualEntitlement(hire, today, birth),
    nextAnniversary, nextGrant: annualEntitlement(hire, nextAnniversary, birth) };
  if (!status.hasOpening) return status;

  const granted = anniversaries(hire, asOf, today).reduce((sum, day) => sum + annualEntitlement(hire, day, birth), 0);
  const { used, planned } = db.prepare(`SELECT COUNT(*) FILTER (WHERE day BETWEEN @asOf AND @today) AS used,
    COUNT(*) FILTER (WHERE day > @today) AS planned FROM leaves WHERE employee_id = @employeeId AND type = 'yillik'`)
    .get({ employeeId, asOf, today });
  return { ...status, opening: { asOf, days }, granted, used, planned, remaining: days + granted - used };
}

function afterRequest(status, request) {
  const days = anniversaries(status.hire, status.nextAnniversary, request.end_day);
  // İlk hak bakiyede hazırdır. Daha uzun bir aralıkta yaşı her yıldönümünde yeniden hesapla.
  const birth = days.length > 1
    ? db.prepare('SELECT birth_date FROM employees WHERE id = ?').get(request.employee_id).birth_date : null;
  const grants = days.map((day) => ({ day, grant: day === status.nextAnniversary
    ? status.nextGrant : annualEntitlement(status.hire, day, birth) }));
  const remaining = grants.reduce((sum, item) => sum + item.grant, status.remaining - status.planned - request.work_days);
  return { remaining, anniversaries: grants };
}

const setLeaveOpening = db.transaction((employeeId, asOf, days, note, by) => {
  if (!validDay(asOf) || !Number.isFinite(days)) throw new Error('Geçerli bir açılış tarihi ve gün sayısı girin.');
  const previous = db.prepare('SELECT * FROM leave_openings WHERE employee_id = ?').get(employeeId) || null;
  const current = db.prepare(`INSERT INTO leave_openings (employee_id, as_of, days, note, set_by, set_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(employee_id) DO UPDATE SET as_of = excluded.as_of, days = excluded.days,
    note = excluded.note, set_by = excluded.set_by, set_at = excluded.set_at RETURNING *`)
    .get(employeeId, asOf, days, note ?? null, by, new Date().toISOString());
  logAction(by, 'leave_opening', JSON.stringify({ previous, current }));
}).immediate;

// Personelin izin formunda gördüğü satır (Kağan 24.12: izin alırken kalan iznini görsün). Açılış yoksa gösterilmez.
function balanceText(status) {
  if (!status?.hasOpening) return null;
  let text = status.remaining < 0
    ? `Yıllık izninizi ${formatDays(-status.remaining)} gün fazla kullandınız.`
    : `Kalan yıllık izniniz: ${formatDays(status.remaining)} gün` +
      (status.planned ? ` (${formatDays(status.planned)} günü onaylı ileri tarihli izninizde).` : '.');
  // Kağan 26.12: yeni hakkın ne zaman geleceği de yazsın. Kalan silinmez, yeni hak üstüne eklenir.
  if (status.nextAnniversary && status.nextGrant) {
    text += ` ${T.fmtDateTR(status.nextAnniversary)} tarihinde ${formatDays(status.nextGrant)} gün yeni izin hakkınız eklenecek.`;
  }
  return text;
}

function formatDays(days) {
  return String(days).replace('.', ',');
}

function workingDays(start, end, location) {
  const days = [];
  for (let day = start; day <= end; day = T.addDays(day, 1)) {
    if (T.worksOn(day, location)) days.push(day);
    if (day === end) break;
  }
  return days;
}

function validateLeaveRequest(employee, input, panelName, upload) {
  let openedBy = null;
  if (panelName === null && isLeaveSupervisor(employee.id)) {
    const target = input.employee_id;
    if (target == null || target === '' || target === employee.id || target === String(employee.id)) {
      return { error: upload ? "Kendi raporunuz için Kağan Bey'e başvurun." : "Kendi izniniz için Kağan Bey'e başvurun." };
    }
    if ((typeof target !== 'string' && typeof target !== 'number') || !/^[1-9]\d*$/.test(target)) {
      return { error: 'Geçerli bir personel seçin.' };
    }
    openedBy = employee.id;
    employee = db.prepare('SELECT id, location_id FROM employees WHERE ' + teamFilter + ' AND id = ?')
      .get(employee.location_id, openedBy, target);
    if (!employee) return { error: 'Geçerli bir personel seçin.' };
  }
  const { start, end, type, note = '' } = input;
  const today = T.todayBusinessDay();
  if (!validDay(start) || !validDay(end)) return { error: 'Geçerli bir başlangıç ve bitiş tarihi girin.' };
  if (end < start) return { error: 'Bitiş tarihi başlangıçtan önce olamaz.' };
  if (typeof type !== 'string' || !Object.hasOwn(leaveLabels, type) || (type === 'rapor' && panelName === null && !upload)) return { error: 'Geçerli bir izin türü seçin.' };
  if (typeof note !== 'string' || note.length > 300) return { error: 'Açıklama en çok 300 karakter olabilir.' };
  if (panelName === null) {
    const past = upload ? 30 : 3;
    if (start < T.addDays(today, -past)) return { error: `Başlangıç tarihi en fazla ${past} gün geriye gidebilir.` };
    if (upload && start > T.addDays(today, 3)) return { error: 'Başlangıç tarihi en fazla 3 gün ileride olabilir.' };
    if (!upload && end > T.addDays(today, 180)) return { error: 'Bitiş tarihi en fazla 180 gün ileride olabilir.' };
    if (end > T.addDays(start, 30)) return { error: 'Bir talep en çok 31 takvim gününü kapsayabilir.' };
  }
  const overlap = db.prepare(`SELECT id FROM leave_requests WHERE employee_id = ? AND status IN ('pending','approved')
    AND start_day <= ? AND end_day >= ? LIMIT 1`).get(employee.id, end, start);
  if (overlap) return { error: 'Bu tarihler bekleyen veya onaylanmış başka bir talebinizle çakışıyor.' };
  if (panelName === null && !upload) {
    const pending = db.prepare("SELECT count(*) AS n FROM leave_requests WHERE employee_id = ? AND status = 'pending'").get(employee.id);
    if (pending.n >= 3) return { error: 'En fazla 3 bekleyen talebiniz olabilir.' };
  }
  const days = workingDays(start, end, getLocation(employee.location_id));
  if (!days.length) return { error: 'Seçtiğiniz aralıkta lokasyonunuz için iş günü yok.' };
  return { employeeId: employee.id, openedBy, type, start, end, workDays: days.length, note: note.trim() || null };
}

function insertLeaveRequest(r, fileRef = null) {
  return db.prepare(`INSERT INTO leave_requests
    (employee_id, opened_by, kind, leave_type, start_day, end_day, work_days, note, file_ref, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(r.employeeId, r.openedBy, r.type === 'rapor' ? 'rapor' : 'izin', r.type, r.start, r.end,
      r.workDays, r.note, fileRef, new Date().toISOString()).lastInsertRowid;
}

const createLeaveRequest = db.transaction((employee, input, panelName = null) => {
  const request = validateLeaveRequest(employee, input, panelName, false);
  if (request.error) return request;
  const id = insertLeaveRequest(request);
  if (panelName !== null) decideLeaveRequest(id, true, panelName, 'panel');
  return { ok: true, id };
}).immediate;

function validateReport(employee, { start, end, employee_id }) {
  return validateLeaveRequest(employee, { start, end, employee_id, type: 'rapor' }, null, true);
}

const registerReport = db.transaction((ticket, fileRef) => {
  if (db.prepare('SELECT 1 FROM belge_nonces WHERE nonce = ?').get(ticket.n)) {
    return { status: 409, error: 'Bu yükleme bileti daha önce kullanıldı.' };
  }
  const actor = db.prepare("SELECT id, location_id FROM employees WHERE id = ? AND status = 'active'").get(ticket.by ?? ticket.emp);
  if (!actor || (ticket.by !== null && !isLeaveSupervisor(actor.id))) return { error: 'Aktif personel veya şef yetkisi doğrulanamadı.' };
  const request = validateReport(actor, { start: ticket.s, end: ticket.e, employee_id: ticket.emp });
  if (request.error) return request;
  const id = insertLeaveRequest(request, fileRef);
  db.prepare('INSERT INTO belge_nonces(nonce, created_at) VALUES (?, ?)').run(ticket.n, new Date().toISOString());
  logAction('ik-belge', 'report_upload', 'talep #' + id);
  // Kağan 02.12: raporda onay yok; yüklenince kaydedilir, bildirim onaycılara ve rapor alıcılarına gider.
  decideLeaveRequest(id, true, REPORT_AUTO, 'ik-belge');
  return { ok: true, id };
}).immediate;

const decideLeaveRequest = db.transaction((id, approve, deciderName, source) => {
  const status = approve ? 'approved' : 'rejected';
  const now = new Date().toISOString();
  const changed = db.prepare(`UPDATE leave_requests SET status = ?, decided_by = ?, decided_at = ?
    WHERE id = ? AND status = 'pending'`).run(status, deciderName, now, id).changes;
  if (!changed) {
    const already = db.prepare('SELECT status, decided_by FROM leave_requests WHERE id = ?').get(id);
    return { ok: false, already: already || null };
  }
  const actor = source + ':' + deciderName;
  if (approve) {
    const r = db.prepare(`SELECT r.*, e.location_id FROM leave_requests r JOIN employees e ON e.id = r.employee_id WHERE r.id = ?`).get(id);
    const ins = db.prepare(`INSERT OR IGNORE INTO leaves (employee_id, day, note, type, request_id, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const location = getLocation(r.location_id);
    // Ücretsiz izin izin defterine yazılmaz, imza istenmez (Kağan 15.12).
    const signer = location && needsSignature(r) && configuredSigner(location.slug);
    if (signer) {
      // Atamayı kararla birlikte sakla. Sonraki lokasyon değişikliği eski düğmeyi başka kişiye devretmez.
      const copy = { role: 'signer', ...signer, location_id: location.id };
      db.prepare("UPDATE leave_requests SET tg_msgs = json_insert(tg_msgs, '$[#]', json(?)) WHERE id = ?").run(JSON.stringify(copy), id);
    }
    for (const day of workingDays(r.start_day, r.end_day, location)) {
      ins.run(r.employee_id, day, 'talep #' + id, r.leave_type, id, actor, now);
    }
  }
  logAction(actor, approve ? 'leave_request_approve' : 'leave_request_reject', 'talep #' + id);
  return { ok: true };
}).immediate;

// Bekleyen talep ya da onaylı ama defterde imzalanmamış talep iptal edilir (Kağan 02.12: imzalayana kadar
// personel iptal edebilir). Onaylıysa yazılan izin günleri silinir. by: { employee, supervisor } ya da { admin: ad }.
function cancellable(r) {
  if (r.status === 'pending') return true;
  return r.status === 'approved' && r.kind !== 'rapor' && r.leave_type !== 'rapor' && !r.signed_at && !!signerCopy(r);
}

const cancelLeaveRequest = db.transaction((id, by) => {
  const r = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(id);
  if (!r) return { error: 'not_found' };
  if (!by.admin) {
    const own = r.opened_by == null && r.employee_id === by.employee.id;
    const opener = by.supervisor && r.opened_by === by.employee.id;
    if (!own && !opener) return { error: 'forbidden' };
    if (!cancellable(r)) return { error: 'not_cancellable' };
  } else if (r.status !== 'pending' && r.status !== 'approved') return { error: 'not_cancellable' };
  const name = by.admin || by.employee.name;
  db.prepare("UPDATE leave_requests SET status = 'cancelled', decided_by = ?, decided_at = ? WHERE id = ?")
    .run(name, new Date().toISOString(), id);
  const removed = db.prepare('DELETE FROM leaves WHERE request_id = ?').run(id).changes;
  logAction(by.admin ? 'admin:' + by.admin : 'personel:' + name, 'leave_request_cancel',
    `talep #${id} (${r.status}${r.status === 'approved' ? ', onaylayan ' + r.decided_by : ''}) · silinen izin günü ${removed}`);
  return { ok: true, wasApproved: r.status === 'approved', removed };
}).immediate;

// Kağan 14.12: personel izinli olduğu gün giriş yaparsa o günün izni kendiliğinden iptal olur.
// Talebin kalan günleri yeniden hesaplanır; hiç gün kalmazsa talep iptal edilir. Rapor günü silinmez
// (belge ve SGK işi); yalnız günde bir kez bildirilir. Dönen değer bildirim içindir, izin yoksa null.
const ARRIVAL_CANCEL = 'Otomatik (işe geldi)';
const cancelLeaveOnArrival = db.transaction((employeeId, day, actor = 'sistem') => {
  const leave = db.prepare('SELECT * FROM leaves WHERE employee_id = ? AND day = ?').get(employeeId, day);
  if (!leave) return null;
  const request = leave.request_id ? db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(leave.request_id) : null;
  const report = leave.type === 'rapor' || (request && (request.kind === 'rapor' || request.leave_type === 'rapor'));
  if (report) {
    const key = `${day} #${employeeId}`;
    if (db.prepare("SELECT 1 FROM audit_log WHERE action = 'report_arrival' AND detail LIKE ? LIMIT 1").get(key + '%')) return null;
    logAction(actor, 'report_arrival', key + (request ? ` · talep #${request.id}` : ''));
    return { report: true, day, type: 'rapor', requestId: request ? request.id : null };
  }
  db.prepare('DELETE FROM leaves WHERE id = ?').run(leave.id);
  let left = null;
  let cancelled = false;
  if (request) {
    const days = db.prepare('SELECT day FROM leaves WHERE request_id = ? ORDER BY day').all(request.id).map((r) => r.day);
    left = days.length;
    if (!days.length) {
      db.prepare("UPDATE leave_requests SET status = 'cancelled', decided_by = ?, decided_at = ? WHERE id = ?")
        .run(ARRIVAL_CANCEL, new Date().toISOString(), request.id);
      cancelled = true;
    } else {
      db.prepare('UPDATE leave_requests SET start_day = ?, end_day = ?, work_days = ? WHERE id = ?')
        .run(days[0], days[days.length - 1], days.length, request.id);
    }
  }
  logAction(actor, 'leave_cancel_arrival', `personel #${employeeId} ${day} (${leave.type || 'izin'})` +
    (request ? ` · talep #${request.id} ${request.start_day}..${request.end_day}: ${cancelled ? 'iptal' : 'kalan ' + left + ' iş günü'}` : ''));
  return { report: false, day, type: leave.type || null, requestId: request ? request.id : null, left, cancelled,
    signed: !!(request && request.signed_at) };
}).immediate;

module.exports = {
  REPORT_AUTO,
  ARRIVAL_CANCEL,
  cancelLeaveOnArrival,
  reportRecipients,
  configuredSigners,
  cancelLeaveRequest,
  annualEntitlement,
  anniversaries,
  annualLeaveStatus,
  afterRequest,
  setLeaveOpening,
  formatDays,
  signerCopy,
  needsSignature,
  balanceText,
  leaveLabels,
  leaveStatuses,
  validDay,
  isLeaveSupervisor,
  leaveTeam,
  createLeaveRequest,
  validateReport,
  registerReport,
  decideLeaveRequest,
  DUPLICATE_WINDOW_MS,
  shiftStartOf,
  getLocation,
  getLocationBySlug,
  evaluatePosition,
  recordCheckin,
  dayOverview,
  dailyRows,
  employeeTotals,
  leavesBetween,
  addLeave,
  removeLeave,
  holidaysBetween,
  addHoliday,
  removeHoliday,
  pendingRequests,
  approveRequest,
  rejectRequest,
  activeDeviceCount,
  browserIdOtherOwners,
  autoDeviceDecision
};
