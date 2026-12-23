(function () {
  'use strict';

  if (window.__TTCleaner) return;

  var SAFETY_RE = /captcha|verify|verification|too many|too frequent|rate.?limit|risk|restricted|unusual|slow down|try again later|session expired|not logged|login required|blocked|forbidden|security/i;
  var SAFETY_STATUS = { 10000: true, 2150: true, 2210: true }; // VerifyCode, VideoLikeFreq, VideoLikeFreq2 (kode web TikTok)
  var ACCOUNT_INFO_URL = 'https://www.tiktok.com/passport/web/account/info/?aid=1988&app_language=id-ID&app_name=tiktok_web';

  var state = {
    running: false,
    stopped: false,
    token: null,
    mode: null,
    controller: null
  };

  // Batas aman halaman saat menghitung jumlah item (30-50 item per halaman).
  var MAX_COUNT_PAGES = 300;
  // Batas halaman saat menghitung sisa di akhir proses (hanya bila masih ada item gagal).
  var MAX_REMAINING_PAGES = 60;
  var countState = {
    active: false,
    cancelled: false,
    token: null
  };

  function rand(min, max) {
    return Math.floor(min + Math.random() * (max - min + 1));
  }

  function makeErr(code, message, safety) {
    var e = new Error(message || code || 'Error');
    e.code = code || 'ERROR';
    e.safety = !!safety;
    return e;
  }

  function emitWithToken(token, type, payload) {
    try {
      if (window.TTAndroid && typeof window.TTAndroid.onEvent === 'function') {
        window.TTAndroid.onEvent(String(token || ''), String(type), JSON.stringify(payload || {}));
      }
    } catch (e) {}
  }

  function emit(type, payload) {
    emitWithToken(state.token, type, payload);
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      var end = Date.now() + Math.max(0, ms);
      (function tick() {
        if (state.stopped || Date.now() >= end) {
          resolve();
          return;
        }
        setTimeout(tick, Math.min(200, Math.max(1, end - Date.now())));
      })();
    });
  }

  function countSleep(ms, token) {
    return new Promise(function (resolve) {
      var end = Date.now() + Math.max(0, ms);
      (function tick() {
        if (countState.cancelled || countState.token !== token || !countState.active || Date.now() >= end) {
          resolve();
          return;
        }
        setTimeout(tick, Math.min(200, Math.max(1, end - Date.now())));
      })();
    });
  }

  function cancelCountInternal() {
    var wasActive = countState.active;
    countState.cancelled = true;
    countState.active = false;
    countState.token = null;
    if (wasActive && state.controller) {
      try {
        state.controller.__ttCancel = true;
        state.controller.abort();
      } catch (e) {}
      state.controller = null;
    }
  }

  function getTimeZone() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch (e) {
      return 'UTC';
    }
  }

  function readHydration() {
    try {
      var d = window.__$UNIVERSAL_DATA$__ || null;
      if (d && d.__DEFAULT_SCOPE__) return d;
      var el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
      if (el && el.textContent) return JSON.parse(el.textContent);
    } catch (e) {}
    return null;
  }

  function getAppContext() {
    try {
      var d = readHydration();
      if (!d || !d.__DEFAULT_SCOPE__) return null;
      var ctx = d.__DEFAULT_SCOPE__['webapp.app-context'];
      if (!ctx) return null;
      var u = ctx.user || {};
      return {
        secUid: u.secUid || u.sec_uid || null,
        username: u.username || u.uniqueId || null,
        nickname: u.nickname || null,
        csrfToken: ctx.csrfToken || null,
        userAgent: ctx.userAgent || (typeof navigator !== 'undefined' && navigator.userAgent) || '',
        odinId: ctx.odinId || '',
        deviceId: ctx.wid || '',
        region: ctx.region || '',
        userRegion: u.region || '',
        webIdCreatedTime: ctx.webIdCreatedTime != null ? String(ctx.webIdCreatedTime) : '',
        language: ctx.language || 'id-ID',
        loggedIn: !!(u && (u.secUid || u.uid || u.id))
      };
    } catch (e) {
      return null;
    }
  }

  // ===== Deteksi lingkungan & parameter mengikuti fetch client web TikTok =====

  function detectIsMobile(ua) {
    if (!ua || ua.length > 1000) return false;
    return /\(i[^;]+;( U;)? CPU.+Mac OS X/.test(ua) || /Android|android|Adr/.test(ua);
  }

  function detectOs(ua) {
    if (!ua || ua.length > 1000) return 'unknown';
    if (/Android|android|Adr/.test(ua)) return 'android';
    if (/X11/.test(ua)) return 'linux';
    if (/\(i[^;]+;( U;)? CPU.+Mac OS X/.test(ua)) return 'ios';
    if (/\(Macintosh; Intel /.test(ua)) return 'mac';
    if (/Win\d{2}|Windows/.test(ua)) return 'windows';
    return 'unknown';
  }

  function getCookie(name) {
    try {
      var ck = (typeof document !== 'undefined' && document.cookie) || '';
      var m = ck.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
      if (!m || !m[1]) return '';
      try {
        return decodeURIComponent(m[1]);
      } catch (e) {
        return m[1];
      }
    } catch (e) {
      return '';
    }
  }

  function fromPage() {
    var p = '/';
    try {
      p = String((typeof location !== 'undefined' && location.pathname) || '/');
    } catch (e) {}
    var t = p.replace(/\/$/, '');
    if (p === '/' || t === '' || t === '/foryou' || /^\/foryou/.test(t)) return 'fyp';
    if (p.indexOf('/following') === 0) return 'following';
    if (p.indexOf('/friends') === 0) return 'friend';
    if (p.indexOf('/setting') === 0) return 'setting';
    if (p.indexOf('/search') === 0) return 'search';
    if (p.indexOf('/message') === 0) return 'message';
    if (p.indexOf('/video') === 0) return 'video';
    if (p.indexOf('/@') === 0) return p.indexOf('/live') >= 0 ? '' : 'user';
    if (p.indexOf('/music') === 0) return 'music';
    if (p.indexOf('/tag') === 0) return 'hashtag';
    return '';
  }

  function currentHost() {
    try {
      if (typeof location !== 'undefined') {
        if (location.hostname) return String(location.hostname);
        if (location.href) {
          var m = String(location.href).match(/^[a-z][a-z0-9+.-]*:\/\/([^\/:?#]+)/i);
          if (m) return m[1].toLowerCase();
        }
      }
    } catch (e) {}
    return '';
  }

  function runtimeInfo(ctx) {
    var out = {
      fetchWrapped: false,
      acrawler: false,
      mssdk: false,
      secsdk: false,
      initSecsdk: false,
      host: currentHost(),
      mobile: false,
      csrf: false
    };
    try {
      var f = window.fetch;
      if (typeof f === 'function') {
        var src = '';
        try {
          src = Function.prototype.toString.call(f);
        } catch (e) {}
        out.fetchWrapped = !/\[native code\]/.test(src);
      }
    } catch (e) {}
    try { out.acrawler = !!window.byted_acrawler; } catch (e) {}
    try { out.mssdk = !!window._mssdk; } catch (e) {}
    try { out.secsdk = !!window.secsdk; } catch (e) {}
    try { out.initSecsdk = !!window._FETCH_SDK_INIT_SECSDK; } catch (e) {}
    if (ctx) {
      out.mobile = detectIsMobile(ctx.userAgent || '');
      out.csrf = !!ctx.csrfToken;
    }
    return out;
  }

  function runtimeDiag(ctx) {
    var r = runtimeInfo(ctx);
    var sdk = [];
    if (r.acrawler) sdk.push('acrawler');
    if (r.mssdk) sdk.push('mssdk');
    if (r.secsdk) sdk.push('secsdk');
    if (r.initSecsdk) sdk.push('secsdk-init');
    var parts = [
      'fetch=' + (r.fetchWrapped ? 'wrap' : 'native'),
      'sdk=' + (sdk.length ? sdk.join(',') : '-'),
      'host=' + (r.host || '-')
    ];
    if (ctx) {
      parts.push('ua=' + (r.mobile ? 'mobile' : 'desktop'));
      parts.push('loginCtx=' + (ctx.loggedIn ? 'ya' : 'tidak'));
      parts.push('csrf=' + (r.csrf ? 'ada' : 'kosong'));
    }
    return parts.join('; ');
  }

  function fetchWithTimeout(url, init, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var ctrl = null;
      try {
        ctrl = new AbortController();
      } catch (e) {
        ctrl = null;
      }
      state.controller = ctrl;
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        if (state.controller === ctrl) state.controller = null;
        if (ctrl) {
          try {
            ctrl.abort();
          } catch (e) {}
        }
        reject(makeErr('timeout', 'Permintaan ke TikTok timeout.', false));
      }, timeoutMs || 20000);

      var opts = {};
      if (init) {
        for (var k in init) {
          if (Object.prototype.hasOwnProperty.call(init, k)) opts[k] = init[k];
        }
      }
      opts.credentials = 'include';
      opts.cache = 'no-store';
      if (ctrl) opts.signal = ctrl.signal;

      var p;
      try {
        p = window.fetch(url, opts);
      } catch (e) {
        clearTimeout(timer);
        done = true;
        if (state.controller === ctrl) state.controller = null;
        reject(makeErr('network', 'Gagal menghubungi TikTok: ' + ((e && e.message) || e), true));
        return;
      }

      p.then(function (res) {
        return res.text().then(function (text) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (state.controller === ctrl) state.controller = null;
          resolve({ res: res, text: text });
        }, function (e) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (state.controller === ctrl) state.controller = null;
          if (ctrl && ctrl.__ttCancel) {
            reject(makeErr('cancelled', 'Dibatalkan.', false));
          } else {
            reject(makeErr('network', 'Gagal membaca respons TikTok: ' + ((e && e.message) || e), false));
          }
        });
      }, function (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (state.controller === ctrl) state.controller = null;
        if (err && err.name === 'AbortError') {
          if (ctrl && ctrl.__ttCancel) reject(makeErr('cancelled', 'Dibatalkan.', false));
          else if (state.stopped) reject(makeErr('stopped', 'Dihentikan.', false));
          else reject(makeErr('timeout', 'Permintaan ke TikTok timeout.', false));
        } else {
          reject(makeErr('network', 'Gagal terhubung ke TikTok: ' + ((err && err.message) || err), false));
        }
      });
    });
  }

  async function request(url, init, opts) {
    opts = opts || {};
    if (opts.isCancelled && opts.isCancelled()) throw makeErr('cancelled', 'Dibatalkan.', false);
    var out;
    try {
      out = await fetchWithTimeout(url, init, opts.timeout || 20000);
    } catch (e) {
      if (e.code === 'stopped' || e.code === 'cancelled') throw e;
      if (opts.isCancelled && opts.isCancelled()) throw makeErr('cancelled', 'Dibatalkan.', false);
      if (opts.retries > 0 && (e.code === 'timeout' || e.code === 'network')) {
        await sleep(1500 + rand(0, 900));
        if (state.stopped) throw makeErr('stopped', 'Dihentikan.', false);
        if (opts.isCancelled && opts.isCancelled()) throw makeErr('cancelled', 'Dibatalkan.', false);
        return request(url, init, {
          retries: opts.retries - 1,
          timeout: opts.timeout,
          allowEmpty: opts.allowEmpty,
          isCancelled: opts.isCancelled
        });
      }
      throw e;
    }

    if (opts.isCancelled && opts.isCancelled()) throw makeErr('cancelled', 'Dibatalkan.', false);

    var res = out.res;
    var text = out.text || '';
    var status = res.status;

    if (status === 401 || status === 403 || status === 429) {
      throw makeErr(
        'http_' + status,
        'TikTok menolak permintaan (HTTP ' + status + '). Kemungkinan sesi berakhir atau kena batas keamanan.',
        true
      );
    }
    if (status >= 500) {
      if (opts.retries > 0) {
        await sleep(1500 + rand(0, 900));
        if (state.stopped) throw makeErr('stopped', 'Dihentikan.', false);
        if (opts.isCancelled && opts.isCancelled()) throw makeErr('cancelled', 'Dibatalkan.', false);
        return request(url, init, {
          retries: opts.retries - 1,
          timeout: opts.timeout,
          allowEmpty: opts.allowEmpty,
          isCancelled: opts.isCancelled
        });
      }
      throw makeErr('http_' + status, 'Server TikTok sedang bermasalah (HTTP ' + status + ').', false);
    }
    if (!res.ok) {
      // HTTP 400/404 dsb. kadang tetap membawa pesan verifikasi/rate-limit dari TikTok.
      if (text && SAFETY_RE.test(text)) {
        throw makeErr(
          'http_' + status,
          'TikTok meminta verifikasi atau membatasi permintaan (HTTP ' + status + ').',
          true
        );
      }
      var he = makeErr('http_' + status, 'TikTok menolak permintaan (HTTP ' + status + ').', false);
      he.httpStatus = status;
      throw he;
    }

    if (!text.trim()) {
      if (opts.allowEmpty) {
        return { empty: true, json: null, raw: '', status: status };
      }
      throw makeErr(
        'empty',
        'TikTok mengembalikan respons kosong. Kemungkinan perlu verifikasi atau terlalu cepat; tunggu beberapa saat lalu coba lagi.',
        true
      );
    }

    var json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw makeErr(
        'bad_json',
        'Respons TikTok tidak bisa dibaca. Kemungkinan halaman meminta verifikasi atau login ulang.',
        true
      );
    }
    return { empty: false, json: json, raw: text, status: status };
  }

  async function fetchAccountInfo() {
    try {
      var r = await request(ACCOUNT_INFO_URL, {
        method: 'GET',
        headers: { accept: '*/*' }
      }, { retries: 0, timeout: 12000 });
      var j = r.json || {};
      var d = j.data || {};
      if (j.message === 'success' && (d.sec_user_id || d.sec_uid || d.secUid || d.user_id_str)) {
        return {
          ok: true,
          secUid: d.sec_user_id || d.sec_uid || d.secUid || '',
          username: d.username || '',
          nickname: d.nickname || d.screen_name || ''
        };
      }
      return { ok: false };
    } catch (e) {
      if (e && e.code === 'stopped') throw e;
      if (e && e.safety) throw e;
      return { ok: false };
    }
  }

  async function resolveContext(freshCsrf) {
    var ctx = getAppContext();
    if (ctx) {
      if (freshCsrf) ctx.csrfToken = freshCsrf;
      else if (!ctx.loggedIn) ctx.csrfToken = null; // token hydration tamu bisa basi setelah login SPA
    }
    if (ctx && ctx.loggedIn && ctx.secUid) return ctx;

    var info = await fetchAccountInfo();
    if (!info.ok || !info.secUid) {
      throw makeErr(
        'no_session',
        'Sesi login TikTok tidak ditemukan. Silakan login ulang lalu coba lagi.',
        true
      );
    }

    if (!ctx) {
      ctx = {
        secUid: info.secUid,
        username: info.username,
        nickname: info.nickname,
        csrfToken: freshCsrf || null,
        userAgent: (typeof navigator !== 'undefined' && navigator.userAgent) || '',
        odinId: '',
        deviceId: '',
        region: '',
        userRegion: '',
        webIdCreatedTime: '',
        language: 'id-ID',
        loggedIn: true
      };
    } else {
      ctx.secUid = info.secUid;
      ctx.username = ctx.username || info.username;
      ctx.loggedIn = true;
      if (freshCsrf) ctx.csrfToken = freshCsrf;
    }
    return ctx;
  }

  // Parameter mengikuti fetch client web TikTok (risk params + endpoint query),
  // menyesuaikan UA mobile/desktop agar tidak mismatch dengan WebView.
  function addCommonParams(params, ctx) {
    var nav = (typeof navigator !== 'undefined' && navigator) || {};
    var doc = (typeof document !== 'undefined' && document) || {};
    var win = (typeof window !== 'undefined' && window) || {};
    var ua = ctx.userAgent || nav.userAgent || '';
    var isMobile = detectIsMobile(ua);
    var os = detectOs(ua);
    var lang = ctx.language || nav.language || 'en';
    var cookieEnabled = true;
    try {
      if (typeof nav.cookieEnabled === 'boolean') cookieEnabled = nav.cookieEnabled;
    } catch (e) {}
    var online = true;
    try {
      if (typeof nav.onLine === 'boolean') online = nav.onLine;
    } catch (e) {}
    var pageVisible = true;
    try {
      if (doc.visibilityState === 'hidden') pageVisible = false;
    } catch (e) {}
    var fullscreen = false;
    try {
      if (typeof win.matchMedia === 'function') {
        fullscreen = !!win.matchMedia('(display-mode: fullscreen)').matches;
      }
    } catch (e) {}
    var histLen = 1;
    try {
      if (win.history && win.history.length) histLen = win.history.length;
    } catch (e) {}
    var referer = '';
    try {
      referer = doc.referrer || '';
    } catch (e) {}
    var rootReferer = '';
    try {
      if (typeof sessionStorage !== 'undefined' && sessionStorage) {
        rootReferer = sessionStorage.getItem('webapp-session-referer') || '';
      }
    } catch (e) {}
    var sw = 0;
    var sh = 0;
    try {
      if (win.screen) {
        sw = win.screen.width || 0;
        sh = win.screen.height || 0;
      }
    } catch (e) {}

    params.set('aid', '1988');
    params.set('app_name', 'tiktok_web');
    params.set('channel', 'tiktok_web');
    params.set('device_platform', isMobile ? 'web_mobile' : 'web_pc');
    if (ctx.deviceId) params.set('device_id', ctx.deviceId);
    params.set('region', ctx.region || '');
    params.set('priority_region', ctx.userRegion || '');
    params.set('os', os);
    params.set('referer', referer);
    params.set('root_referer', rootReferer);
    params.set('cookie_enabled', cookieEnabled ? 'true' : 'false');
    params.set('screen_width', String(sw));
    params.set('screen_height', String(sh));
    params.set('browser_language', nav.language || lang);
    params.set('browser_platform', nav.platform || '');
    params.set('browser_name', nav.appCodeName || 'Mozilla');
    params.set('browser_version', nav.appVersion || '');
    params.set('browser_online', online ? 'true' : 'false');
    var fp = getCookie('s_v_web_id');
    if (fp) params.set('verifyFp', fp);
    params.set('app_language', lang);
    params.set('webcast_language', lang);
    params.set('tz_name', getTimeZone());
    params.set('is_page_visible', pageVisible ? 'true' : 'false');
    params.set('focus_state', 'true');
    params.set('is_fullscreen', fullscreen ? 'true' : 'false');
    params.set('history_len', String(histLen));
    params.set('user_is_login', 'true');
    params.set('data_collection_enabled', 'true');
    if (ctx.webIdCreatedTime) params.set('WebIdLastTime', String(ctx.webIdCreatedTime));
    if (ctx.odinId) params.set('odinId', String(ctx.odinId));
    var from = fromPage();
    if (from) params.set('from_page', from);
    return params;
  }

  // Respons kosong / non-JSON / bukan status 0 TIDAK PERNAH dianggap sukses.
  // Untuk unlike, is_digg === 0 dicatat sebagai sinyal risiko (web TikTok juga
  // menganggapnya gagal), tetapi keputusan akhir tetap lewat verifikasi daftar.
  async function actionRequest(url, ctx, opts) {
    opts = opts || {};
    var nav = (typeof navigator !== 'undefined' && navigator) || {};
    var headers = {
      accept: '*/*',
      'accept-language': (nav.language ? String(nav.language) : 'en-US') + ',en;q=0.9',
      'content-type': 'application/x-www-form-urlencoded'
    };
    if (opts.csrf && ctx.csrfToken) headers['tt-csrf-token'] = ctx.csrfToken;

    var r = await request(url, {
      method: 'POST',
      headers: headers,
      body: ''
    }, { retries: 0, timeout: 20000 });

    var j = r.json;
    if (!j || typeof j !== 'object' || Object.prototype.toString.call(j) === '[object Array]') {
      throw makeErr(
        'bad_response',
        'Respons TikTok tidak dikenali (bukan objek JSON). Kemungkinan perlu verifikasi atau login ulang.',
        true
      );
    }
    var sc = (typeof j.status_code === 'number')
      ? j.status_code
      : ((typeof j.statusCode === 'number') ? j.statusCode : null);
    if (sc === null) {
      throw makeErr(
        'bad_response',
        'Respons TikTok tidak memuat status_code. Kemungkinan perlu verifikasi atau login ulang.',
        true
      );
    }
    if (sc !== 0) {
      var msg = j.status_msg || j.statusMsg || j.message || ('TikTok menolak aksi (kode ' + sc + ').');
      var msgStr = String(msg);
      throw makeErr(
        'action_' + sc,
        msgStr,
        SAFETY_RE.test(msgStr) || !!SAFETY_STATUS[sc]
      );
    }
    return {
      ok: true,
      data: j,
      risky: opts.checkUnliked ? (j.is_digg === 0) : false
    };
  }

  async function unlikeItem(ctx, id) {
    var params = addCommonParams(new URLSearchParams(), ctx);
    params.set('aweme_id', String(id));
    params.set('type', '0');
    return actionRequest('https://www.tiktok.com/api/commit/item/digg/?' + params.toString(), ctx, {
      csrf: true,
      checkUnliked: true
    });
  }

  async function unrepostItem(ctx, id) {
    var params = addCommonParams(new URLSearchParams(), ctx);
    params.set('item_id', String(id));
    // Web TikTok memanggil /tiktok/v1/upvote/delete tanpa header tt-csrf-token eksplisit.
    return actionRequest('https://www.tiktok.com/tiktok/v1/upvote/delete?' + params.toString(), ctx, {
      csrf: false
    });
  }

  async function listPage(ctx, mode, cursor, repostPageSize, isCancelled) {
    var isLikes = mode === 'likes';
    var params = new URLSearchParams({
      count: String(isLikes ? 30 : repostPageSize),
      coverFormat: '2',
      cursor: String(cursor || '0'),
      needPinnedItemIds: 'true',
      post_item_list_request_type: '0',
      secUid: ctx.secUid || ''
    });
    addCommonParams(params, ctx);
    var url = 'https://www.tiktok.com' +
      (isLikes ? '/api/favorite/item_list/' : '/api/repost/item_list/') +
      '?' + params.toString();

    var r = await request(url, {
      method: 'GET',
      headers: { accept: '*/*' }
    }, { retries: 2, timeout: 20000, isCancelled: isCancelled });

    var j = r.json;
    // Daftar kosong / objek aneh TIDAK boleh dianggap "semua item sudah hilang".
    // Respons sah TikTok selalu JSON object dengan status_code numerik + array item.
    if (!j || typeof j !== 'object' || Object.prototype.toString.call(j) === '[object Array]') {
      throw makeErr(
        'bad_response',
        'Respons daftar TikTok tidak dikenali (bukan objek JSON). Kemungkinan perlu verifikasi atau login ulang.',
        true
      );
    }
    var sc = (typeof j.status_code === 'number')
      ? j.status_code
      : ((typeof j.statusCode === 'number') ? j.statusCode : null);
    if (sc === null) {
      throw makeErr(
        'bad_response',
        'Respons daftar TikTok tidak memuat status_code. Kemungkinan perlu verifikasi atau login ulang.',
        true
      );
    }
    if (sc !== 0) {
      var msg = j.status_msg || j.statusMsg || j.message || ('TikTok menolak daftar (kode ' + sc + ').');
      throw makeErr('list_' + sc, String(msg), SAFETY_RE.test(String(msg)) || !!SAFETY_STATUS[sc]);
    }

    var arr = null;
    if (Array.isArray(j.itemList)) arr = j.itemList;
    else if (Array.isArray(j.item_list)) arr = j.item_list;
    else if (Array.isArray(j.items)) arr = j.items;
    if (!arr) {
      throw makeErr(
        'bad_response',
        'Respons daftar TikTok tidak memuat itemList. Kemungkinan perlu verifikasi atau login ulang.',
        true
      );
    }

    var items = [];
    for (var i = 0; i < arr.length; i++) {
      var it = arr[i] || {};
      var id = it.id || it.aweme_id || it.item_id || (it.video && it.video.id) || '';
      if (!id) continue;
      var author = (it.author && (it.author.uniqueId || it.author.unique_id)) || '';
      var desc = it.desc || it.description || it.title || '';
      items.push({
        id: String(id),
        author: String(author || ''),
        desc: String(desc).replace(/\s+/g, ' ').trim().slice(0, 120)
      });
    }

    return {
      items: items,
      hasMore: !!(j.hasMore != null ? j.hasMore : j.has_more),
      cursor: j.cursor != null ? String(j.cursor) : null
    };
  }

  // Menghitung item pada daftar Suka/Repost dengan paginasi cursor (hanya membaca).
  // shouldStop dipanggil sebelum/sesudah request; afterPage dipanggil tiap halaman
  // dengan (partial, hasMorePages). Melempar {code:'cancelled'} bila dihentikan.
  async function iterateCount(ctx, mode, shouldStop, afterPage, maxPages) {
    var limit = maxPages || MAX_COUNT_PAGES;
    var repostPageSize = 50;
    var cursor = '0';
    var prevCursor = null;
    var seen = {};
    var count = 0;
    var pages = 0;
    var truncated = false;

    function stopped() {
      return !!(shouldStop && shouldStop());
    }

    while (true) {
      if (stopped()) throw makeErr('cancelled', 'Dibatalkan.', false);
      if (pages >= limit) {
        truncated = true;
        break;
      }

      var res;
      try {
        res = await listPage(ctx, mode, cursor, repostPageSize, shouldStop);
      } catch (e) {
        if (stopped()) throw makeErr('cancelled', 'Dibatalkan.', false);
        if (mode === 'reposts' && e && e.httpStatus === 400 && repostPageSize === 50) {
          repostPageSize = 30;
          res = await listPage(ctx, mode, cursor, repostPageSize, shouldStop);
        } else {
          throw e;
        }
      }
      if (stopped()) throw makeErr('cancelled', 'Dibatalkan.', false);

      pages++;
      var items = res.items || [];
      for (var i = 0; i < items.length; i++) {
        var id = items[i].id;
        if (id && !seen[id]) {
          seen[id] = true;
          count++;
        }
      }

      var hasMore = !!res.hasMore && items.length > 0;
      var nextCursor = res.cursor;
      if (hasMore && (!nextCursor || nextCursor === '0' || nextCursor === cursor || nextCursor === prevCursor)) {
        hasMore = false;
      }

      if (afterPage) await afterPage({ count: count, pages: pages }, hasMore);
      if (stopped()) throw makeErr('cancelled', 'Dibatalkan.', false);
      if (!hasMore) break;

      prevCursor = cursor;
      cursor = nextCursor;
    }

    return { count: count, pages: pages, truncated: truncated };
  }

  async function waitRuntimeReady(shouldCancel) {
    var deadline = Date.now() + 8000;
    while (true) {
      if (state.stopped) throw makeErr('stopped', 'Dihentikan.', false);
      if (shouldCancel && shouldCancel()) throw makeErr('cancelled', 'Dibatalkan.', false);
      var info = runtimeInfo(null);
      if (info.fetchWrapped && (info.acrawler || info.mssdk)) return info;
      if (Date.now() >= deadline) {
        throw makeErr(
          'runtime_not_ready',
          'Sistem keamanan halaman TikTok belum siap (' + runtimeDiag(null) + '). Tunggu halaman selesai dimuat lalu coba lagi, atau tekan Muat ulang.',
          false
        );
      }
      await sleep(350);
    }
  }

  async function run(token, mode, opts) {
    state.token = token;
    state.mode = mode;
    opts = opts || {};
    var ctx = null;

    var stats = { removed: 0, failed: 0, pages: 0, remaining: null, remainingTruncated: false, lastFailure: '' };
    var failedIds = {};
    var pending = []; // item yang sudah dicoba, menunggu verifikasi daftar
    var pacing = { count: 0, groupSize: rand(35, 45) };

    function markFailed(id, msg) {
      if (!id) return;
      failedIds[id] = true;
      stats.failed = Object.keys(failedIds).length;
      if (msg) stats.lastFailure = msg;
    }

    function clearFailed(id) {
      if (id && failedIds[id]) {
        delete failedIds[id];
        stats.failed = Object.keys(failedIds).length;
      }
    }

    function progress(stage, message, extra) {
      var p = { stage: stage, removed: stats.removed, failed: stats.failed };
      if (stats.remaining !== null) p.remaining = stats.remaining;
      if (stats.remainingTruncated) p.remainingTruncated = true;
      if (stats.lastFailure) p.lastFailure = stats.lastFailure;
      if (message) p.message = message;
      if (extra) {
        for (var k in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, k)) p[k] = extra[k];
        }
      }
      emit('progress', p);
    }

    try {
      progress('start', 'Memeriksa halaman & sesi TikTok...', null);
      var host = currentHost();
      if (host !== 'www.tiktok.com' && host !== 'tiktok.com') {
        throw makeErr(
          'bad_origin',
          'Halaman TikTok tidak berada di www.tiktok.com. Muat ulang halaman utama TikTok lalu coba lagi.',
          false
        );
      }

      // Pastikan hook fetch + SDK tanda tangan TikTok sudah terpasang di halaman.
      await waitRuntimeReady();
      if (state.stopped) throw makeErr('stopped', 'Dihentikan.', false);

      ctx = await resolveContext(opts.csrfToken);
      if (!ctx || !ctx.secUid) {
        throw makeErr('no_session', 'Sesi login TikTok tidak ditemukan. Silakan login ulang lalu coba lagi.', true);
      }
      if (mode === 'likes' && !ctx.csrfToken) {
        throw makeErr(
          'no_csrf',
          'Token keamanan TikTok (csrf) tidak ditemukan. Muat ulang halaman login TikTok lalu coba lagi.',
          true
        );
      }

      // Item yang sudah dicoba 2x tidak diulang lagi supaya proses tidak berputar terus.
      var attempts = {};
      var page = 0;
      var repostPageSize = 50;

      while (!state.stopped) {
        page++;
        stats.pages = page;
        progress(
          'list',
          'Mengambil daftar ' + (mode === 'likes' ? 'Suka' : 'Repost') + ' dari TikTok...',
          { detail: 'Halaman ' + page }
        );

        var res;
        try {
          res = await listPage(ctx, mode, '0', repostPageSize);
        } catch (e) {
          if (mode === 'reposts' && e && e.httpStatus === 400 && repostPageSize === 50) {
            repostPageSize = 30;
            res = await listPage(ctx, mode, '0', repostPageSize);
          } else {
            throw e;
          }
        }
        if (state.stopped) break;

        var raw = res.items || [];
        var present = {};
        for (var p = 0; p < raw.length; p++) present[raw[p].id] = true;

        // Verifikasi: item baru dihitung "terhapus" bila sudah tidak ada di daftar TikTok.
        // Item yang sudah dicoba (baik aksinya dibalas sukses maupun error) masuk pending.
        if (pending.length > 0) {
          var pendingCount = pending.length;
          var verifiedNow = 0;
          var stillPresent = 0;
          var acceptedStillPresent = 0;
          for (var v = 0; v < pending.length; v++) {
            var entry = pending[v];
            var pit = entry.it;
            if (!present[pit.id]) {
              stats.removed++;
              clearFailed(pit.id);
              verifiedNow++;
            } else {
              stillPresent++;
              if (entry.accepted) acceptedStillPresent++;
              markFailed(pit.id, 'TikTok membalas tetapi item masih ada di daftar.');
            }
          }
          pending = [];
          progress(
            'verify',
            'Verifikasi: ' + verifiedNow + ' terhapus, ' + stillPresent + ' masih ada.',
            { detail: 'Terverifikasi ' + stats.removed + ' • Gagal ' + stats.failed }
          );
          // Hanya anggap "ditolak diam-diam" bila TikTok membalas sukses (status_code 0)
          // tetapi item tetap ada di daftar. Error aksi biasa tidak memicu ini.
          if (verifiedNow === 0 && acceptedStillPresent > 0) {
            throw makeErr(
              'not_processing',
              'TikTok menerima permintaan tetapi tidak ada item yang benar-benar terhapus. Kemungkinan akun perlu verifikasi, sesi tidak valid, atau permintaan ditolak diam-diam. Tekan "Buka TikTok / Verifikasi" lalu coba lagi.',
              true
            );
          }
          if (state.stopped) break;
        }

        var todo = [];
        var queued = {};
        for (var i = 0; i < raw.length; i++) {
          var rid = raw[i].id;
          if (!queued[rid] && (attempts[rid] || 0) < 2) {
            queued[rid] = true;
            todo.push(raw[i]);
          }
        }

        if (todo.length === 0) {
          // Semua item di halaman ini sudah dicoba 2x (atau daftar kosong).
          // Hitung sisa sebenarnya dengan membaca daftar sampai habis (dibatasi).
          if (raw.length === 0) {
            stats.remaining = 0;
            break;
          }
          progress('remaining', 'Menghitung sisa item yang belum terhapus...', {
            detail: 'Terverifikasi ' + stats.removed + ' • Gagal ' + stats.failed
          });
          var remOut;
          try {
            remOut = await iterateCount(ctx, mode, function () { return state.stopped; }, async function (partial, more) {
              if (more) await sleep(rand(280, 480));
            }, MAX_REMAINING_PAGES);
          } catch (re) {
            if (state.stopped || (re && re.code === 'cancelled')) break;
            throw re;
          }
          if (state.stopped) break;
          stats.remaining = remOut.count;
          stats.remainingTruncated = !!remOut.truncated;
          break;
        }

        progress(
          'page',
          'Halaman ' + page + ': ' + todo.length + ' item akan dihapus.',
          { detail: 'Terverifikasi ' + stats.removed + ' • Gagal ' + stats.failed }
        );

        for (var k = 0; k < todo.length; k++) {
          if (state.stopped) break;
          var it = todo[k];
          var attemptNo = (attempts[it.id] || 0) + 1;
          attempts[it.id] = attemptNo;

          var label = '@' + (it.author || '?') + (it.desc ? ' — ' + it.desc : '');
          progress('item', 'Menghapus item... (percobaan ' + attemptNo + '/2)', { detail: label });

          var accepted = false;
          try {
            if (mode === 'likes') await unlikeItem(ctx, it.id);
            else await unrepostItem(ctx, it.id);
            accepted = true;
          } catch (e) {
            if (e && e.code === 'stopped') throw e;
            if (e && e.safety) throw e;
            markFailed(it.id, (e && e.message) || 'error');
            progress('item_failed', '', {
              detail: 'Gagal menghapus @' + (it.author || '?') + ': ' + ((e && e.message) || 'error')
            });
          }
          // Respons status_code 0 tidak langsung dipercaya: item tetap masuk pending
          // dan baru dihitung "Berhasil" setelah verifikasi daftar berikutnya.
          // Aksinya bisa saja terkirim walau respons error/timeout, jadi tetap diverifikasi.
          pending.push({ it: it, accepted: accepted });

          if (state.stopped) break;
          progress('stats', '', null);

          pacing.count++;
          if (pacing.count >= pacing.groupSize) {
            pacing.count = 0;
            pacing.groupSize = rand(35, 45);
            var pauseMs = rand(4000, 7000);
            progress('pause', 'Jeda keamanan ' + Math.round(pauseMs / 1000) + ' detik...', {
              detail: 'Mencegah permintaan beruntun ke TikTok.'
            });
            await sleep(pauseMs);
          } else {
            await sleep(rand(300, 600));
          }
        }

        if (state.stopped) break;

        // Setelah ada penghapusan, urutan daftar bergeser; selalu baca ulang dari cursor 0.
        var waitMs = rand(4000, 8000);
        progress(
          'wait',
          'Memverifikasi daftar terbaru dalam ' + Math.round(waitMs / 1000) + ' detik...',
          { detail: 'Terverifikasi ' + stats.removed + ' • Gagal ' + stats.failed }
        );
        await sleep(waitMs);
      }

      // Jika berhenti di tengah antrean, item pending belum diverifikasi.
      var finishPayload = {
        removed: stats.removed,
        failed: stats.failed,
        remaining: stats.remaining === null ? -1 : stats.remaining,
        remainingTruncated: !!stats.remainingTruncated,
        unverified: pending.length,
        stopped: !!state.stopped,
        pages: stats.pages,
        mode: mode,
        lastFailure: stats.lastFailure
      };
      state.running = false;
      state.controller = null;
      emit('finish', finishPayload);
    } catch (e) {
      state.running = false;
      state.controller = null;
      if (e && e.code === 'stopped') {
        emit('finish', {
          removed: stats.removed,
          failed: stats.failed,
          remaining: stats.remaining === null ? -1 : stats.remaining,
          remainingTruncated: !!stats.remainingTruncated,
          unverified: pending.length,
          stopped: true,
          pages: stats.pages,
          mode: mode,
          lastFailure: stats.lastFailure
        });
        return;
      }
      var diag = '';
      try {
        diag = runtimeDiag(ctx);
      } catch (de) {}
      emit('error', {
        message: (e && e.message) ? e.message : String(e),
        safety: !!(e && e.safety),
        code: (e && e.code) || 'ERROR',
        removed: stats.removed,
        failed: stats.failed,
        unverified: pending.length,
        pages: stats.pages,
        mode: mode,
        diag: diag,
        lastFailure: stats.lastFailure
      });
    }
  }

  // ===== Deteksi jumlah Suka / Repost (hanya membaca daftar, tidak menghapus) =====

  async function countMode(ctx, token, mode, onProgress) {
    function isCancelled() {
      return countState.cancelled || countState.token !== token || !countState.active;
    }
    return iterateCount(ctx, mode, isCancelled, async function (partial, more) {
      if (onProgress) onProgress(partial);
      if (more) {
        var pauseMs = (partial.pages % 20 === 0) ? rand(2000, 3500) : rand(550, 950);
        await countSleep(pauseMs, token);
      }
    }, MAX_COUNT_PAGES);
  }

  async function countAll(token, opts) {
    opts = opts || {};
    function isCancelled() {
      return countState.cancelled || countState.token !== token || !countState.active;
    }

    function finish() {
      if (countState.token === token) {
        countState.active = false;
        countState.token = null;
        countState.cancelled = false;
      }
      emitWithToken(token, 'count_finished', {});
    }

    var ctx;
    try {
      // Pastikan hook fetch & SDK halaman sudah siap sebelum membaca daftar.
      await waitRuntimeReady(isCancelled);
      if (isCancelled()) return;
      ctx = await resolveContext(opts.csrfToken);
      if (!ctx || !ctx.secUid) {
        throw makeErr('no_session', 'Sesi login TikTok tidak ditemukan. Silakan login ulang lalu coba lagi.', true);
      }
    } catch (e) {
      if (isCancelled()) return;
      var emsg = (e && e.message) ? e.message : 'Gagal memeriksa sesi TikTok.';
      var esafety = !!(e && e.safety);
      var ecode = (e && e.code) || 'ERROR';
      emitWithToken(token, 'count_fail', { mode: 'likes', message: emsg, safety: esafety, code: ecode });
      emitWithToken(token, 'count_fail', { mode: 'reposts', message: emsg, safety: esafety, code: ecode });
      finish();
      return;
    }

    var modes = ['likes', 'reposts'];
    for (var m = 0; m < modes.length; m++) {
      if (isCancelled()) return;
      var mode = modes[m];
      emitWithToken(token, 'count_start', { mode: mode });
      try {
        var out = await countMode(ctx, token, mode, function (partial) {
          if (!isCancelled()) {
            emitWithToken(token, 'count_progress', { mode: mode, count: partial.count, pages: partial.pages });
          }
        });
        if (isCancelled()) return;
        emitWithToken(token, 'count_result', {
          mode: mode,
          count: out.count,
          pages: out.pages,
          truncated: out.truncated
        });
      } catch (e) {
        if (isCancelled() || (e && e.code === 'cancelled')) return;
        var msg = (e && e.message) ? e.message : 'Gagal menghitung jumlah.';
        var safety = !!(e && e.safety);
        var code = (e && e.code) || 'ERROR';
        emitWithToken(token, 'count_fail', { mode: mode, message: msg, safety: safety, code: code });
        if (safety) {
          // Jangan lanjut ke kategori lain bila TikTok sudah meminta verifikasi / membatasi permintaan.
          for (var r = m + 1; r < modes.length; r++) {
            emitWithToken(token, 'count_fail', {
              mode: modes[r],
              message: msg,
              safety: true,
              skipped: true,
              code: code
            });
          }
          break;
        }
      }
      if (m < modes.length - 1 && !isCancelled()) {
        await countSleep(rand(900, 1500), token);
      }
    }
    if (isCancelled()) return;
    finish();
  }

  window.__TTCleaner = {
    start: function (token, mode, opts) {
      if (state.running) return { ok: false, error: 'Masih ada proses yang berjalan.' };
      if (mode !== 'likes' && mode !== 'reposts') return { ok: false, error: 'Mode tidak dikenal.' };

      cancelCountInternal();
      state.running = true;
      state.stopped = false;
      state.token = token;
      state.mode = mode;

      setTimeout(function () {
        run(token, mode, opts).catch(function (e) {
          state.running = false;
          state.controller = null;
          emit('error', {
            message: (e && e.message) ? e.message : String(e),
            safety: false,
            code: 'UNCAUGHT'
          });
        });
      }, 0);

      return { ok: true };
    },

    stop: function () {
      state.stopped = true;
      try {
        if (state.controller) state.controller.abort();
      } catch (e) {}
      return { ok: true };
    },

    startCount: function (token, opts) {
      if (state.running) return { ok: false, error: 'Proses penghapusan sedang berjalan.' };
      cancelCountInternal();
      state.stopped = false;
      countState.active = true;
      countState.cancelled = false;
      countState.token = token;

      setTimeout(function () {
        countAll(token, opts).catch(function () {
          if (countState.token !== token) return;
          countState.active = false;
          countState.token = null;
          countState.cancelled = false;
          emitWithToken(token, 'count_finished', {});
        });
      }, 0);

      return { ok: true };
    },

    cancelCount: function () {
      cancelCountInternal();
      return { ok: true };
    },

    context: function () {
      return JSON.stringify(getAppContext() || {});
    },

    isRunning: function () {
      return !!state.running;
    }
  };
})();
