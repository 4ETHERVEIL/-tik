(function () {
  'use strict';

  if (window.__TTCleaner) return;

  var SAFETY_RE = /captcha|verify|verification|too many|too frequent|rate.?limit|risk|restricted|unusual|slow down|try again later|session expired|not logged|login required|blocked|forbidden|security/i;
  var ACCOUNT_INFO_URL = 'https://www.tiktok.com/passport/web/account/info/?aid=1988&app_language=id-ID&app_name=tiktok_web';

  var state = {
    running: false,
    stopped: false,
    token: null,
    mode: null,
    controller: null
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

  function emit(type, payload) {
    try {
      if (window.TTAndroid && typeof window.TTAndroid.onEvent === 'function') {
        window.TTAndroid.onEvent(String(state.token || ''), String(type), JSON.stringify(payload || {}));
      }
    } catch (e) {}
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
        deviceId: ctx.wid || ctx.encryptedWebid || '',
        region: ctx.region || '',
        language: ctx.language || 'id-ID',
        loggedIn: !!(u && (u.secUid || u.uid || u.id))
      };
    } catch (e) {
      return null;
    }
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
          reject(makeErr('network', 'Gagal membaca respons TikTok: ' + ((e && e.message) || e), false));
        });
      }, function (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (state.controller === ctrl) state.controller = null;
        if (err && err.name === 'AbortError') {
          if (state.stopped) reject(makeErr('stopped', 'Dihentikan.', false));
          else reject(makeErr('timeout', 'Permintaan ke TikTok timeout.', false));
        } else {
          reject(makeErr('network', 'Gagal terhubung ke TikTok: ' + ((err && err.message) || err), false));
        }
      });
    });
  }

  async function request(url, init, opts) {
    opts = opts || {};
    var out;
    try {
      out = await fetchWithTimeout(url, init, opts.timeout || 20000);
    } catch (e) {
      if (e.code === 'stopped') throw e;
      if (opts.retries > 0 && (e.code === 'timeout' || e.code === 'network')) {
        await sleep(1500 + rand(0, 900));
        if (state.stopped) throw makeErr('stopped', 'Dihentikan.', false);
        return request(url, init, {
          retries: opts.retries - 1,
          timeout: opts.timeout,
          allowEmpty: opts.allowEmpty
        });
      }
      throw e;
    }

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
        return request(url, init, {
          retries: opts.retries - 1,
          timeout: opts.timeout,
          allowEmpty: opts.allowEmpty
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

  async function resolveContext() {
    var ctx = getAppContext();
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
        csrfToken: null,
        userAgent: (typeof navigator !== 'undefined' && navigator.userAgent) || '',
        odinId: '',
        deviceId: '',
        region: '',
        language: 'id-ID',
        loggedIn: true
      };
    } else {
      ctx.secUid = ctx.secUid || info.secUid;
      ctx.username = ctx.username || info.username;
      ctx.loggedIn = true;
    }
    return ctx;
  }

  function addCommonParams(params, ctx) {
    params.set('aid', '1988');
    params.set('app_language', ctx.language || 'id-ID');
    params.set('app_name', 'tiktok_web');
    params.set('browser_language', (typeof navigator !== 'undefined' && navigator.language) || ctx.language || 'en');
    params.set('browser_name', 'Mozilla');
    params.set('browser_online', 'true');
    params.set('browser_platform', 'Win32');
    params.set('browser_version', ctx.userAgent || (typeof navigator !== 'undefined' && navigator.userAgent) || '');
    params.set('channel', 'tiktok_web');
    params.set('cookie_enabled', 'true');
    params.set('data_collection_enabled', 'true');
    params.set('device_platform', 'web_pc');
    params.set('focus_state', 'true');
    params.set('from_page', 'video');
    params.set('history_len', '2');
    params.set('is_fullscreen', 'false');
    params.set('is_page_visible', 'true');
    params.set('os', 'windows');
    params.set('priority_region', ctx.region || '');
    params.set('referer', '');
    params.set('region', ctx.region || '');
    params.set('screen_height', String((window.screen && window.screen.height) || 864));
    params.set('screen_width', String((window.screen && window.screen.width) || 1536));
    params.set('tz_name', getTimeZone());
    params.set('user_is_login', 'true');
    params.set('webcast_language', ctx.language || 'en');
    if (ctx.odinId) params.set('odinId', ctx.odinId);
    if (ctx.deviceId) params.set('device_id', ctx.deviceId);
    return params;
  }

  async function actionRequest(url, ctx) {
    var headers = {
      accept: '*/*',
      'accept-language': 'en-US,en;q=0.9',
      'content-type': 'application/x-www-form-urlencoded'
    };
    if (ctx.csrfToken) headers['tt-csrf-token'] = ctx.csrfToken;

    var r = await request(url, {
      method: 'POST',
      headers: headers,
      body: ''
    }, { allowEmpty: true, retries: 0, timeout: 20000 });

    if (r.empty) return { ok: true, empty: true };

    var j = r.json || {};
    var sc = (typeof j.status_code === 'number')
      ? j.status_code
      : ((typeof j.statusCode === 'number') ? j.statusCode : null);

    if (sc !== null && sc !== 0) {
      var msg = j.status_msg || j.statusMsg || j.message || ('TikTok menolak aksi (kode ' + sc + ').');
      throw makeErr('action_' + sc, String(msg), SAFETY_RE.test(String(msg)));
    }
    return { ok: true, data: j };
  }

  async function unlikeItem(ctx, id) {
    var params = addCommonParams(new URLSearchParams(), ctx);
    params.set('aweme_id', String(id));
    params.set('type', '0');
    try {
      var ck = document.cookie || '';
      var vm = ck.match(/(?:^|;\s*)s_v_web_id=([^;]+)/);
      var mm = ck.match(/(?:^|;\s*)msToken=([^;]+)/);
      if (vm && vm[1]) params.set('verifyFp', vm[1]);
      if (mm && mm[1]) params.set('msToken', mm[1]);
    } catch (e) {}
    return actionRequest('https://www.tiktok.com/api/commit/item/digg/?' + params.toString(), ctx);
  }

  async function unrepostItem(ctx, id) {
    var params = addCommonParams(new URLSearchParams(), ctx);
    params.set('item_id', String(id));
    return actionRequest('https://www.tiktok.com/tiktok/v1/upvote/delete?' + params.toString(), ctx);
  }

  async function listPage(ctx, mode, cursor, repostPageSize) {
    var isLikes = mode === 'likes';
    var params = new URLSearchParams({
      aid: '1988',
      count: String(isLikes ? 30 : repostPageSize),
      coverFormat: '2',
      cursor: String(cursor || '0'),
      needPinnedItemIds: 'true',
      post_item_list_request_type: '0',
      secUid: ctx.secUid || ''
    });
    var url = 'https://www.tiktok.com' +
      (isLikes ? '/api/favorite/item_list/' : '/api/repost/item_list/') +
      '?' + params.toString();

    var r = await request(url, {
      method: 'GET',
      headers: { accept: '*/*' }
    }, { retries: 2, timeout: 20000 });

    var j = r.json || {};
    var sc = (typeof j.status_code === 'number')
      ? j.status_code
      : ((typeof j.statusCode === 'number') ? j.statusCode : null);
    if (sc !== null && sc !== 0) {
      var msg = j.status_msg || j.statusMsg || j.message || ('TikTok menolak daftar (kode ' + sc + ').');
      throw makeErr('list_' + sc, String(msg), SAFETY_RE.test(String(msg)));
    }

    var arr = j.itemList || j.item_list || j.items || [];
    if (!Array.isArray(arr)) arr = [];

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

  async function run(token, mode) {
    state.token = token;
    state.mode = mode;

    var stats = { removed: 0, failed: 0, pages: 0, remaining: null };
    var pacing = { count: 0, groupSize: rand(35, 45) };

    function progress(stage, message, extra) {
      var p = { stage: stage, removed: stats.removed, failed: stats.failed };
      if (stats.remaining !== null) p.remaining = stats.remaining;
      if (message) p.message = message;
      if (extra) {
        for (var k in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, k)) p[k] = extra[k];
        }
      }
      emit('progress', p);
    }

    try {
      progress('start', 'Memeriksa sesi TikTok...', null);
      var ctx = await resolveContext();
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
        var todo = [];
        for (var i = 0; i < raw.length; i++) {
          var rid = raw[i].id;
          if ((attempts[rid] || 0) < 2) todo.push(raw[i]);
        }

        if (todo.length === 0) {
          stats.remaining = raw.length;
          break;
        }

        progress(
          'page',
          'Halaman ' + page + ': ' + todo.length + ' item akan dihapus.',
          { detail: 'Berhasil ' + stats.removed + ' • Gagal ' + stats.failed }
        );

        for (var k = 0; k < todo.length; k++) {
          if (state.stopped) break;
          var it = todo[k];
          var attemptNo = (attempts[it.id] || 0) + 1;
          attempts[it.id] = attemptNo;

          var label = '@' + (it.author || '?') + (it.desc ? ' — ' + it.desc : '');
          progress('item', 'Menghapus item... (percobaan ' + attemptNo + '/2)', { detail: label });

          try {
            if (mode === 'likes') await unlikeItem(ctx, it.id);
            else await unrepostItem(ctx, it.id);
            stats.removed++;
          } catch (e) {
            if (e && e.code === 'stopped') throw e;
            if (e && e.safety) throw e;
            stats.failed++;
            progress('item_failed', '', {
              detail: 'Gagal menghapus @' + (it.author || '?') + ': ' + ((e && e.message) || 'error')
            });
          }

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
          'Mengambil ulang daftar terbaru dalam ' + Math.round(waitMs / 1000) + ' detik...',
          { detail: 'Berhasil ' + stats.removed + ' • Gagal ' + stats.failed }
        );
        await sleep(waitMs);
      }

      state.running = false;
      state.controller = null;
      emit('finish', {
        removed: stats.removed,
        failed: stats.failed,
        remaining: stats.remaining === null ? -1 : stats.remaining,
        stopped: !!state.stopped,
        pages: stats.pages,
        mode: mode
      });
    } catch (e) {
      state.running = false;
      state.controller = null;
      if (e && e.code === 'stopped') {
        emit('finish', {
          removed: stats.removed,
          failed: stats.failed,
          remaining: stats.remaining === null ? -1 : stats.remaining,
          stopped: true,
          pages: stats.pages,
          mode: mode
        });
        return;
      }
      emit('error', {
        message: (e && e.message) ? e.message : String(e),
        safety: !!(e && e.safety),
        code: (e && e.code) || 'ERROR',
        removed: stats.removed,
        failed: stats.failed,
        pages: stats.pages,
        mode: mode
      });
    }
  }

  window.__TTCleaner = {
    start: function (token, mode) {
      if (state.running) return { ok: false, error: 'Masih ada proses yang berjalan.' };
      if (mode !== 'likes' && mode !== 'reposts') return { ok: false, error: 'Mode tidak dikenal.' };

      state.running = true;
      state.stopped = false;
      state.token = token;
      state.mode = mode;

      setTimeout(function () {
        run(token, mode).catch(function (e) {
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

    context: function () {
      return JSON.stringify(getAppContext() || {});
    },

    isRunning: function () {
      return !!state.running;
    }
  };
})();
