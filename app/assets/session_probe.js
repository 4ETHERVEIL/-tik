(function () {
  'use strict';

  function cb(o) {
    try {
      if (window.TTAndroid && typeof window.TTAndroid.onEvent === 'function') {
        window.TTAndroid.onEvent('session', 'session', JSON.stringify(o || {}));
      }
    } catch (e) {}
  }

  var ctx = null;
  var user = null;
  var csrf = '';

  try {
    var d = window.__$UNIVERSAL_DATA$__ || null;
    if (!d || !d.__DEFAULT_SCOPE__) {
      var el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
      if (el && el.textContent) d = JSON.parse(el.textContent);
    }
    ctx = d && d.__DEFAULT_SCOPE__ && d.__DEFAULT_SCOPE__['webapp.app-context'];
    user = ctx && ctx.user;
    csrf = (ctx && ctx.csrfToken) || '';

    if (user && user.secUid) {
      cb({
        ok: true,
        secUid: user.secUid,
        username: user.username || user.uniqueId || '',
        nickname: user.nickname || '',
        csrfToken: csrf,
        source: 'context'
      });
      return;
    }
  } catch (e) {}

  try {
    if (typeof location === 'undefined' || !/^https?:$/.test(location.protocol)) {
      cb({ ok: false });
      return;
    }

    fetch('/passport/web/account/info/?aid=1988&app_language=id-ID&app_name=tiktok_web', {
      credentials: 'include',
      cache: 'no-store'
    }).then(function (r) {
      return r.text();
    }).then(function (t) {
      var j = null;
      try {
        j = JSON.parse(t);
      } catch (e) {}
      var dd = (j && j.data) || {};
      if (j && j.message === 'success' && (dd.sec_user_id || dd.sec_uid || dd.secUid || dd.user_id_str)) {
        cb({
          ok: true,
          secUid: dd.sec_user_id || dd.sec_uid || dd.secUid || '',
          username: dd.username || (user && (user.username || user.uniqueId)) || '',
          nickname: dd.nickname || dd.screen_name || (user && user.nickname) || '',
          csrfToken: csrf,
          source: 'account_info'
        });
      } else {
        cb({ ok: false, expired: true });
      }
    }, function () {
      cb({ ok: false, network: true });
    });
  } catch (e) {
    cb({ ok: false });
  }
})();
