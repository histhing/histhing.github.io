/**
 * 학생 시험 화면.
 *
 * 화면은 그리기, 입력, 이탈 감지, 남은 시간 표시만 맡는다.
 * 응시 상태, 마감, 이탈 횟수, 외부 실습 공개 여부는 모두 서버의 응답을 따른다.
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var SCREENS = ['scrLoading', 'scrMessage', 'scrLogin', 'scrWaiting', 'scrGate', 'scrExam', 'scrEnded'];
  var TERMINAL = ['SUBMITTED', 'PART_TIME_ENDED', 'FORCED', 'ADMIN_ENDED', 'TIME_ENDED'];
  var EXT_NAME = 'E형';                    // 웹 시험 뒤에 이어지는 외부 실습을 학생에게 부르는 이름. 시험 파일의 external.shortName이 있으면 서버가 보내 준 그 이름으로 바뀐다(useExternalName)
  var FINAL_SYNC_DELAY_MS = 11000;       // 마감 뒤 서버가 마지막 저장을 받아 주는 시간이 지난 다음에 결과를 묻는다

  var cfg = window.EXAM_CONFIG || {};
  var examId = new URLSearchParams(location.search).get('exam') || '';
  var KEY = 'exam.' + examId + '.';
  var clientId = ExamProctor.newId().replace('ep-', 'tab-');
  var api = null;

  var S = {
    token: null, last: null, offset: 0,
    variants: null, variant: null,          // A형·B형으로 나눈 시험: 고를 수 있는 유형 목록과 학생이 고른 유형
    inExam: false, locked: false, timeUp: false, ended: false,
    questions: null, current: 0, saver: null, proctor: null,
    images: null, imagesLoading: false, imageTries: 0,      // 시트에 보관된 그림 (소문자 파일 이름 → data 주소)
    violationCount: 0, policy: 'off',
    episodeAcked: true, episodeResult: null, lockedForEpisode: false,
    submitRequestId: null, warned: {},
    pollTimer: null, heartbeatTimer: null, bannerTimer: null, modalOnCancel: null
  };

  /* ---------- 이 PC의 임시 보관 ---------- */
  var local = {
    get: function (k) { try { return JSON.parse(localStorage.getItem(KEY + k) || 'null'); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(KEY + k, JSON.stringify(v)); } catch (e) { /* 무시 */ } },
    del: function (k) { try { localStorage.removeItem(KEY + k); } catch (e) { /* 무시 */ } },
    clearAll: function () {
      try {
        var doomed = [];
        for (var i = 0; i < localStorage.length; i++) {
          var name = localStorage.key(i);
          if (name && name.indexOf(KEY) === 0) doomed.push(name);
        }
        doomed.forEach(function (name) { localStorage.removeItem(name); });
      } catch (e) { /* 무시 */ }
    }
  };

  /* ---------- 화면 전환과 공통 부품 ---------- */
  function show(id) {
    SCREENS.forEach(function (s) { $(s).hidden = s !== id; });
    window.scrollTo(0, 0);
  }
  function message(title, body, btnLabel, onClick) {
    hideBusy(); hideModal();
    $('msgTitle').textContent = title;
    $('msgBody').textContent = body || '';
    var btn = $('msgBtn');
    btn.hidden = !btnLabel;
    btn.textContent = btnLabel || '';
    btn.onclick = onClick || null;
    show('scrMessage');
  }
  function busy(text) { $('busyText').textContent = text; $('busy').hidden = false; }
  function hideBusy() { $('busy').hidden = true; }

  function modal(o) {
    $('modalTitle').textContent = o.title;
    $('modalBody').textContent = o.body || '';
    $('modalError').hidden = true;
    var ok = $('modalOk'), cancel = $('modalCancel');
    ok.textContent = o.ok || '확인';
    cancel.hidden = !o.cancel;
    cancel.textContent = o.cancel || '';
    S.modalOnCancel = o.cancel ? (o.onCancel || function () {}) : null;
    ok.onclick = function () { hideModal(); if (o.onOk) o.onOk(); };
    cancel.onclick = function () { var fn = S.modalOnCancel; hideModal(); if (fn) fn(); };
    $('modal').hidden = false;
    (o.cancel ? cancel : ok).focus();
  }
  function hideModal() { $('modal').hidden = true; S.modalOnCancel = null; }

  function banner(text, kind, ms, btnLabel, onClick) {
    var b = $('exBanner');
    clearTimeout(S.bannerTimer);
    b.textContent = text;
    b.className = 'banner' + (kind === 'bad' ? ' bad' : '');
    if (btnLabel) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = btnLabel;
      btn.onclick = onClick;
      b.appendChild(btn);
    }
    b.hidden = false;
    if (ms) S.bannerTimer = setTimeout(function () { b.hidden = true; }, ms);
  }

  function serverNow() { return Date.now() + S.offset; }
  function clock(ms) {
    var total = Math.max(0, Math.ceil(ms / 1000));
    var m = Math.floor(total / 60), s = total % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }
  function timeText(ms) {
    var d = new Date(ms);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  /** 서버가 시험 파일의 실습 이름을 보내 주면 그 이름을 쓴다. 예전 서버는 보내지 않으므로 기본 이름이 남는다. */
  function useExternalName(exam) {
    if (exam && typeof exam.externalName === 'string' && exam.externalName.replace(/\s/g, '') !== '') EXT_NAME = exam.externalName;
  }
  /** "E형(실습)"처럼 무엇인지 덧붙인 이름. 이름에 이미 실습이라는 말이 있으면 덧붙이지 않는다. */
  function extLabel() { return EXT_NAME.indexOf('실습') === -1 ? EXT_NAME + '(실습)' : EXT_NAME; }
  /** 이름 뒤에 붙는 조사를 받침에 맞춘다. kind: '으로' | '이' | '을' */
  function josa(word, kind) {
    var last = word.charAt(word.length - 1);
    var code = last.charCodeAt(0);
    var jong = -1;                                  // -1 받침 없음, 8 ㄹ 받침, 그 밖의 값은 다른 받침
    if (code >= 0xAC00 && code <= 0xD7A3) jong = (code - 0xAC00) % 28 || -1;
    else if (/[0-9]/.test(last)) jong = { 0: 21, 1: 8, 3: 16, 6: 1, 7: 8, 8: 8 }[last] || -1;   // 영, 일, 삼, 육, 칠, 팔
    else if (/[lL]/.test(last)) jong = 8;
    else if (/[mnMN]/.test(last)) jong = 16;
    if (kind === '으로') return word + (jong === -1 || jong === 8 ? '로' : '으로');
    if (kind === '이') return word + (jong === -1 ? '가' : '이');
    return word + (jong === -1 ? '를' : '을');
  }
  function who(r) { return r.exam.course + ' · ' + r.exam.section + (r.exam.variantLabel ? ' · ' + r.exam.variantLabel : '') + ' · ' + r.studentId + ' ' + r.name; }

  var ERROR_TEXT = {
    BAD_CODE: '인증코드가 올바르지 않습니다.',
    BAD_STUDENT_ID: '학번은 영문, 숫자, 하이픈(-)만 쓸 수 있습니다.',
    BAD_NAME: '이름을 확인하세요.',
    NOT_IN_ROSTER: '명단에 없는 학번 또는 이름입니다. 교수자에게 문의하세요.',
    ALREADY_STARTED: '이 학번으로 이미 응시 중입니다. 다른 PC에서 이어서 응시해야 하면 교수자에게 재접속 승인을 요청하세요.',
    EXAM_CLOSED: '시험이 마감되어 입장할 수 없습니다.',
    EXAM_NOT_FOUND: '시험을 찾을 수 없습니다. 주소를 다시 확인하세요.',
    BUSY: '접속자가 많습니다. 잠시 뒤 다시 시도하세요.',
    FETCH_FAILED: '서버에 연결하지 못했습니다. 네트워크 상태를 확인하세요.',
    TIMEOUT: '서버 응답이 늦습니다. 잠시 뒤 다시 시도하세요.',
    NOT_JSON: '서버 응답을 읽지 못했습니다. 잠시 뒤 다시 시도하세요.',
    SERVER_ERROR: '서버에서 오류가 났습니다. 잠시 뒤 다시 시도하세요.',
    INVALID_REQUEST: '입력한 내용을 다시 확인하세요.'
  };
  function errorText(r) {
    if (r.error === 'OTHER_VARIANT') {
      var label = typeof r.variantLabel === 'string' && r.variantLabel ? r.variantLabel : '다른 유형';
      return '이 학번은 이미 ' + josa(label, '으로') + ' 입장했습니다. 유형은 바꿀 수 없으니 ' + josa(label, '을') + ' 고르세요. 잘못 고른 것이라면 교수자에게 알리세요.';
    }
    return ERROR_TEXT[r.error] || '요청을 처리하지 못했습니다. (' + r.error + ')';
  }

  /* ---------- 시작 ---------- */
  function boot() {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(examId)) {
      return message('시험 주소가 올바르지 않습니다', '교수자가 안내한 주소로 다시 접속하세요.');
    }
    if (!cfg.apiUrl) return message('설정 오류', '시험 서버 주소가 설정되지 않았습니다. 교수자에게 알려 주세요.');
    api = ExamApi.create(cfg.apiUrl);
    var session = local.get('session');
    if (session && session.token) {
      S.token = session.token;
      resume();
    } else {
      loadInfo();
    }
  }

  function loadInfo(note) {
    show('scrLoading');
    api.callUntil('info', { examId: examId }, { tries: 4 }).then(function (r) {
      if (!r.ok) {
        if (r.error === 'CLIENT_OUTDATED') return outdated();
        return message(r.error === 'EXAM_NOT_FOUND' ? '시험을 찾을 수 없습니다' : '시험 정보를 불러오지 못했습니다', errorText(r), '다시 시도', function () { loadInfo(); });
      }
      if (r.examState === 'CLOSED') return message('마감된 시험입니다', '이 시험은 이미 끝났습니다.');
      // A형·B형으로 나눈 시험이면 입장할 수 있는 유형을 고르게 한다. 유형이 하나뿐이어도 무엇으로 들어가는지 보여 준다.
      S.variants = Array.isArray(r.variants) ? r.variants.filter(function (v) { return v.examState !== 'CLOSED'; }) : null;
      S.variant = S.variants && S.variants.length === 1 ? S.variants[0] : null;
      showLoginInfo(S.variant ? S.variant.exam : r.exam, S.variants && !S.variant ? commonTitle(S.variants) : '');
      drawVariants();
      $('loginError').hidden = !note;
      $('loginError').textContent = note || '';
      show('scrLogin');
      $('inStudentId').focus();
    });
  }

  /** 입장 화면의 시험 안내. 유형을 고르면 그 유형의 시간과 만점으로 바뀐다. */
  function showLoginInfo(e, titleOverride) {
    useExternalName(e);
    var title = titleOverride || e.title;
    document.title = title;
    $('loginCourse').textContent = e.course + ' · ' + e.semester + ' · ' + e.section;
    $('loginTitle').textContent = title;
    var facts = ['시험 시간 ' + e.durationMinutes + '분', '만점 ' + e.totalPoints + '점'];
    if (e.partLimitMinutes) facts.push('웹 시험 제한 ' + e.partLimitMinutes + '분');
    $('loginFacts').replaceChildren.apply($('loginFacts'), facts.map(function (t) {
      var li = document.createElement('li'); li.textContent = t; return li;
    }));
    $('loginRules').replaceChildren.apply($('loginRules'), rulesFor(e).map(function (t) {
      var p = document.createElement('p'); p.textContent = t; return p;
    }));
  }
  /** 유형을 고르기 전에 보여 줄 제목. 유형별 제목의 앞부분이 같으면 그 부분을, 아니면 과목 이름을 쓴다. */
  function commonTitle(list) {
    var first = list[0].exam.title, n = first.length;
    list.forEach(function (v) {
      var t = v.exam.title, k = 0;
      while (k < n && k < t.length && t.charAt(k) === first.charAt(k)) k++;
      n = k;
    });
    var head = first.slice(0, n);
    head = head.replace(/[\s\-_·(\[（]+$/, '');      // "기말고사 (A형)"과 "기말고사 (B형)"이면 "기말고사"만 남긴다
    return head || list[0].exam.course;
  }
  function drawVariants() {
    var box = $('loginVariants'), options = $('variantOptions');
    box.hidden = !S.variants;
    if (!S.variants) return;
    options.replaceChildren.apply(options, S.variants.map(function (v) {
      var input = document.createElement('input');
      input.type = 'radio'; input.name = 'variant'; input.value = v.examId;
      input.checked = !!S.variant && S.variant.examId === v.examId;
      var label = document.createElement('label');
      label.className = input.checked ? 'on' : '';
      label.appendChild(input);
      label.appendChild(document.createTextNode(v.label));
      input.addEventListener('change', function () {
        if (!input.checked) return;
        S.variant = v;
        Array.prototype.forEach.call(options.children, function (el) { el.className = el === label ? 'on' : ''; });
        showLoginInfo(v.exam);
        $('loginError').hidden = true;
      });
      return label;
    }));
  }

  function rulesFor(e) {
    var rules = [];
    var p = e.proctoring;
    if (p.policy === 'warning_then_force') rules.push('시험 중 화면을 벗어나면 기록됩니다. 첫 번째는 경고, 두 번째는 시험이 강제 종료됩니다.');
    else if (p.policy === 'force') rules.push('시험 중 화면을 벗어나면 즉시 시험이 강제 종료됩니다.');
    else if (p.policy === 'log') rules.push('시험 중 화면을 벗어나면 기록됩니다.');
    if (p.policy !== 'off') rules.push('다른 탭이나 프로그램으로 전환, 창 최소화, 새로고침(F5), 전체화면 해제(Esc)가 모두 화면 이탈로 기록됩니다.');
    rules.push('답안은 자동으로 저장됩니다. 화면 위쪽에서 저장 상태를 확인할 수 있습니다.');
    if (e.hasExternal) rules.push('이 시험은 2단계입니다. 1단계 웹 시험을 제출하면 2단계 ' + extLabel() + ' 안내가 나옵니다. 웹 시험 제출이 시험의 끝이 아닙니다.');
    return rules;
  }

  $('loginForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var btn = $('loginBtn'), err = $('loginError');
    var studentId = $('inStudentId').value.trim(), name = $('inName').value.trim(), code = $('inCode').value.trim();
    if (!studentId || !name || !code) {
      err.textContent = '학번, 이름, 인증코드를 모두 입력하세요.';
      err.hidden = false;
      return;
    }
    if (S.variants && !S.variant) {
      err.textContent = '시험 유형을 고르세요. 교수자가 안내한 유형을 골라야 합니다.';
      err.hidden = false;
      return;
    }
    if (S.variants && !S.variantConfirmed) {
      // 유형은 입장한 뒤 바꿀 수 없으므로 한 번 더 묻는다.
      return modal({
        title: josa(S.variant.label, '으로') + ' 입장합니다',
        body: '입장한 뒤에는 시험 유형을 바꿀 수 없습니다. 교수자가 안내한 유형이 ' + S.variant.label + ' 맞습니까?',
        ok: S.variant.label + ' 입장', cancel: '다시 고르기',
        onOk: function () { S.variantConfirmed = true; $('loginBtn').click(); }
      });
    }
    S.variantConfirmed = false;
    var enterExamId = S.variant ? S.variant.examId : examId;
    btn.disabled = true;
    err.hidden = true;
    busy('입장하는 중입니다…');
    // 입장 요청이 서버에서는 성공했는데 응답을 못 받고 새로고침한 경우를 대비한다.
    // 같은 학번으로 보낸 지난 입장 요청의 창 번호가 이 PC에 남아 있으면 그 번호로 다시 보낸다. 서버가 같은 요청의 재시도로 알아본다.
    var pendingEnter = local.get('enter');
    var enterClientId = pendingEnter && pendingEnter.studentId === studentId && pendingEnter.clientId ? pendingEnter.clientId : clientId;
    local.set('enter', { studentId: studentId, clientId: enterClientId });
    api.callUntil('enter', { examId: enterExamId, studentId: studentId, name: name, code: code, clientId: enterClientId }, {
      tries: 6,
      onRetry: function (n) { busy('접속자가 많아 순서를 기다리는 중입니다… (' + n + '번째 재시도)'); }
    }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) {
        hideBusy();
        if (r.error === 'CLIENT_OUTDATED') return outdated();
        err.textContent = errorText(r);
        err.hidden = false;
        return;
      }
      S.token = r.token;
      local.del('enter');
      local.set('session', { token: r.token, attemptId: r.attemptId });
      $('inCode').value = '';
      syncNow({ claim: true });
    });
  });

  /** 이 PC에 세션이 남아 있을 때: 새로고침이나 창을 닫았다 다시 연 경우 */
  function resume() {
    show('scrLoading');
    $('loadingText').textContent = '응시 상태를 확인하는 중입니다…';
    var extra = { claim: true };
    if (local.get('inExam')) {
      // 시험 화면을 떠났다가 돌아온 것이다. 떠날 때 기록한 이탈이 있으면 같은 건으로 보고한다.
      var pending = local.get('episode');
      var ep = pending && pending.episodeId ? pending : { episodeId: ExamProctor.newId(), clientAt: Date.now() };
      local.set('episode', ep);
      extra.episode = { episodeId: ep.episodeId, kind: 'reload', clientAt: ep.clientAt };
    }
    syncNow(extra);
  }

  function syncNow(extra) {
    clearTimeout(S.pollTimer);
    var data = { token: S.token, clientId: clientId };
    // 그림은 시험 화면을 열 때 한 번만 받는다. 응시 중의 주기적인 확인에는 달라고 하지 않는다.
    if (!S.inExam) data.images = true;
    for (var k in extra || {}) data[k] = extra[k];
    return api.callUntil('sync', data, { tries: 5 }).then(applySync);
  }

  function outdated() {
    stopExamActivity(false);
    message('화면을 새로 고쳐야 합니다', '시험 화면이 갱신되었습니다. 아래 버튼을 누르면 작성한 답안은 그대로 복구됩니다.', '새로 고침', function () { location.reload(); });
  }

  /** 서버가 알려 준 상태에 맞는 화면을 보여 준다. */
  function applySync(r) {
    if (!r.ok) {
      if (r.error === 'BAD_SESSION') {
        stopExamActivity(false);
        local.del('session'); local.del('inExam'); local.del('episode');
        S.token = null;
        return loadInfo('응시 세션이 끝났습니다. 다시 입장하세요.');
      }
      if (r.error === 'SESSION_REPLACED') {
        stopExamActivity(false);
        return message('다른 창에서 응시 중입니다', '이 창에서는 더 이상 답안을 작성할 수 없습니다. 나중에 연 창에서 계속 응시하세요.');
      }
      if (r.error === 'CLIENT_OUTDATED') return outdated();
      if (S.inExam || S.ended) return;           // 일시적인 실패. 다음 확인 때 다시 묻는다.
      return message('서버에 연결하지 못했습니다', errorText(r), '다시 시도', function () { show('scrLoading'); syncNow({ claim: true }); });
    }

    if (r.images) { takeImages(r.images); delete r.images; }      // 응답을 S.last로 들고 있으므로 그림 묶음은 떼어 둔다
    S.last = r;
    S.offset = r.serverNow - (r.sentAt + r.receivedAt) / 2;
    document.title = r.exam.title;

    if (TERMINAL.indexOf(r.attemptStatus) !== -1) return showEnded(r);
    S.ended = false;                              // 교수자가 응시를 재개한 경우 종료 화면에서 돌아온다
    if (r.attemptStatus === 'FINALIZING') {
      busy('답안을 확정하는 중입니다…');
      S.pollTimer = setTimeout(function () { syncNow(); }, 3000 + Math.random() * 3000);
      return;
    }
    if (r.examState === 'READY') return showWaiting(r);
    if (r.examState === 'OPEN' && r.questions) {
      if (S.inExam) return updateRunning(r);
      if (local.get('inExam')) return beginExam(r);
      return showGate(r);
    }
    message('시험이 마감되었습니다', '교수자의 안내를 기다리세요.');
  }

  /* ---------- 대기와 시작 ---------- */
  function showWaiting(r) {
    hideBusy();
    $('waitWho').textContent = who(r);
    $('waitChecked').textContent = '마지막 확인 ' + timeText(Date.now());
    show('scrWaiting');
    var sec = (r.waitPollSec || 15) * (0.7 + Math.random() * 0.6);      // 학생마다 확인 시점을 흩는다
    S.pollTimer = setTimeout(function () { syncNow(); }, sec * 1000);
  }
  $('waitBtn').addEventListener('click', function () {
    var btn = $('waitBtn');
    btn.disabled = true;
    setTimeout(function () { btn.disabled = false; }, 4000);
    syncNow();
  });

  function showGate(r) {
    hideBusy();
    $('gateWho').textContent = who(r);
    var p = r.exam.proctoring;
    var text = '아래 버튼을 누르면 시험 화면이 열립니다. 남은 시간은 이미 흐르고 있습니다.';
    if (p.policy !== 'off') text += ' 지금부터 시험 화면을 벗어나면 기록됩니다.';
    if (p.requestFullscreen) text += ' 전체화면으로 전환되며, Esc 키로 전체화면을 해제하면 화면 이탈로 기록됩니다.';
    $('gateText').textContent = text;
    show('scrGate');
    $('gateBtn').focus();
  }
  $('gateBtn').addEventListener('click', function () {
    var r = S.last;
    if (!r || !r.questions) return syncNow();
    enterFullscreen(r).then(function () { beginExam(r); });
  });

  function enterFullscreen(r) {
    if (!r.exam.proctoring.requestFullscreen || document.fullscreenElement) return Promise.resolve(true);
    var el = document.documentElement;
    if (!el.requestFullscreen) { S.fullscreenUnavailable = true; return Promise.resolve(false); }
    var request;
    try { request = el.requestFullscreen(); } catch (e) { request = Promise.reject(e); }
    var asked = request.then(function () { return true; }, function () { S.fullscreenUnavailable = true; return false; });
    // 브라우저가 허용도 거부도 하지 않고 응답을 미루는 경우가 있다. 그 때문에 시험 시작이 막히면 안 된다.
    var gaveUp = new Promise(function (resolve) {
      setTimeout(function () {
        if (!document.fullscreenElement) S.fullscreenUnavailable = true;
        resolve(!!document.fullscreenElement);
      }, 2000);
    });
    return Promise.race([asked, gaveUp]);
  }

  /* ---------- 문항의 그림 ---------- */
  function takeImages(map) {
    var index = S.images || {};
    for (var name in map) if (typeof map[name] === 'string') index[name.toLowerCase()] = map[name];
    S.images = index;
  }
  function imageOf(name) { return S.images && S.images[String(name).toLowerCase()] || ''; }
  /** 문항이 쓰는 그림(파일 이름으로 적힌 것) 가운데 아직 받지 못한 것이 있는가 */
  function imagesMissing() {
    return (S.questions || []).some(function (q) {
      return (q.images || []).some(function (im) { return !/^(data:|https:\/\/)/i.test(im.src) && !imageOf(im.src); });
    });
  }
  /** 받지 못한 그림을 다시 달라고 한다. 통신이 잠깐 끊겼거나 예전 응답으로 시험 화면이 열린 경우에 쓴다. */
  function loadImages() {
    if (S.imagesLoading || !S.inExam || !imagesMissing() || S.imageTries >= 6) return;
    S.imagesLoading = true;
    S.imageTries += 1;
    api.callUntil('sync', { token: S.token, clientId: clientId, images: true }, { tries: 4 }).then(function (r) {
      S.imagesLoading = false;
      if (r.ok || !api.isTransient(r)) applySync(r);
      if (!S.inExam) return;
      renderQuestion();
      if (imagesMissing()) setTimeout(loadImages, 5000 + Math.random() * 5000);
    });
  }

  /* ---------- 시험 진행 ---------- */
  function beginExam(r) {
    hideBusy();
    S.inExam = true; S.timeUp = false; S.locked = false; S.ended = false;
    useExternalName(r.exam);
    local.set('inExam', true);
    S.questions = r.questions;
    S.policy = r.exam.proctoring.policy;
    S.violationCount = r.violationCount;
    S.current = Math.min(Number(local.get('current')) || 0, r.questions.length - 1);

    S.saver = ExamSaver.create({
      api: api, storageKey: KEY + 'draft', intervalSec: r.saveIntervalSec,
      context: function () { return { token: S.token, clientId: clientId, generation: S.last.generation }; },
      onStatus: showSaveStatus,
      onRejected: function (resp) {
        // 응시 종료, 마감, 세션 교체 등: 서버 상태를 다시 물어 화면을 맞춘다.
        if (resp.error === 'SESSION_REPLACED' || resp.error === 'BAD_SESSION' || resp.error === 'CLIENT_OUTDATED') applySync(resp);
        else syncNow();
      }
    });
    S.saver.load(r.draft, (local.get('session') || {}).attemptId || '');

    $('exTitle').textContent = r.exam.title;
    $('exVariant').hidden = !r.exam.variantLabel;
    $('exVariant').textContent = r.exam.variantLabel || '';
    $('exWho').textContent = r.studentId + ' ' + r.name;
    $('exSubmit').textContent = r.exam.hasExternal ? '웹 시험 제출 → ' + josa(EXT_NAME, '으로') + ' 이동' : '시험 종료(제출)';
    S.imageTries = 0;
    loadImages();
    renderTabs();
    renderQuestion();
    show('scrExam');
    S.saver.start();

    if (S.policy !== 'off') {
      S.proctor = ExamProctor.create({ graceMs: r.exam.proctoring.blurGraceMs, onStart: onEpisodeStart, onEnd: onEpisodeEnd });
      S.proctor.start();
    }
    scheduleHeartbeat();

    // 새로고침 뒤 복구된 경우: 서버가 센 이탈을 학생에게 알린다.
    local.del('episode');
    var acknowledged = Number(local.get('ackCount')) || 0;
    if (S.policy === 'warning_then_force' && r.violationCount > acknowledged) showWarning(r.violationCount);
    else offerFullscreen();
    if (S.fullscreenUnavailable) banner('이 브라우저에서는 전체화면을 쓸 수 없습니다. 화면 전환 감시는 계속됩니다.', '', 8000);
  }

  function updateRunning(r) {
    S.violationCount = r.violationCount;        // 마감 시각(연장 포함)은 S.last에서 읽는다
  }

  function offerFullscreen() {
    var r = S.last;
    if (!r || !r.exam.proctoring.requestFullscreen || document.fullscreenElement || S.fullscreenUnavailable) return;
    banner('전체화면이 해제되어 있습니다.', '', 0, '전체화면으로 전환', function () {
      enterFullscreen(r).then(function () { $('exBanner').hidden = true; });
    });
  }

  function scheduleHeartbeat() {
    clearTimeout(S.heartbeatTimer);
    S.heartbeatTimer = setTimeout(function () {
      if (!S.inExam || S.timeUp) return;
      api.call('sync', { token: S.token, clientId: clientId }).then(function (r) {
        if (r.ok || !api.isTransient(r)) applySync(r);
        if (S.inExam) scheduleHeartbeat();
      });
    }, 60000 + Math.random() * 30000);
  }

  function showSaveStatus(state, savedAt) {
    var el = $('exSave');
    if (state === 'saved') { el.className = 'pill ok'; el.textContent = savedAt ? '저장됨 ' + timeText(savedAt - S.offset) : '저장할 내용 없음'; }
    else if (state === 'saving') { el.className = 'pill busy'; el.textContent = '저장 중…'; }
    else if (state === 'failed') { el.className = 'pill bad'; el.textContent = '저장 실패 · 다시 시도 중'; }
    else { el.className = 'pill'; el.textContent = '저장 대기 중'; }
  }

  function totals() {
    var filled = 0, total = 0, answers = S.saver.answers();
    S.questions.forEach(function (q) { filled += ExamRender.countFilled(q, answers); total += q.fields.length; });
    return { filled: filled, total: total };
  }
  function renderTabs() {
    var answers = S.saver.answers();
    var nodes = S.questions.map(function (q, i) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = q.id;
      b.setAttribute('aria-current', i === S.current ? 'true' : 'false');
      var n = ExamRender.countFilled(q, answers);
      var c = document.createElement('span');
      c.className = 'count' + (n === q.fields.length ? ' done' : '');
      c.textContent = n + '/' + q.fields.length;
      b.appendChild(c);
      b.onclick = function () { goTo(i); };
      return b;
    });
    $('exTabs').replaceChildren.apply($('exTabs'), nodes);
    var t = totals();
    $('exProgress').textContent = '작성 ' + t.filled + '/' + t.total;
    $('exPrev').disabled = S.current === 0;
    $('exNext').disabled = S.current === S.questions.length - 1;
  }
  function renderQuestion() {
    $('exQuestion').replaceChildren(ExamRender.question(S.questions[S.current], S.saver.answers(), {
      locked: S.locked, imageSrc: imageOf, imagesPending: S.imagesLoading,
      onInput: function (key, value) { S.saver.set(key, value); renderTabs(); }
    }));
  }
  function goTo(i) {
    if (i < 0 || i >= S.questions.length) return;
    S.current = i;
    local.set('current', i);
    renderTabs();
    renderQuestion();
    window.scrollTo(0, 0);
  }
  $('exPrev').addEventListener('click', function () { goTo(S.current - 1); });
  $('exNext').addEventListener('click', function () { goTo(S.current + 1); });

  function setLocked(locked) {
    S.locked = locked;
    $('exSubmit').disabled = locked;
    Array.prototype.forEach.call($('exQuestion').querySelectorAll('input, textarea'), function (el) { el.disabled = locked; });
  }

  // 복사·붙여넣기·우클릭 제한. 보안 수단이 아니라 응시 규칙을 돕는 장치다.
  ['copy', 'cut', 'paste', 'drop'].forEach(function (type) {
    $('scrExam').addEventListener(type, function (e) {
      if (S.last && S.last.exam.proctoring.blockClipboard) e.preventDefault();
    });
  });
  $('scrExam').addEventListener('contextmenu', function (e) {
    if (S.last && S.last.exam.proctoring.blockContextMenu) e.preventDefault();
  });

  /* ---------- 남은 시간 ---------- */
  setInterval(function () {
    var r = S.last;
    if (!r || !r.deadlineAt || S.ended) return;
    var t = serverNow();
    var part = typeof r.partDeadlineAt === 'number' ? r.partDeadlineAt : null;
    var webDeadline = part !== null ? Math.min(part, r.deadlineAt) : r.deadlineAt;
    if (!$('scrGate').hidden) $('gateTime').textContent = '남은 시간 ' + clock(webDeadline - t);
    if (!S.inExam) return;

    var total = $('exTimer'), partEl = $('exPartTimer');
    if (part !== null) {
      partEl.hidden = false;
      partEl.innerHTML = '<small>웹 시험</small>' + clock(part - t);
      partEl.classList.toggle('soon', part - t < 5 * 60000);
      total.innerHTML = '<small>전체</small>' + clock(r.deadlineAt - t);
    } else {
      partEl.hidden = true;
      total.innerHTML = '<small>남은 시간</small>' + clock(r.deadlineAt - t);
    }
    total.classList.toggle('soon', r.deadlineAt - t < 5 * 60000);

    var remain = webDeadline - t;
    (r.exam.warningMinutes || []).forEach(function (m) {
      if (!S.warned[m] && remain <= m * 60000 && remain > m * 60000 - 5000) {
        S.warned[m] = true;
        banner('남은 시간 ' + m + '분입니다.', m <= 5 ? 'bad' : '', 10000);
      }
    });
    if (!S.timeUp && remain <= 0) onTimeUp();
  }, 500);

  /** 마감: 입력을 잠그고 마지막 답안을 저장 요청으로 보낸 뒤, 서버가 확정한 결과를 기다린다. */
  function onTimeUp() {
    S.timeUp = true;
    hideModal();
    setLocked(true);
    if (S.proctor) S.proctor.stop();
    busy('시험 시간이 끝났습니다. 답안을 확정하는 중입니다…');
    S.saver.flush().then(function () {
      S.saver.stop();
      S.pollTimer = setTimeout(function () { syncNow(); }, FINAL_SYNC_DELAY_MS + Math.random() * 9000);
    });
  }

  /* ---------- 화면 이탈 ---------- */
  function onEpisodeStart(ep) {
    S.episodeAcked = false;
    S.episodeResult = null;
    local.set('episode', ep);
    // 이번 이탈로 강제 종료가 될 상황이면 서버 응답을 기다리지 않고 먼저 입력을 잠근다.
    var willForce = S.policy === 'force' || (S.policy === 'warning_then_force' && S.violationCount >= 1);
    if (willForce && !S.locked) { setLocked(true); S.lockedForEpisode = true; }
    sendEpisode(ep, 0);
  }

  function sendEpisode(ep, n) {
    if (!S.inExam || S.timeUp) return;
    var snap = S.saver.snapshot();
    var data = { token: S.token, clientId: clientId, generation: S.last.generation,
      episodeId: ep.episodeId, kind: ep.kind, clientAt: ep.clientAt, answers: snap.answers, version: snap.version };
    if (JSON.stringify(data).length > 60000) { delete data.answers; delete data.version; }   // 떠나는 순간에도 전송되도록 크기를 제한한다
    api.call('event', data, { keepalive: true, timeoutMs: 20000 }).then(function (r) {
      if (r.ok) {
        S.episodeAcked = true;
        S.episodeResult = r;
        S.violationCount = r.violationCount;
        if (r.attemptStatus !== 'IN_PROGRESS') return syncNow();          // 강제 종료 등
        if (!S.proctor || !S.proctor.isAway()) presentEpisodeOutcome();
        return;
      }
      if (api.isTransient(r)) {
        setTimeout(function () { sendEpisode(ep, n + 1); }, api.backoffMs(Math.min(n, 4), 1500, 15000));
        return;
      }
      applySync(r);
    });
  }

  function onEpisodeEnd() {
    if (S.episodeAcked) presentEpisodeOutcome();
    else busy('서버와 응시 상태를 확인하는 중입니다…');      // 서버가 확인해 줄 때까지 답안 수정을 막는다
  }

  function presentEpisodeOutcome() {
    hideBusy();
    local.del('episode');
    var r = S.episodeResult;
    S.episodeResult = null;
    if (!r || !S.inExam || S.timeUp) return;
    if (S.lockedForEpisode) { S.lockedForEpisode = false; setLocked(false); }
    if (r.decision === 'warning') showWarning(r.violationCount);
    else if (r.decision === 'logged') { banner('화면 이탈이 기록되었습니다. (누적 ' + r.violationCount + '회)', '', 8000); offerFullscreen(); }
    else offerFullscreen();
  }

  function showWarning(count) {
    modal({
      title: '화면 이탈이 기록되었습니다',
      body: '시험 화면 이탈 ' + count + '회가 기록되었습니다. 다시 이탈하면 시험이 강제 종료됩니다.',
      ok: '확인하고 계속 응시',
      onOk: function () {
        local.set('ackCount', count);
        if (S.last) enterFullscreen(S.last).then(function (ok) { if (!ok) offerFullscreen(); });
      }
    });
  }

  /* ---------- 제출 ---------- */
  $('exSubmit').addEventListener('click', function () {
    if (S.locked || S.timeUp) return;
    var t = totals();
    var blanks = t.total - t.filled;
    var ext = !!(S.last && S.last.exam && S.last.exam.hasExternal);
    var state = blanks ? '아직 작성하지 않은 답안란이 ' + blanks + '개 있습니다. ' : '모든 답안란을 작성했습니다. ';
    function confirmSubmit() {
      if (S.locked || S.timeUp) return;
      if (ext) {
        modal({
          title: '웹 시험을 제출하고 ' + josa(EXT_NAME, '으로') + ' 넘어갈까요?',
          body: state + '제출하면 웹 시험 답안은 고칠 수 없습니다. 제출 뒤에 ' + extLabel() + ' 안내가 나옵니다.',
          ok: '제출하고 ' + josa(EXT_NAME, '으로'), cancel: '계속 작성', onOk: doSubmit
        });
      } else {
        modal({
          title: '시험을 종료하고 제출할까요?',
          body: state + '제출한 뒤에는 답안을 고칠 수 없습니다.',
          ok: '제출', cancel: '계속 작성', onOk: doSubmit
        });
      }
    }
    if (!blanks) return confirmSubmit();
    // 빈칸이 남았을 때만 한 번 더 묻는다. 실수로 일찍 제출하는 일을 막는다.
    modal({
      title: '아직 작성하지 않은 답안란이 ' + blanks + '개 있습니다',
      body: '빈칸으로 제출한 답안란은 점수를 받지 못합니다. 그래도 제출 단계로 넘어갈까요?',
      ok: '그래도 제출', cancel: '돌아가서 작성', onOk: confirmSubmit
    });
  });

  function doSubmit() {
    if (S.timeUp) return;
    setLocked(true);
    S.saver.stop();
    if (!S.submitRequestId) S.submitRequestId = ExamSaver.newId();      // 다시 보내도 같은 요청으로 처리되게 한다
    var snap = S.saver.snapshot();
    busy('답안을 제출하는 중입니다…');
    api.callUntil('submit', { token: S.token, clientId: clientId, generation: S.last.generation,
      requestId: S.submitRequestId, version: snap.version, answers: snap.answers }, {
      tries: 6,
      stop: function () { return S.timeUp; },
      onRetry: function (n) { busy('제출을 다시 시도하는 중입니다… (' + n + '번째 재시도)'); }
    }).then(function (r) {
      if (S.timeUp) return;                       // 그사이 시간이 끝났다. 마감 처리 쪽에서 결과를 확인한다.
      if (r.ok) {
        var done = S.last;
        done.attemptStatus = r.attemptStatus;
        done.endedAt = r.submittedAt;
        done.external = r.external;
        return showEnded(done);
      }
      hideBusy();
      if (api.isTransient(r)) {
        // 서버가 받았는지 알 수 없다. 같은 요청 번호로 다시 보내면 중복 확정되지 않는다.
        return modal({
          title: '제출을 확인하지 못했습니다',
          body: '네트워크 상태를 확인한 뒤 다시 제출하세요. 작성한 답안은 이 PC에 보관되어 있습니다.',
          ok: '다시 제출', cancel: '계속 작성', onOk: doSubmit,
          onCancel: function () { setLocked(false); S.saver.start(); }
        });
      }
      if (r.error === 'LOCKED' || r.error === 'DEADLINE_PASSED' || r.error === 'EXAM_NOT_OPEN') return syncNow();
      applySync(r);
    });
  }

  /* ---------- 종료 ---------- */
  function stopExamActivity(clearDraft) {
    S.inExam = false;
    clearTimeout(S.pollTimer); clearTimeout(S.heartbeatTimer);
    if (S.proctor) { S.proctor.stop(); S.proctor = null; }
    if (S.saver) { S.saver.stop(); if (clearDraft) S.saver.clearLocal(); }
    hideModal(); hideBusy();
    $('exBanner').hidden = true;
  }

  var END_TEXT = {
    SUBMITTED: ['done', '제출이 완료되었습니다', '웹 시험 답안이 정상적으로 제출되었습니다. 이 시점 이후의 화면 전환은 기록하지 않습니다.'],
    PART_TIME_ENDED: ['done', '웹 시험 시간이 끝났습니다', '제한 시간이 끝나 마지막으로 저장된 답안이 자동으로 제출되었습니다.'],
    TIME_ENDED: ['timeup', '시험 시간이 끝났습니다', '마지막으로 저장된 답안이 제출되었습니다. 더 이상 답안을 고칠 수 없습니다.'],
    FORCED: ['forced', '시험이 강제 종료되었습니다', '시험 화면을 두 번 벗어나 응시가 종료되었습니다. 그때까지 저장된 답안만 제출되었습니다. 문의는 교수자에게 하세요.'],
    ADMIN_ENDED: ['timeup', '교수자가 시험을 종료했습니다', '그때까지 저장된 답안이 제출되었습니다. 자세한 내용은 교수자에게 문의하세요.']
  };

  function showEnded(r) {
    stopExamActivity(true);
    S.ended = true;
    useExternalName(r.exam);
    local.del('inExam'); local.del('episode'); local.del('ackCount'); local.del('current');
    local.del('draft');                          // 확정된 뒤에는 답안을 이 PC에 남기지 않는다
    if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(function () {});

    var text = END_TEXT[r.attemptStatus] || END_TEXT.TIME_ENDED;
    $('scrEnded').className = 'center ' + text[0];
    $('endWho').textContent = who(r);
    var x = r.external, box = $('endExternal');
    var nextUp = !!x && !x.afterDeadline && (r.attemptStatus === 'SUBMITTED' || r.attemptStatus === 'PART_TIME_ENDED');
    var body = text[2];
    if (nextUp) {
      // 외부 실습이 남았다. 시험이 다 끝난 것처럼 읽히지 않게 한다.
      $('endTitle').textContent = (r.attemptStatus === 'SUBMITTED' ? '웹 시험 제출 완료. ' : '웹 시험 시간 종료. ') + '아직 ' + josa(EXT_NAME, '이') + ' 남았습니다';
      body = (r.attemptStatus === 'SUBMITTED' ? '웹 시험 답안이 정상적으로 제출되었습니다. ' : '제한 시간이 끝나 마지막으로 저장된 답안이 자동으로 제출되었습니다. ') +
        '아래 순서대로 ' + josa(EXT_NAME, '을') + ' 진행하세요. 이 시점 이후의 화면 전환은 기록하지 않습니다.';
    } else {
      $('endTitle').textContent = text[1];
    }
    if (r.attemptStatus === 'FORCED' && r.exam.proctoring.policy === 'force') body = body.replace('두 번 벗어나', '벗어나');
    $('endBody').textContent = body;
    $('endTime').textContent = r.endedAt ? '종료 시각 ' + timeText(r.endedAt - S.offset) : '';

    box.hidden = !x;
    if (x) {
      $('extTitle').textContent = x.title;
      $('extPrompt').textContent = x.prompt || '';
      $('extPrompt').hidden = !x.prompt;
      var rows = (x.rubric || []).map(function (item) {
        var tr = document.createElement('tr');
        var a = document.createElement('td'), b = document.createElement('td');
        a.textContent = item.label; b.textContent = item.points + '점';
        tr.appendChild(a); tr.appendChild(b);
        return tr;
      });
      $('extRubric').replaceChildren.apply($('extRubric'), rows);
      $('extRubric').hidden = !rows.length;
      var open = $('extOpen'), link = $('extSubmitLink');
      var steps = [];
      if (x.colabUrl && !x.afterDeadline) {
        steps.push('아래 파란색 "시작" 버튼을 눌러 실습 자료(Colab)를 새 탭에서 엽니다.');
        steps.push('Colab 메뉴에서 [파일 > Drive에 사본 저장]을 누릅니다. 원본은 고칠 수 없으니 반드시 사본에서 작성합니다.');
        steps.push('사본에서 문제를 풉니다.');
        if (x.submissionUrl) {
          steps.push('다 풀었으면 Colab 메뉴에서 [파일 > 다운로드 > .ipynb 다운로드]를 눌러 파일을 내려받습니다.');
          steps.push('이 화면으로 돌아와 "과제 제출 페이지 열기"를 누르고, 내려받은 파일을 올려 제출합니다.');
        }
      }
      $('extSteps').replaceChildren.apply($('extSteps'), steps.map(function (t) {
        var li = document.createElement('li'); li.textContent = t; return li;
      }));
      $('extStepsBox').hidden = !steps.length;
      open.hidden = !x.colabUrl;
      open.textContent = x.title + ' 시작 (새 탭에서 열기)';
      open.onclick = function () {
        if (serverNow() > r.deadlineAt) { $('extNote').textContent = '전체 시험 시간이 끝나 더 이상 열 수 없습니다.'; open.hidden = true; return; }
        window.open(x.colabUrl, '_blank', 'noopener,noreferrer');        // 사용자의 클릭 안에서 열어야 팝업 차단에 걸리지 않는다
        api.call('externalOpen', { token: S.token, clientId: clientId });
      };
      link.hidden = !x.submissionUrl;
      if (x.submissionUrl) link.href = x.submissionUrl;
      $('extNote').textContent = x.afterDeadline
        ? '전체 시험 시간이 끝났습니다. 제출 페이지 주소만 볼 수 있으며, 제출 마감은 과제 페이지의 설정을 따릅니다.'
        : '이 창은 닫지 마세요. 실습은 새 탭에서 하고, 제출할 때 이 화면으로 돌아옵니다.';
    }
    show('scrEnded');
  }

  // 종료 화면에서 서버 상태를 다시 묻는다. 교수자의 재개나 외부 실습 승인이 여기서 반영된다.
  $('endRecheck').addEventListener('click', function () {
    var btn = $('endRecheck');
    btn.disabled = true;
    setTimeout(function () { btn.disabled = false; }, 4000);
    busy('응시 상태를 확인하는 중입니다…');
    syncNow({ claim: true }).then(hideBusy);
  });

  $('endLogout').addEventListener('click', function () {
    modal({
      title: '이 PC에서 내 정보를 지울까요?',
      body: '나간 뒤에는 이 화면의 안내(외부 실습 주소 포함)를 다시 볼 수 없습니다.',
      ok: '나가기', cancel: '취소',
      onOk: function () {
        var token = S.token;
        S.token = null;
        local.clearAll();
        if (token) api.call('logout', { token: token, clientId: clientId });
        message('나가기 완료', '이 PC에서 응시 정보를 지웠습니다. 창을 닫아도 됩니다.');
      }
    });
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !$('modal').hidden && S.modalOnCancel) $('modalCancel').click();
  });

  boot();
})();
