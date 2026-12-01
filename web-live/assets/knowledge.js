/* 知识点掌握页：只展示规则数据（状态、用对/用错、下次检查），不调 Lumi */
(function () {
  'use strict';
  var S = { list: [], due: [], filter: 'all', busy: false };

  var STATE = {
    new: { name: '未开始', cls: 'new' },
    learning: { name: '学习中', cls: 'learning' },
    reviewing: { name: '待巩固', cls: 'reviewing' },
    mastered: { name: '已掌握', cls: 'mastered' }
  };

  function $(s, r) { return (r || document).querySelector(s); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function toast(t) {
    var el = document.getElementById('toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; document.body.appendChild(el); }
    el.textContent = t; el.classList.add('on');
    clearTimeout(el._t); el._t = setTimeout(function () { el.classList.remove('on'); }, 2200);
  }

  function stateOf(it) { return (STATE[it.state] || STATE.new); }

  /* ---------- 首屏稳定 ----------
   * 以前：先画「正在读取…」，数据回来后上方再插入「该复查了」整张卡，下面的卡片被推下 300+px（真机反馈「从上往下跳一下」）。
   * 现在：① 有本机缓存就先按缓存画出最终结构，再后台刷新；② 没缓存时内容区先透明，数据到了一次性画完再淡入（最多等 1.5 秒）。 */
  var CACHE_KEY = 'lumi.kp.cache.v1';
  function uid() {
    try {
      if (window.AppAuth && AppAuth.user && AppAuth.user.id) return String(AppAuth.user.id);
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (/^sb-.*-auth-token$/.test(k)) {
          var o = JSON.parse(localStorage.getItem(k) || '{}');
          var u = (o && o.user) || (o && o.currentSession && o.currentSession.user);
          if (u && u.id) return String(u.id);
        }
      }
    } catch (e) { /* 忽略 */ }
    return 'anon';
  }
  function readCache() {
    try {
      var o = JSON.parse(localStorage.getItem(CACHE_KEY + ':' + uid()) || 'null');
      if (o && Array.isArray(o.list) && Date.now() - Number(o.t || 0) < 7 * 86400000) return o.list;
    } catch (e) { /* 忽略 */ }
    return null;
  }
  function writeCache(list) {
    try { localStorage.setItem(CACHE_KEY + ':' + uid(), JSON.stringify({ t: Date.now(), list: list || [] })); } catch (e) { /* 忽略 */ }
  }
  var revealed = false, revealTimer = 0;
  // 用 class + !important：motion.js 的进场动画会改内联 opacity，内联写 0 会被覆盖
  function hideView() {
    var v = document.getElementById('view');
    if (!v || revealed) return;
    if (!document.getElementById('kpWaitCss')) {
      var st = document.createElement('style');
      st.id = 'kpWaitCss';
      st.textContent = '#view.kp-wait{opacity:0 !important;transition:none !important}' +
        '#view.kp-in{animation:kpIn .18s ease-out both}@keyframes kpIn{from{opacity:0}to{opacity:1}}';
      document.head.appendChild(st);
    }
    v.classList.add('kp-wait');
    revealTimer = setTimeout(reveal, 1500);
  }
  function reveal() {
    if (revealed) return;
    revealed = true;
    if (revealTimer) { clearTimeout(revealTimer); revealTimer = 0; }
    var v = document.getElementById('view');
    if (!v || !v.classList.contains('kp-wait')) return;
    v.classList.remove('kp-wait');
    v.classList.add('kp-in');
    setTimeout(function () { v.classList.remove('kp-in'); }, 260);
  }

  function itemHtml(it) {
    var st = stateOf(it);
    var parts = [];
    parts.push('<div class="kp-item" data-kp="' + esc(it.code) + '">');
    parts.push('<div class="kp-top"><b>' + esc(it.name) + '</b><span class="kp-state ' + st.cls + '">' + st.name + '</span></div>');
    if (it.rule) parts.push('<div class="kp-rule">' + esc(it.rule) + '</div>');
    var meta = [];
    if (it.use_ok) meta.push('用对 ' + it.use_ok);
    if (it.use_bad) meta.push('用错 ' + it.use_bad);
    if (it.streak) meta.push('连续 ' + it.streak);
    if (it.last_check_at) meta.push('上次复查 ' + String(it.last_check_at).slice(5, 10));
    if (it.next_check_on) meta.push('下次检查 ' + String(it.next_check_on).slice(0, 10));
    if (it.due) meta.push('已到期');
    if (meta.length) parts.push('<div class="kp-meta">' + meta.join(' · ') + '</div>');
    // 到期项只有一个「做题检验」入口：答对了才算复查通过；想先放着就手动点跳过
    var drillHref = 'drill.html?from=knowledge&kp=' + encodeURIComponent(it.code);
    parts.push('<div class="kp-acts">');
    if (it.due) {
      parts.push('<a class="btn sm" href="' + drillHref + '">做题检验</a>');
      parts.push('<button type="button" class="btn ghost sm" data-act="kpskip" data-kp="' + esc(it.code) + '">这题先跳过</button>');
    } else {
      parts.push('<a class="btn ghost sm" href="' + drillHref + '">专项练习</a>');
    }
    parts.push('</div></div>');
    return parts.join('');
  }

  // 排序：到期 → 学到一半（用错过）→ 待巩固 → 没开始 → 已掌握；同级按用错次数多优先
  var RANK = { learning: 1, reviewing: 2, new: 3, mastered: 4 };
  function sorted(list) {
    return list.slice().sort(function (a, b) {
      if (!!a.due !== !!b.due) return a.due ? -1 : 1;
      var ra = RANK[a.state] || 3, rb = RANK[b.state] || 3;
      if (ra !== rb) return ra - rb;
      var ba = Number(a.use_bad || 0), bb = Number(b.use_bad || 0);
      if (ba !== bb) return bb - ba;
      var da = String(a.next_check_on || '9999'), db = String(b.next_check_on || '9999');
      if (da !== db) return da < db ? -1 : 1;
      return String(a.code) < String(b.code) ? -1 : 1;
    });
  }

  function filtered() {
    if (S.filter === 'all') return S.list;
    if (S.filter === 'due') return S.list.filter(function (x) { return x.due; });
    if (S.filter === 'weak') return S.list.filter(function (x) {
      return x.state === 'learning' || Number(x.use_bad || 0) > 0;
    });
    return S.list.filter(function (x) { return x.module === S.filter; });
  }

  function render() {
    var list = filtered();
    var box = $('#kpList');
    if (!list.length) {
      if (S.err) {
        box.innerHTML = '<p class="muted">没读到知识点状态，点重试或刷新页面。</p><p class="muted" style="font-size:11px">' + esc(S.err) + '</p>' +
          '<p><button type="button" class="btn sm" data-act="kprefresh">重试</button>' +
          ' <a class="btn ghost sm" href="today.html">回今日</a></p>';
      } else {
        box.innerHTML = '<p class="muted">这个分类还没有记录。做几次听写或写作批改，这里就会长出你自己的薄弱点。</p>';
      }
    } else {
      box.innerHTML = sorted(list).map(itemHtml).join('');
    }

    var due = S.list.filter(function (x) { return x.due && !isSkipped(x.code); });
    var sec = $('#kpDue'), lst = $('#kpDueList'), sub = $('#kpDueSub');
    if (!due.length) { sec.hidden = true; if (lst) lst.innerHTML = ''; }
    else {
      sec.hidden = false;
      sub.textContent = due.length + ' 个知识点到了该复查的时间';
      lst.innerHTML = due.map(itemHtml).join('');
    }
    reveal();
  }

  function load() {
    if (S.busy) return Promise.resolve();
    S.busy = true;
    return Promise.all([
      window.DB.rpc('kp_list', { p_days: 0 }).catch(function (e) { S.errMsg = 'kp_list: ' + ((e && e.message) || e); return null; }),
      window.DB.rpc('kp_due', { p_limit: 8 }).catch(function (e) { S.errMsg2 = 'kp_due: ' + ((e && e.message) || e); return null; })
    ]).then(function (res) {
      S.err = res[0] ? '' : [S.errMsg, S.errMsg2].filter(Boolean).join(' / ') || '读取失败（可能是登录过期或网络中断）';
      var a = res[0] && (res[0].items ? res[0] : (res[0].data || null));
      if (a && Array.isArray(a.items)) {
        writeCache(a.items);
        S.list = a.items.filter(function (x) { return !(x && x.due && isSkipped(x.code)); });
      }
      var b = res[1] && (res[1].items ? res[1] : (res[1].data || null));
      S.due = (b && b.items) || [];
      S.busy = false;
      render();
    }).catch(function () {
      S.busy = false;
      $('#kpList').innerHTML = '<p class="muted">暂时读不到记录，稍后再试。</p>';
      reveal();
    });
  }

  /* 手动跳过：只在本机记一笔，跳过 3 天不再出现在「已到期」里；
   * 不改掌握度、不写数据库——想真消掉还是要去 drill 答对。 */
  var SKIP_KEY = 'lumi.kp.skip.v1';
  var SKIP_DAYS = 3;
  function readSkip() { try { return JSON.parse(localStorage.getItem(SKIP_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function writeSkip(o) { try { localStorage.setItem(SKIP_KEY, JSON.stringify(o)); } catch (e) { /* 忽略 */ } }
  function isSkipped(code) {
    var o = readSkip(), t = Number(o[code] || 0);
    if (!t) return false;
    if (Date.now() > t) { delete o[code]; writeSkip(o); return false; }
    return true;
  }
  function skipKp(code) {
    var o = readSkip();
    o[code] = Date.now() + SKIP_DAYS * 86400000;
    writeSkip(o);
    S.list = (S.list || []).filter(function (x) { return !(x && x.code === code); });
    toast('已跳过：' + SKIP_DAYS + ' 天内不再提醒（不影响掌握度）');
    render();
  }

  document.addEventListener('click', function (ev) {
    var t = ev.target.closest('[data-act]');
    if (!t) return;
    var act = t.getAttribute('data-act');
    if (act === 'kpf') {
      S.filter = t.getAttribute('data-f') || 'all';
      Array.prototype.forEach.call(document.querySelectorAll('#kpSeg .kp-btn'), function (b) {
        b.classList.toggle('on', b === t);
      });
      render();
      return;
    }
    if (act === 'kprefresh') {
      S.err = '';
      $('#kpList').innerHTML = '<p class="muted">正在读取…</p>';
      load();
      return;
    }
    if (act === 'kpskip') {
      ev.preventDefault();
      skipKp(t.getAttribute('data-kp'));
    }
  });

  function boot() {
    var cached = readCache();
    if (cached) {
      S.list = cached.filter(function (x) { return !(x && x.due && isSkipped(x.code)); });
      render();
    } else {
      hideView();
    }
  }

  window.addEventListener('DOMContentLoaded', function () {
    boot();
    if (!window.AppAuth || !window.AppAuth.requireLogin) { load(); return; }
    try {
      if (window.AppAuth.requireLogin() === false) {
        $('#kpList').innerHTML = '<p class="muted">请先登录，再查看知识点状态。</p>' +
          '<p><a class="btn sm" href="login.html">去登录</a></p>';
        reveal();
        return;
      }
    } catch (e) { /* 忽略：继续尝试读取 */ }
    load();
  });
})();