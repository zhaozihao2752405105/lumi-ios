/* ============================================================
 * assets/mistake-book.js —— 统一「错题本」入口
 * 对外只留一个入口；默认「全部」同时显示两类记录：
 *   · 词汇：list_word_mistakes（写错/默写错的词）
 *   · 题目：public.mistakes（答错的题）
 * 两类记录本身仍保存在原表、原页面，各自复习进度不受影响。
 * 这里只做汇总与跳转，不复制、不改写数据。
 * ============================================================ */
(function () {
  'use strict';
  var S = { tab: 'all', busy: false, err: null, words: [], quiz: [], wordTotal: 0, quizTotal: 0 };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function body() { return document.getElementById('mbBody'); }

  function rowWord(w) {
    return '<a class="mb-row" href="word-mistakes.html?v=20261130perf12">' +
      '<b>' + esc(w.word || w.headword || '—') + '</b>' +
      '<small>' + esc(w.meaning || w.meaning_zh || '') + '</small>' +
      '<em>写错 ' + esc(w.mistake_count || w.times || 1) + ' 次</em></a>';
  }

  function rowQuiz(m) {
    var q = String(m.question || '').slice(0, 42);
    return '<a class="mb-row" href="mistakes.html?v=20261130perf12">' +
      '<b>' + esc(q || '（题目）') + '</b>' +
      '<small>你的答案：' + esc(m.user_answer || '—') + ' · 正确：' + esc(m.correct_answer || '—') + '</small>' +
      '<em>' + (m.resolved ? '已掌握' : '待复习') + '</em></a>';
  }

  function sectionWords() {
    if (!S.words.length) return '<div class="card"><p class="muted">还没有写错的词。学完一组后写错的词会自动进来。</p></div>';
    var h = '<section class="card mb-sec"><div class="rowline"><h2>词汇</h2><span class="muted small">共 ' + S.wordTotal + ' 个</span></div><div class="mb-list">';
    S.words.slice(0, 8).forEach(function (w) { h += rowWord(w); });
    h += '</div><a class="btn ghost block mt8" href="word-mistakes.html?v=20261130perf12">查看全部词汇错词 ›</a></section>';
    return h;
  }

  function sectionQuiz() {
    if (!S.quiz.length) return '<div class="card"><p class="muted">还没有答错的题。</p></div>';
    var h = '<section class="card mb-sec"><div class="rowline"><h2>题目</h2><span class="muted small">共 ' + S.quizTotal + ' 道</span></div><div class="mb-list">';
    S.quiz.slice(0, 8).forEach(function (m) { h += rowQuiz(m); });
    h += '</div><a class="btn ghost block mt8" href="mistakes.html?v=20261130perf12">去重做题目 ›</a></section>';
    return h;
  }

  function render() {
    var box = body();
    if (!box) return;
    if (S.busy) { box.innerHTML = '<div class="card"><p class="muted">正在读取…</p></div>'; return; }
    if (S.err) {
      box.innerHTML = '<div class="card"><p class="warn-text">读取失败：' + esc(S.err) + '</p>' +
        '<div class="row mt8"><button class="btn ghost block" data-act="reload">重试</button></div></div>';
      return;
    }
    var h = '';
    if (S.tab === 'all' || S.tab === 'word') h += sectionWords();
    if (S.tab === 'all' || S.tab === 'quiz') h += sectionQuiz();
    h += '<p class="muted small mb-foot">词汇错词与题目错题分别记录，复习进度各自独立。</p>';
    box.innerHTML = h;
  }

  async function load() {
    if (S.busy) return;
    S.busy = true; S.err = null; render();
    try {
      var user = await window.DB.auth.getSessionUser();
      if (!user) { location.replace('login.html?next=mistake-book.html'); return; }
      var out = await Promise.all([
        window.DB.rpc('list_word_mistakes', { p_limit: 200, p_include_mastered: true })
          .catch(function () { return { items: [] }; }),
        window.DB.select('mistakes', { user_id: user.id, order: 'created_at.desc', limit: 200 })
          .catch(function () { return []; })
      ]);
      var words = (out[0] && out[0].items) || [];
      var quiz = out[1] || [];
      S.words = words.slice().sort(function (a, b) {
        return (b.mistake_count || b.times || 0) - (a.mistake_count || a.times || 0);
      });
      S.wordTotal = words.filter(function (w) { return !w.mastered; }).length || words.length;
      S.quiz = quiz;
      S.quizTotal = quiz.filter(function (m) { return !m.resolved; }).length || quiz.length;
      S.busy = false; render();
    } catch (e) {
      S.busy = false;
      S.err = (e && e.message) || String(e);
      render();
    }
  }

  function bind() {
    document.addEventListener('click', function (ev) {
      var t = ev.target.closest ? ev.target.closest('[data-act],[data-tab]') : null;
      if (!t) return;
      if (t.dataset.act === 'reload') { load(); return; }
      var tab = t.dataset.tab;
      if (!tab) return;
      S.tab = tab;
      Array.prototype.forEach.call(document.querySelectorAll('.mb-tabs .v2-seg-btn'), function (b) {
        var on = b.dataset.tab === tab;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      render();
    });
    window.addEventListener('online', function () { if (S.err) load(); });
  }

  function boot() {
    bind();
    window.AppAuth.requireLogin().then(load).catch(function () { load(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  window.MistakeBook = { S: S, load: load, render: render };
})();