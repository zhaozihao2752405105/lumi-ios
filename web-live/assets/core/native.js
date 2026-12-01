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

  // 设置页永远是长页面（语言偏好 + 学习难度 + 目标 + 退出），不能被一屏锁定
  function mustScroll() {
    var mode = document.body.getAttribute('data-mode') || '';
    return mode === 'settings' || mode === 'words' || mode === 'write' || mode === 'stats';
  }
  function measure() {
    // 先临时解锁再量：body 一旦 overflow:hidden，scrollHeight 会被裁到视口高度，
    // 之前就是因此「一旦锁上就永远认为一屏」，我的页被锁死滚不动。
    var hadFit = root.classList.contains('fit-screen');
    var prevOverflow = document.body.style.overflow;
    if (hadFit) root.classList.remove('fit-screen');
    document.body.style.overflow = '';
    var h = Math.max(root.scrollHeight, document.body.scrollHeight);
    // 读一次布局属性强制 reflow，让上面的解锁生效
    void document.body.offsetHeight;
    document.body.style.overflow = prevOverflow;
    if (hadFit) root.classList.add('fit-screen');
    return h;
  }
  function fitsOneScreen() {
    // 容差 8px：安全区/亚像素会多出几像素，容差太小会导致「本该一屏却仍能滑」
    return measure() <= window.innerHeight + 8;
  }
  function apply() {
    try {
      var fit = !mustScroll() && fitsOneScreen();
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

  // 防抖合并：流式输出或批量渲染时，不要每次 DOM 变动都同步强排整页
  var schedTimer = 0;
  function scheduleApply() {
    if (mustScroll() || schedTimer) return;
    schedTimer = setTimeout(function () {
      schedTimer = 0;
      if (window.requestAnimationFrame) requestAnimationFrame(apply);
      else apply();
    }, 180);
  }
  window.addEventListener('load', apply);
  window.addEventListener('resize', scheduleApply);
  window.addEventListener('orientationchange', function () { setTimeout(apply, 120); });
  var mode0 = (document.body && document.body.getAttribute('data-mode')) || '';
  if (window.MutationObserver && document.body && !mustScroll() && mode0 !== 'chat') {
    new MutationObserver(scheduleApply)
      .observe(document.body, { childList: true, subtree: true });
  }
  // 数据是异步渲染的：必滚页不必定时强排；一屏页只补量两次
  if (!mustScroll()) {
    [250, 900].forEach(function (ms) { setTimeout(apply, ms); });
  } else {
    apply();
  }

  window.LumiNativeFit = { apply: apply, fits: fitsOneScreen };
})();