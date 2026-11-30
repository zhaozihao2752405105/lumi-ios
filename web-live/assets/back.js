/* 返回键：除 dock 四个主页面外，所有二级页面左上角都放一个返回按钮。
 * 有同源来路就后退一步（保留滚动位置），没有就回首页/我的，绝不留在一个点了没反应的空锚。 */
(function () {
  var DOCK_PAGES = { today: 1, review: 1, chat: 1, settings: 1 };
  var mode = (document.body && document.body.getAttribute('data-mode')) || '';
  if (DOCK_PAGES[mode]) return;
  var bar = document.querySelector('.v2-topbar');
  if (!bar) return;
  var brand = bar.querySelector('.brand');
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'icon-btn v2-back';
  btn.setAttribute('aria-label', '返回');
  btn.title = '返回';
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';
  btn.addEventListener('click', function () {
    var sameOrigin = false;
    try { sameOrigin = !!(document.referrer && document.referrer.indexOf(location.origin) === 0); } catch (e) {}
    if (sameOrigin || (window.history && history.length > 1)) { history.back(); return; }
    location.href = document.body.getAttribute('data-back') || 'today.html' + (location.search ? '' : '');
  });
  if (brand && brand.parentNode === bar) bar.insertBefore(btn, brand);
  else bar.insertBefore(btn, bar.firstChild);
})();
