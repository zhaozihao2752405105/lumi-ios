/* ===== Lumi 液态玻璃交互层（2026-11-30）=====
   1) 指针/手指在玻璃面板上移动时，珠光高光跟随
   2) 按下压缩、松手回弹（取消也能复位）
   3) 进度环从 0 展开到当前数值
   只加行为，不改任何布局尺寸。 */
(function () {
  'use strict';
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');

  var HI = '.v2-hero, .card, .v2-module, .v2-linkrow, .v2-entry-card, .v2-today-line, .v2-dayline, .v2-set-group, .v2-logout-sec';
  var PRESS = '.btn, .v2-module, .v2-linkrow, .v2-entry-card, .v2-dock-btn, .icon-btn, .lc-arrow, .lc-mic, .lf-talk, .lf-say, .v2-seg-btn, .v2-back-float';

  function markHi() {
    var els = document.querySelectorAll(HI);
    for (var i = 0; i < els.length; i++) els[i].setAttribute('data-lg-hi', '');
  }

  function onMove(e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-lg-hi]') : null;
    if (!t) return;
    var r = t.getBoundingClientRect();
    if (!r.width || !r.height) return;
    var x = ((e.clientX - r.left) / r.width) * 100;
    var y = ((e.clientY - r.top) / r.height) * 100;
    t.style.setProperty('--lg-x', x.toFixed(2) + '%');
    t.style.setProperty('--lg-y', y.toFixed(2) + '%');
    t.style.setProperty('--lg-hi', '1');
  }

  function clearHi(e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-lg-hi]') : null;
    if (t) t.style.setProperty('--lg-hi', '0');
  }

  var pressed = null;
  function pressStart(e) {
    var t = e.target && e.target.closest ? e.target.closest(PRESS) : null;
    if (!t || t.disabled || t.getAttribute('aria-disabled') === 'true') return;
    pressed = t;
    t.classList.add('is-press');
  }
  function pressEnd() {
    if (!pressed) return;
    pressed.classList.remove('is-press');
    pressed = null;
  }

  function animateRings() {
    var rings = document.querySelectorAll('.ring[style*="--p"]');
    for (var i = 0; i < rings.length; i++) {
      (function (ring) {
        if (ring.dataset.lgRing) return;
        ring.dataset.lgRing = '1';
        var target = parseFloat((ring.getAttribute('style') || '').replace(/[^0-9.]/g, '')) || 0;
        if (reduce && reduce.matches || !window.requestAnimationFrame) return;
        var span = ring.querySelector('span');
        var start = null, dur = 780;
        function step(ts) {
          if (start === null) start = ts;
          var k = Math.min(1, (ts - start) / dur);
          var eased = 1 - Math.pow(1 - k, 3);
          var v = target * eased;
          ring.style.setProperty('--p', v.toFixed(1));
          if (span && span.textContent !== '—') span.textContent = Math.round(v) + '%';
          if (k < 1) requestAnimationFrame(step);
          else {
            ring.style.setProperty('--p', target);
            if (span && span.textContent !== '—') span.textContent = target + '%';
          }
        }
        ring.style.setProperty('--p', 0);
        requestAnimationFrame(step);
      })(rings[i]);
    }
  }

  var obs;
  function start() {
    markHi();
    document.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerleave', clearHi, true);
    document.addEventListener('pointerdown', pressStart, { passive: true, capture: true });
    ['pointerup', 'pointercancel', 'blur'].forEach(function (ev) {
      window.addEventListener(ev, pressEnd, true);
    });
    animateRings();
    if ('MutationObserver' in window) {
      obs = new MutationObserver(function () {
        markHi();
        animateRings();
      });
      obs.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  window.LumiGlass = { refresh: function () { markHi(); animateRings(); } };
})();