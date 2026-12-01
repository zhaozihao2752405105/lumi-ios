/* Lumi 对话页交互层（chat.html）
 *
 * chat.html 的收发与会话仍由 assets/chat.js 负责；这一层只做三件事：
 * 1. 页头 / 偏好胶囊 / 偏好面板
 * 2. 动态形象视图 + 实时语音（LumiVoice 引擎，和 a4 页同一套连接）
 * 3. 气泡头像与即时纠错卡
 */
(function () {
  var PREF_KEY = 'lumi.prefs.v1';
  var prefs = loadPrefs();
  var el = function (id) { return document.getElementById(id); };
  var faceOn = false;
  var callState = 'idle';       // idle | connecting | live
  var polishBusy = false;
  var lastPolishAt = 0;

  function loadPrefs() {
    var d = { lang: 'auto', fix: 'on' };
    try {
      var raw = JSON.parse(localStorage.getItem(PREF_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        if (raw.lang === 'auto' || raw.lang === 'zh' || raw.lang === 'en') d.lang = raw.lang;
        if (raw.fix === 'on' || raw.fix === 'off') d.fix = raw.fix;
      }
    } catch (e) {}
    return d;
  }
  function savePrefs() {
    try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch (e) {}
    paintPrefs();
  }
  function langLabel() {
    return prefs.lang === 'zh' ? '只答中文' : prefs.lang === 'en' ? '只答英文' : '中问中答';
  }
  function paintPrefs() {
    var pl = el('prefLang'), pf = el('prefFix');
    if (pl) {
      var v = el('prefLangVal'); if (v) v.textContent = langLabel();
      pl.classList.toggle('on', prefs.lang === 'auto');
    }
    if (pf) {
      var v2 = el('prefFixVal'); if (v2) v2.textContent = prefs.fix === 'on' ? '开' : '关';
      pf.classList.toggle('on', prefs.fix === 'on');
      pf.classList.toggle('off', prefs.fix !== 'on');
    }
    var segLang = el('segLang');
    if (segLang) {
      Array.prototype.forEach.call(segLang.querySelectorAll('button'), function (b) {
        b.classList.toggle('on', b.getAttribute('data-lang') === prefs.lang);
      });
    }
    var segFix = el('segFix');
    if (segFix) {
      Array.prototype.forEach.call(segFix.querySelectorAll('button'), function (b) {
        b.classList.toggle('on', b.getAttribute('data-fix') === prefs.fix);
      });
    }
  }

  /* ---------- 偏好面板 ---------- */
  function openSheet(focus) {
    var s = el('prefSheet');
    if (!s) return;
    s.classList.remove('hide');
    paintPrefs();
    if (focus === 'lang' && el('rowLang')) el('rowLang').scrollIntoView({ block: 'nearest' });
    if (focus === 'fix' && el('rowFix')) el('rowFix').scrollIntoView({ block: 'nearest' });
  }
  function closeSheet() { var s = el('prefSheet'); if (s) s.classList.add('hide'); }

  function bindPrefs() {
    var pl = el('prefLang'), pf = el('prefFix');
    if (pl) pl.addEventListener('click', function () { openSheet('lang'); });
    if (pf) pf.addEventListener('click', function () { openSheet('fix'); });
    var bp = el('btnPref');
    if (bp) bp.addEventListener('click', function () { openSheet(); });
    var bc = el('btnPrefClose');
    if (bc) bc.addEventListener('click', closeSheet);
    var sheet = el('prefSheet');
    if (sheet) sheet.addEventListener('click', function (ev) { if (ev.target === sheet) closeSheet(); });
    var segLang = el('segLang');
    if (segLang) {
      segLang.addEventListener('click', function (ev) {
        var b = ev.target && ev.target.closest ? ev.target.closest('button[data-lang]') : null;
        if (!b) return;
        prefs.lang = b.getAttribute('data-lang');
        savePrefs();
        toast(prefs.lang === 'auto' ? '回答语言：跟随你的输入' : prefs.lang === 'zh' ? '回答语言：中文' : '回答语言：英文');
      });
    }
    var segFix = el('segFix');
    if (segFix) {
      segFix.addEventListener('click', function (ev) {
        var b = ev.target && ev.target.closest ? ev.target.closest('button[data-fix]') : null;
        if (!b) return;
        prefs.fix = b.getAttribute('data-fix');
        savePrefs();
        toast(prefs.fix === 'on' ? '即时纠错已开' : '即时纠错已关');
      });
    }
    paintPrefs();
    // 免提打断（能力沿用 VoiceLoop，只是从欢迎卡搬进面板）
    var bl = el('btnLooped');
    if (bl && window.VoiceLoop) {
      var paintLoop = function () { bl.textContent = '免提：' + (VoiceLoop.enabled() ? '开' : '关'); };
      paintLoop();
      bl.addEventListener('click', function () {
        var on = !VoiceLoop.enabled();
        VoiceLoop.setEnabled(on);
        paintLoop();
        toast(on ? '免提已开：Lumi 说话时直接开口就能打断' : '免提已关');
      });
    } else if (bl) {
      bl.style.display = 'none';
    }
  }

  function toast(msg) {
    var t = el('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove('show'); }, 2200);
  }

  /* ---------- 动态形象 ---------- */
  /* 旧版形象组件（assets/lumi-avatar/avatar.js）懒加载：和 a4-voice.html 用的是同一套 */
  var avatarLoading = null;
  function ensureAvatarEngine() {
    if (window.LumiAvatar) return Promise.resolve(window.LumiAvatar);
    if (avatarLoading) return avatarLoading;
    var V = (function () {
      // 版本号跟着本文件自己的 ?v= 走，发版时不用再改这里
      var tags = document.querySelectorAll('script[src*="assets/lumi.js"]');
      var src = tags.length ? String(tags[tags.length - 1].src) : '';
      var m = src.match(/[?&]v=([^&]+)/);
      return m ? m[1] : '20261129perf50';
    })();
    function add(src) {
      return new Promise(function (res, rej) {
        var t = document.createElement('script');
        t.src = src; t.async = false;
        t.onload = function () { res(); };
        t.onerror = function () { rej(new Error('script_failed ' + src)); };
        document.head.appendChild(t);
      });
    }
    avatarLoading = add('assets/lumi-avatar/matte.js?v=' + V)
      .then(function () { return add('assets/lumi-avatar/avatar.js?v=' + V); })
      .then(function () { return window.LumiAvatar || null; })
      .catch(function () { return null; });
    return avatarLoading;
  }

  function avatarEvent(msg) {
    try { if (window.LumiAvatar) window.LumiAvatar.event(msg); } catch (e) {}
  }

  function setFace(on) {
    faceOn = !!on;
    document.body.classList.toggle('face-on', faceOn);
    var v = el('faceView');
    if (v) {
      v.classList.toggle('hide', !faceOn);
      v.setAttribute('aria-hidden', faceOn ? 'false' : 'true');
    }
    var b = el('btnFace');
    if (b) {
      b.textContent = faceOn ? '收起形象' : '动态形象';
      b.setAttribute('aria-pressed', faceOn ? 'true' : 'false');
    }
    if (faceOn) {
      // 在点击「动态形象」的同步用户手势内立刻 unlock + arm，点「开始语音」之前就进入待机呼吸动画
      var arm = function () {
        try {
          if (window.LumiAvatar) {
            if (window.LumiAvatar.unlock) window.LumiAvatar.unlock();
            window.LumiAvatar.arm();
          }
        } catch (e) {}
      };
      if (window.LumiAvatar) arm();
      else { try { ensureAvatarEngine().then(arm, function () {}); } catch (e) { arm(); } }
    }
    try { if (window.Voice && Voice.primeAudio) Voice.primeAudio(); } catch (e) {}
    if (faceOn) {
      paintTalk();
      try { if (mirrorRecentRef) mirrorRecentRef(); } catch (e) {}
    }
    scrollBottom();
  }

  function scrollBottom() {
    var body = el('chatBody');
    if (body) body.scrollTop = body.scrollHeight;
    var log = el('lfLog');
    if (log) log.scrollTop = log.scrollHeight;
  }

  /* ---------- 气泡 ---------- */
  function lumiBubble(who, text) {
    var list = el('msgList');
    if (!list || !text) return null;
    var wrap = document.createElement('div');
    wrap.className = 'msg ' + (who === 'me' ? 'me' : 'ai');
    if (who !== 'me') {
      var av = document.createElement('img');
      av.className = 'av';
      av.src = 'assets/lumi-avatar/lumi-face.jpg?v=20261201perf38';
      av.alt = '';
      wrap.appendChild(av);
    }
    var b = document.createElement('div');
    b.className = 'bubble';
    b.textContent = text;
    wrap.appendChild(b);
    list.appendChild(wrap);
    scrollBottom();
    return wrap;
  }

  function ensureAvatar(node) {
    if (!node || node.classList.contains('me')) return;
    if (node.querySelector(':scope > .av')) return;
    var av = document.createElement('img');
    av.className = 'av';
    av.src = 'assets/lumi-avatar/lumi-face.jpg?v=20261201perf38';
    av.alt = '';
    node.insertBefore(av, node.firstChild);
  }

  /* ---------- 实时语音 ---------- */
  function paintTalk() {
    var talk = el('btnTalk'), mic = el('btnVoice'), hint = el('lfHint');
    var label = callState === 'live' ? '结束通话' : callState === 'connecting' ? '连接中…' : '开始语音';
    if (talk) {
      talk.textContent = label;
      talk.dataset.state = callState;
      talk.disabled = callState === 'connecting';
    }
    if (mic) {
      mic.dataset.state = callState;
      var span = mic.querySelector('span');
      if (span) span.textContent = callState === 'live' ? '结束通话' : callState === 'connecting' ? '连接中' : '语音';
    }
    if (hint && callState === 'idle' && !hint.textContent) hint.textContent = '';
  }

  function appendHint(text) {
    var h = el('lfHint');
    if (!h) return;
    h.textContent = (h.textContent ? h.textContent + ' ' : '') + (text || '');
    h.classList.add('err');
  }

  function setHint(text, isErr) {
    var h = el('lfHint');
    if (!h) return;
    h.textContent = text || '';
    h.classList.toggle('err', !!isErr);
  }

  // 内置浏览器（微信/QQ/夸克/UC…）往往直接不给麦克风，先认出来
  function inAppBrowser() {
    var ua = navigator.userAgent || '';
    if (/MicroMessenger|WeChat/i.test(ua)) return '微信';
    if (/\bQQ\/|QQBrowser|MQQBrowser/i.test(ua)) return 'QQ';
    if (/Quark/i.test(ua)) return '夸克';
    if (/UCBrowser|UCWEB/i.test(ua)) return 'UC';
    if (/Weibo/i.test(ua)) return '微博';
    if (/AlipayClient/i.test(ua)) return '支付宝';
    if (/DingTalk/i.test(ua)) return '钉钉';
    if (/aweme|BytedanceWebview|NewsArticle/i.test(ua)) return '抖音/头条';
    if (/baiduboxapp/i.test(ua)) return '百度';
    return '';
  }
  function micErrName(err) {
    var n = String((err && err.name) || '');
    if (n && n !== 'Error') return n;
    return String((err && err.message) || '');
  }
  // 把 getUserMedia 的真实错误翻成能照着做的中文提示（原始 name：message 一并显示）
  function micErrHint(err) {
    var name = micErrName(err);
    var detail = (window.LumiVoice && LumiVoice.micErrText) ? LumiVoice.micErrText(err) : name;
    var tip;
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      tip = '麦克风被拒绝（' + detail + '）。iPhone：设置 → Safari 浏览器 → 麦克风 → 允许；或点地址栏左侧 aA → 网站设置 → 麦克风 允许。安卓 Chrome：点地址栏锁形图标 → 权限 → 麦克风 允许。';
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      tip = '没有检测到麦克风（' + detail + '）。接好耳机麦克风，或在系统设置里确认有可用的麦克风设备。';
    } else if (name === 'NotReadableError' || name === 'TrackStartError') {
      tip = '麦克风被其他应用占用（' + detail + '）。关掉正在录音的应用或另一个语音标签页，再点重试。';
    } else if (name === 'SecurityError') {
      tip = '页面被限制使用麦克风（' + detail + '）。需要用 https 或 localhost 打开页面。';
    } else if (name === 'no_mediadevices') {
      tip = '这个页面拿不到麦克风接口（' + detail + '）。iOS 应用内页面要用 https 才给麦克风。';
    } else if (name === 'no_supabase') {
      tip = '语音后端地址没读到（' + detail + '），刷新页面再试。';
    } else if (name === 'mic_timeout') {
      tip = '没等到麦克风授权（' + detail + '），检查系统权限后再点一次。';
    } else if (name === 'login_required') {
      tip = '登录已过期，重新登录后再试。';
    } else {
      tip = '连接失败：' + (detail || '未知原因') + '，点一下再试。';
    }
    var app = inAppBrowser();
    if (app) tip += '（当前是' + app + '内置浏览器，麦克风常被限制，建议在 Safari 或 Chrome 打开）';
    return tip;
  }
  var dictating = false;
  // getUserMedia 走不通时退到浏览器自带语音识别，结果直接填进输入框
  function dictationFallback() {
    var V = window.Voice;
    var inp = el('inp') || document.getElementById('inp');
    if (!inp) return;
    var app = inAppBrowser();
    if (app) { appendHint('请用 Safari 或 Chrome 打开；也可以直接用键盘打字。'); return; }
    var canAsr = !!V && (typeof V.asrSupported === 'function' ? V.asrSupported() : !!V.asrSupported);
    if (!canAsr || typeof V.listen !== 'function') {
      appendHint('麦克风打不开，浏览器语音识别也不可用；可以点输入框右侧的麦克风键，或用手机键盘上的话筒键输入。');
      return;
    }
    if (dictating) return;
    dictating = true;
    var base = (inp.value || '').trim();
    function reset() { dictating = false; }
    var h = null, said = false;
    try {
      h = V.listen({
        lang: 'en-US',
        onStart: function () { appendHint('实时通话用不了，已改用语音识别：说完会自动填进输入框。'); },
        onPartial: function (t) { inp.value = base ? base + ' ' + t : t; },
        onEnd: function (t) {
          reset();
          if (t) inp.value = base ? base + ' ' + t : t;
          try { inp.focus(); } catch (e) {}
          appendHint('识别结果在输入框里，确认后点发送。');
        },
        onError: function (code) {
          reset();
          var why = code === 'cancelled' ? '语音识别没有获得许可' : ('语音识别也用不了（' + code + '）');
          said = true;
          appendHint(why + '：可以直接打字，或用手机键盘上的话筒键输入。');
        }
      });
    } catch (e) { reset(); appendHint('语音识别启动失败：直接打字，或用手机键盘上的话筒键输入。'); return; }
    if (!h && !said) appendHint('语音识别没能启动：可以直接打字，或用手机键盘上的话筒键输入。');
  }

  function setDraft(text) {
    var d = el('lfDraft');
    if (!d) return;
    d.textContent = text || (callState === 'live' ? '在听你说…' : '点「开始语音」，说完停一下就好。');
    d.classList.toggle('live', !!(text && text.length));
  }

  function logLine(who, text) {
    var log = el('lfLog');
    if (!log) return null;
    var p = document.createElement('p');
    p.className = 'lf-line ' + (who === 'me' ? 'me' : 'lumi');
    var span = document.createElement('span');
    span.className = 'lf-txt';
    span.textContent = text;
    p.appendChild(span);
    if (who !== 'me') {
      // 形象模式里聊天列表是收起的，字幕卡必须自带重听入口，
      // 否则 iOS 拦掉自动播放时用户就没有任何办法让它出声。
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'lf-say';
      b.setAttribute('aria-label', '重听这一句');
      b.textContent = '🔊';
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        replay(text);
      });
      p.appendChild(b);
    }
    log.appendChild(p);
    while (log.children.length > 3) log.removeChild(log.firstChild);
    log.scrollTop = log.scrollHeight;
    return p;
  }

  function replay(text) {
    var V = window.Voice;
    if (!V || !text) return;
    try { if (V.unlockAudio) V.unlockAudio(); } catch (e) {}
    try { if (V.primeAudio) V.primeAudio(); } catch (e) {}
    if (V.stop) { try { V.stop(); } catch (e) {} }
    var h = null;
    try {
      if (V.serverTTSReady && V.serverTTSReady() && V.serverSpeak) h = V.serverSpeak(text, {});
    } catch (e) { h = null; }
    if (!h) setHint('云端语音暂不可用，字幕还在。');
    return h;
  }

  /* ---------- 通话字幕 ----------
   * liveLumi：本轮正在流式填字的 Lumi 气泡；turnLumi：本轮（用户开口之后）Lumi 的气泡，
   * 用户转写比 Lumi 回复晚到时插到它前面，保证「我 → Lumi」的顺序。 */
  var liveLumi = null, turnLumi = null;
  function lumiStream(text) {
    if (!text) return;
    if (liveLumi && liveLumi.parentNode) {
      var b = liveLumi.querySelector('.bubble');
      if (b && b.textContent !== text) b.textContent = text;
      return;
    }
    liveLumi = lumiBubble('lumi', text);
    turnLumi = liveLumi;
  }
  function onCallCaption(who, text) {
    if (who === 'me') {
      var node = lumiBubble('me', text);
      // Lumi 已经先开口了：把我的这句挪到本轮 Lumi 气泡前面
      if (node && turnLumi && turnLumi.parentNode && turnLumi.parentNode === node.parentNode) {
        node.parentNode.insertBefore(node, turnLumi);
      }
      turnLumi = null;
      setDraft('');
      return;
    }
    if (liveLumi && liveLumi.parentNode) {
      var b = liveLumi.querySelector('.bubble');
      if (b) b.textContent = text;
      liveLumi = null;
      scrollBottom();
      return;
    }
    turnLumi = lumiBubble('lumi', text);
    liveLumi = null;
  }

  function onStatus(text, state) {
    if (state === 'listening') { liveLumi = null; turnLumi = null; }
    if (state === 'live') { callState = 'live'; setHint(''); }
    if (state === 'connecting') callState = 'connecting';
    if (state === 'idle') callState = 'idle';
    paintTalk();
    if (text) setDraft(state === 'listening' ? '' : text);
    // 只在 connecting 阶段做一次保活（麦克风授权弹窗后恢复），绝不在 listening/speaking/live 同步回调里调 ensurePlaying() 误杀刚启动的动作切换
    if (state === 'connecting') {
      try { if (window.LumiAvatar && LumiAvatar.ensurePlaying) LumiAvatar.ensurePlaying(); } catch (e) {}
    }
  }

  async function startCall() {
    if (callState !== 'idle') return;
    // 开实时语音前立刻停掉任何残留的文字朗读/本机机械音，避免两路声音撞车
    try { if (window.Voice && Voice.stop) Voice.stop(); } catch (e) {}
    var voiceTurnId = 0;
    if (!window.LumiVoice) { setHint('语音引擎没加载成功，刷新页面再试。', true); return; }
    if (!LumiVoice.supported()) {
      var sp = LumiVoice.support ? LumiVoice.support() : {};
      var miss = [];
      if (!sp.db) miss.push('后端地址（config.SUPABASE_URL）');
      if (!sp.rtc) miss.push('WebRTC');
      if (!sp.md) miss.push('麦克风接口');
      var t0 = '语音通话起不来：缺 ' + (miss.join(' / ') || '未知能力') +
        '（协议 ' + (sp.proto || '?') + ' · 安全上下文 ' + (sp.secure ? '是' : '不是') + '）';
      var app0 = inAppBrowser();
      if (app0) t0 += '。当前是' + app0 + '内置浏览器，请用 Safari 或 Chrome 打开。';
      setHint(t0, true);
      return;
    }
    callState = 'connecting';
    paintTalk();
    setHint('第一次会请求麦克风权限。');
    setDraft('');
    try {
      await LumiVoice.start({
        audioEl: el('remoteAudio'),
        onStatus: onStatus,
        onDraft: function () { /* 展开形象模式下隐藏实时转写字幕，避免字幕滞后于语音 */ },
        onMicReady: function () {
          var kick = function () { try { if (window.LumiAvatar && LumiAvatar.ensurePlaying) LumiAvatar.ensurePlaying(); } catch (e) {} };
          kick(); setTimeout(kick, 250); setTimeout(kick, 700);
        },
        onStream: function (stream) {
          ensureAvatarEngine().then(function () {
            try { if (window.LumiAvatar) { window.LumiAvatar.arm(); window.LumiAvatar.attach(stream); } } catch (e) {}
          });
        },
        onEvent: function (msg) {
          // input_audio_buffer.speech_started 已由 onBargeIn 同步递增 turnId，避免双重调用导致 turnId 错位丢弃 AI 情绪
          if (msg && msg.type === 'input_audio_buffer.speech_started') return;
          avatarEvent(msg);
        },
        // 字幕卡（lfLog）由 watchList 的 MutationObserver 从聊天列表镜像，这里不能再 logLine，否则每句出现两次
        onCaption: onCallCaption,
        onLumiDraft: lumiStream,
        onUserText: function (text) {
          try { if (window.LumiAvatar && LumiAvatar.noteUserText) LumiAvatar.noteUserText(text); } catch (e) {}
        },
        onMood: function (mood, info) {
          try {
            if (window.LumiAvatar && LumiAvatar.triggerMood) {
              var opts = { source: (info && info.source) || 'ai' };
              if (voiceTurnId) opts.turnId = voiceTurnId;
              LumiAvatar.triggerMood(mood, opts);
            }
          } catch (e) {}
        },
        onBargeIn: function () {
          try {
            if (window.LumiAvatar && LumiAvatar.onUserBargeIn) {
              voiceTurnId = LumiAvatar.onUserBargeIn();
            }
          } catch (e) {}
        },
        onNotice: function (m) { setHint(m); },
        onError: function (info) {
          var m = (info && info.message) || '连接出了问题';
          setHint(m, true);
          if (info && (info.code === 'closed' || info.code === 'renew')) {
            callState = 'idle';
            paintTalk();
          }
        }
      });
      if (callState !== 'live') callState = LumiVoice.connected() ? 'live' : 'connecting';
      paintTalk();
    } catch (err) {
      callState = 'idle';
      paintTalk();
      var nm = micErrName(err);
      setHint(micErrHint(err), true);
      setDraft('');
      if (/^(NotAllowedError|PermissionDeniedError|NotFoundError|DevicesNotFoundError|NotReadableError|TrackStartError|SecurityError|no_mediadevices|mic_timeout)$/.test(nm)) {
        dictationFallback();
      }
    }
  }

  async function endCall() {
    try { if (window.LumiVoice) await LumiVoice.stop(); } catch (e) {}
    try { if (window.LumiAvatar) window.LumiAvatar.reset(); } catch (e) {}
    callState = 'idle';
    paintTalk();
    setDraft('');
    setHint('通话已结束，字幕都留在聊天里。');
  }

  function toggleCall() {
    if (callState === 'connecting') return;       // 防重复拨号
    if (callState === 'live') { endCall(); return; }
    startCall();
  }

  function bindVoice() {
    var talk = el('btnTalk'), mic = el('btnVoice');
    // 轻点「Lumi 在说…」那一行就打断（外放时不方便开口打断的兜底）
    var dr = el('lfDraft');
    if (dr) dr.addEventListener('click', function () {
      try { if (window.LumiVoice && LumiVoice.interrupt && LumiVoice.interrupt()) { liveLumi = null; } } catch (e) {}
    });
    // 普通聊天视图：轻点正在说的那条 Lumi 气泡同样打断
    var ml = el('msgList');
    if (ml) ml.addEventListener('click', function (ev) {
      var m = ev.target && ev.target.closest ? ev.target.closest('.msg.ai') : null;
      if (!m || !window.LumiVoice || !LumiVoice.speaking || !LumiVoice.speaking()) return;
      try { if (LumiVoice.interrupt()) liveLumi = null; } catch (e) {}
    });
    if (talk) talk.addEventListener('click', function () {
      try { if (window.Voice && Voice.primeAudio) Voice.primeAudio(); } catch (e) {}
      try { if (window.LumiVoice && LumiVoice.primeRemoteAudio) LumiVoice.primeRemoteAudio(el('remoteAudio')); } catch (e) {}
      try { if (window.LumiAvatar && LumiAvatar.unlock) LumiAvatar.unlock(); } catch (e) {}
      toggleCall();
    });
    if (mic) mic.addEventListener('click', function () {
      try { if (window.Voice && Voice.primeAudio) Voice.primeAudio(); } catch (e) {}
      try { if (window.LumiVoice && LumiVoice.primeRemoteAudio) LumiVoice.primeRemoteAudio(el('remoteAudio')); } catch (e) {}
      try { if (window.LumiAvatar && LumiAvatar.unlock) LumiAvatar.unlock(); } catch (e) {}
      toggleCall();
    });
    // 普通聊天里点「语音」：直接开同一个通话，画面不动
    var app = inAppBrowser();
    if (app) setHint('当前是' + app + '内置浏览器，麦克风常被系统限制；语音请在 Safari 或 Chrome 里打开，打字不受影响。', true);
    paintTalk();
  }

  /* ---------- 即时纠错 ---------- */
  function wrapHtml(text) {
    return String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function diffLine(original, fixed) {
    var a = String(original || '').split(/\s+/).filter(Boolean);
    var b = String(fixed || '').split(/\s+/).filter(Boolean);
    if (!a.length || !b.length) return wrapHtml(fixed);
    var m = a.length, n = b.length;
    var dp = [];
    for (var i = 0; i <= m; i++) { dp[i] = new Array(n + 1).fill(0); }
    for (i = m - 1; i >= 0; i--) {
      for (var j = n - 1; j >= 0; j--) {
        dp[i][j] = a[i].toLowerCase() === b[j].toLowerCase() ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    var out = [], ii = 0, jj = 0;
    while (ii < m && jj < n) {
      if (a[ii].toLowerCase() === b[jj].toLowerCase()) { out.push({ t: b[jj], same: true }); ii++; jj++; }
      else if (dp[ii + 1][jj] >= dp[ii][jj + 1]) { out.push({ t: a[ii], del: true }); ii++; }
      else { out.push({ t: b[jj], add: true }); jj++; }
    }
    while (ii < m) { out.push({ t: a[ii++], del: true }); }
    while (jj < n) { out.push({ t: b[jj++], add: true }); }
    return out.map(function (p) {
      if (p.add) return '<mark>' + wrapHtml(p.t) + '</mark>';
      if (p.del) return '';                        // 删掉的词不显示，避免噪声
      return wrapHtml(p.t);
    }).filter(Boolean).join(' ');
  }

  function renderFix(anchor, data) {
    if (!anchor || !data || !data.fixed) return;
    var card = document.createElement('div');
    card.className = 'fix-card';
    var more = data.more ? '<details><summary>详细解释</summary><div class="fix-more">' + wrapHtml(data.more) + '</div></details>' : '';
    card.innerHTML = '<div class="fix-line"><b>' + diffLine(data.original || '', data.fixed) + '</b></div>' +
      '<div class="fix-why">' + wrapHtml(data.why || '') + '</div>' + more;
    anchor.parentNode.insertBefore(card, anchor.nextSibling);
    scrollBottom();
  }

  function looksEnglish(text) {
    var t = String(text || '');
    if (!/[a-zA-Z]{2,}/.test(t)) return false;
    return (t.match(/[a-zA-Z]{2,}/g) || []).length >= 2;
  }

  async function polish(original, anchor) {
    if (prefs.fix !== 'on' || polishBusy || !looksEnglish(original)) return;
    if (Date.now() - lastPolishAt < 1500) return;
    if (!window.DB || typeof DB.chatStream !== 'function') return;
    polishBusy = true;
    lastPolishAt = Date.now();
    var acc = '';
    var failed = false;
    try {
      var st = DB.chatStream({
        sessionId: '',
        mode: 'tutor',
        messages: [
          { role: 'system', content: '你是英语批改助手。只输出一个 JSON 对象，不要代码块、不要解释：{"fixed":"把这句话改成地道英文","why":"一句中文说明改了什么","more":"可选的更详细中文说明"}。如果原句已经是地道英文，fixed 输出原句并在 why 写「这句已经很地道」。' },
          { role: 'user', content: String(original).slice(0, 400) }
        ],
        ask: 'polish',
        onDelta: function (d) { acc += d || ''; },
        onDone: function (m) { if (m && m.text && !acc) acc = m.text; },
        onError: function () { failed = true; }
      });
      await st.promise;
    } catch (e) {
      polishBusy = false;
      return;
    }
    polishBusy = false;
    if (failed || !acc) return;
    var json = null;
    try {
      var m = /{[\s\S]*}/.exec(acc);
      json = JSON.parse(m ? m[0] : acc);
    } catch (e) { return; }
    if (!json || !json.fixed) return;
    json.original = original;
    renderFix(anchor, json);
  }

  /* ---------- 观察 chat.js 的输出 ---------- */
  var mirrorRecentRef = null;

  function watchList() {
    var list = el('msgList');
    if (!list) return;
    var seen = new WeakSet();
    // 每条消息在字幕卡里对应一行；流式输出时反复更新同一行，不重复追加
    var lineOf = new WeakMap();
    function mirrorOne(n) {
      if (!faceOn || !n || n.nodeType !== 1 || !n.classList.contains('msg')) return;
      var b = n.querySelector('.bubble');
      if (!b || b.classList.contains('typing')) return;
      var t = (b.textContent || '').trim();
      if (!t) return;
      var who = n.classList.contains('me') ? 'me' : 'lumi';
      var p = lineOf.get(n);
      if (p && p.parentNode) {
        var span = p.querySelector('.lf-txt');
        if (span && span.textContent !== t) span.textContent = t;
        return;
      }
      p = logLine(who, t);
      if (p) lineOf.set(n, p);
    }
    function mirrorRecent() {
      if (!faceOn) return;
      var all = list.querySelectorAll('.msg');
      var start = Math.max(0, all.length - 4);
      for (var i = start; i < all.length; i++) mirrorOne(all[i]);
    }
    var obs = new MutationObserver(function (muts) {
      muts.forEach(function (mu) {
        Array.prototype.forEach.call(mu.addedNodes || [], function (n) {
          if (!n || n.nodeType !== 1) return;
          if (n.classList.contains('msg')) {
            if (n.classList.contains('ai')) ensureAvatar(n);
            if (n.classList.contains('me') && !seen.has(n)) {
              seen.add(n);
              var b = n.querySelector('.bubble');
              var text = b ? (b.textContent || '') : '';
              if (text) {
                setTimeout(function () { polish(text, n); }, 900);
              }
            }
          }
          if (n.classList.contains('chat-welcome')) shapeWelcome(n);
        });
      });
      // 回复是「先建空气泡、再逐段填字」，按帧合并同步，避免每来一个字就强制重排 scrollHeight
      if (!obs._raf) {
        obs._raf = requestAnimationFrame(function () {
          obs._raf = 0;
          mirrorRecent();
          scrollBottom();
        });
      }
    });
    obs.observe(list, { childList: true, subtree: true, characterData: true });
    mirrorRecentRef = mirrorRecent;
    Array.prototype.forEach.call(list.querySelectorAll('.msg.ai'), ensureAvatar);
    var w = list.querySelector('.chat-welcome');
    if (w) shapeWelcome(w);
  }

  // 欢迎卡只保留「日常聊天 / 情景口语」两个入口，长说明收起来
  function shapeWelcome(card) {
    if (!card || card.dataset.shaped === '1') return;
    card.dataset.shaped = '1';
    card.innerHTML = '<h3 style="margin:0 0 4px">想聊点什么？</h3>' +
      '<p class="muted small" style="margin:0">中文英文都行，我会跟着你的语言走。</p>' +
      '<div class="chips" id="chips">' +
      '<button class="chip" type="button" data-q="陪我随便聊聊今天发生的事吧。">日常聊天</button>' +
      '<button class="chip" type="button" data-q="我们在咖啡店点单，你演店员，我用英文点。">情景口语</button>' +
      '</div>';
    var inp = el('inp');
    Array.prototype.forEach.call(card.querySelectorAll('.chip'), function (c) {
      c.addEventListener('click', function () {
        if (!inp) return;
        inp.value = c.getAttribute('data-q') || '';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.focus();
      });
    });
  }

  /* ---------- 输入栏 ---------- */
  function bindComposer() {
    var inp = el('inp');
    if (!inp) return;
    var sync = function () {
      document.body.classList.toggle('has-text', !!String(inp.value || '').trim());
    };
    inp.addEventListener('input', sync);
    inp.addEventListener('focus', function () { setTimeout(scrollBottom, 220); });
    sync();
    var vv = window.visualViewport;
    if (vv) {
      var fix = function () {
        var c = el('composer');
        if (!c) return;
        var hidden = Math.max(0, (window.innerHeight - vv.height - vv.offsetTop));
        c.style.bottom = hidden > 40 ? (hidden + 8) + 'px' : '';
        if (hidden > 40) scrollBottom();
      };
      vv.addEventListener('resize', fix);
      vv.addEventListener('scroll', fix);
    }
  }

  function bindFace() {
    var b = el('btnFace');
    if (b) b.addEventListener('click', function () { setFace(!faceOn); });
  }

  // 第一次碰屏幕就把朗读用的音频元素解锁好：之后自动朗读（非手势回调里的 play()）
  // 才不会被浏览器当成「没有用户交互」拦下来。
  function primeOnce() {
    try { if (window.Voice && Voice.primeAudio) Voice.primeAudio(); } catch (e) {}
    document.removeEventListener('pointerdown', primeOnce, true);
    document.removeEventListener('touchstart', primeOnce, true);
    document.removeEventListener('keydown', primeOnce, true);
  }

  function init() {
    bindPrefs();
    bindFace();
    bindVoice();
    bindComposer();
    watchList();
    ['pointerdown', 'touchstart', 'keydown'].forEach(function (ev) {
      document.addEventListener(ev, primeOnce, true);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.LumiChatUI = {
    prefs: function () { return prefs; },
    setFace: setFace,
    callState: function () { return callState; },
    toggleCall: toggleCall,
    replay: replay,
    forceEnd: endCall,
    polish: polish,
    // 测试钩子（真机不受影响）：造气泡、直接摆一个状态截图用
    _bubble: lumiBubble,
    _state: function (s, hint) {
      callState = s || 'idle';
      paintTalk();
      if (hint != null) setHint(hint, false);
    }
  };
})();