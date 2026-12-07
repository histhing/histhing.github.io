/**
 * 서버 호출. 화면의 다른 코드는 이 파일의 call/callUntil만 쓴다.
 * 전송 방식을 바꿔야 하면(예: google.script.run) 이 파일만 바꾼다.
 */
var ExamApi = (function () {
  'use strict';

  var PROTOCOL = 1;
  // 잠시 뒤 다시 보내면 될 수 있는 실패
  var TRANSIENT = { FETCH_FAILED: 1, TIMEOUT: 1, NOT_JSON: 1, BUSY: 1, SERVER_ERROR: 1 };

  function create(apiUrl) {
    /**
     * 요청 하나를 보낸다. 실패해도 예외를 던지지 않고 { ok:false, error } 를 돌려준다.
     * text/plain으로 보내서 브라우저의 사전 확인 요청을 피한다.
     */
    function call(action, data, options) {
      var opts = options || {};
      var payload = { action: action, clientVersion: PROTOCOL };
      for (var k in data || {}) payload[k] = data[k];
      var sentAt = Date.now();
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, opts.timeoutMs || 45000);
      return fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'follow',
        cache: 'no-store',
        credentials: 'omit',
        keepalive: !!opts.keepalive,
        signal: ctrl ? ctrl.signal : undefined
      }).then(function (res) {
        return res.text().then(function (text) {
          var json = null;
          try { json = JSON.parse(text); } catch (e) { /* 아래에서 처리 */ }
          if (!json || typeof json !== 'object') return { ok: false, error: 'NOT_JSON', httpStatus: res.status };
          return json;
        });
      }).catch(function (e) {
        return { ok: false, error: e && e.name === 'AbortError' ? 'TIMEOUT' : 'FETCH_FAILED' };
      }).then(function (r) {
        clearTimeout(timer);
        r.sentAt = sentAt;
        r.receivedAt = Date.now();
        return r;
      });
    }

    /** 다음 재시도까지 기다릴 시간. 횟수가 늘수록 길어지고, 학생마다 다르게 흩어진다. */
    function backoffMs(attempt, baseMs, capMs) {
      var exp = Math.min(capMs || 20000, (baseMs || 1500) * Math.pow(2, attempt));
      return Math.round(exp / 2 + Math.random() * exp / 2);
    }

    /**
     * 일시적인 실패면 간격을 늘려 가며 다시 보낸다. 무한히 반복하지 않는다.
     *   options.tries    최대 시도 횟수 (기본 6)
     *   options.onRetry  (시도 번호, 대기 ms, 직전 응답) 다시 보내기 직전에 불린다
     *   options.stop     () => true 이면 그만둔다
     */
    function callUntil(action, data, options) {
      var opts = options || {};
      var tries = opts.tries || 6;
      function attempt(n) {
        return call(action, data, opts).then(function (r) {
          if (r.ok || !TRANSIENT[r.error] || n + 1 >= tries || (opts.stop && opts.stop())) return r;
          var wait = backoffMs(n, opts.baseMs, opts.capMs);
          if (opts.onRetry) opts.onRetry(n + 1, wait, r);
          return new Promise(function (resolve) { setTimeout(resolve, wait); }).then(function () { return attempt(n + 1); });
        });
      }
      return attempt(0);
    }

    return { call: call, callUntil: callUntil, backoffMs: backoffMs, isTransient: function (r) { return !r.ok && !!TRANSIENT[r.error]; } };
  }

  return { create: create, PROTOCOL: PROTOCOL };
})();
