/* Lumi · 浏览器语音能力（TTS 朗读 + ASR 听写）
 * 全部走浏览器内置能力：不调用任何付费接口，不产生费用。
 * 兼容性：speechSynthesis 全平台可用；SpeechRecognition 仅 Chrome/Edge/部分 Safari。
 */
(function () {
  'use strict';

  var CJK_RE = /[\u3400-\u9fff\u3000-\u303f\uff01-\uff60]/;
  var HAS_TTS = typeof window !== 'undefined' && 'speechSynthesis' in window && typeof window.SpeechSynthesisUtterance === 'function';
  var SR = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition || null) : null;

  var P = { active: false, queue: [], i: 0, token: 0, onState: null, retried: false, started: false };

  function voicesNow() {
    try { return window.speechSynthesis.getVoices() || []; } catch (e) { return []; }
  }

  function warm(cb) {
    if (!HAS_TTS) { cb([]); return; }
    var vs = voicesNow();
    if (vs.length) { cb(vs); return; }
    var done = false;
    function fire() {
      if (done) return;
      done = true;
      try { window.speechSynthesis.onvoiceschanged = null; } catch (e) { }
      cb(voicesNow());
    }
    try { window.speechSynthesis.onvoiceschanged = fire; } catch (e) { }
    setTimeout(fire, 1500);
  }

  // 优先本机离线音色（断网也有声），同语言内优先自然度更高的名字
  function pickVoice(vs, wantZh) {
    var local = [], online = [], i, v, lang;
    for (i = 0; i < (vs || []).length; i++) {
      v = vs[i]; lang = String(v.lang || '').toLowerCase();
      if (wantZh ? lang.indexOf('zh') !== 0 : lang.indexOf('en') !== 0) continue;
      if (!wantZh && lang.indexOf('zh') === 0) continue;
      (/online/i.test(String(v.name || '')) || v.localService === false) ? online.push(v) : local.push(v);
    }
    var pool = local.length ? local : online;
    if (!pool.length) return null;
    var pref = wantZh ? ['zh-cn', 'zh-hans', 'zh-tw', 'zh-hk', 'zh'] : ['en-us', 'en-gb', 'en-au', 'en-ca', 'en'];
    for (i = 0; i < pref.length; i++) {
      for (var j = 0; j < pool.length; j++) {
        if (String(pool[j].lang || '').toLowerCase().indexOf(pref[i]) === 0) return pool[j];
      }
    }
    return pool[0] || null;
  }

  // 中英混排：中文用中文音色、英文用英文音色，读起来才不像机器人
  function segments(text) {
    var src = String(text || '').replace(/```[\s\S]*?```/g, ' 代码已略 ').replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim();
    var out = [], cur = '', curZh = null, i, ch, zh;
    for (i = 0; i < src.length; i++) {
      ch = src.charAt(i);
      zh = CJK_RE.test(ch);
      if (curZh === null) { curZh = zh; cur = ch; continue; }
      if (zh === curZh) { cur += ch; continue; }
      if (cur.trim()) out.push({ zh: curZh, text: cur.trim() });
      curZh = zh; cur = ch;
    }
    if (cur.trim()) out.push({ zh: curZh, text: cur.trim() });
    return out;
  }

  function splitSentences(t) {
    var src = String(t || '').replace(/\s+/g, ' ').trim(), out = [], cur = '', i, ch, next;
    for (i = 0; i < src.length; i++) {
      ch = src.charAt(i); cur += ch;
      next = src.charAt(i + 1);
      if ('.!?;'.indexOf(ch) >= 0 && (next === '' || next === ' ')) { if (cur.trim()) out.push(cur.trim()); cur = ''; }
    }
    if (cur.trim()) out.push(cur.trim());
    return out.length ? out : [src];
  }

  function isIOS() {
    var ua = String((navigator && navigator.userAgent) || '');
    if (/iP(hone|ad|od)/.test(ua)) return true;
    return /Macintosh/.test(ua) && typeof document !== 'undefined' && 'ontouchend' in document;
  }

  function buildQueue(text, rate) {
    var segs = segments(text), q = [], vs = voicesNow(), i, s, parts, k;
    for (i = 0; i < segs.length; i++) {
      s = segs[i];
      parts = splitSentences(s.text);
      for (k = 0; k < parts.length; k++) q.push({ zh: s.zh, text: parts[k], rate: rate });
    }
    return q;
  }

  function emit(state, payload) {
    if (typeof P.onState === 'function') { try { P.onState(state, payload); } catch (e) { } }
  }

  function next(token) {
    if (!P.active || token !== P.token) return;
    if (P.i >= P.queue.length) { P.active = false; emit('end'); return; }
    var item = P.queue[P.i++];
    var u = new SpeechSynthesisUtterance(item.text);
    var wantZh = item.zh;
    u.lang = wantZh ? 'zh-CN' : 'en-US';
    if (!isIOS()) {
      var v = pickVoice(voicesNow(), wantZh);
      if (v) { u.voice = v; u.lang = v.lang; }
    }
    u.rate = item.rate || (wantZh ? 0.82 : 0.76);
    u.pitch = 1;
    u.onstart = function () { if (token === P.token) { P.started = true; emit('start', { index: P.i, total: P.queue.length }); } };
    u.onend = function () { next(token); };
    u.onerror = function (ev) {
      if (token !== P.token) return;
      var code = (ev && ev.error) || 'unknown';
      if (code === 'interrupted' || code === 'canceled') return;
      P.active = false;
      emit('error', { code: code });
    };
    try { window.speechSynthesis.speak(u); }
    catch (e) { P.active = false; emit('error', { code: 'speak_failed' }); }
  }

  function speak(text, opts) {
    opts = opts || {};
    if (!HAS_TTS) { emit('error', { code: 'unsupported' }); return false; }
    stop();
    P.token++; P.queue = buildQueue(text, opts.rate); P.i = 0; P.active = true; P.retried = false; P.started = false;
    P.onState = opts.onState || null;
    var ss = window.speechSynthesis;
    try { ss.cancel(); } catch (e) { }
    try { if (ss.paused) ss.resume(); } catch (e) { }
    if (!P.queue.length) { P.active = false; return false; }
    var token = P.token;
    emit('begin', { total: P.queue.length });
    next(token);
    // iOS/Edge 首次偶发静音：1.4 秒还没开始就重排一次（这一次仍在手势解锁后）
    setTimeout(function () {
      if (!P.active || token !== P.token || P.retried) return;
      // 已经出过声就不要重排：重排会把正在读的这句从头再读一遍
      if (P.started) return;
      if (P.i > 1) return;
      P.retried = true;
      try { ss.cancel(); } catch (e) { }
      P.i = 0;
      next(token);
    }, 1400);
    return true;
  }

  // iOS Safari 只在用户手势里首次启动语音合成，之后再调 speak 才有声。
  // 发送消息是手势，这里先播一个静音空串把引擎解锁，等回复生成完再真正朗读。
  function primeSpeech() {
    if (!HAS_TTS) return false;
    try {
      var ss = window.speechSynthesis;
      try { if (ss.paused) ss.resume(); } catch (e) { }
      var u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      u.rate = 2;
      u.pitch = 1;
      u.lang = 'en-US';
      ss.speak(u);
      return true;
    } catch (e) { return false; }
  }

  function stop() {
    P.active = false; P.token++; P.queue = []; P.i = 0;
    try { stopServerAudio(); } catch (e) { }
    try { if (HAS_TTS) window.speechSynthesis.cancel(); } catch (e) { }
  }

  function speaking() { return !!P.active || serverSpeaking(); }

  /* ---------- 语音输入（听写） ---------- */
  /* 首次使用前明确告知：会请求麦克风权限，且识别可能由浏览器厂商的在线服务完成。 */
  var ASR_NOTE_KEY = 'lumi_asr_notice_v1';
  function asrConsent() {
    var ok = false;
    try { if (window.localStorage.getItem(ASR_NOTE_KEY) === '1') return true; } catch (e) { }
    try {
      ok = window.confirm('语音输入说明：\n\n1) 点击后才会请求麦克风权限，只有你说话时才录音。\n2) 语音识别由浏览器提供，录音可能会上传到浏览器厂商的在线识别服务处理。\n3) 随时可以点停止，或直接打字输入。\n\n继续使用语音输入吗？');
    } catch (e) { ok = true; }
    if (ok) { try { window.localStorage.setItem(ASR_NOTE_KEY, '1'); } catch (e) { } }
    return ok;
  }

  function listen(opts) {
    opts = opts || {};
    if (!SR) { if (opts.onError) opts.onError('unsupported'); return null; }
    if (!asrConsent()) { if (opts.onError) opts.onError('cancelled'); return null; }
    var rec;
    try { rec = new SR(); } catch (e) { if (opts.onError) opts.onError('init_failed'); return null; }
    rec.lang = opts.lang || 'en-US';
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    var finalText = '', started = false, ended = false;
    function finish() {
      if (ended) return;
      ended = true;
      if (opts.onEnd) { try { opts.onEnd(finalText); } catch (e) { } }
    }
    rec.onstart = function () { started = true; if (opts.onStart) { try { opts.onStart(); } catch (e) { } } };
    rec.onresult = function (ev) {
      var interim = '', i, res;
      for (i = ev.resultIndex; i < ev.results.length; i++) {
        res = ev.results[i];
        if (res.isFinal) finalText += res[0].transcript; else interim += res[0].transcript;
      }
      if (opts.onPartial) { try { opts.onPartial((finalText + interim).trim()); } catch (e) { } }
    };
    rec.onerror = function (ev) {
      var code = (ev && ev.error) || 'error';
      ended = true;
      if (opts.onError) { try { opts.onError(code); } catch (e) { } }
    };
    rec.onend = function () { finish(); };
    var h = {
      stop: function () { try { rec.stop(); } catch (e) { } },
      abort: function () { try { rec.abort(); } catch (e) { } },
      text: function () { return finalText; }
    };
    try { rec.start(); } catch (e) { if (opts.onError) opts.onError('start_failed'); return null; }
    setTimeout(function () { if (!started && !ended && opts.onError) { try { opts.onError('no_start'); } catch (e) { } } }, 4000);
    return h;
  }


  /* ---------- 服务端语音（付费：走网关鉴权/限流/预算，Key 不进前端） ---------- */
  var HAS_AUDIO = typeof window !== 'undefined' && typeof window.Audio === 'function';
  var BT = String.fromCharCode(96);
  var A = { token: 0, el: null, onState: null, q: [], i: 0, t0: 0, pending: 0, streamOpen: false,
    stats: { asrMs: 0, asrSeconds: 0, asrCost: 0, ttsMs: 0, ttsChunks: 0, ttsCost: 0, lastError: '' } };
  var TTS_CACHE = {}, TTS_ORDER = [], TTS_MAX = 16;
  // 服务端语音灰度：本地缓存已开通状态（进页 0ms 即走云端 Lumi 音色，避免刚进页发消息误掉进本机机械音），后台仍静默校验更新
  var ACCESS_CACHE_KEY = 'lumi_voice_access_v1';
  var ACCESS = (function () {
    var cachedOn = false;
    try {
      var raw = JSON.parse(localStorage.getItem(ACCESS_CACHE_KEY) || 'null');
      if (raw && raw.on === true && (!raw.at || (Date.now() - raw.at) < 7 * 86400 * 1000)) cachedOn = true;
    } catch (e) {}
    return { on: cachedOn, checked: false, p: null };
  })();

  function featOn() {
    try { return !!(window.APP_CONFIG && window.APP_CONFIG.FEATURES && window.APP_CONFIG.FEATURES.VOICE_SERVER === true); } catch (e) { return false; }
  }
  function saveAccessCache(on) {
    try { localStorage.setItem(ACCESS_CACHE_KEY, JSON.stringify({ on: !!on, at: Date.now() })); } catch (e) {}
  }
  function initServerAccess(force) {
    if (!featOn()) { ACCESS.on = false; ACCESS.checked = true; return Promise.resolve(false); }
    if (ACCESS.p && !force) return ACCESS.p;
    ACCESS.p = new Promise(function (resolve) {
      if (!(window.DB && window.DB.rpc)) { ACCESS.checked = true; resolve(ACCESS.on); return; }
      window.DB.rpc('voice_access', {}).then(function (r) {
        var row = Array.isArray(r) ? r[0] : r;
        if (row && typeof row.allowed === 'boolean') {
          ACCESS.on = !!(row.ok === true && row.allowed === true);
          saveAccessCache(ACCESS.on);
        }
        ACCESS.checked = true;
        resolve(ACCESS.on);
      }).catch(function () {
        // 偶发网络抖动不抹掉已缓存的开通态，避免退回本机机械音
        ACCESS.checked = true; resolve(ACCESS.on);
      });
    });
    return ACCESS.p;
  }
  function serverPending() { return A.pending > 0 || !!A.el; }
  function serverTTSReady() { return featOn() && ACCESS.on && HAS_AUDIO && !!(window.DB && window.DB.aiInvoke); }
  function serverASRReady() {
    return featOn() && ACCESS.on && !!(window.DB && window.DB.aiInvoke) &&
      !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) &&
      typeof window.MediaRecorder === 'function';
  }
  function newRid() {
    try { return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'v' + Date.now() + Math.random().toString(16).slice(2); }
    catch (e) { return 'v' + Date.now(); }
  }
  function emitA(state, payload) { if (typeof A.onState === 'function') { try { A.onState(state, payload); } catch (e) { } } }

  // 清掉 Markdown/代码块，只留能读出来的话；按句子切成 <=580 字的小段（网关单次上限 600）
  function chunksForSpeech(text) {
    var FENCE = new RegExp(BT + '{3}[\\s\\S]*?' + BT + '{3}', 'g');
    var SYM = new RegExp('[#*_' + BT + '>|]', 'g');
    var s = String(text || '')
      .replace(FENCE, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(SYM, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!s) return [];
    var out = [], cur = '', parts = splitSentences(s), i, p;
    for (i = 0; i < parts.length; i++) {
      p = parts[i];
      while (p.length > 580) {
        if (cur.trim()) { out.push(cur.trim()); cur = ''; }
        out.push(p.slice(0, 580));
        p = p.slice(580);
      }
      if ((cur + ' ' + p).trim().length > 580) { if (cur.trim()) out.push(cur.trim()); cur = p; }
      else cur = (cur ? cur + ' ' : '') + p;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  function cacheGet(k) { return TTS_CACHE[k] || null; }
  function cachePut(k, url) {
    if (TTS_CACHE[k]) return TTS_CACHE[k];
    TTS_CACHE[k] = url; TTS_ORDER.push(k);
    while (TTS_ORDER.length > TTS_MAX) {
      var old = TTS_ORDER.shift();
      try { URL.revokeObjectURL(TTS_CACHE[old]); } catch (e) { }
      delete TTS_CACHE[old];
    }
    return url;
  }
  function b64ToBlob(b64, mime) {
    var bin = atob(b64), len = bin.length, u8 = new Uint8Array(len);
    for (var i = 0; i < len; i++) u8[i] = bin.charCodeAt(i);
    return new Blob([u8], { type: mime || 'audio/mpeg' });
  }

  function stopServerAudio() {
    A.token++; A.q = []; A.i = 0; A.streamOpen = false;
    if (A.el) {
      try { A.el.onended = null; A.el.onerror = null; A.el.pause(); } catch (e) { }
      try { A.el.removeAttribute('src'); } catch (e) { }
      A.el = null;
    }
  }

  function serverSpeaking() { return !!(A.el && !A.el.paused); }

  // iOS/Safari 只在用户手势里允许 play()。这里维护一个被手势「解锁」过的共用 audio 元素，
  // 后续异步播放（服务端 TTS 分句）都复用它，避免安装版出现「有字幕没声音」。
  var UNLOCK = { el: null };
  var SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=';
  function unlockAudio() {
    if (UNLOCK.el) return UNLOCK.el;
    var el;
    try { el = new Audio(); } catch (e) { return null; }
    el.preload = 'auto';
    try { el.setAttribute('playsinline', ''); } catch (e) {}
    try {
      el.src = SILENT_WAV;
      var pr = el.play();
      if (pr && pr.catch) pr.catch(function () {});
    } catch (e) {}
    UNLOCK.el = el;
    return el;
  }

  // 语速：服务端 TTS 没有 speed 参数，靠播放器倍速放慢（浏览器默认保持音高）。
  // 用户嫌快就调 localStorage.lumi_tts_rate（0.6–1.0）。
  var RATE_MIN = 0.55, RATE_MAX = 1.0;
  function speakRate() {
    var v = NaN;
    try { v = parseFloat(localStorage.getItem('lumi_tts_rate')); } catch (e) {}
    if (!(v > 0)) v = 0.72;
    if (v < RATE_MIN) v = RATE_MIN;
    if (v > RATE_MAX) v = RATE_MAX;
    return v;
  }
  function setPlaybackRate(el) {
    try {
      el.preservesPitch = true;
      el.mozPreservesPitch = true;
      el.webkitPreservesPitch = true;
    } catch (e) {}
    try { el.playbackRate = speakRate(); } catch (e) {}
  }

  function playChunk(url, token) {
    var el = unlockAudio();
    if (!el) return;
    A.el = el;
    setPlaybackRate(el);
    el.preload = 'auto';
    el.onended = function () {
      if (token !== A.token) return;
      A.el = null; A.i++;
      nextChunk(token);
    };
    el.onerror = function () {
      if (token !== A.token) return;
      A.el = null;
      emitA('error', { code: 'audio_error' });
    };
    el.src = url;
    var pr = null;
    try { pr = el.play(); } catch (e) { emitA('error', { code: 'play_failed' }); return; }
    if (pr && pr.catch) {
      pr.catch(function (err) {
        if (token !== A.token) return;
        var blocked = err && err.name === 'NotAllowedError';
        A.el = null;
        if (blocked) {
          // 浏览器/WebView 在非手势回调里会拦自动播放。把这一块挂成「待续播」，
          // 用户下一次点屏幕任意位置就接着播，不用再找按钮。
          armResume(url, token);
          emitA('error', { code: 'blocked' });
          return;
        }
        emitA('error', { code: 'play_failed' });
      });
    }
  }

  // 自动播放被拦：任意一次点击/触摸就恢复播放（只生效一次）
  var PENDING = null;
  function armResume(url, token) {
    PENDING = { url: url, token: token };
    if (armResume.bound) return;
    armResume.bound = true;
    var kick = function () {
      var pend = PENDING;
      PENDING = null;
      if (!pend || pend.token !== A.token) return;
      var el = unlockAudio();
      if (!el) return;
      A.el = el;
      setPlaybackRate(el);
      el.preload = 'auto';
      el.onended = function () {
        if (pend.token !== A.token) return;
        A.el = null; A.i++;
        nextChunk(pend.token);
      };
      el.onerror = function () {
        if (pend.token !== A.token) return;
        A.el = null;
        emitA('error', { code: 'audio_error' });
      };
      el.src = pend.url;
      try {
        var p2 = el.play();
        if (p2 && p2.catch) p2.catch(function () { emitA('error', { code: 'play_failed' }); });
      } catch (e) { emitA('error', { code: 'play_failed' }); return; }
      emitA('start', { index: A.i + 1, total: A.q.length, resumed: true });
    };
    ['pointerdown', 'touchstart', 'keydown'].forEach(function (ev) {
      document.addEventListener(ev, kick, true);
    });
  }

  function nextChunk(token) {
    if (token !== A.token) return;
    if (A.i >= A.q.length) { A.el = null; if (!A.streamOpen) emitA('end'); return; }
    var say = A.q[A.i];
    var hit = cacheGet(say);
    if (hit) { emitA('start', { index: A.i + 1, total: A.q.length }); playChunk(hit, token); return; }
    emitA('loading', { index: A.i + 1, total: A.q.length });
    var wd = setTimeout(function () {
      if (token !== A.token) return;
      A.token++;
      emitA('error', { code: 'timeout' });
    }, 40000);
    A.pending++;
    window.DB.aiInvoke('tts', { text: say, voice: 'loongbella_v3.1', format: 'mp3' }, newRid()).then(function (r) {
      clearTimeout(wd);
      if (token !== A.token) return;
      var body = (r && r.body) || {};
      var d = body.data || {};
      if (r.status !== 200 || body.ok !== true || (!d.audio && !d.audio_url)) {
        emitA('error', { code: body.code || ('tts_' + r.status), message: body.message || '', status: r.status });
        return;
      }
      // 两种情况：gateway 能下载音频就回 base64（可进本机缓存）；从生产区域下不动北京 OSS 时
      // 回有时效的签名 URL，浏览器直接播放。签名 URL 不进缓存（会过期），但同一次朗读内可复用。
      var url;
      try {
        if (d.audio) url = cachePut(say, URL.createObjectURL(b64ToBlob(d.audio, d.mime || 'audio/mpeg')));
        else {
          var u = String(d.audio_url || '');
          if (!/^https?:\/\//i.test(u)) throw new Error('bad_audio_url');
          url = u;
        }
      }
      catch (e) { emitA('error', { code: 'decode_failed' }); return; }
      if (token !== A.token) return;
      if (!A.stats.ttsMs && A.t0) A.stats.ttsMs = Date.now() - A.t0;
      A.stats.ttsChunks++;
      A.stats.ttsCost += Number((body.usage && body.usage.cost_cny) || 0);
      emitA('start', { index: A.i + 1, total: A.q.length });
      playChunk(url, token);
    }).catch(function (e) {
      clearTimeout(wd);
      if (token === A.token) emitA('error', { code: 'network', message: String((e && e.message) || e) });
    }).then(function () {
      clearTimeout(wd);
      A.pending = Math.max(0, A.pending - 1);
    });
  }

  // 服务端朗读：同步返回句柄；状态走 opts.onState('begin'|'loading'|'start'|'end'|'error')
  function serverSpeak(text, opts) {
    opts = opts || {};
    var chunks = chunksForSpeech(text);
    stop();
    stopServerAudio();     // 上一次服务端朗读还在播时先掐掉，避免两路音频叠加成杂音
    A.t0 = Date.now();
    if (!chunks.length) return null;
    var token = ++A.token;
    A.onState = opts.onState || null;
    A.streamOpen = false;
    A.q = chunks; A.i = 0;
    emitA('begin', { total: chunks.length });
    nextChunk(token);
    return { stop: function () { stopServerAudio(); emitA('end'); }, total: chunks.length };
  }

  // 流式按句服务端朗读：边出字边把完整句子送 TTS，首句不用等整段生成完
  function serverStream(opts) {
    opts = opts || {};
    stop();
    stopServerAudio();
    A.t0 = Date.now();
    var token = ++A.token;
    A.onState = opts.onState || null;
    A.q = []; A.i = 0; A.streamOpen = true;
    var begun = false;
    return {
      push: function (text) {
        if (token !== A.token || !A.streamOpen) return 0;
        var chunks = chunksForSpeech(text);
        if (!chunks.length) return 0;
        var wasIdle = (A.i >= A.q.length) && A.pending === 0 && !serverSpeaking();
        for (var k = 0; k < chunks.length; k++) A.q.push(chunks[k]);
        if (!begun) { begun = true; emitA('begin', { total: A.q.length }); }
        if (wasIdle) nextChunk(token);
        return chunks.length;
      },
      finish: function () {
        if (token !== A.token) return;
        A.streamOpen = false;
        if (A.i >= A.q.length && A.pending === 0 && !serverSpeaking()) {
          A.el = null;
          emitA('end');
        }
      },
      stop: function () { stopServerAudio(); emitA('end'); }
    };
  }

  /* ---------- 音频解锁（服务端 TTS 复用同一个 audio 元素与 AudioContext） ---------- */
  function audioCtxSupported() {
    return typeof window !== 'undefined' && !!(window.AudioContext || window.webkitAudioContext);
  }
  var ACTX = null;
  function getAudioCtx() {
    if (!ACTX) {
      var C = window.AudioContext || window.webkitAudioContext;
      ACTX = new C();
    }
    if (ACTX.state === 'suspended') { try { ACTX.resume(); } catch (e) { } }
    return ACTX;
  }
  // iOS/Safari 只有在用户手势里创建的 AudioContext 才能稍后自动播放；
  // 发送、点麦克风、点「听示范」时先解锁并保留同一个 ctx。
  function primeAudio() {
    unlockAudio();
    if (!audioCtxSupported()) return null;
    try {
      var ctx = getAudioCtx();
      if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) { } }
      return ctx;
    } catch (e) { return null; }
  }

  /* ---------- 服务端语音识别：录音（<=15 秒）→ 网关 ASR → 文字 ---------- */
  var ASR_SERVER_KEY = 'lumi_asr_server_v1';
  function serverConsent() {
    var ok = false;
    try { if (window.localStorage.getItem(ASR_SERVER_KEY) === '1') return true; } catch (e) { }
    try {
      ok = window.confirm('语音对话说明：\n\n1) 点麦克风才会开始录音，最多录 15 秒，说完再点一下发送。\n2) 录音会先发到 Lumi Words 的服务器，再交给语音识别服务转成文字；默认不长期保存原始录音。\n3) 每次语音识别与朗读都会产生少量费用（计入你的每月额度）。\n4) 识别结果会先填进输入框再自动发送，你可以先改文字。\n\n继续使用语音对话吗？');
    } catch (e) { ok = true; }
    if (ok) { try { window.localStorage.setItem(ASR_SERVER_KEY, '1'); } catch (e) { } }
    return ok;
  }

  var R = { token: 0, rec: null, stream: null, chunks: [], t0: 0, stopAt: 0, timer: null };

  function pickRecMime() {
    var cands = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
    if (typeof window.MediaRecorder !== 'function' || !window.MediaRecorder.isTypeSupported) return '';
    for (var i = 0; i < cands.length; i++) { try { if (MediaRecorder.isTypeSupported(cands[i])) return cands[i]; } catch (e) { } }
    return '';
  }
  function fmtOfMime(mime) {
    var m = String(mime || '').toLowerCase();
    if (m.indexOf('webm') >= 0) return 'webm';
    if (m.indexOf('mp4') >= 0) return 'm4a';
    if (m.indexOf('ogg') >= 0) return 'ogg';
    if (m.indexOf('mpeg') >= 0) return 'mp3';
    if (m.indexOf('wav') >= 0) return 'wav';
    return 'webm';
  }
  function dropStream(stream) {
    try { (stream || R.stream).getTracks().forEach(function (t) { t.stop(); }); } catch (e) { }
  }
  /* 自动断句（endpointing）：说话后停顿约 1.2 秒自动结束录音，不用手动点停止。
   * 只用 AnalyserNode 判断音量，不上传音频；识别仍然只走一次 ASR。 */
  var VAD = { ctx: null, src: null, an: null, timer: null, spoke: false, voiceMs: 0, lastVoice: 0, started: 0 };
  function vadStop() {
    if (VAD.timer) { clearInterval(VAD.timer); VAD.timer = null; }
    try { if (VAD.src) VAD.src.disconnect(); } catch (e) { }
    try { if (VAD.ctx && VAD.ctx.state !== 'closed') VAD.ctx.close(); } catch (e) { }
    VAD.ctx = null; VAD.src = null; VAD.an = null; VAD.spoke = false; VAD.voiceMs = 0;
  }
  function startVad(stream, token, rec, opts) {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { VAD.ctx = new AC(); } catch (e) { return; }
    try { VAD.ctx.resume(); } catch (e) { }
    try {
      VAD.src = VAD.ctx.createMediaStreamSource(stream);
      VAD.an = VAD.ctx.createAnalyser();
      VAD.an.fftSize = 1024;
      VAD.an.smoothingTimeConstant = 0.5;
      VAD.src.connect(VAD.an);
    } catch (e) { vadStop(); return; }
    var buf = new Float32Array(VAD.an.fftSize);
    VAD.started = Date.now(); VAD.spoke = false; VAD.voiceMs = 0; VAD.lastVoice = 0;
    VAD.timer = setInterval(function () {
      if (!VAD.an) return;
      if (token !== R.token) { vadStop(); return; }
      try { VAD.an.getFloatTimeDomainData(buf); } catch (e) { return; }
      var sum = 0, i;
      for (i = 0; i < buf.length; i++) { sum += buf[i] * buf[i]; }
      var rms = Math.sqrt(sum / buf.length);
      var now = Date.now();
      if (rms > 0.015) {
        VAD.voiceMs += 100;
        VAD.lastVoice = now;
        if (VAD.voiceMs >= 250) VAD.spoke = true;
      }
      if (VAD.spoke && now - VAD.lastVoice >= 1200) {
        vadStop();
        try { if (rec.state !== 'inactive') rec.stop(); } catch (e) { }
        return;
      }
      if (!VAD.spoke && now - VAD.started >= 8000) {
        vadStop();
        token = ++R.token;
        try { rec.onstop = null; if (rec.state !== 'inactive') rec.stop(); } catch (e) { }
        dropStream(); recReset();
        if (opts.onError) opts.onError('no_speech');
      }
    }, 100);
  }
  function recReset() {
    vadStop();
    if (R.timer) { clearTimeout(R.timer); R.timer = null; }
    if (R.wd) { clearTimeout(R.wd); R.wd = null; }
    R.rec = null; R.chunks = []; R.t0 = 0;
  }

  function serverRecord(opts) {
    opts = opts || {};
    if (!serverASRReady()) { if (opts.onError) opts.onError('unsupported'); return null; }
    if (R.rec) return null;
    if (!serverConsent()) { if (opts.onError) opts.onError('cancelled'); return null; }
    var token = ++R.token;
    var maxMs = Math.min(15000, Math.max(3000, opts.maxMs || 15000));
    var handle = {
      stop: function () { if (token !== R.token) return; try { if (R.rec && R.rec.state !== 'inactive') R.rec.stop(); } catch (e) { } },
      abort: function () {
        if (token !== R.token) return;
        token = ++R.token;
        try { if (R.rec && R.rec.state !== 'inactive') { R.rec.onstop = null; R.rec.stop(); } } catch (e) { }
        dropStream(); recReset();
        if (opts.onState) { try { opts.onState('cancelled'); } catch (e) { } }
      },
      active: function () { return !!R.rec; }
    };
    if (opts.onState) { try { opts.onState('opening'); } catch (e) { } }
    navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .then(function (stream) {
        if (token !== R.token) { dropStream(stream); return; }
        R.stream = stream;
        var mime = pickRecMime();
        var rec;
        try { rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
        catch (e) { dropStream(stream); if (opts.onError) opts.onError('recorder_failed'); return; }
        R.rec = rec; R.chunks = []; R.t0 = Date.now();
        rec.ondataavailable = function (ev) { if (ev.data && ev.data.size) R.chunks.push(ev.data); };
        rec.onerror = function () {
          if (token !== R.token) return;
          dropStream(); recReset();
          if (opts.onError) opts.onError('recorder_error');
        };
        rec.onstop = function () {
          if (token !== R.token) { dropStream(); recReset(); return; }
          var ms = Date.now() - R.t0;
          R.stopAt = Date.now();
          var type = rec.mimeType || mime || 'audio/webm';
          var blob = new Blob(R.chunks, { type: type });
          dropStream();
          if (R.timer) { clearTimeout(R.timer); R.timer = null; }
          R.rec = null;
          if (ms < 600 || blob.size < 600) { recReset(); if (opts.onError) opts.onError('too_short'); return; }
          if (opts.onState) { try { opts.onState('recognizing'); } catch (e) { } }
          var fr = new FileReader();
          fr.onerror = function () { recReset(); if (opts.onError) opts.onError('read_failed'); };
          fr.onload = function () {
            var dataUrl = String(fr.result || '');
            var b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
            var fmt = fmtOfMime(type);
            R.wd = setTimeout(function () {
              if (token !== R.token) return;
              token = ++R.token; recReset();
              if (opts.onError) opts.onError('timeout');
            }, 30000);
            window.DB.aiInvoke('asr', { audio: b64, format: fmt, sample_rate: '16000' }, newRid()).then(function (r) {
              if (token !== R.token) return;
              recReset();
              var body = (r && r.body) || {};
              if (r.status === 200 && body.ok === true && body.data) {
                var text = String(body.data.text || '').trim();
                var cost = (body.usage && body.usage.cost_cny) || 0;
                A.stats.asrMs = R.stopAt ? (Date.now() - R.stopAt) : 0;
                A.stats.asrSeconds = body.data.seconds || 0;
                A.stats.asrCost += Number(cost || 0);
                A.stats.asrText = text;
                if (opts.onText) opts.onText(text, { seconds: body.data.seconds || 0, cost_cny: cost });
              } else {
                if (opts.onError) opts.onError(body.code || ('asr_' + r.status), body.message || '', r.status);
              }
            }).catch(function (e) {
              if (token !== R.token) return;
              recReset();
              if (opts.onError) opts.onError('network', String((e && e.message) || e));
            });
          };
          fr.readAsDataURL(blob);
        };
        try { rec.start(200); } catch (e) { dropStream(); recReset(); if (opts.onError) opts.onError('start_failed'); return; }
        if (opts.onState) { try { opts.onState('recording'); } catch (e) { } }
        if (opts.autoStop !== false) startVad(stream, token, rec, opts);
        R.timer = setTimeout(function () { if (token !== R.token) return; try { if (rec.state !== 'inactive') rec.stop(); } catch (e) { } }, maxMs);
      })
      .catch(function (err) {
        if (token !== R.token) return;
        recReset();
        var name = String((err && err.name) || '');
        if (opts.onError) opts.onError(name === 'NotAllowedError' || name === 'SecurityError' ? 'not-allowed' : (name === 'NotFoundError' ? 'no_mic' : 'mic_failed'));
      });
    return handle;
  }

  window.Voice = {
    ttsSupported: HAS_TTS,
    asrSupported: !!SR,
    primeSpeech: primeSpeech,
    speak: speak,
    stop: stop,
    speaking: speaking,
    listen: listen,
    unlockAudio: unlockAudio,
    speakRate: speakRate,
    serverTTSReady: serverTTSReady,
    serverASRReady: serverASRReady,
    initServerAccess: initServerAccess,
    serverAccess: function () { return ACCESS.on; },
    serverAccessChecked: function () { return ACCESS.checked; },
    serverSpeak: serverSpeak,
    serverStream: serverStream,
    serverPending: serverPending,
    primeAudio: primeAudio,
    serverRecord: serverRecord,
    serverSpeaking: serverSpeaking,
    stats: function () { return A.stats; },
    stopServerAudio: stopServerAudio,
    asrConsent: asrConsent,
    voices: voicesNow,
    warm: warm,
    _segments: segments
  };
})();