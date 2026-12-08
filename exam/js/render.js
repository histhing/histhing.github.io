/**
 * 문항을 화면에 그린다.
 *
 * - 코드의 [[1]], [[2]] 표식 자리에 한 줄 답안 입력창을 넣는다. 줄 번호와 들여쓰기는 그대로 둔다.
 * - 여러 줄 답안란과 표식이 없는 답안란은 코드 아래에 번호를 붙여 따로 둔다.
 * - 객관식 답안란은 보기를 번호와 함께 늘어놓고 하나를 고르게 한다. 답안은 고른 보기의 번호다.
 * - 학생이 입력한 값은 항상 글자로만 넣는다(textContent, value). HTML로 해석하지 않는다.
 */
var ExamRender = (function () {
  'use strict';

  var MARKER = /\[\[([0-9]+)\]\]/g;
  var LIMIT = { line: 500, multiline: 5000 };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function isFilled(value) { return typeof value === 'string' && value.replace(/\s/g, '') !== ''; }

  function countFilled(question, answers) {
    var n = 0;
    question.fields.forEach(function (f) { if (isFilled(answers[question.id + '.' + f.id])) n += 1; });
    return n;
  }

  function fitWidth(input) {
    var len = 0;
    for (var i = 0; i < input.value.length; i++) len += input.value.charCodeAt(i) > 255 ? 2 : 1;   // 한글은 두 칸
    input.style.width = Math.max(10, Math.min(60, len + 2)) + 'ch';
  }

  function makeInput(question, field, answers, handlers, inline) {
    var key = question.id + '.' + field.id;
    var multiline = field.input === 'multiline';
    var input = document.createElement(multiline ? 'textarea' : 'input');
    if (!multiline) input.type = 'text';
    input.value = typeof answers[key] === 'string' ? answers[key] : '';
    input.maxLength = multiline ? LIMIT.multiline : LIMIT.line;
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('autocorrect', 'off');
    input.spellcheck = false;
    input.dataset.key = key;
    input.setAttribute('aria-label', question.id + ' 답안란 ' + field.id + ': ' + field.label);
    input.disabled = !!handlers.locked;
    if (inline) {
      input.className = 'blank';
      input.placeholder = '(' + field.id + ')';
      fitWidth(input);
    }
    input.addEventListener('input', function () {
      if (inline) fitWidth(input);
      handlers.onInput(key, input.value);
    });
    if (multiline) {
      input.addEventListener('keydown', function (e) {
        if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
        e.preventDefault();                       // Tab은 들여쓰기로 쓴다
        var s = input.selectionStart, t = input.selectionEnd;
        input.value = input.value.slice(0, s) + '\t' + input.value.slice(t);
        input.selectionStart = input.selectionEnd = s + 1;
        handlers.onInput(key, input.value);
      });
    }
    return input;
  }

  /** 객관식 보기. 고른 보기의 번호("1", "2" ...)를 답안으로 넘긴다. */
  function makeChoices(question, field, answers, handlers) {
    var key = question.id + '.' + field.id;
    var group = el('div', 'choices');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', question.id + ' 답안란 ' + field.id + ': ' + field.label);
    (field.choices || []).forEach(function (text, i) {
      var value = String(i + 1);
      var row = el('label', 'choice');
      var radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'choice-' + key;
      radio.value = value;
      radio.checked = answers[key] === value;
      radio.disabled = !!handlers.locked;
      radio.dataset.key = key;
      radio.addEventListener('change', function () { if (radio.checked) handlers.onInput(key, value); });
      row.appendChild(radio);
      row.appendChild(el('span', 'c-no', value + ')'));
      row.appendChild(el('span', 'c-text', text));
      group.appendChild(row);
    });
    return group;
  }

  /**
   * handlers.onInput(key, value), handlers.locked
   */
  function question(q, answers, handlers) {
    var root = el('div');
    var head = el('div', 'q-head');
    head.appendChild(el('h2', '', q.id + '. ' + q.title));
    head.appendChild(el('span', 'q-points', q.points + '점'));
    root.appendChild(head);
    root.appendChild(el('p', 'q-prompt', q.prompt));

    var fieldById = {};
    q.fields.forEach(function (f) { fieldById[f.id] = f; });
    var inlineDone = {};

    if (q.code !== '') {
      var code = el('div', 'code');
      code.setAttribute('role', 'group');
      code.setAttribute('aria-label', '제공 코드');
      q.code.split('\n').forEach(function (line, i) {
        var row = el('div', 'code-line');
        row.appendChild(el('span', 'ln', String(i + 1)));
        var src = el('span', 'src');
        var last = 0, m;
        MARKER.lastIndex = 0;
        while ((m = MARKER.exec(line)) !== null) {
          if (m.index > last) src.appendChild(document.createTextNode(line.slice(last, m.index)));
          var f = fieldById[m[1]];
          if (f && f.input === 'line' && !inlineDone[f.id]) {
            src.appendChild(makeInput(q, f, answers, handlers, true));
            inlineDone[f.id] = true;
          } else {
            src.appendChild(el('span', 'marker', '(' + m[1] + ')'));
          }
          last = m.index + m[0].length;
        }
        if (last < line.length) src.appendChild(document.createTextNode(line.slice(last)));
        row.appendChild(src);
        code.appendChild(row);
      });
      root.appendChild(code);
    }

    var list = el('div', 'fields');
    q.fields.forEach(function (f) {
      var row = el('div', 'field' + (inlineDone[f.id] ? ' inline' : ''));
      var label = el('div', 'f-label', '(' + f.id + ') ' + f.label);
      label.appendChild(el('small', '', f.points + '점'));
      row.appendChild(label);
      if (inlineDone[f.id]) row.appendChild(el('div', 'f-where', '코드의 (' + f.id + ') 칸에 입력합니다.'));
      else if (f.input === 'choice') row.appendChild(makeChoices(q, f, answers, handlers));
      else row.appendChild(makeInput(q, f, answers, handlers, false));
      list.appendChild(row);
    });
    root.appendChild(list);
    return root;
  }

  return { question: question, countFilled: countFilled, isFilled: isFilled };
})();
