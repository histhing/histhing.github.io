/**
 * 답안 보관과 자동저장.
 *
 * - 입력할 때마다 이 PC(localStorage)에 먼저 적어 둔다. 새로고침이나 일시적인 연결 장애에 대비한다.
 * - 서버 저장은 학생마다 다른 시점에서 시작해 일정 주기로 보낸다. 바뀐 것이 없으면 보내지 않는다.
 * - 요청은 한 번에 하나만 보내고, 보낼 때마다 버전 번호를 올린다.
 * - 서버가 저장 성공을 확인해 준 것만 "저장됨"으로 표시한다.
 */
var ExamSaver = (function () {
  'use strict';

  function newId() {
    return 'r-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  /**
   * o.api, o.storageKey, o.intervalSec
   * o.context()        → { token, clientId, generation }
   * o.onStatus(state, savedAt)   state: 'saved' | 'dirty' | 'saving' | 'failed'
   * o.onRejected(response)       재시도로 해결되지 않는 거부 (응시 종료, 세션 교체 등)
   */
  function create(o) {
    var answers = {};
    var version = 0;
    var attemptId = '';
    var dirty = false;
    var inFlight = null;
    var running = false;
    var timer = null;
    var retryTimer = null;
    var failures = 0;
    var lastSavedAt = null;

    function persist() {
      try {
        localStorage.setItem(o.storageKey, JSON.stringify({ attemptId: attemptId, version: version, answers: answers, dirty: dirty }));
      } catch (e) { /* 저장 공간을 쓸 수 없어도 서버 저장은 계속한다 */ }
    }
    function report(state) { o.onStatus(state, lastSavedAt); }

    /** 서버의 마지막 저장본으로 시작한다. 이 PC에 아직 보내지 못한 입력이 있으면 그것을 살린다. */
    function load(serverDraft, id) {
      attemptId = id;
      var local = null;
      try { local = JSON.parse(localStorage.getItem(o.storageKey) || 'null'); } catch (e) { local = null; }
      var server = serverDraft || { version: 0, answers: {}, savedAt: null };
      lastSavedAt = server.savedAt || null;
      if (local && local.attemptId === id && local.dirty && local.answers && typeof local.answers === 'object') {
        answers = local.answers;
        version = Math.max(Number(local.version) || 0, server.version || 0);
        dirty = true;
      } else {
        answers = {};
        for (var k in server.answers) answers[k] = server.answers[k];
        version = server.version || 0;
        dirty = false;
      }
      persist();
      report(dirty ? 'dirty' : 'saved');
    }

    function set(key, value) {
      if (answers[key] === value) return;
      answers[key] = value;
      dirty = true;
      persist();
      if (!inFlight) report(failures ? 'failed' : 'dirty');     // 연결이 끊긴 동안에는 실패 표시를 유지한다
    }

    /** 지금 답안을 새 버전 번호와 함께 돌려준다. 제출과 이탈 보고에 쓴다. */
    function snapshot() {
      version += 1;
      persist();
      var copy = {};
      for (var k in answers) copy[k] = answers[k];
      return { version: version, answers: copy };
    }

    function send() {
      if (inFlight) return inFlight;
      var snap = snapshot();
      var sentJson = JSON.stringify(snap.answers);
      var ctx = o.context();
      report('saving');
      inFlight = o.api.call('save', { token: ctx.token, clientId: ctx.clientId, generation: ctx.generation,
        version: snap.version, requestId: newId(), answers: snap.answers }).then(function (r) {
        inFlight = null;
        if (r.ok) {
          failures = 0;
          lastSavedAt = r.savedAt || Date.now();
          if (JSON.stringify(answers) === sentJson) dirty = false;
          persist();
          report(dirty ? 'dirty' : 'saved');
          return true;
        }
        if ((r.error === 'STALE' && r.reason === 'VERSION') || r.error === 'CONFLICT') {
          version = Math.max(version, Number(r.serverVersion) || 0);      // 버전을 맞추고 곧 다시 보낸다
          retryLater(400);
          return false;
        }
        if (o.api.isTransient(r)) {
          failures += 1;
          report('failed');
          retryLater(o.api.backoffMs(Math.min(failures - 1, 4), 2000, 30000));
          return false;
        }
        report('failed');
        o.onRejected(r);
        return false;
      });
      return inFlight;
    }

    function retryLater(ms) {
      if (!running || retryTimer) return;
      retryTimer = setTimeout(function () {
        retryTimer = null;
        if (running && dirty) send();
      }, ms);
    }

    function tick() {
      if (running && dirty && !inFlight && !retryTimer) send();
    }

    function start() {
      if (running) return;
      running = true;
      var interval = Math.max(5, o.intervalSec || 15) * 1000;
      // 학생마다 첫 저장 시점을 흩어 놓는다. 이후에는 같은 주기로 반복한다.
      timer = setTimeout(function loop() {
        tick();
        timer = setTimeout(loop, interval);
      }, Math.random() * interval);
    }
    function stop() {
      running = false;
      clearTimeout(timer); timer = null;
      clearTimeout(retryTimer); retryTimer = null;
    }

    /** 주기를 기다리지 않고 지금 보낸다. 보내는 중이면 그것이 끝난 뒤 한 번 더 보낸다. */
    function flush() {
      var wait = inFlight || Promise.resolve();
      return wait.then(function () { return dirty ? send() : true; });
    }

    function clearLocal() {
      try { localStorage.removeItem(o.storageKey); } catch (e) { /* 무시 */ }
    }

    return { load: load, set: set, snapshot: snapshot, start: start, stop: stop, flush: flush, clearLocal: clearLocal,
      answers: function () { return answers; }, isDirty: function () { return dirty; } };
  }

  return { create: create, newId: newId };
})();
