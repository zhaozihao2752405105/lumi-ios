/* ============================================================
 * assets/core/native.js —— 安装版专用微调（网页/PWA 不受影响）
 * 1) 标记 html.native-app，供 CSS 关闭回弹、统一状态栏留白；
 * 2) 内容能放进一屏的页面（首页等）锁成一屏：不上下滑、不回弹；
 *    长页面照常滚动，最后一项仍能滚到悬浮底栏上方。
 * 只读 DOM 尺寸，不改数据、不发请求。
 * ============================================================ */
(function () {
  'use strict';
  var isNative = !!window.LumiNative || /[?&]native=/.test(location.search);
  if (!isNative) return;
  var root = document.documentElement;
  root.classList.add('native-app');

  function fitsOneScreen() {
    // 容差 8px：安全区/亚像素会多出几像素，容差太小会导致「本该一屏却仍能滑」
    return root.scrollHeight <= window.innerHeight + 8;
  }
  function apply() {
    try {
      var fit = fitsOneScreen();
      root.classList.toggle('fit-screen', fit);
      // 一屏时把滚动容器也锁住（部分页面滚动发生在 body 或 .ui-v2 上）
      if (fit) {
        document.body.style.overflow = 'hidden';
        document.body.style.overscrollBehaviorY = 'none';
      } else {
        document.body.style.overflow = '';
        document.body.style.overscrollBehaviorY = '';
      }
    } catch (e) { /* 忽略 */ }
  }

  window.addEventListener('load', apply);
  window.addEventListener('resize', apply);
  window.addEventListener('orientationchange', function () { setTimeout(apply, 120); });
  if (window.MutationObserver && document.body) {
    new MutationObserver(function () { apply(); })
      .observe(document.body, { childList: true, subtree: true });
  }
  // 数据是异步渲染的：几个时间点再量一次
  [200, 600, 1200, 2400].forEach(function (ms) { setTimeout(apply, ms); });

  window.LumiNativeFit = { apply: apply, fits: fitsOneScreen };
})();