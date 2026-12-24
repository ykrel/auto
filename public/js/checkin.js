/* PDKS personel okutma akışı — sade vanilla JS */
(function () {
  'use strict';

  var app = document.getElementById('app');
  var SLUG = app.getAttribute('data-slug');
  var LS_KEY = 'pdks_token';
  var COOKIE = 'pdks_token';
  var GEO_TIMEOUT = 12000;
  var reportMode = false;
  var leaveBalance = '';
  var leaveLoad = 0;

  function $(id) { return document.getElementById(id); }

  function show(id) {
    ['s-loading', 's-nostorage', 's-register', 's-change', 's-pending', 's-action', 's-leave', 's-scan', 's-result', 's-confirm', 's-message']
      .forEach(function (s) { $(s).classList.toggle('hidden', s !== id); });
  }

  function setLoading(text) {
    $('loading-text').textContent = text;
    show('s-loading');
  }

  function message(title, body, kind, retry) {
    $('message-title').textContent = title;
    $('message-body').textContent = body;
    $('message-body').className = 'notice notice-' + (kind || 'err');
    $('message-retry').classList.toggle('hidden', !retry);
    show('s-message');
  }

  // --- depolama ---
  function storageOk() {
    try {
      window.localStorage.setItem('pdks_test', '1');
      window.localStorage.removeItem('pdks_test');
      return true;
    } catch (e) {
      return false;
    }
  }

  function readCookie(name) {
    var parts = document.cookie ? document.cookie.split('; ') : [];
    for (var i = 0; i < parts.length; i++) {
      var kv = parts[i].split('=');
      if (kv[0] === name) return decodeURIComponent(kv.slice(1).join('='));
    }
    return null;
  }

  function writeCookie(name, value) {
    var maxAge = 365 * 24 * 3600;
    var secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = name + '=' + encodeURIComponent(value) + '; path=/; max-age=' + maxAge + '; SameSite=Lax' + secure;
  }

  // Cookie ve localStorage birbirinin yedeği: biri silinirse diğerinden geri yüklenir
  function loadToken() {
    var fromCookie = readCookie(COOKIE);
    var fromLs = null;
    try { fromLs = window.localStorage.getItem(LS_KEY); } catch (e) { fromLs = null; }
    var token = fromCookie || fromLs;
    if (token) saveToken(token);
    return token;
  }

  function saveToken(token) {
    try { window.localStorage.setItem(LS_KEY, token); } catch (e) { /* yoksay */ }
    writeCookie(COOKIE, token);
  }

  function clearToken() {
    try { window.localStorage.removeItem(LS_KEY); } catch (e) { /* yoksay */ }
    document.cookie = COOKIE + '=; path=/; max-age=0; SameSite=Lax';
  }

  // Tarayıcı kimliği: token'dan bağımsız, bu tarayıcıya özel rastgele kimlik.
  // Sunucu bununla aynı telefonun birden fazla personel için kullanıldığını fark eder. Token silinse de kalır.
  var BID_KEY = 'pdks_bid';
  function loadBid() {
    var b = readCookie(BID_KEY);
    var ls = null;
    try { ls = window.localStorage.getItem(BID_KEY); } catch (e) { ls = null; }
    b = b || ls;
    if (!b || !/^[a-f0-9]{16,64}$/.test(b)) {
      b = '';
      try {
        var arr = new Uint8Array(16);
        window.crypto.getRandomValues(arr);
        for (var i = 0; i < arr.length; i++) b += ('0' + arr[i].toString(16)).slice(-2);
      } catch (e) {
        while (b.length < 32) b += Math.floor(Math.random() * 16).toString(16);
      }
    }
    try { window.localStorage.setItem(BID_KEY, b); } catch (e) { /* yoksay */ }
    writeCookie(BID_KEY, b);
    return b;
  }

  function post(url, data, token) {
    var headers = { 'Content-Type': 'application/json' };
    if (token) headers['X-PDKS-Token'] = token;
    return fetch(url, {
      method: 'POST',
      headers: headers,
      credentials: 'same-origin',
      body: JSON.stringify(data || {})
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        return { status: res.status, body: body };
      });
    });
  }

  // --- konum ---
  function getPosition() {
    return new Promise(function (resolve) {
      if (!navigator.geolocation) return resolve({ coords: null, reason: 'unsupported' });
      var done = false;
      var timer = setTimeout(function () {
        if (!done) { done = true; resolve({ coords: null, reason: 'timeout' }); }
      }, GEO_TIMEOUT + 1500);
      navigator.geolocation.getCurrentPosition(
        function (pos) {
          if (done) return;
          done = true; clearTimeout(timer);
          resolve({
            coords: {
              lat: pos.coords.latitude,
              lng: pos.coords.longitude,
              accuracy: pos.coords.accuracy
            }
          });
        },
        function (err) {
          if (done) return;
          done = true; clearTimeout(timer);
          resolve({ coords: null, reason: err && err.code === 1 ? 'denied' : 'unavailable' });
        },
        { enableHighAccuracy: true, timeout: GEO_TIMEOUT, maximumAge: 0 }
      );
    });
  }

  function geoErrorMessage(reason) {
    if (reason === 'denied') {
      return {
        title: 'Konum izni reddedilmiş',
        body: 'Tarayıcı bu site için konum iznini reddetmiş, bu yüzden soru sorulmuyor. ' +
          'iPhone (Safari): adres çubuğundaki "aA" simgesi → Web Sitesi Ayarları → Konum → İzin Ver. ' +
          'iPhone (Chrome): telefonun Ayarlar → Chrome → Konum → "Uygulamayı Kullanırken" seçin, sonra sayfayı yenileyin. ' +
          'Olmazsa: Ayarlar → Gizlilik ve Güvenlik → Konum Servisleri açık olmalı. ' +
          'Android (Chrome): adres çubuğundaki kilit simgesi → İzinler → Konum → İzin Ver. ' +
          'QR\'ı WhatsApp/Instagram içinde açtıysanız kamerayla okutup normal tarayıcıda açın. ' +
          'Sonra "Tekrar dene"ye basın.'
      };
    }
    return {
      title: 'Konum alınamadı',
      body: 'GPS sinyali alınamadı. Telefonunuzun konum servislerinin açık olduğundan emin olun, ' +
        'mümkünse açık alana geçin ve tekrar deneyin. Giriş-çıkış için konum doğrulaması zorunludur.'
    };
  }

  // --- ekranlar ---
  function renderResult(data) {
    var isIn = data.type === 'in';
    var box = $('result-box');
    box.className = 'big-result ' + (isIn ? 'in' : 'out');
    $('result-type').textContent = isIn ? 'GİRİŞ' : 'ÇIKIŞ';
    $('result-time').textContent = data.time;
    $('result-name').textContent = data.name;
    $('result-location').textContent = data.location;
    var flagBox = $('result-flag');
    var flagText = '';
    if (data.flagged) {
      flagText = data.flag_reason === 'out_of_range'
        ? 'Kaydedildi, konum doğrulanamadı (lokasyon dışındasınız).'
        : 'Kaydedildi, konum doğrulanamadı.';
    } else if (data.late && data.type === 'in') {
      flagText = '⏰ Geç giriş kaydedildi — mesai başlangıcı ' + (data.shiftStart || '08:30') + '. Lütfen zamanında gelmeye özen gösterin.';
    }
    flagBox.classList.toggle('hidden', !flagText);
    if (flagText) flagBox.textContent = flagText;
    $('result-dup').classList.toggle('hidden', !data.duplicate);
    var today = data.today || [];
    $('today-list').textContent = today.length
      ? 'Bugün: ' + today.map(function (c) {
          return (c.type === 'in' ? 'giriş ' : 'çıkış ') + c.time;
        }).join(' · ')
      : '';
    show('s-result');
  }

  function renderPending(name, type) {
    $('pending-name').textContent = name ? name + ' — ' + (type === 'change' ? 'cihaz değişikliği talebi' : 'yeni kayıt talebi') : '';
    show('s-pending');
  }

  // Sayfa açılınca otomatik işlem YAPILMAZ: duruma göre tek buton gösterilir.
  function renderAction(body, token) {
    var today = body.today || [];
    // Sıradaki işlem son kayda göre: içerideyse ÇIKIŞ, değilse (hiç kayıt yok ya da öğle arası çıkmış) GİRİŞ
    var last = today.length ? today[today.length - 1] : null;
    var next = last && last.type === 'in' ? 'out' : 'in';
    var btn = $('action-btn');
    btn.textContent = next === 'in' ? 'GİRİŞ YAP' : 'ÇIKIŞ YAP';
    btn.style.background = next === 'in' ? '#16a34a' : '#ea580c';
    btn.onclick = function () { doCheckin(token); };
    $('action-name').textContent = body.name || '';
    $('action-today').textContent = today.length
      ? 'Bugün: ' + today.map(function (c) {
          return (c.type === 'in' ? 'giriş ' : 'çıkış ') + c.time;
        }).join(' · ')
      : '';
    setLeaveRole(body.izinSef);
    $('report-open').classList.toggle('hidden', !body.rapor);
    show('s-action');
    loadLeaves(true);
  }

  // ES5 + Promise (eski tarayicilarda async/await butun sayfayi bozar). Token URL'ye yazilmaz, baslikla gider.
  function setLeaveRole(sef) {
    $('leave-open').textContent = sef ? 'Başkası için izin talebi aç' : 'İzin talebi aç';
    $('report-open').textContent = sef ? 'Başkası için rapor yükle' : 'Rapor yükle';
    $('leave-title').textContent = reportMode ? 'Rapor yükle' : (sef ? 'Başkası için izin talebi' : 'İzin talebi');
    $('leave-list-title').textContent = sef ? 'Açtığım talepler' : 'Taleplerim';
    $('leave-employee-field').classList.toggle('hidden', !sef);
    $('leave-employee').disabled = !sef;
    $('leave-employee').required = !!sef;
  }

  function dateLabel(day) { return day.split('-').reverse().join('.'); }

  function renderSignatureNotices(requests) {
    var notices = $('signature-notices');
    notices.textContent = '';
    requests.forEach(function (r) {
      var dates = dateLabel(r.start_day);
      if (r.start_day !== r.end_day) {
        if (r.start_day.slice(0, 4) === r.end_day.slice(0, 4)) dates = dates.slice(0, 5);
        dates += '–' + dateLabel(r.end_day);
      }
      var name = r.imza;
      var vowels = name.toLocaleLowerCase('tr').match(/[aeıioöuü]/g) || ['e'];
      var suffix = (/[aeıioöuü]$/i.test(name) ? 'y' : '') + (/[aıou]/.test(vowels[vowels.length - 1]) ? 'a' : 'e');
      var box = document.createElement('p');
      box.className = 'notice notice-warn';
      box.textContent = dates + " tarihli izin talebiniz onaylandı. Lütfen imza için " + name + "'" + suffix + ' gidiniz.';
      notices.appendChild(box);
    });
  }

  function renderLeaves(list, data) {
    list.textContent = data.talepler.length ? '' : 'Henüz talebiniz yok.';
    data.talepler.forEach(function (r) {
      var row = document.createElement('p');
      var status = r.durum;
      if (r.status === 'approved' && r.imza) {
        status += r.signed_at ? ' · imzalandı' : ' · imza bekliyor (' + r.imza + ')';
      }
      row.textContent = (data.sef ? r.ad + ' · ' : '') + dateLabel(r.start_day) + ' – ' + dateLabel(r.end_day) + ' · ' + r.tur +
        ' · ' + r.work_days + ' iş günü · ' + status + ' ';
      var unsigned = r.status === 'approved' && r.imza && !r.signed_at;
      if ((r.status === 'pending' || unsigned) && (data.sef || r.acan === null)) {
        var cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-sm btn-ghost';
        cancel.textContent = 'İptal et';
        cancel.onclick = function () {
          if (window.confirm(unsigned ? 'Onaylanmış bu izni iptal etmek istiyor musunuz?' : 'Bu izin talebini iptal etmek istiyor musunuz?')) {
            submitLeave('/api/izin/' + r.id + '/iptal', {}, cancel, 'Talebiniz iptal edildi.');
          }
        };
        row.appendChild(cancel);
      }
      list.appendChild(row);
    });
  }

  function loadLeaves(silent) {
    var version = ++leaveLoad;
    var list = $('leave-list');
    if (!silent) list.textContent = 'Talepler yükleniyor…';
    return fetch('/api/izin', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-PDKS-Token': loadToken() || '' }
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (version !== leaveLoad) return;
        if (!res.ok || !data.talepler) {
          if (!silent) list.textContent = data.error || 'Talepler yüklenemedi.';
          return;
        }
        setLeaveRole(data.sef);
        leaveBalance = data.bakiye || '';
        showBalance();
        $('report-open').classList.toggle('hidden', !data.rapor);
        if (data.sef) {
          var employee = $('leave-employee');
          var selected = employee.value;
          employee.options.length = 1;
          data.personel.forEach(function (person) {
            var option = new Option(person.name, String(person.id));
            option.selected = option.value === selected;
            employee.add(option);
          });
        }
        renderLeaves(list, data);
        renderSignatureNotices(data.imzaBekleyen || []);
      });
    }).catch(function () {
      if (!silent && version === leaveLoad) list.textContent = 'Talepler yüklenemedi. Bağlantınızı kontrol edip tekrar deneyin.';
    });
  }

  function refreshVisibleLeaves() {
    if (!document.hidden && (!$('s-action').classList.contains('hidden') || !$('s-leave').classList.contains('hidden'))) loadLeaves(true);
  }
  document.addEventListener('visibilitychange', refreshVisibleLeaves);
  window.addEventListener('focus', refreshVisibleLeaves);
  window.setInterval(refreshVisibleLeaves, 30000);

  function submitLeave(url, data, button, success) {
    button.disabled = true;
    var feedback = $('leave-feedback');
    var payload = { token: loadToken() };
    for (var k in data) if (Object.prototype.hasOwnProperty.call(data, k)) payload[k] = data[k];
    return post(url, payload).then(function (res) {
      var body = res.body || {};
      feedback.textContent = body.ok ? success : body.message || body.error || 'İşlem tamamlanamadı.';
      if (body.ok && url === '/api/izin') $('leave-form').reset();
      return loadLeaves();
    }).catch(function () {
      feedback.textContent = 'Bağlantı hatası. Talep durumunu kontrol edip tekrar deneyin.';
    }).then(function () {
      button.disabled = false;
    });
  }

  // Kalan yıllık izin yalnız kendi izin formunda görünür (rapor yüklerken ve şefte gizli).
  function showBalance() {
    var box = $('leave-balance');
    box.textContent = leaveBalance;
    box.classList.toggle('hidden', !leaveBalance || reportMode);
  }

  function openLeave(asReport) {
    reportMode = asReport;
    showBalance();
    setLeaveRole(!$('leave-employee').disabled);
    $('leave-fields').classList.toggle('hidden', asReport);
    $('leave-file-field').classList.toggle('hidden', !asReport);
    $('leave-file').value = '';
    if (asReport) setReportDates();
    $('leave-send').textContent = asReport ? 'Raporu gönder' : 'Talebi gönder';
    $('leave-feedback').textContent = '';
    show('s-leave');
    loadLeaves();
  }

  function setReportDates() {
    // İstanbul takvim günü (UTC+3), cihazın saat diliminden bağımsız.
    var today = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
    $('leave-start').value = today;
    $('leave-end').value = today;
  }

  function uploadFile(ticket, file, feedback) {
    return new Promise(function (resolve, reject) {
      var destination = document.createElement('a');
      destination.href = ticket.url;
      if (!/^https?:\/\//i.test(ticket.url) || destination.host === location.host) return reject();
      var xhr = new XMLHttpRequest();
      xhr.open('POST', ticket.url);
      xhr.setRequestHeader('X-Bilet', ticket.bilet);
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      feedback.textContent = 'Yükleniyor… %0';
      xhr.upload.onprogress = function (event) {
        if (event.lengthComputable && event.total) {
          feedback.textContent = 'Yükleniyor… %' + Math.round(event.loaded * 100 / event.total);
        }
      };
      xhr.onload = function () {
        if (xhr.status === 201) return resolve();
        var body;
        try { body = JSON.parse(xhr.responseText); } catch (e) { /* JSON yanıtı yok */ }
        reject(body && body.error);
      };
      xhr.onerror = xhr.onabort = xhr.ontimeout = function () { reject(); };
      xhr.send(file);
    });
  }

  function submitReport(data) {
    var button = $('leave-send');
    var feedback = $('leave-feedback');
    var file = $('leave-file').files[0];
    if (!file) { feedback.textContent = "Raporun fotoğrafını ya da PDF'ini seçin."; return; }
    if (file.size > 15 * 1024 * 1024) { feedback.textContent = 'Dosya çok büyük (en çok 15 MB).'; return; }
    button.disabled = true;
    $('leave-close').disabled = true;
    feedback.textContent = '';
    var failure = 'Yükleme başarısız, tekrar deneyin.';
    post('/api/izin/rapor-bilet', data, loadToken()).then(function (res) {
      if (res.status !== 200 || !res.body.bilet || !res.body.url) return Promise.reject(res.body.error);
      return uploadFile(res.body, file, feedback);
    }).then(function () {
      feedback.textContent = 'Raporunuz kaydedildi.';
      $('leave-form').reset();
      setReportDates();
      return loadLeaves();
    }).catch(function (error) {
      feedback.textContent = typeof error === 'string' && error ? error : failure;
    }).then(function () {
      button.disabled = false;
      $('leave-close').disabled = false;
    });
  }

  $('leave-open').onclick = function () { openLeave(false); };
  $('report-open').onclick = function () { openLeave(true); };
  $('leave-close').onclick = boot;
  $('leave-start').onchange = function () {
    $('leave-end').value = this.value;
  };
  $('leave-form').onsubmit = function (ev) {
    ev.preventDefault();
    if ($('leave-send').disabled) return;
    var data = { start: $('leave-start').value, end: $('leave-end').value };
    if (!$('leave-employee').disabled) data.employee_id = $('leave-employee').value;
    if (reportMode) return submitReport(data);
    data.type = $('leave-type').value;
    data.note = $('leave-note').value;
    submitLeave('/api/izin', data, $('leave-send'), 'Talebiniz iletildi. Onaylanınca burada görünecek.');
  };

  // --- akış ---
  function sendCheckin(token, coords, qr, confirm) {
    return post('/api/checkin', {
      token: token,
      bid: loadBid(),
      slug: SLUG,
      lat: coords.lat,
      lng: coords.lng,
      accuracy: coords.accuracy,
      qr: qr,
      confirm: confirm === true
    });
  }

  // --- kamera ile QR okuma ---
  var scanStream = null;
  function stopScan() {
    if (scanStream) {
      scanStream.getTracks().forEach(function (t) { t.stop(); });
      scanStream = null;
    }
    var v = $('scan-video');
    if (v) v.srcObject = null;
  }

  // null döndürürse kullanıcı vazgeçti; hata nesnesi { kind } ile reddedilir
  function scanQr() {
    return new Promise(function (resolve, reject) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof jsQR !== 'function') {
        return reject({ kind: 'unsupported' });
      }
      navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }).then(function (stream) {
        scanStream = stream;
        var video = $('scan-video');
        video.srcObject = stream;
        var p = video.play(); if (p && p.catch) p.catch(function () {});
        show('s-scan');
        var canvas = document.createElement('canvas');
        var cctx = canvas.getContext('2d', { willReadFrequently: true });
        var done = false;
        $('scan-cancel').onclick = function () { done = true; stopScan(); resolve(null); };
        (function tick() {
          if (done) return;
          if (video.readyState >= 2 && video.videoWidth) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            cctx.drawImage(video, 0, 0);
            var img = cctx.getImageData(0, 0, canvas.width, canvas.height);
            var found = jsQR(img.data, img.width, img.height);
            if (found && found.data && found.data.indexOf('PDKS|') === 0) {
              done = true; stopScan();
              return resolve(found.data);
            }
          }
          setTimeout(tick, 250);
        })();
      }).catch(function (err) {
        reject({ kind: err && err.name === 'NotAllowedError' ? 'denied' : 'error' });
      });
    });
  }

  function doCheckin(token) {
    scanQr().then(function (qr) {
      if (qr === null) { boot(); return null; } // okutmaktan vazgeçti
      setLoading('Konum alınıyor…');
      return getPosition().then(function (geo) {
        var coords = geo && geo.coords;
        if (!coords) {
          var m = geoErrorMessage(geo && geo.reason);
          message(m.title, m.body, 'err', true);
          return null;
        }
        setLoading('Kaydediliyor…');
        return sendCheckin(token, coords, qr, false).then(function (res) {
          return { res: res, coords: coords, qr: qr };
        });
      });
    }, function (err) {
      stopScan();
      if (err && err.kind === 'denied') {
        message('Kamera izni gerekli', 'QR okutmak için kameraya izin vermelisiniz. Tarayıcının kamera iznini açıp tekrar deneyin.', 'err', true);
      } else if (err && err.kind === 'unsupported') {
        message('Kamera açılamadı', 'Bu tarayıcı kamera erişimini desteklemiyor. Sayfayı Safari veya Chrome ile açın.', 'err', true);
      } else {
        message('Kamera açılamadı', 'Kamera başlatılamadı. Tekrar deneyin.', 'err', true);
      }
      return null;
    }).then(function (wrap) {
      if (!wrap) return;
      var res = wrap.res;
      var coords = wrap.coords;
      var qr = wrap.qr;
      var body = res.body || {};
      if (res.status === 200) return renderResult(body);
      if (body.state === 'qr_invalid') {
        return message('QR doğrulanamadı', body.error || 'Duvardaki güncel PDKS kodunu okutun.', 'err', true);
      }
      if (body.state === 'confirm_required') {
        $('confirm-body').textContent =
          'Erken çıkıyorsunuz (saat ' + (body.nowTime || '') + '). Onaylıyor musunuz?';
        $('confirm-yes').onclick = function () {
          setLoading('Kaydediliyor…');
          sendCheckin(token, coords, qr, true).then(function (res2) {
            var b2 = res2.body || {};
            if (res2.status === 200) return renderResult(b2);
            return message('Kayıt alınamadı', b2.error || 'Beklenmeyen bir hata oluştu.', 'err', true);
          }).catch(function () {
            message('Bağlantı hatası', 'İnternet bağlantınızı kontrol edip tekrar deneyin.', 'err', true);
          });
        };
        $('confirm-no').onclick = function () { boot(); }; // vazgeçince butona geri dön
        return show('s-confirm');
      }
      if (body.state === 'location_rejected') {
        return message(
          body.reason === 'out_of_range' ? 'İş yerinde değilsiniz' : 'Konum alınamadı',
          body.error || 'Konum doğrulanamadı. Kayıt alınmadı.',
          'err',
          true
        );
      }
      if (body.state === 'pending') return renderPending(body.name);
      if (body.state === 'unknown') { clearToken(); return startRegister(); }
      if (body.state === 'revoked' || body.state === 'rejected') {
        clearToken();
        return message(
          'Cihaz kaydı geçersiz',
          'Bu cihazın kaydı iptal edilmiş. Lütfen yeniden kayıt olun.',
          'err',
          true
        );
      }
      if (body.state === 'passive') {
        return message('Kayıt pasif', 'Kaydınız pasif durumda. Lütfen yöneticinizle görüşün.', 'err', false);
      }
      if (res.status === 429) {
        return message('Çok fazla deneme', body.message || 'Lütfen biraz bekleyip tekrar deneyin.', 'warn', true);
      }
      return message('Kayıt alınamadı', body.error || 'Beklenmeyen bir hata oluştu.', 'err', true);
    }).catch(function () {
      message('Bağlantı hatası', 'İnternet bağlantınızı kontrol edip tekrar deneyin.', 'err', true);
    });
  }

  function startRegister() { show('s-register'); }
  function startChange() { show('s-change'); }

  function boot() {
    if (!storageOk()) return show('s-nostorage');
    var token = loadToken();
    if (!token) return startRegister();

    setLoading('Kimlik doğrulanıyor…');
    post('/api/identify', { token: token }).then(function (res) {
      var body = res.body || {};
      if (body.state === 'ok') return renderAction(body, token);
      if (body.state === 'pending') return renderPending(body.name);
      if (body.state === 'passive') {
        return message('Kayıt pasif', 'Kaydınız pasif durumda. Lütfen yöneticinizle görüşün.', 'err', false);
      }
      if (body.state === 'revoked' || body.state === 'rejected') {
        clearToken();
        return message('Cihaz kaydı geçersiz', 'Bu cihazın kaydı iptal edilmiş. Lütfen yeniden kayıt olun.', 'err', true);
      }
      clearToken();
      return startRegister();
    }).catch(function () {
      message('Bağlantı hatası', 'İnternet bağlantınızı kontrol edip tekrar deneyin.', 'err', true);
    });
  }

  // --- form olayları ---
  $('register-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var err = $('register-error');
    err.classList.add('hidden');
    var btn = $('register-submit');
    btn.disabled = true;
    post('/api/register', {
      slug: SLUG,
      bid: loadBid(),
      name: $('name').value,
      phone: $('phone').value,
      kvkk: $('kvkk').checked
    }).then(function (res) {
      btn.disabled = false;
      var body = res.body || {};
      if (res.status === 200 && body.token) {
        saveToken(body.token);
        return renderPending(body.name, 'new');
      }
      if (body.code === 'already_registered') {
        $('change-phone').value = $('phone').value;
        startChange();
        var cerr = $('change-error');
        cerr.textContent = body.error;
        cerr.classList.remove('hidden');
        return;
      }
      err.textContent = body.error || body.message || 'Kayıt gönderilemedi.';
      err.classList.remove('hidden');
    }).catch(function () {
      btn.disabled = false;
      err.textContent = 'Bağlantı hatası. Tekrar deneyin.';
      err.classList.remove('hidden');
    });
  });

  $('change-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var err = $('change-error');
    err.classList.add('hidden');
    var btn = $('change-submit');
    btn.disabled = true;
    post('/api/device-change', { slug: SLUG, bid: loadBid(), phone: $('change-phone').value }).then(function (res) {
      btn.disabled = false;
      var body = res.body || {};
      if (res.status === 200 && body.token) {
        saveToken(body.token);
        if (body.state === 'ok') return boot(); // anında onaylandı → doğrudan GİRİŞ/ÇIKIŞ butonu
        return renderPending(body.name, 'change');
      }
      err.textContent = body.error || body.message || 'Talep gönderilemedi.';
      err.classList.remove('hidden');
    }).catch(function () {
      btn.disabled = false;
      err.textContent = 'Bağlantı hatası. Tekrar deneyin.';
      err.classList.remove('hidden');
    });
  });

  $('link-change').addEventListener('click', function (ev) { ev.preventDefault(); startChange(); });
  $('link-register').addEventListener('click', function (ev) { ev.preventDefault(); startRegister(); });
  $('message-retry').addEventListener('click', function () { boot(); });

  boot();
})();
