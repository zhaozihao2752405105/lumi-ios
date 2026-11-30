/* Lumi Words · 专项训练（跨模块薄弱知识点）
   知识点目录与讲解来自数据库静态表（零 AI）；练习由网关按知识点生成并全站缓存。
   结果回报 kp_review，推进「未掌握 → 学习中 → 待巩固 → 已掌握」状态机。 */
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var S = {
    kp: '', info: null, drill: null, idx: 0,
    answers: [], correct: 0, busy: false, started: false, finished: false
  };

  function toast(msg) {
    var t = $('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    setTimeout(function () { t.classList.remove('show'); }, 2200);
  }

  var STATE_ZH = { 'new': '未掌握', learning: '学习中', reviewing: '待巩固', mastered: '已掌握' };

  function norm(s) {
    return String(s || '').toLowerCase().replace(/[.,!?;:"'’]/g, '').replace(/\s+/g, ' ').trim();
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function head() {
    var info = S.info || {};
    $('drName').textContent = info.name || '专项训练';
    $('drRule').textContent = info.rule || '';
    $('drExample').textContent = info.example || '';
    var st = $('drState');
    if (st) {
      var known = !!(info && (info.name || info.state || info.rule));
      var label = STATE_ZH[info.state] || '';
      var parts = [];
      if (label) parts.push(label);
      if (info.streak) parts.push('连续 ' + info.streak + ' 次');
      // 没有状态数据时不显示这颗胶囊，避免只剩一个「—」
      st.textContent = parts.join(' · ');
      st.className = 'dr-state st-' + (info.state || 'new');
      if (!known || !parts.length) st.hidden = true; else st.hidden = false;
    }
  }

  function loading(text) {
    $('drBody').innerHTML = '<p class="dr-note">' + esc(text) + '</p>';
  }

  function itemHtml(it, i) {
    var h = '<div class="dr-item" data-i="' + i + '">';
    h += '<p class="dr-q"><span class="dr-n">' + (i + 1) + '</span>' + esc(it.question_zh || '') + '</p>';
    h += '<p class="dr-prompt">' + esc(it.prompt || '') + '</p>';
    if (it.type === 'choice') {
      h += '<div class="dr-opts">';
      (it.options || []).forEach(function (op, k) {
        h += '<button type="button" class="dr-opt" data-act="pick" data-i="' + i + '" data-k="' + k + '">' + esc(op) + '</button>';
      });
      h += '</div>';
    } else {
      h += '<input class="dr-input" id="drIn' + i + '" type="text" inputmode="latin" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="重写这个句子">';
      h += '<button type="button" class="btn dr-submit" data-act="submit" data-i="' + i + '">提交</button>';
    }
    h += '<div class="dr-fb" id="drFb' + i + '" hidden></div></div>';
    return h;
  }

  function renderDrill() {
    var d = S.drill || {};
    var items = d.items || [];
    if (!items.length) { loading('这个知识点还没有练习，稍后再试。'); return; }
    var h = '';
    if (d.intro_zh) h += '<p class="dr-intro">' + esc(d.intro_zh) + '</p>';
    h += '<div class="dr-progress"><span id="drProg">0 / ' + items.length + '</span><span>专项练习</span></div>';
    items.forEach(function (it, i) { h += itemHtml(it, i); });
    h += '<div class="dr-foot" id="drFoot" hidden></div>';
    $('drBody').innerHTML = h;
    S.idx = 0;
  }

  function updateProg() {
    var p = $('drProg');
    if (p) p.textContent = S.answers.filter(Boolean).length + ' / ' + (S.drill.items || []).length;
  }

  function markItem(i, ok, note) {
    var box = document.querySelector('.dr-item[data-i="' + i + '"]');
    var fb = $('drFb' + i);
    if (box) box.classList.add(ok ? 'ok' : 'bad');
    if (fb) {
      fb.hidden = false;
      fb.innerHTML = '<b>' + (ok ? '对了' : '再看一眼') + '</b> ' + esc(note || '');
    }
    if (box) {
      Array.prototype.forEach.call(box.querySelectorAll('button,input'), function (el) { el.disabled = true; });
    }
  }

  function pick(el) {
    if (S.busy) return;
    var i = Number(el.getAttribute('data-i'));
    var k = Number(el.getAttribute('data-k'));
    var it = (S.drill.items || [])[i];
    if (!it || S.answers[i]) return;
    var ok = k === Number(it.answer_index);
    try { if (window.Sound) window.Sound.answer(ok, 0); } catch (e) { /* 音效失败不影响答题 */ }
    S.answers[i] = true;
    if (ok) S.correct++;
    Array.prototype.forEach.call(document.querySelectorAll('.dr-opt[data-i="' + i + '"]'), function (b) {
      var bk = Number(b.getAttribute('data-k'));
      if (bk === Number(it.answer_index)) b.classList.add('right');
      else if (bk === k) b.classList.add('wrong');
    });
    markItem(i, ok, it.explain_zh || ('正确：' + it.answer_text));
    updateProg();
    maybeFinish();
  }

  function submit(el) {
    if (S.busy) return;
    var i = Number(el.getAttribute('data-i'));
    var it = (S.drill.items || [])[i];
    var input = $('drIn' + i);
    if (!it || !input || S.answers[i]) return;
    if (!input.value.trim()) { toast('先写一个句子'); return; }
    var ok = norm(input.value) === norm(it.answer_text);
    try { if (window.Sound) window.Sound.answer(ok, 0); } catch (e) { /* 音效失败不影响答题 */ }
    S.answers[i] = true;
    if (ok) S.correct++;
    input.classList.add(ok ? 'right' : 'wrong');
    markItem(i, ok, (ok ? '' : '你写的是「' + input.value.trim() + '」。') + (it.explain_zh || '') + ' 参考答案：' + it.answer_text);
    updateProg();
    maybeFinish();
  }

  function maybeFinish() {
    var total = (S.drill.items || []).length;
    if (S.answers.filter(Boolean).length < total || S.finished) return;
    S.finished = true;
    finish(total);
    report().then(function (x) {
      if (x && x.needExpression) {
        var foot = $('drFoot');
        if (foot) foot.innerHTML += exprHtml();
      }
    });
  }

  function finish(total) {
    var foot = $('drFoot');
    if (!foot) return;
    foot.hidden = false;
    foot.innerHTML = '<p class="dr-note">这一轮做对 ' + S.correct + ' / ' + total + '。</p>' +
      '<button type="button" class="btn" data-act="again">再练一遍</button>';
  }

  // 连续答对后，用一句自己的英文证明真的会用（复用写作批改，不额外加模型调用）
  function exprHtml() {
    var hint = S.info.example || '';
    return '<div class="dr-expr" id="drExpr">' +
      '<p class="dr-expr-k">再写一句自己的话，证明你会用「' + esc(S.info.name) + '」</p>' +
      '<p class="dr-expr-t">' + esc(S.info.rule || '') + (hint ? '　例：' + esc(hint) : '') + '</p>' +
      '<textarea id="drExprText" class="dr-area" rows="3" placeholder="用这个知识点写一句英文，尽量用到刚学的结构"></textarea>' +
      '<div class="dr-expr-act">' +
      '<button type="button" class="btn" data-act="exprOk">提交这句话</button>' +
      '<button type="button" class="btn ghost" data-act="exprSkip">先跳过</button>' +
      '</div><div class="dr-expr-fb" id="drExprFb"></div></div>';
  }

  function exprPrompt() {
    var it = S.drill && S.drill.items && S.drill.items[0];
    return 'Write one English sentence using the grammar point "' + (S.info.name || '') +
      '" (' + (S.info.rule || '') + ').' + (it && it.answer_text ? ' Example: ' + it.answer_text : '');
  }

  async function submitExpr() {
    var box = $('drExprText');
    var fb = $('drExprFb');
    var text = box ? String(box.value || '').trim() : '';
    if (text.length < 6) { toast('再写长一点，至少一个完整句子'); return; }
    if (fb) fb.innerHTML = '<p class="dr-note">正在看这句话…</p>';
    var grade = null;
    try {
      var r = await window.AI.invoke('writing', {
        mode: 'grade', grade_mode: 'essay', level: 4, prompt: exprPrompt(), text: text
      }, { requestId: 'kpexpr-' + S.kp + '-' + Date.now().toString(36) });
      grade = r && r.data;
    } catch (e) { grade = null; }
    if (!grade) {
      if (fb) fb.innerHTML = '<p class="dr-note">批改暂时不可用（可能是 Lumi 预算用完了），这句话先不算证据。</p>';
      return;
    }
    var items = (grade.items || []).filter(function (it) {
      return String(text.slice(Number(it.start) || 0, Number(it.end) || 0)) === String(it.original || '');
    });
    var res = null;
    try {
      res = await window.DB.rpc('kp_use', { p_kp: S.kp, p_text: text, p_items: items });
    } catch (e) { res = null; }
    var lines = ['<p class="dr-note">' + esc(grade.overall_zh || '看完了。') + '</p>'];
    if (res && res.ok === false) {
      lines.push('<p class="dr-note warn">这句话没能存下来，稍后再试。</p>');
    } else if (res && res.recorded === false) {
      lines.push('<p class="dr-note warn">' + esc(res.hint || '这句话里没看到这个知识点的用法，再写一句试试。') + '</p>');
    } else if (res && res.duplicate) {
      lines.push('<p class="dr-note warn">这句话之前提交过，不会重复累计证据。</p>');
    } else if (res && res.ok) {
      var zh = res.kind === 'use_ok' ? '用对了，掌握证据 +1。' : '这句话里这个知识点还用得不对，先继续巩固。';
      lines.push('<p class="dr-note ' + (res.kind === 'use_ok' ? 'good' : 'warn') + '">' + zh + '</p>');
      if (res.state) {
        S.info.state = res.state;
        head();
      }
      var next = res.next_check_on ? '（下次检查 ' + res.next_check_on + '）' : '';
      toast('掌握状态：' + (STATE_ZH[res.state] || res.state || '') + next);
    }
    if (items.length) {
      lines.push('<ul class="dr-expr-li">' + items.slice(0, 4).map(function (it) {
        var cls = it.type === 'error' ? 'warn' : '';
        return '<li class="' + cls + '">' + esc(it.original || '') + ' → ' + esc(it.suggestion || '') +
          (it.reason_zh ? '　' + esc(it.reason_zh) : '') + '</li>';
      }).join('') + '</ul>');
    }
    if (fb) fb.innerHTML = lines.join('');
    var box2 = $('drExpr'); if (box2) box2.classList.add('done');
  }

  async function report() {
    var total = (S.drill.items || []).length;
    try {
      var r = await window.DB.rpc('kp_review', { p_kp: S.kp, p_correct: S.correct, p_total: total, p_from: 'drill' });
      // 这次专项同时算一次「复查」：答对按状态推迟、答错立刻退回学习中
      try {
        await window.DB.rpc('kp_checked', { p_kp: S.kp, p_ok: (total > 0 && S.correct / total >= 0.8) });
      } catch (e2) { /* 忽略 */ }
      if (r && r.ok) {
        S.info.state = r.state;
        S.info.streak = r.streak;
        head();
        var next = r.next_check_on ? '（下次检查 ' + r.next_check_on + '）' : '';
        toast('掌握状态：' + (STATE_ZH[r.state] || r.state) + next);
        if (r.need_expression) return { needExpression: true };
      }
    } catch (e) { toast('结果没保存上，稍后再试'); }
  }

  async function load() {
    loading('正在准备这个知识点…');
    try {
      var info = await window.DB.rpc('kp_get', { p_kp: S.kp });
      if (!info || !info.ok) { $('drBody').innerHTML = '<p class="dr-note">找不到这个知识点。</p>'; return; }
      S.info = info;
      head();
    } catch (e) {
      if (!window.__PREVIEW_MOCK) {
        $('drBody').innerHTML = '<p class="dr-note">读取知识点失败，稍后重试。</p>';
        return;
      }
      // 离线体验没有 kp_get，用列表里已有的名字顶上，至少能看到页面结构
      var nm = S.label || (S.names && S.names[S.kp]) || S.kp;
      S.info = S.info || { name: nm, rule: '', example: '', state: '' };
      head();
    }
    // 先生成/取缓存练习
    var got = null;
    try {
      var r = await window.AI.invoke('drill', {
        kp: S.kp, name: S.info.name, rule: S.info.rule, example: S.info.example, level: 4
      }, { requestId: 'drill-' + S.kp + '-' + Math.random().toString(36).slice(2, 8) });
      got = r && r.data;
    } catch (e) {
      got = null;
    }
    if (!got || !(got.items || []).length) {
      $('drBody').innerHTML = window.__PREVIEW_MOCK
        ? '<p class="dr-note">离线体验模式没有练习内容；线上会按这个知识点现场生成 4 道题。</p>'
        : '<p class="dr-note">练习生成失败（可能是 Lumi 预算用完了）。知识点讲解还在，稍后再试一次。</p>';
      return;
    }
    S.drill = got;
    renderDrill();
  }

  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-act]');
    if (!t) return;
    var act = t.getAttribute('data-act');
    if (act === 'pick') pick(t);
    else if (act === 'pickkp') {
      if (!S.busy) {
        var lb = t.querySelector('b');
        choose(t.getAttribute('data-kp'), lb ? lb.textContent : '');
      }
    }
    else if (act === 'submit') submit(t);
    else if (act === 'again') {
      S.answers = []; S.correct = 0; S.finished = false; S.exprDone = false; renderDrill();
    }
    else if (act === 'exprOk') submitExpr();
    else if (act === 'exprSkip') {
      var box = $('drExpr');
      if (box) { box.hidden = true; }
      toast('跳过这次没关系，写作里用对时也会自动记证据');
    }
  });

  // ---------- 知识点挑选 / 空状态 / 来源高亮 ----------

  function unwrapItems(r) {
    var a = r && (r.items ? r : (r.data || null));
    if (a && Array.isArray(a.items)) return a.items;
    return Array.isArray(r) ? r : [];
  }

  function kpCode(it) { return (it && (it.code || it.kp || it.kp_code)) || ''; }

  // 先在「今天到期」里挑，再退到推荐顺序（kp_list 已按到期/学习中/用错次数排好）
  async function candidates() {
    var due = [], all = [], failed = false;
    try {
      due = unwrapItems(await window.DB.rpc('kp_due', { p_limit: 8 }));
    } catch (e) { failed = true; }
    try {
      all = unwrapItems(await window.DB.rpc('kp_list', { p_days: 0 }));
    } catch (e) { failed = true; }
    var seen = {}, listDue = [], listAll = [];
    S.names = S.names || {};
    due.forEach(function (it) {
      var c = kpCode(it);
      if (c && !seen[c]) { seen[c] = 1; listDue.push(it); }
    });
    all.forEach(function (it) {
      var c = kpCode(it);
      if (c && !seen[c]) { seen[c] = 1; listAll.push(it); }
    });
    if (!listDue.length && !listAll.length) {
      // 离线体验/首页推荐兜底：本地种子里每条推荐都带 kp，直接当知识点列表用
      try {
        var seed = JSON.parse(localStorage.getItem('preview.seed.v1') || 'null');
        var plan = (seed && seed.adaptive_plan && seed.adaptive_plan.items) || [];
        plan.forEach(function (it) {
          var c = kpCode(it);
          if (c) listAll.push({ code: c, name: it.title || c, state: '', due: !!it.due });
        });
        listDue = listAll.filter(function (x) { return x.due; });
        if (listAll.length) failed = false;
      } catch (e2) { /* 忽略 */ }
    }
    listDue.concat(listAll).forEach(function (it) {
      var c = kpCode(it);
      if (c && it.name) S.names[c] = it.name;
    });
    return { due: listDue, all: listAll, failed: failed && !listDue.length && !listAll.length };
  }

  function stateZh(st) { return STATE_ZH[st] || '未开始'; }

  function pickerHtml(x) {
    var rows = [];
    var push = function (it, isDue) {
      var c = kpCode(it);
      var cls = 'dr-pick' + (c === S.kp ? ' is-on' : '') + (isDue ? ' is-due' : '');
      rows.push('<button type="button" class="' + cls + '" data-act="pickkp" data-kp="' + esc(c) + '">' +
        '<b>' + esc(it.name || c) + '</b>' +
        '<small>' + esc(stateZh(it.state)) + (isDue ? ' · 已到期' : '') +
        (it.use_bad ? ' · 用错 ' + Number(it.use_bad) + ' 次' : '') + '</small></button>');
    };
    x.due.forEach(function (it) { push(it, true); });
    x.all.forEach(function (it) { push(it, false); });
    if (!rows.length) return '';
    return '<section class="card dr-picker" aria-label="选择知识点">' +
      '<div class="dr-picker-head"><h2>换一个知识点</h2><span>' + rows.length + ' 个可练</span></div>' +
      '<div class="dr-picker-list">' + rows.join('') + '</div></section>';
  }

  function emptyHtml(x) {
    var why = x.failed
      ? '没能读到你的知识点记录：可能是网络不通，或登录已过期。'
      : '现在没有到期要复查的知识点，也没有可以推荐练习的知识点。';
    return '<section class="card dr-empty">' +
      '<h2>暂时没有可练的内容</h2>' +
      '<p class="dr-note">' + esc(why) + '</p>' +
      '<p class="dr-note">知识点会随着你在写作、练习里的表现自动积累；攒够之后这里就会出现专项练习。</p>' +
      '<div class="dr-empty-act">' +
      '<a class="btn" href="today.html">回到今日页</a>' +
      '<a class="btn ghost" href="knowledge.html">看看知识点</a>' +
      '</div></section>';
  }

  function renderExtra(html) {
    var extra = $('drExtra');
    if (!extra) {
      extra = document.createElement('div');
      extra.id = 'drExtra';
      extra.className = 'dr-extra';
      var view = $('view');
      if (view) view.appendChild(extra);
    }
    extra.innerHTML = html || '';
  }

  function setDock(from) {
    var map = { today: 'study', study: 'study', review: 'review', knowledge: 'review', write: 'study', drill: '' };
    var tab = map[String(from || '')] || '';
    Array.prototype.forEach.call(document.querySelectorAll('.v2-dock-btn'), function (a) {
      var on = !!tab && a.getAttribute('data-tab') === tab;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
  }

  function sourceOf() {
    var q = new URLSearchParams(location.search);
    var from = q.get('from');
    if (from) return from;
    try {
      var ref = document.referrer || '';
      var m = ref.match(/\/([a-z0-9-]+)\.html/i);
      if (m) return m[1].toLowerCase();
    } catch (e) { /* 忽略 */ }
    return '';
  }

  function withKp(code) {
    var q = new URLSearchParams(location.search);
    q.set('kp', code);
    return location.pathname + '?' + q.toString();
  }

  async function choose(code, label) {
    S.kp = code;
    S.label = label || code;
    S.info = null; S.drill = null; S.answers = []; S.correct = 0; S.finished = false;
    try { history.replaceState(null, '', withKp(code)); } catch (e) { /* 忽略 */ }
    Array.prototype.forEach.call(document.querySelectorAll('.dr-pick'), function (b) {
      b.classList.toggle('is-on', b.getAttribute('data-kp') === code);
    });
    var name = $('drName'); if (name) name.textContent = '专项训练';
    var rule = $('drRule'); if (rule) rule.textContent = '';
    var ex = $('drExample'); if (ex) ex.textContent = '';
    var st = $('drState'); if (st) st.hidden = true;
    await load();
  }

  async function boot2() {
    setDock(sourceOf());
    var x = await candidates();
    renderExtra(pickerHtml(x));
    var auto = (x.due[0] || x.all[0] || null);
    if (S.kp) { await load(); return; }
    if (!auto) { renderExtra(emptyHtml(x) + pickerHtml(x)); $('drBody').innerHTML = ''; return; }
    await choose(kpCode(auto), auto.name || '');
  }

  (function boot() {
    var q = new URLSearchParams(location.search);
    S.kp = q.get('kp') || '';
    (async function () {
      try {
        if (window.AppAuth && window.AppAuth.requireLogin) await window.AppAuth.requireLogin();
      } catch (e) {}
      await boot2();
    })();
  })();

  // 离开页面前把未完成的进度也算一次尝试（避免用户白练）
  window.addEventListener('pagehide', function () {
    if (S.finished || !S.answers.filter(Boolean).length) return;
    try { report(); } catch (e) {}
  });

  // 全部做完时只回报一次（在 maybeFinish 里已调用 report）
})();