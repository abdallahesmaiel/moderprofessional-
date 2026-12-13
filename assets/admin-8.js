
(function () {
  'use strict';
  if (window.__proCalcInit) return;
  window.__proCalcInit = true;

  var KEY = 'pro_calc_v2';
  var st = { x: null, y: null, w: 320, h: 430, sci: false, deg: true };
  try { var sv = JSON.parse(localStorage.getItem(KEY) || '{}'); for (var k in sv) if (k in st) st[k] = sv[k]; } catch (_) {}
  function save() { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch (_) {} }

  var expr = '', ans = 0, isOpen = false;

  /* ---------- الحساب ---------- */
  var FN = ['asin', 'acos', 'atan', 'sqrt', 'sin', 'cos', 'tan', 'log', 'ln', 'abs'];
  function toRad(v) { return st.deg ? v * Math.PI / 180 : v; }
  function fromRad(v) { return st.deg ? v * 180 / Math.PI : v; }
  function factorial(n) {
    if (n < 0 || Math.floor(n) !== n || n > 170) throw new Error('bad');
    var r = 1; for (var i = 2; i <= n; i++) r *= i; return r;
  }
  function callFn(name, x) {
    var r;
    switch (name) {
      case 'sin': r = Math.sin(toRad(x)); break;
      case 'cos': r = Math.cos(toRad(x)); break;
      case 'tan': r = Math.tan(toRad(x)); break;
      case 'asin': if (x < -1 || x > 1) throw new Error('bad'); return fromRad(Math.asin(x));
      case 'acos': if (x < -1 || x > 1) throw new Error('bad'); return fromRad(Math.acos(x));
      case 'atan': return fromRad(Math.atan(x));
      case 'sqrt': if (x < 0) throw new Error('bad'); return Math.sqrt(x);
      case 'log': if (x <= 0) throw new Error('bad'); return Math.log10(x);
      case 'ln': if (x <= 0) throw new Error('bad'); return Math.log(x);
      case 'abs': return Math.abs(x);
      default: throw new Error('bad');
    }
    return Math.abs(r) < 1e-13 ? 0 : r;
  }
  function tokenize(s) {
    var T = [], i = 0, m;
    while (i < s.length) {
      var c = s.charAt(i);
      if (c === ' ') { i++; continue; }
      if ((m = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(i)))) { T.push({ t: 'n', v: parseFloat(m[0]) }); i += m[0].length; continue; }
      if (c === 'π') { T.push({ t: 'n', v: Math.PI }); i++; continue; }
      var hit = null;
      for (var j = 0; j < FN.length; j++) if (s.substr(i, FN[j].length) === FN[j]) { hit = FN[j]; break; }
      if (hit) { T.push({ t: 'f', v: hit }); i += hit.length; continue; }
      if (s.substr(i, 3) === 'Ans') { T.push({ t: 'n', v: ans }); i += 3; continue; }
      if (c === 'e') { T.push({ t: 'n', v: Math.E }); i++; continue; }
      if ('+−-×÷*/^!%'.indexOf(c) > -1) { T.push({ t: 'o', v: c === '−' ? '-' : c === '×' ? '*' : c === '÷' ? '/' : c }); i++; continue; }
      if (c === '(' || c === ')') { T.push({ t: c }); i++; continue; }
      throw new Error('bad');
    }
    return T;
  }
  function parse(s) {
    var T = tokenize(s), p = 0;
    function peek() { return T[p]; }
    function eat(t, v) { var k = T[p]; if (!k || k.t !== t || (v !== undefined && k.v !== v)) throw new Error('bad'); p++; return k; }
    function exprE() {
      var v = termE();
      while (peek() && peek().t === 'o' && (peek().v === '+' || peek().v === '-')) { var op = T[p++].v; var r = termE(); v = op === '+' ? v + r : v - r; }
      return v;
    }
    function termE() {
      var v = powE();
      while (peek() && peek().t === 'o' && (peek().v === '*' || peek().v === '/')) { var op = T[p++].v; var r = powE(); v = op === '*' ? v * r : v / r; }
      return v;
    }
    function powE() {
      var v = unaryE();
      if (peek() && peek().t === 'o' && peek().v === '^') { p++; var r = powE(); return Math.pow(v, r); }
      return v;
    }
    function unaryE() {
      if (peek() && peek().t === 'o' && (peek().v === '-' || peek().v === '+')) { var op = T[p++].v; var v = unaryE(); return op === '-' ? -v : v; }
      return postE();
    }
    function postE() {
      var v = atomE();
      while (peek() && peek().t === 'o' && (peek().v === '!' || peek().v === '%')) { var op = T[p++].v; v = op === '!' ? factorial(v) : v / 100; }
      return v;
    }
    function atomE() {
      var k = peek();
      if (!k) throw new Error('bad');
      if (k.t === 'n') { p++; return k.v; }
      if (k.t === 'f') { p++; eat('('); var v = exprE(); eat(')'); return callFn(k.v, v); }
      if (k.t === '(') { p++; var v2 = exprE(); eat(')'); return v2; }
      throw new Error('bad');
    }
    var out = exprE();
    if (p < T.length) throw new Error('bad');
    return out;
  }
  function compute(src) {
    var v = parse(src);
    if (!isFinite(v)) throw new Error('bad');
    return parseFloat(v.toPrecision(12));
  }
  function fmt(v) {
    if (v === null || v === undefined || v !== v) return '0';
    var a = Math.abs(v);
    if (a !== 0 && (a >= 1e13 || a < 1e-9)) return v.toExponential(8).replace(/\.?0+e/, 'e');
    var s = String(parseFloat(v.toPrecision(12)));
    return s;
  }

  /* ---------- الواجهة ---------- */
  var MAIN = [
    ['AC','act','ac'],['⌫','act','bs'],['%','fn','ins','%'],['÷','op','ins','÷'],
    ['7','num','ins','7'],['8','num','ins','8'],['9','num','ins','9'],['×','op','ins','×'],
    ['4','num','ins','4'],['5','num','ins','5'],['6','num','ins','6'],['−','op','ins','−'],
    ['1','num','ins','1'],['2','num','ins','2'],['3','num','ins','3'],['+','op','ins','+'],
    ['(','fn','ins','('],['0','num','ins','0'],[')','fn','ins',')'],['.','num','ins','.'],
    ['=','eq','eq','']
  ];
  var SCI = [
    ['sin','fn','ins','sin('],['cos','fn','ins','cos('],['tan','fn','ins','tan('],['√','fn','ins','sqrt('],
    ['log','fn','ins','log('],['ln','fn','ins','ln('],['x²','fn','ins','^2'],['xʸ','fn','ins','^'],
    ['π','fn','ins','π'],['e','fn','ins','e'],['x!','fn','ins','!'],['DEG','fn','deg','']
  ];
  function keys(list) {
    return list.map(function (k) {
      return '<button type="button" class="pc-k ' + k[1] + '" data-a="' + k[2] + '" data-v="' + (k[3] || '') + '">' + k[0] + '</button>';
    }).join('');
  }

  var root = document.createElement('div');
  root.id = 'proCalc'; root.tabIndex = -1;
  root.setAttribute('role', 'dialog'); root.setAttribute('aria-label', 'آلة حاسبة');
  root.innerHTML =
    '<div class="pc-head"><div class="pc-title"><i class="fa-solid fa-calculator"></i><span>الآلة الحاسبة</span></div>' +
    '<button type="button" class="pc-hb pc-fx" data-h="sci" title="الوضع العلمي" aria-label="الوضع العلمي">fx</button>' +
    '<button type="button" class="pc-hb pc-x" data-h="close" title="إغلاق" aria-label="إغلاق">×</button></div>' +
    '<div class="pc-disp"><div class="pc-expr"></div><div class="pc-res">0</div></div>' +
    '<div class="pc-keys"><div class="pc-grid pc-sci">' + keys(SCI) + '</div><div class="pc-grid pc-main">' + keys(MAIN) + '</div></div>' +
    '<div class="pc-rz" title="تكبير وتصغير" aria-label="تكبير وتصغير"></div>';
  document.body.appendChild(root);

  var exprEl = root.querySelector('.pc-expr');
  var resEl = root.querySelector('.pc-res');
  var head = root.querySelector('.pc-head');
  var fxBtn = root.querySelector('.pc-fx');
  var degKey = root.querySelector('.pc-k[data-a="deg"]');

  var MINW = 240, MINH = 330;

  function refresh() {
    exprEl.textContent = expr || '0';
    if (!expr) { resEl.textContent = '0'; return; }
    try { resEl.textContent = fmt(compute(expr)); } catch (_) {}
  }
  function doEquals() {
    if (!expr) return;
    try {
      ans = compute(expr);
      expr = fmt(ans);
      exprEl.textContent = expr;
      resEl.textContent = fmt(ans);
    } catch (_) { resEl.textContent = 'خطأ'; }
  }
  function press(a, v) {
    if (a === 'ins') { expr += v; refresh(); return; }
    if (a === 'ac') { expr = ''; resEl.textContent = '0'; exprEl.textContent = '0'; return; }
    if (a === 'bs') { expr = expr.slice(0, -1); refresh(); return; }
    if (a === 'eq') { doEquals(); return; }
    if (a === 'deg') {
      st.deg = !st.deg; save();
      if (degKey) degKey.textContent = st.deg ? 'DEG' : 'RAD';
      refresh(); return;
    }
  }

  root.addEventListener('click', function (e) {
    var k = e.target.closest ? e.target.closest('.pc-k') : null;
    if (k) { press(k.dataset.a, k.dataset.v); return; }
    var h = e.target.closest ? e.target.closest('.pc-hb') : null;
    if (!h) return;
    if (h.dataset.h === 'close') closeCalc();
    else if (h.dataset.h === 'sci') setSci(!st.sci);
  });

  function setSci(on) {
    st.sci = !!on; save();
    root.classList.toggle('sci', st.sci);
    if (fxBtn) fxBtn.classList.toggle('on', st.sci);
    if (st.sci && root.offsetHeight < 500) apply(root.offsetLeft, root.offsetTop, root.offsetWidth, Math.min(540, Math.round(innerHeight * 0.64)));
    save();
  }

  /* ---------- التحريك والتكبير ---------- */
  function apply(x, y, w, h) {
    var vw = innerWidth, vh = innerHeight;
    w = Math.min(Math.max(MINW, w), vw - 8);
    h = Math.min(Math.max(MINH, h), vh - 40);
    x = Math.min(Math.max(0, x), vw - w);
    y = Math.min(Math.max(0, y), vh - h);
    root.style.left = x + 'px'; root.style.top = y + 'px';
    root.style.width = w + 'px'; root.style.height = h + 'px';
    st.x = Math.round(x); st.y = Math.round(y); st.w = Math.round(w); st.h = Math.round(h);
    save();
  }
  function place() {
    var vw = innerWidth, vh = innerHeight;
    var w = Math.min(st.w || 320, vw - 12);
    var h = Math.min(st.h || 430, vh - 80);
    var x = st.x, y = st.y;
    if (x == null || y == null) { x = Math.round((vw - w) / 2); y = Math.round(Math.max(56, (vh - h) / 2)); }
    apply(x, y, w, h);
  }

  var drag = null;
  function startDrag(e, mode) {
    drag = { mode: mode, id: e.pointerId, sx: e.clientX, sy: e.clientY,
             x: root.offsetLeft, y: root.offsetTop, w: root.offsetWidth, h: root.offsetHeight };
    root.classList.add(mode === 'move' ? 'moving' : 'sizing');
    e.preventDefault();
  }
  head.addEventListener('pointerdown', function (e) {
    if (e.target.closest && e.target.closest('button')) return;
    startDrag(e, 'move');
  });
  root.querySelector('.pc-rz').addEventListener('pointerdown', function (e) {
    e.stopPropagation(); startDrag(e, 'size');
  });
  document.addEventListener('pointermove', function (e) {
    if (!drag || e.pointerId !== drag.id) return;
    if (drag.mode === 'move') {
      apply(drag.x + e.clientX - drag.sx, drag.y + e.clientY - drag.sy, drag.w, drag.h);
    } else {
      apply(drag.x, drag.y, drag.w + e.clientX - drag.sx, drag.h + e.clientY - drag.sy);
    }
    e.preventDefault();
  }, { passive: false });
  function endDrag(e) {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    drag = null; root.classList.remove('moving', 'sizing'); save();
  }
  document.addEventListener('pointerup', endDrag);
  document.addEventListener('pointercancel', endDrag);
  addEventListener('resize', function () { if (isOpen) apply(root.offsetLeft, root.offsetTop, root.offsetWidth, root.offsetHeight); });

  /* ---------- الفتح والإغلاق ---------- */
  function openCalc() {
    if (isOpen) return;
    isOpen = true;
    root.classList.add('open');
    setSci(!!st.sci);
    place(); refresh();
    if (degKey) degKey.textContent = st.deg ? 'DEG' : 'RAD';
    root.focus({ preventScroll: true });
  }
  function closeCalc() {
    if (!isOpen) return;
    isOpen = false; root.classList.remove('open'); save();
  }
  window.toggleProCalc = function () { if (isOpen) closeCalc(); else openCalc(); };
  window.openProCalc = openCalc;
  window.closeProCalc = closeCalc;

  /* الزر مربوط على مستوى الصفحة، فيشتغل حتى لو الزر نفسه اتعمل من جديد */
  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('#proCalcBtn') : null;
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    window.toggleProCalc();
  }, true);

  document.addEventListener('keydown', function (e) {
    if (!isOpen) return;
    var t = e.target;
    if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
    var k = e.key;
    if (/^[0-9]$/.test(k) || '.+-*/()%^'.indexOf(k) > -1) {
      expr += (k === '*' ? '×' : k === '/' ? '÷' : k === '-' ? '−' : k); refresh(); e.preventDefault();
    } else if (k === 'Enter' || k === '=') { doEquals(); e.preventDefault(); }
    else if (k === 'Backspace') { expr = expr.slice(0, -1); refresh(); e.preventDefault(); }
    else if (k === 'Escape') { closeCalc(); }
  });
})();
