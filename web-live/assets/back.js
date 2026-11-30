/* 返回键：dock 四个主页面不用；其余二级页面统一在左上角浮一个圆形返回键（原来那条带 Lumi Words 的顶栏已去掉）。 */
(function () {
  var DOCK_PAGES = { today: 1, review: 1, chat: 1, settings: 1 };
  var mode = (document.body && document.body.getAttribute('data-mode')) || '';
  if (DOCK_PAGES[mode]) return;
  var old = document.querySelector('.v2-topbar .v2-back');
  if (old) old.parentNode.removeChild(old);
  var bar = document.querySelector('.v2-topbar');
  if (bar) bar.setAttribute('aria-hidden', 'true');
  document.body.classList.add('v2-has-back');
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'v2-back-float';
  btn.setAttribute('aria-label', '返回');
  btn.title = '返回';
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';
  btn.addEventListener('click', function () {
    var sameOrigin = false;
    try { sameOrigin = !!(document.referrer && document.referrer.indexOf(location.origin) === 0); } catch (e) {}
    if (sameOrigin || (window.history && history.length > 1)) { history.back(); return; }
    location.href = document.body.getAttribute('data-back') || 'today.html';
  });
  document.body.appendChild(btn);
})();
