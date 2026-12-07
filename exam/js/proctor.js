/**
 * 화면 이탈 감지.
 *
 * 한 번 화면을 벗어났다 돌아오는 동안 브라우저가 내는 여러 신호(blur, 화면 숨김, 전체화면 해제)를
 * 한 건의 이탈(episode)로 묶는다. 0단계에서 Chrome으로 확인한 규칙을 그대로 쓴다.
 *   - 화면 숨김, 전체화면 해제: 바로 이탈
 *   - 포커스만 잃음: 유예 시간(graceMs)이 지나도 돌아오지 않으면 이탈
 *
 * 브라우저 신호는 우회할 수 있다. 대면 감독을 돕는 장치이지 대신하는 장치가 아니다.
 */
var ExamProctor = (function () {
  'use strict';

  function newId() {
    if (window.crypto && crypto.getRandomValues) {
      var a = new Uint32Array(3);
      crypto.getRandomValues(a);
      return 'ep-' + a[0].toString(36) + a[1].toString(36) + a[2].toString(36);
    }
    return 'ep-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  /**
   * options.graceMs          포커스 상실 확인 유예
   * options.onStart(episode) 이탈이 시작됐을 때 { episodeId, kind, clientAt }
   * options.onEnd(episode)   화면으로 돌아왔을 때
   */
  function create(options) {
    var graceMs = options.graceMs >= 0 ? options.graceMs : 800;
    var active = false;
    var current = null;
    var blurTimer = null;

    function open(kind) {
      if (!active || current) return;
      current = { episodeId: newId(), kind: kind, clientAt: Date.now() };
      options.onStart(current);
    }
    function closeIfBack() {
      if (!current) return;
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      var ended = current;
      current = null;
      options.onEnd(ended);
    }
    function cancelBlurTimer() {
      if (blurTimer) { clearTimeout(blurTimer); blurTimer = null; }
    }

    function onVisibility() {
      if (!active) return;
      if (document.visibilityState === 'hidden') { cancelBlurTimer(); open('hidden'); }
      else closeIfBack();
    }
    function onBlur() {
      if (!active || current || blurTimer) return;
      blurTimer = setTimeout(function () {
        blurTimer = null;
        if (!document.hasFocus()) open('blur');
      }, graceMs);
    }
    function onFocus() {
      if (!active) return;
      cancelBlurTimer();
      closeIfBack();
    }
    function onFullscreen() {
      if (!active || document.fullscreenElement) return;
      open('fullscreen');
      setTimeout(closeIfBack, 0);      // 화면에 그대로 남아 있으면 바로 복귀로 처리한다
    }

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    document.addEventListener('fullscreenchange', onFullscreen);

    return {
      start: function () { active = true; },
      stop: function () { active = false; cancelBlurTimer(); current = null; },
      isActive: function () { return active; },
      isAway: function () { return !!current; },
      newId: newId
    };
  }

  return { create: create, newId: newId };
})();
