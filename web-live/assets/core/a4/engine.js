/* Lumi 实时语音引擎（页面无关）
 *
 * 从 a4/voice.js 里把「换 SDP + 事件 + 续租 + 收尾」这段抽出来，
 * 让 Lumi 对话页的动态形象视图和 a4-voice.html 用同一套连接逻辑，
 * 界面只负责画：开始 → 连接中 → 通话中 → 结束。
 *
 * 用法：
 *   await LumiVoice.start({ audioEl, instructions, onStatus, onCaption, onDraft, onError });
 *   LumiVoice.stop();
 *
 * onCaption('me'|'lumi', text) 只在拿到整句时回调；onDraft(text) 给实时草稿。
 */
(function () {
  // 配置在 config.js 里挂成 window.APP_CONFIG（历史代码读的是 window.CONFIG，读不到 → 一直判定为不支持）。
  // 这里改成运行时取，页面先加载引擎、后加载配置也能拿到。
  function cfg() {
    return window.APP_CONFIG || window.CONFIG || {};
  }
  function supabaseUrl() {
    try { return String(window.SUPABASE_URL || cfg().SUPABASE_URL || ''); } catch (e) { return ''; }
  }
  function endpoint() { return supabaseUrl() + '/functions/v1/a4-webrtc'; }

  var MAX_SECONDS = 600;
  var S = {
    pc: null, dc: null, mic: null, remoteStream: null, sender: null, lease: null,
    connected: false, starting: false, sessionReady: false, updateSent: false,
    reconnects: 0, reconnecting: false, closing: false, renewTimer: null, renewFails: 0,
    nudgeTimer: null, connectWatchdog: null, disconnectTimer: null, reconnectTimer: null, speakWatchdog: null,
    audioEl: null, hooks: {}, draft: '', say: [], last: null,
    lumiDraft: '', lastLumiText: '', speaking: false, speakAt: 0, audioStartedAt: 0, audioEndedAt: 0, dropLumi: false, cancelAt: 0, lastSpeechAt: 0, timing: {},
    turnId: 0, responseActive: false, turnToolUsed: false, turnHasAudio: false, turnNeedsReply: false, turnReplyTriggered: false, handledCalls: {}
  };
  var NET = { mode: 'fetch', last: '' };

  function hook(name, a, b) {
    var fn = S.hooks[name];
    if (typeof fn === 'function') { try { fn(a, b); } catch (e) {} }
  }
  function netMode() {
    return (window.LumiNet && typeof window.LumiNet.request === 'function') ? 'bridge' : 'fetch';
  }
  function netLabel() {
    if (netMode() === 'bridge') return '桥' + (window.LumiNet && window.LumiNet.version ? 'v' + window.LumiNet.version : '');
    return '直连';
  }
  function makeRes(status, body, h, viaBridge) {
    var text0 = String(body == null ? '' : body);
    return {
      ok: status >= 200 && status < 300,
      status: status,
      viaBridge: !!viaBridge,
      headers: {
        get: function (k) { var v = (h || {})[String(k || '').toLowerCase()]; return v == null ? null : v; }
      },
      text: function () { return Promise.resolve(text0); },
      json: function () {
        try { return Promise.resolve(JSON.parse(text0 || '{}')); } catch (e) { return Promise.resolve({}); }
      }
    };
  }
  function bridgeFetch(url, o, timeout) {
    return window.LumiNet.request(url, {
      method: o.method || 'GET',
      headers: o.headers || {},
      body: o.body == null ? null : o.body,
      timeout: timeout || 25000
    }).then(function (r) {
      return makeRes(Number((r && r.status) || 0), r && r.body, (r && r.headers) || {}, true);
    });
  }
  // 安装版页面跑在回环地址，Edge Function 的 CORS 只放行线上域名：
  // 有原生桥就走桥（URLSession，不受 CORS 约束），没有才退回 fetch。
  async function netFetch(url, init, silent) {
    var o = init || {};
    NET.mode = netMode();
    if (NET.mode === 'bridge') {
      try {
        return await bridgeFetch(url, o, o.timeout);
      } catch (err) {
        if (!silent) NET.last = '桥请求失败 ' + shortErr(err);
        await new Promise(function (d) { setTimeout(d, 400); });
        try { return await bridgeFetch(url, o, o.timeout); }
        catch (e2) {
          if (!silent) NET.last = '桥请求失败 ' + shortErr(e2);
          throw e2;
        }
      }
    }
    try {
      return await fetch(url, o);
    } catch (err) {
      if (!silent) NET.last = '直连失败 ' + shortErr(err);
      throw err;
    }
  }
  function shortErr(err) {
    if (!err) return '未知错误';
    return ((err.name || 'Error') + ': ' + (err.message || String(err))).slice(0, 160);
  }
  function getGum() {
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      return function (c) { return navigator.mediaDevices.getUserMedia(c); };
    }
    var legacy = navigator.getUserMedia || navigator.webkitGetUserMedia || navigator.mozGetUserMedia;
    if (legacy) {
      return function (c) { return new Promise(function (res, rej) { legacy.call(navigator, c, res, rej); }); };
    }
    return null;
  }
  function support() {
    var db = !!supabaseUrl();
    var rtc = !!window.RTCPeerConnection;
    var gum = getGum();
    return {
      ok: !!(db && rtc && gum),
      db: db, md: !!gum, rtc: rtc,
      secure: !!window.isSecureContext,
      proto: (location.protocol || '').replace(':', '') || '?',
      origin: location.origin
    };
  }
  // getUserMedia 的真实失败原因（err.name / err.message），给界面显示用
  function micErrText(err) {
    if (!err) return '未知错误';
    var name = String(err.name || '');
    var msg = String(err.message || '');
    return name ? (name + (msg ? '：' + msg : '')) : (msg || '未知错误');
  }

  async function token() {
    var t = await window.DB.auth.getAccessToken();
    if (!t) throw new Error('login_required');
    return t;
  }

  // 百炼把 ice-ufrag / fingerprint 放在会话级，WebRTC 只认媒体级：搬进 m= 段。
  function normalizeAnswer(raw) {
    var lines = String(raw || '').replace(/\r?\n/g, '\n').trimEnd().split('\n');
    var idx = -1;
    for (var i = 0; i < lines.length; i++) { if (lines[i].indexOf('m=') === 0) { idx = i; break; } }
    if (idx < 0) return String(raw || '');
    var sess = lines.slice(0, idx), rest = lines.slice(idx);
    var moved = [], media = /^a=(setup|ice-ufrag|ice-pwd|fingerprint|candidate):/;
    sess = sess.filter(function (l) { if (media.test(l)) { moved.push(l); return false; } return true; });
    var has = {};
    rest.forEach(function (l) { var m = media.exec(l); if (m) has[m[1]] = true; });
    var inject = moved.filter(function (l) { return !has[media.exec(l)[1]]; });
    var out = [], pending = false;
    rest.forEach(function (l) {
      if (l.indexOf('m=') === 0) { out.push(l); pending = true; return; }
      if (pending) { inject.forEach(function (x) { out.push(x); }); inject = []; pending = false; }
      out.push(l);
    });
    if (inject.length) out = out.concat(inject);
    return sess.concat(out).join('\r\n') + '\r\n';
  }

  function waitIce(pc) {
    return new Promise(function (resolve) {
      if (pc.iceGatheringState === 'complete') return resolve();
      var done = false;
      var finish = function () { if (!done) { done = true; resolve(); } };
      // 首次冷连给 STUN 最多 1.8s 拿公网候选（避免 800ms 过早发无 srflx SDP 导致 ice=checking 死卡 19s）；
      // 一旦拿到 srflx/relay，250ms 后立刻发出，兼顾首连成功率与秒连速度。
      setTimeout(finish, 1800);
      var publicSeen = 0;
      pc.addEventListener('icegatheringstatechange', function () { if (pc.iceGatheringState === 'complete') finish(); });
      pc.addEventListener('icecandidate', function (e) {
        if (!e.candidate) return finish();
        var c = String(e.candidate.candidate || '');
        if (/ typ (srflx|relay)/.test(c)) {
          publicSeen = publicSeen || Date.now();
          setTimeout(finish, Math.max(0, 250 - (Date.now() - publicSeen)));
        }
      });
    });
  }

  function send(obj) {
    if (!S.dc || S.dc.readyState !== 'open') return false;
    try { S.dc.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  function instructionsText() {
    var follow = true;
    try {
      var p = JSON.parse(localStorage.getItem('lumi.prefs.v1') || '{}');
      follow = p.lang !== 'zh' && p.lang !== 'en' ? true : false;
    } catch (e) {}
    var base = S.hooks.instructions
      ? String(S.hooks.instructions)
      : ('You are Lumi, a warm bilingual conversation partner for a Chinese learner of English. ' +
        'This is a live spoken voice call, so everything you output is read aloud: never use brackets or parentheses, ' +
        'never add written notes, lists or translations, and never say the same thing twice in two languages. ' +
        'Always match the learner\'s language: if the learner speaks Chinese, answer in natural spoken Chinese (1-2 short sentences); ' +
        'when it helps, teach at most one short English expression by saying it once naturally inside the Chinese sentence, ' +
        'for example: 累坏了可以说 I\'m exhausted. ' +
        'If the learner speaks English, answer only in short spoken English (1-2 sentences); ' +
        'switch to one short Chinese sentence only when the learner is clearly stuck. ' +
        'Never insist on English-only, never say you cannot speak Chinese, and never answer a Chinese question in English only. ' +
        'Keep the conversation going with one simple question.');
    if (!follow) {
      base = base.replace('Always match the learner\'s language',
        'Always answer in ' + (prefLang() === 'zh' ? 'natural spoken Chinese' : 'short spoken English') + ' regardless of the learner\'s language');
    }
    return base;
  }
  function prefLang() {
    try {
      var p = JSON.parse(localStorage.getItem('lumi.prefs.v1') || '{}');
      return p.lang === 'zh' || p.lang === 'en' ? p.lang : 'auto';
    } catch (e) { return 'auto'; }
  }

  function sendUpdate() {
    if (S.updateSent || !S.sessionReady) return;
    S.updateSent = true;
    // 阿里百炼 Qwen-Omni-Realtime 不兼容 OpenAI function_call_output 与 whisper-1 字段，
    // 严禁下发 tools/tool_choice/input_audio_transcription，避免触发 rejected function_call_output 炸毁整轮对话。
    send({
      type: 'session.update',
      session: {
        modalities: ['text', 'audio'],
        voice: 'Tina',
        turn_detection: { type: 'server_vad', threshold: 0.58, silence_duration_ms: 550, prefix_padding_ms: 300 },
        instructions: instructionsText() +
          ' If the learner asks you to make or show an expression (angry, shy, wink, pout, surprised, tsundere, playful, happy), play along naturally in character with clear expressive words for that mood (for example for angry say 哼，我真的生气啦 or I am so angry right now).'
      }
    });
  }

  function markLive() {
    if (S.closing || !S.pc) return;
    if (S.connectWatchdog) { clearTimeout(S.connectWatchdog); S.connectWatchdog = null; }
    if (!S.connected) {
      S.connected = true; S.starting = false; S.reconnects = 0;
      if (S.timing && S.timing.t0 && !S.timing.totalMs) {
        S.timing.totalMs = Date.now() - S.timing.t0;
        try {
          if (window.console && console.info) {
            console.info('[LumiVoice.timing]', JSON.stringify({
              tokenMs: S.timing.tokenMs, micMs: S.timing.micMs,
              iceGatherMs: S.timing.iceGatherMs, sdpMs: S.timing.sdpMs,
              dcOpenMs: S.timing.dcOpenMs, totalMs: S.timing.totalMs
            }));
          }
        } catch (eL) {}
      }
      startRenew();
    }
    hook('onStatus', '可以开始说了。', 'live');
  }
  function bindChannel(ch) {
    ch.onopen = function () {
      if (ch.label !== 'oai-events') return;
      S.dc = ch;
      if (S.timing && S.timing.tRemote && S.timing.dcOpenMs == null) {
        S.timing.dcOpenMs = Date.now() - S.timing.tRemote;
      }
      sendUpdate();
      // 若服务端延迟未发 session.created，1s 后主动下发 session.update；再 1.5s 兜底切 live，绝不卡死在「正在准备」
      setTimeout(function () {
        if (S.closing || !S.dc || S.dc.readyState !== 'open') return;
        if (!S.updateSent) { S.sessionReady = true; sendUpdate(); }
      }, 1000);
      setTimeout(function () {
        if (S.closing || !S.dc || S.dc.readyState !== 'open') return;
        if (!S.connected) markLive();
      }, 2200);
    };
    ch.onmessage = function (ev) {
      var raw = ev && ev.data;
      var parse = function (text) {
        var data = null;
        try { data = JSON.parse(text); } catch (e) { return; }
        if (data) onEvent(data);
      };
      if (raw && typeof raw.text === 'function') { raw.text().then(parse).catch(function () {}); return; }
      if (typeof raw === 'string') parse(raw);
    };
  }

  // 全局复用同一个已手势解锁的远端 <audio> 元素，避免异步重连后失去 iOS 自动播放权限导致静音
  var GLOBAL_AUDIO = null;
  var SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
  function ensureAudioEl(preferred) {
    if (preferred && preferred.nodeName === 'AUDIO') GLOBAL_AUDIO = preferred;
    if (!GLOBAL_AUDIO) {
      GLOBAL_AUDIO = document.getElementById('remoteAudio') || document.createElement('audio');
      if (!GLOBAL_AUDIO.parentNode) {
        GLOBAL_AUDIO.id = 'lumiRemoteAudio';
        GLOBAL_AUDIO.style.display = 'none';
        document.body.appendChild(GLOBAL_AUDIO);
      }
    }
    GLOBAL_AUDIO.autoplay = true;
    GLOBAL_AUDIO.playsInline = true;
    GLOBAL_AUDIO.setAttribute('autoplay', '');
    GLOBAL_AUDIO.setAttribute('playsinline', '');
    GLOBAL_AUDIO.setAttribute('webkit-playsinline', '');
    S.audioEl = GLOBAL_AUDIO;
    return GLOBAL_AUDIO;
  }
  function primeRemoteAudio(preferred) {
    var a = ensureAudioEl(preferred);
    if (!a || a._lumiUnlocked) return a;
    try {
      if (!a.srcObject) {
        a.muted = true;
        a.src = SILENT_WAV;
        var p = a.play();
        if (p && p.then) {
          p.then(function () {
            a._lumiUnlocked = true;
            if (!a.srcObject) {
              try { a.pause(); a.removeAttribute('src'); } catch (e0) {}
            }
            a.muted = false;
          }).catch(function () { a.muted = false; });
        } else {
          a._lumiUnlocked = true;
          a.muted = false;
        }
      } else {
        a._lumiUnlocked = true;
        a.muted = false;
      }
    } catch (e) {}
    return a;
  }

  function clearSpeakWatchdog() {
    if (S.speakWatchdog) { clearTimeout(S.speakWatchdog); S.speakWatchdog = null; }
  }
  function finishSpeakingTurn() {
    clearSpeakWatchdog();
    var wasSpeaking = S.speaking;
    S.speaking = false;
    S.responseActive = false;
    S.audioStartedAt = 0;
    S.audioEndedAt = Date.now();
    S.turnNeedsReply = false;
    setTimeout(function () { if (!S.speaking) micGate(false); }, 250);
    if (wasSpeaking) rawEvent({ type: 'lumi.turn_end' });
    if (wasSpeaking || S.connected) hook('onStatus', '可以开始说了。', 'live');
  }
  function armSpeakWatchdog(ms) {
    clearSpeakWatchdog();
    S.speakWatchdog = setTimeout(function () {
      S.speakWatchdog = null;
      if (S.closing || !S.connected) return;
      if (S.speaking || S.responseActive) finishSpeakingTurn();
    }, ms);
  }

  // 半双工防回声：Lumi 出声时先把自己的上行麦克风闭掉，说完再开
  // （外放时麦克风会把 Lumi 的声音再收进去，混音后就是「杂音/回音」，还会让它自问自答）
  var MUTED = false;
  function micGate(off) {
    if (!S.mic) return;
    if (off && window.VoiceLoop && window.VoiceLoop.enabled && window.VoiceLoop.enabled()) return; // 开了免提打断就不闭麦
    if (MUTED === !!off) return;
    MUTED = !!off;
    try { S.mic.getAudioTracks().forEach(function (t) { t.enabled = !off; }); } catch (e) {}
  }

  /* ---------- 开口打断 ----------
   * 上行麦克风在 Lumi 出声时仍然闭着（防外放回声），这里克隆一路麦克风轨只在本机量音量：
   * 克隆轨与原轨同源，iOS 上同样经过系统回声消除，Lumi 自己的声音大部分会被消掉。
   * 判据：Lumi 开口 0.5 秒后，音量持续超过 max(0.045, 环境底噪×4, 回声基线×2.5) 约 0.3 秒。 */
  var BARGE = { ctx: null, src: null, an: null, clone: null, timer: 0, buf: null,
    floor: 0.01, echo: 0, hot: 0, auto: true, falseHits: 0, checkTimer: 0, last: null };
  function bargeAllowed() {
    try { return localStorage.getItem('lumi.barge') !== '0'; } catch (e) { return true; }
  }
  // 必须在用户手势的同步阶段调用，否则 iOS 上 AudioContext 起不来
  function bargePrime() {
    try {
      if (!BARGE.ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (AC) BARGE.ctx = new AC();
      }
      if (BARGE.ctx && BARGE.ctx.state === 'suspended') BARGE.ctx.resume().catch(function () {});
    } catch (e) {}
  }
  function bargeDetach() {
    if (BARGE.timer) { clearInterval(BARGE.timer); BARGE.timer = 0; }
    if (BARGE.checkTimer) { clearTimeout(BARGE.checkTimer); BARGE.checkTimer = 0; }
    try { if (BARGE.src) BARGE.src.disconnect(); } catch (e) {}
    try { if (BARGE.clone) BARGE.clone.stop(); } catch (e) {}
    BARGE.src = null; BARGE.an = null; BARGE.clone = null; BARGE.hot = 0;
  }
  function bargeAttach(mic) {
    bargeDetach();
    BARGE.auto = bargeAllowed(); BARGE.falseHits = 0;
    if (!BARGE.ctx || !BARGE.auto) return;
    try {
      var tr = mic.getAudioTracks()[0];
      if (!tr) return;
      BARGE.clone = tr.clone();
      BARGE.clone.enabled = true;
      BARGE.src = BARGE.ctx.createMediaStreamSource(new MediaStream([BARGE.clone]));
      BARGE.an = BARGE.ctx.createAnalyser();
      BARGE.an.fftSize = 1024;
      BARGE.src.connect(BARGE.an);
      BARGE.buf = new Float32Array(BARGE.an.fftSize);
      if (BARGE.ctx.state === 'suspended') BARGE.ctx.resume().catch(function () {});
      BARGE.timer = setInterval(bargeTick, 50);
    } catch (e) { bargeDetach(); }
  }
  function rms() {
    var a = BARGE.an, b = BARGE.buf;
    if (!a || !b) return 0;
    if (a.getFloatTimeDomainData) a.getFloatTimeDomainData(b);
    else {
      var u = new Uint8Array(b.length); a.getByteTimeDomainData(u);
      for (var j = 0; j < u.length; j++) b[j] = (u[j] - 128) / 128;
    }
    var s = 0;
    for (var i = 0; i < b.length; i++) s += b[i] * b[i];
    return Math.sqrt(s / b.length);
  }
  function bargeTick() {
    if (!BARGE.an || !BARGE.auto) return;
    var v = rms();
    // 只有 Lumi 真正开始出声后才启动本地音量打断，绝不在「Lumi 在想…」或调 tool 阶段误发 response.cancel 吞回复
    if (!S.speaking || !S.turnHasAudio || !S.audioStartedAt) {
      // 没在说话时学习环境底噪（上限 0.05，避免用户自己说话把底噪抬高）
      BARGE.floor = Math.min(0.05, Math.max(0.002, BARGE.floor * 0.95 + v * 0.05));
      BARGE.hot = 0; BARGE.echo = 0;
      return;
    }
    var since = Date.now() - S.audioStartedAt;
    if (since < 700) { BARGE.echo = Math.max(BARGE.echo, v); return; }   // 开口前 0.7 秒记回声基线，避免外放首字误打断
    var thr = Math.max(0.08, BARGE.floor * 5, BARGE.echo * 3.0);
    BARGE.hot = v > thr ? BARGE.hot + 50 : Math.max(0, BARGE.hot - 25);
    BARGE.last = { v: Math.round(v * 1000) / 1000, thr: Math.round(thr * 1000) / 1000, hot: BARGE.hot };
    if (BARGE.hot >= 350) interrupt('voice');
  }
  // 打断 Lumi：停掉这一轮回复、静音残余音频、开麦让服务端听用户说
  function interrupt(reason) {
    if (!S.speaking) return false;
    clearSpeakWatchdog();
    S.speaking = false;
    S.responseActive = false;
    S.audioStartedAt = 0;
    S.audioEndedAt = Date.now();
    S.dropLumi = true;
    S.cancelAt = Date.now();
    S.turnId += 1;
    S.turnToolUsed = false;
    S.turnHasAudio = false;
    S.turnNeedsReply = false;
    S.turnReplyTriggered = false;
    BARGE.hot = 0;
    hook('onBargeIn', S.turnId);
    send({ type: 'response.cancel' });
    try { if (S.audioEl) S.audioEl.muted = true; } catch (e) {}
    micGate(false);
    var partial = String(S.lumiDraft || '').trim();
    S.lumiDraft = '';
    if (partial) hook('onCaption', 'lumi', partial + ' …');
    hook('onStatus', '在听你说…', 'listening');
    if (reason === 'voice') {
      // 打断后 1.8 秒内服务端没听到人声 → 多半是外放回声误触发；连续 2 次就关掉开口打断
      var mark = S.cancelAt;
      if (BARGE.checkTimer) clearTimeout(BARGE.checkTimer);
      BARGE.checkTimer = setTimeout(function () {
        BARGE.checkTimer = 0;
        if (S.lastSpeechAt >= mark) { BARGE.falseHits = 0; return; }
        BARGE.falseHits += 1;
        if (BARGE.falseHits >= 2) {
          BARGE.auto = false;
          hook('onNotice', '外放回声较大，已改为轻点「Lumi 在说…」那一行来打断（戴耳机可以直接开口打断）。');
        }
      }, 1800);
    }
    return true;
  }

  // 防外放回声串麦：仅在 Lumi 正在真实出声或刚停声 600ms 内过滤与当前播报高度重合的短串麦，非 speaking 期间绝不误吞用户正常说话
  function normEcho(s) {
    return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  }
  function isLikelyEcho(userText) {
    var u = normEcho(userText);
    if (!u) return true;
    var activelySpeaking = !!(S.speaking && S.turnHasAudio && S.audioStartedAt > 0);
    var sinceAudioEnd = S.audioEndedAt ? (Date.now() - S.audioEndedAt) : 99999;
    if (!activelySpeaking && sinceAudioEnd > 600) return false;
    var lumiNow = normEcho(activelySpeaking ? (S.lumiDraft || '') : ((S.lumiDraft || '') + ' ' + (S.lastLumiText || '')));
    if (!lumiNow) return false;
    var lumiHead = lumiNow.slice(0, 28);
    if (u.length <= 14) {
      if (lumiNow.indexOf(u) >= 0) return true;
      var hit = 0;
      for (var i = 0; i < u.length; i++) { if (lumiHead.indexOf(u.charAt(i)) >= 0) hit++; }
      if (hit / u.length >= 0.78) return true;
    }
    var sinceStart = S.audioStartedAt ? (Date.now() - S.audioStartedAt) : 99999;
    if (activelySpeaking && sinceStart >= 0 && sinceStart <= 600 && u.length <= 5) return true;
    return false;
  }
  // 激活 iOS 原生 AVAudioSession(.playAndRecord, .voiceChat) 芯片级硬件回声消除
  function nativeAudio(cmd) {
    try {
      var mb = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.lumiAudio;
      if (mb && typeof mb.postMessage === 'function') mb.postMessage({ cmd: cmd });
    } catch (e) {}
  }

  function rawEvent(e) {
    try { if (typeof S.hooks.onEvent === 'function') S.hooks.onEvent(e); } catch (err) {}
  }

  // 轻量用户字幕补全（百炼 Qwen-Omni-Realtime 通常不回 input_audio_transcription）：
  // 仅在 speech_started ~ speech_stopped 之间录制用户短句，若 450ms 内服务端未回转写，则走网关 ASR 补齐字幕并触发用户点名表情。
  var CAP = { rec: null, chunks: [], seq: 0, serverSaid: {}, timer: 0 };
  function capMime() {
    try {
      if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
      var list = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
      for (var i = 0; i < list.length; i++) if (MediaRecorder.isTypeSupported(list[i])) return list[i];
    } catch (e) {}
    return '';
  }
  function capStart(turnId) {
    if (!S.mic || !window.MediaRecorder || CAP.rec) return;
    if (!(window.DB && typeof window.DB.aiInvoke === 'function')) return;
    try {
      var m = capMime();
      CAP.rec = m ? new MediaRecorder(S.mic, { mimeType: m }) : new MediaRecorder(S.mic);
      CAP.chunks = [];
      var seq = ++CAP.seq;
      var capTurn = turnId;
      CAP.rec.ondataavailable = function (ev) { if (ev.data && ev.data.size) CAP.chunks.push(ev.data); };
      CAP.rec.onstop = function () { capFinish(seq, capTurn); };
      CAP.rec.start();
    } catch (e) { CAP.rec = null; }
  }
  function capStop() {
    try { if (CAP.rec && CAP.rec.state !== 'inactive') CAP.rec.stop(); } catch (e) { CAP.rec = null; }
  }
  function capReset() {
    if (CAP.timer) { clearTimeout(CAP.timer); CAP.timer = 0; }
    try { if (CAP.rec) { CAP.rec.onstop = null; if (CAP.rec.state !== 'inactive') CAP.rec.stop(); } } catch (e) {}
    CAP.rec = null; CAP.chunks = [];
  }
  function capFinish(seq, capTurn) {
    var rec = CAP.rec;
    CAP.rec = null;
    var chunks = CAP.chunks;
    CAP.chunks = [];
    if (!chunks.length) return;
    var mime = (rec && rec.mimeType) || 'audio/mp4';
    var blob = new Blob(chunks, { type: mime });
    if (blob.size < 600 || blob.size > 1500 * 1024) return;
    if (CAP.timer) clearTimeout(CAP.timer);
    CAP.timer = setTimeout(function () {
      CAP.timer = 0;
      if (CAP.serverSaid[seq] || S.closing) return;
      if (!(window.DB && typeof window.DB.aiInvoke === 'function')) return;
      var fr = new FileReader();
      fr.onload = function () {
        var b64 = String(fr.result || '').split(',')[1] || '';
        if (!b64 || CAP.serverSaid[seq] || S.closing) return;
        var fmt = /mp4/.test(mime) ? 'm4a' : (/webm/.test(mime) ? 'webm' : (/ogg/.test(mime) ? 'ogg' : 'wav'));
        var rid = 'cap-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6);
        window.DB.aiInvoke('asr', { audio: b64, format: fmt, sample_rate: '16000' }, rid).then(function (r) {
          var t = String((r && r.body && r.body.data && r.body.data.text) || '').trim();
          if (!t || CAP.serverSaid[seq] || S.closing) return;
          CAP.serverSaid[seq] = true;
          if (!isLikelyEcho(t)) {
            S.say.push(t);
            hook('onCaption', 'me', t);
            hook('onUserText', t, capTurn);
          }
        }).catch(function () {});
      };
      try { fr.readAsDataURL(blob); } catch (e) {}
    }, 450);
  }

  function handleFunctionCallItem(item, fallbackEvent) {
    if (!item) return false;
    var callId = String(item.call_id || (fallbackEvent && fallbackEvent.call_id) || '');
    var fnName = String(item.name || (fallbackEvent && fallbackEvent.name) || '');
    if (fnName !== 'set_lumi_mood') return false;
    if (callId && S.handledCalls[callId]) return false;
    if (callId) S.handledCalls[callId] = 1;
    var args = {};
    try { args = JSON.parse(String(item.arguments || (fallbackEvent && fallbackEvent.arguments) || '{}')); } catch (eA) {}
    if (args && args.mood) hook('onMood', String(args.mood).toLowerCase(), { source: 'ai', turnId: S.turnId });
    return true;
  }

  function onEvent(e) {
    rawEvent(e);
    var type = e.type;
    if (type === 'session.created') { S.sessionReady = true; sendUpdate(); return; }
    if (type === 'session.updated') { markLive(); return; }
    if (type === 'input_audio_buffer.speech_started') {
      S.lastSpeechAt = Date.now();
      // 只有 Lumi 正在真实出声时才执行 interrupt（静音残余音频）；非出声期不静音 audioEl，避免吞掉下一句前半段
      if (S.speaking && S.turnHasAudio) interrupt('server');
      else {
        clearSpeakWatchdog();
        S.speaking = false; S.responseActive = false; S.dropLumi = false;
        S.turnId += 1; S.turnToolUsed = false; S.turnHasAudio = false; S.audioStartedAt = 0;
        S.turnNeedsReply = false; S.turnReplyTriggered = false;
        hook('onBargeIn', S.turnId);
      }
      capStart(S.turnId);
      S.draft = ''; hook('onDraft', ''); hook('onStatus', '在听你说…', 'listening'); return;
    }
    if (type === 'input_audio_buffer.speech_stopped') {
      capStop();
      // 用户刚说完立刻提前解除 audioEl 静音，确保 Lumi 开口第 1 个字（RTP 音频包）绝不被吞掉！
      S.dropLumi = false;
      try { if (S.audioEl && S.audioEl.muted) S.audioEl.muted = false; } catch (eU) {}
      hook('onStatus', 'Lumi 在想…', 'thinking');
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.delta') {
      S.draft = (S.draft || '') + (e.delta || '');
      hook('onDraft', S.draft);
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.completed') {
      CAP.serverSaid[CAP.seq] = true;
      var said = String(e.transcript || S.draft || '').trim();
      S.draft = ''; hook('onDraft', '');
      if (said && !isLikelyEcho(said)) {
        S.say.push(said);
        hook('onCaption', 'me', said);
        hook('onUserText', said, S.turnId);
      }
      return;
    }
    if (type === 'response.created') {
      S.responseActive = true; S.speaking = true; S.speakAt = Date.now(); S.audioStartedAt = 0; S.dropLumi = false; S.lumiDraft = '';
      try { if (S.audioEl && S.audioEl.muted) S.audioEl.muted = false; } catch (e1) {}
      micGate(true);
      armSpeakWatchdog(8500);
      hook('onStatus', BARGE.auto && BARGE.an ? 'Lumi 在说…（直接开口或轻点这里可以打断）' : 'Lumi 在说…（轻点这里可以打断）', 'speaking');
      return;
    }
    if (type === 'output_audio_buffer.started' || type === 'response.output_audio.delta' || type === 'response.audio.delta') {
      if (!S.dropLumi) {
        try { if (S.audioEl && S.audioEl.muted) S.audioEl.muted = false; } catch (e2) {}
        if (!S.audioStartedAt) S.audioStartedAt = Date.now();
        S.turnHasAudio = true; S.turnNeedsReply = false; micGate(true);
        armSpeakWatchdog(4500);
      }
      return;
    }
    if (type === 'response.function_call_arguments.done' || (type === 'response.output_item.done' && e.item && e.item.type === 'function_call')) {
      handleFunctionCallItem(e.item || e, e);
      return;
    }
    // Lumi 字幕：以前只在整段 done 才出，真机上要等它说完才看到；改为边说边出（独立草稿，不和用户转写混在一起）
    if (type === 'response.audio_transcript.delta' || type === 'response.output_audio_transcript.delta') {
      if (S.dropLumi) return;
      if (!S.audioStartedAt) S.audioStartedAt = Date.now();
      S.turnHasAudio = true; S.turnNeedsReply = false;
      armSpeakWatchdog(4500);
      S.lumiDraft = (S.lumiDraft || '') + (e.delta || '');
      hook('onLumiDraft', S.lumiDraft);
      return;
    }
    if (type === 'response.audio_transcript.done' || type === 'response.output_audio_transcript.done') {
      if (S.dropLumi) { S.lumiDraft = ''; return; }
      var said2 = String(e.transcript || S.lumiDraft || '').trim();
      S.lumiDraft = '';
      if (said2) { S.lastLumiText = said2; hook('onCaption', 'lumi', said2); }
      return;
    }
    if (type === 'output_audio_buffer.stopped' || type === 'output_audio_buffer.cleared' ||
        type === 'response.output_audio.done' || type === 'response.audio.done') {
      if (!S.responseActive) {
        finishSpeakingTurn();
      } else {
        // 音频已播完但 response.done 尚未到：1.2s 内若未收到 response.done 自动回落「可以开始说了。」
        armSpeakWatchdog(1200);
      }
      return;
    }
    if (type === 'response.done') {
      S.responseActive = false;
      var outItems = (e.response && Array.isArray(e.response.output)) ? e.response.output : [];
      for (var oi = 0; oi < outItems.length; oi++) {
        if (outItems[oi] && outItems[oi].type === 'function_call') {
          handleFunctionCallItem(outItems[oi], e);
        }
      }
      finishSpeakingTurn();
      return;
    }
    if (type === 'error') {
      var msg = (e.error && e.error.message) || '';
      var code = (e.error && e.error.code) || '';
      if (code === 'response_idle_timeout' || /idle_timeout|session was closed/i.test(msg)) {
        reconnect('空闲太久，正在重新接上…');
        return;
      }
      // 任何服务端报错都要确保退出 speaking 态，绝不把头像和语音状态死锁在 speaking
      if (S.speaking || S.responseActive) finishSpeakingTurn();
      if (/already active|conversation/i.test(msg)) return;
      // 刚发过 response.cancel：「没有进行中的回复」之类的提示不打扰用户
      if (Date.now() - S.cancelAt < 3000) return;
      hook('onError', { code: code || 'server', message: msg || '服务端提示' }, 'event');
    }
  }

  async function postSdp(jwt, sdpBody) {
    var waits = [400, 700, 1000];
    var attempt = 0;
    for (;;) {
      var r = await netFetch(endpoint() + '?requestId=' + encodeURIComponent(S.lease), {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp', Authorization: 'Bearer ' + jwt },
        body: sdpBody
      });
      if (r.status !== 409 || attempt >= waits.length) return r;
      hook('onStatus', '上一段对话正在收尾，稍等一下…', 'connecting');
      await new Promise(function (d) { setTimeout(d, waits[attempt++]); });
    }
  }

  function startRenew() {
    stopRenew();
    S.renewFails = 0;
    function doRenew() {
      if (!S.lease || S.closing) return;
      var lease = S.lease;
      token().then(function (jwt) {
        if (lease !== S.lease || S.closing) return null;
        return netFetch(endpoint() + '?action=renew', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({ leaseId: lease })
        }, true);
      }).then(function (res) {
        if (!res || lease !== S.lease || S.closing) return;
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (lease !== S.lease || S.closing) return;
          if (res.ok && data && data.ok) { S.renewFails = 0; return; }
          var code = String((data && data.error) || (res.status ? ('http_' + res.status) : 'network'));
          // 明确鉴权/额度拒绝才立刻停；单次网络抖动或桥超时重试一次，绝不直接掐断正常通话
          if (/login_required|budget_rejected|voice_forbidden|month_limit|daily_limit/.test(code)) {
            hook('onError', { code: code, message: code === 'login_required' ? '登录已过期' : '语音额度已用完' }, 'renew');
            stop(false);
            return;
          }
          if (/not_found|expired|lease/.test(code) || res.status === 404) {
            reconnect('会话已续接，正在无缝重连…');
            return;
          }
          S.renewFails += 1;
          if (S.renewFails === 1) {
            setTimeout(function () { if (lease === S.lease && !S.closing) doRenew(); }, 5000);
          } else if (S.renewFails >= 3) {
            hook('onError', { code: code, message: '网络波动导致续租失败' }, 'renew');
            stop(false);
          }
        });
      }).catch(function () {
        // 单次网络异常不掐断当前通话，等下一轮心跳
      });
    }
    S.renewTimer = setInterval(doRenew, 90000);
  }
  function stopRenew() { if (S.renewTimer) { clearInterval(S.renewTimer); S.renewTimer = null; } }

  function reconnect(reason) {
    if (S.closing || S.reconnecting || !S.lease) return;
    if (S.reconnects >= 3) { hook('onError', { code: 'closed', message: reason || '连接断开' }, 'reconnect'); stop(false); return; }
    S.reconnecting = true;
    S.reconnects += 1;
    var lease = S.lease;
    S.lease = null;
    stopRenew();
    // 重连时保留已解锁的全局 <audio> 与存活的本地麦克风轨，避免失去 iOS 手势权限或音轨变 ended
    teardown(true, true);
    token().then(function (jwt) {
      return netFetch(endpoint() + '?action=abort', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt },
        body: JSON.stringify({ leaseId: lease })
      }, true);
    }).catch(function () {});
    hook('onStatus', '连接断了一下，正在接回（第 ' + S.reconnects + '/3 次）…', 'connecting');
    var delay = Math.min(3000, 300 * Math.pow(2, S.reconnects - 1));
    S.reconnectTimer = setTimeout(function () {
      S.reconnectTimer = null;
      S.reconnecting = false;
      if (S.closing) return;
      start({ audioEl: S.audioEl, isReconnect: true }).catch(function () {});
    }, delay);
  }

  function teardown(keepAudio, keepMic) {
    if (S.connectWatchdog) { clearTimeout(S.connectWatchdog); S.connectWatchdog = null; }
    if (S.disconnectTimer) { clearTimeout(S.disconnectTimer); S.disconnectTimer = null; }
    if (S.reconnectTimer) { clearTimeout(S.reconnectTimer); S.reconnectTimer = null; }
    clearSpeakWatchdog();
    capReset();
    if (!keepMic) nativeAudio('stop');
    stopRenew();
    // 先彻底解绑旧 pc/dc 回调再 close，防止旧连接关闭时触发 disconnected/failed 引发重连风暴
    if (S.dc) {
      try { S.dc.onopen = null; S.dc.onmessage = null; S.dc.onclose = null; S.dc.close(); } catch (e) {}
    }
    if (S.pc) {
      try {
        S.pc.oniceconnectionstatechange = null;
        S.pc.onconnectionstatechange = null;
        S.pc.ontrack = null;
        S.pc.ondatachannel = null;
        S.pc.close();
      } catch (e) {}
    }
    MUTED = false;
    bargeDetach();
    if (!keepMic && BARGE.ctx) {
      try { BARGE.ctx.close().catch(function () {}); } catch (e) {}
      BARGE.ctx = null;
    }
    S.speaking = false; S.responseActive = false; S.audioStartedAt = 0; S.dropLumi = false; S.lumiDraft = '';
    S.turnNeedsReply = false; S.turnReplyTriggered = false;
    try { if (S.audioEl) S.audioEl.muted = false; } catch (e) {}
    if (!keepMic) {
      try { if (S.mic) S.mic.getTracks().forEach(function (tr) { tr.stop(); }); } catch (e) {}
      S.mic = null;
    } else if (S.mic) {
      try { S.mic.getAudioTracks().forEach(function (tr) { if (tr.readyState === 'live') tr.enabled = true; }); } catch (e) {}
    }
    try { if (S.remoteStream) S.remoteStream.getTracks().forEach(function (tr) { tr.stop(); }); } catch (e) {}
    try { if (S.audioEl && !keepAudio) S.audioEl.srcObject = null; } catch (e) {}
    S.pc = null; S.dc = null; S.remoteStream = null; S.sender = null;
    S.connected = false; S.starting = false; S.sessionReady = false; S.updateSent = false;
  }
  window.addEventListener('pagehide', function () {
    if (S.pc || S.mic || S.remoteStream || BARGE.ctx) { S.closing = true; teardown(false); }
  });
  window.addEventListener('beforeunload', function () {
    if (S.pc || S.mic || S.remoteStream || BARGE.ctx) { S.closing = true; teardown(false); }
  });

  async function start(opts) {
    opts = opts || {};
    primeRemoteAudio(opts.audioEl);
    if (opts.instructions) S.hooks.instructions = opts.instructions;
    ['onStatus', 'onCaption', 'onDraft', 'onLumiDraft', 'onMood', 'onUserText', 'onBargeIn', 'onMicReady', 'onNotice', 'onError', 'onEvent', 'onStream'].forEach(function (k) { if (typeof opts[k] === 'function') S.hooks[k] = opts[k]; });
    if (S.starting || S.connected) return true;
    bargePrime();
    if (!supabaseUrl()) {
      var e0 = new Error('no_supabase');
      e0.detail = 'config.SUPABASE_URL 为空';
      throw e0;
    }
    S.starting = true; S.closing = false; S.reconnecting = false; if (!opts.isReconnect) S.reconnects = 0; NET.last = '';
    var T0 = Date.now();
    S.timing = { t0: T0 };
    hook('onStatus', opts.isReconnect ? '正在重新连语音服务器…' : '正在打开麦克风…', 'connecting');
    var gum = getGum();
    if (!gum) {
      S.starting = false;
      var why = support();
      var err = new Error('no_mediadevices');
      err.detail = 'secure=' + (why.secure ? 1 : 0) + ' proto=' + why.proto + ' mediaDevices=' + (why.md ? 1 : 0);
      throw err;
    }
    nativeAudio('start');
    var tTok = Date.now(), tMic = Date.now();
    var jwtP = token().then(function (v) { S.timing.tokenMs = Date.now() - tTok; return v; });
    // 重连时若现有麦克风轨仍存活（readyState === 'live'），直接复用不再 stop()/重采
    var existingTrack = S.mic && S.mic.getAudioTracks && S.mic.getAudioTracks()[0];
    var micP;
    if (existingTrack && existingTrack.readyState === 'live') {
      existingTrack.enabled = true;
      S.timing.micMs = 0;
      micP = Promise.resolve(S.mic);
    } else {
      if (S.mic) {
        try { S.mic.getTracks().forEach(function (t) { t.stop(); }); } catch (eOld) {}
        S.mic = null;
      }
      micP = Promise.race([
        gum({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
        }),
        new Promise(function (_, rej) { setTimeout(function () { rej(new Error('mic_timeout')); }, 10000); })
      ]).then(function (m) { S.timing.micMs = Date.now() - tMic; return m; });
    }
    micP.catch(function () {});
    var jwt, mic;
    try {
      var pair = await Promise.all([jwtP, micP]);
      jwt = pair[0];
      mic = pair[1];
    } catch (err) {
      S.starting = false;
      try { if (mic && mic !== S.mic && mic.getTracks) mic.getTracks().forEach(function (t) { t.stop(); }); } catch (e3) {}
      var wrapped = err instanceof Error ? err : new Error('mic_failed');
      if (!/^mic_timeout$/.test(wrapped.message)) {
        wrapped.detail = micErrText(err);
        // 统一带 name，界面按类型给中文提示
        if (!wrapped.name || wrapped.name === 'Error') wrapped.name = String((err && err.name) || 'Error');
      }
      throw wrapped;
    }
    // 向新 pc 添加音轨前再次校验 readyState === 'live' 且 enabled === true；若意外 ended 则重新采集
    var micTrack = mic && mic.getAudioTracks && mic.getAudioTracks()[0];
    if (!micTrack || micTrack.readyState !== 'live') {
      try { if (mic && mic.getTracks) mic.getTracks().forEach(function (t) { t.stop(); }); } catch (eRe) {}
      mic = await gum({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      micTrack = mic && mic.getAudioTracks && mic.getAudioTracks()[0];
    }
    if (micTrack) micTrack.enabled = true;
    S.mic = mic;
    bargeAttach(mic);
    hook('onMicReady', mic);
    try { if (typeof S.hooks.onStream === 'function') S.hooks.onStream(mic); } catch (e2) {}

    var pc = new RTCPeerConnection({
      iceServers: [
        { urls: ['stun:stun.qq.com:3478', 'stun:stun.miwifi.com:3478'] },
        { urls: ['stun:stun.chat.bilibili.com:3478', 'stun:stun.l.google.com:19302'] }
      ],
      iceCandidatePoolSize: 2
    });
    S.pc = pc;
    var remoteStream = new MediaStream();
    S.remoteStream = remoteStream;
    pc.ontrack = function (ev) {
      if (ev.track.kind !== 'audio') return;
      remoteStream.addTrack(ev.track);
      try { if (typeof S.hooks.onStream === 'function') S.hooks.onStream(remoteStream); } catch (e2) {}
      var audioEl = ensureAudioEl(S.audioEl);
      if (audioEl) {
        audioEl.muted = false;
        audioEl.srcObject = remoteStream;
        audioEl.play().catch(function () {
          hook('onError', { code: 'autoplay', message: '点一下页面就能听到声音' }, 'audio');
        });
      }
    };
    pc.ondatachannel = function (ev) { bindChannel(ev.channel); };
    bindChannel(pc.createDataChannel('oai-events'));
    var tx = pc.addTransceiver(micTrack || mic.getAudioTracks()[0], { direction: 'sendrecv' });
    S.sender = tx.sender;
    function clearDisconnectTimer() {
      if (S.disconnectTimer) { clearTimeout(S.disconnectTimer); S.disconnectTimer = null; }
    }
    pc.oniceconnectionstatechange = function () {
      if (S.pc !== pc) return;
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        clearDisconnectTimer();
        markLive();
      } else if (pc.iceConnectionState === 'failed') {
        clearDisconnectTimer();
        if ((S.connected || S.starting) && !S.closing) reconnect('连接断开了');
      }
    };
    pc.onconnectionstatechange = function () {
      if (S.pc !== pc) return;
      if (pc.connectionState === 'connected') {
        clearDisconnectTimer();
        markLive();
      } else if (pc.connectionState === 'failed') {
        clearDisconnectTimer();
        if ((S.connected || S.starting) && !S.closing) reconnect('连接断开了');
      } else if (pc.connectionState === 'disconnected') {
        // iOS 蜂窝/WiFi 偶发 1~3 秒瞬态 disconnected 通常可自恢复：宽限 4.5s，避免频繁断线重连
        if ((S.connected || S.starting) && !S.closing && !S.disconnectTimer) {
          S.disconnectTimer = setTimeout(function () {
            S.disconnectTimer = null;
            if (S.pc !== pc || S.closing) return;
            if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
              reconnect('连接断开了');
            }
          }, 4500);
        }
      }
    };

    hook('onStatus', '正在连语音服务器…', 'connecting');
    var tIce = Date.now();
    var offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIce(pc);
    S.timing.iceGatherMs = Date.now() - tIce;
    S.lease = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
      : '00000000-0000-4000-8000-' + String(Date.now()).slice(-12);
    var tSdp = Date.now();
    var res = await postSdp(jwt, pc.localDescription.sdp);
    S.timing.sdpMs = Date.now() - tSdp;
    if (!res.ok) {
      var raw = '';
      try { raw = await res.text(); } catch (e) {}
      var data = {};
      try { data = JSON.parse(raw || '{}'); } catch (e) {}
      var key = String((data && data.error) || '');
      S.starting = false;
      throw Object.assign(new Error(key || 'provider_rejected'), {
        detail: netLabel() + ' HTTP ' + res.status + (key ? ' ' + key : '') + (!key && raw ? ' ' + raw.slice(0, 100) : '')
      });
    }
    var maxSec = Number(res.headers.get('X-A4-Max-Seconds'));
    if (maxSec > 0) MAX_SECONDS = Math.min(MAX_SECONDS, maxSec);
    var answer = normalizeAnswer(await res.text());
    S.timing.tRemote = Date.now();
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    if (pc.connectionState === 'connected' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
      markLive();
    } else {
      hook('onStatus', '已连上，正在建立音频通道…', 'connecting');
      if (S.connectWatchdog) clearTimeout(S.connectWatchdog);
      // 放宽至 11.5 秒再触发自动重连，避免把正在完成的跨国 ICE 握手半路掐断
      S.connectWatchdog = setTimeout(function () {
        S.connectWatchdog = null;
        if (S.closing || S.connected || S.pc !== pc) return;
        var dcState = S.dc ? S.dc.readyState : 'none';
        var iceState = pc.iceConnectionState;
        if (dcState !== 'open' && (iceState === 'checking' || iceState === 'new')) {
          reconnect('音频通道建立超时（ice=' + iceState + '，dc=' + dcState + '），正在重连…');
          return;
        }
        hook('onStatus', '音频通道建立较慢（ice=' + iceState + '，dc=' + dcState + '）', 'connecting');
      }, 11500);
    }
    return true;
  }

  async function stop(settleNow) {
    S.closing = true;
    var lease = S.lease;
    S.lease = null;
    teardown(false);
    if (settleNow !== false && lease && supabaseUrl()) {
      try {
        var jwt = await token();
        await netFetch(endpoint() + '?action=settle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({ leaseId: lease })
        }, true);
      } catch (e) {}
    }
    hook('onStatus', '通话已结束。', 'idle');
    return true;
  }

  window.LumiVoice = {
    supported: function () { return support().ok; },
    support: support,
    micErrText: micErrText,
    start: start,
    stop: stop,
    primeRemoteAudio: primeRemoteAudio,
    running: function () { return !!(S.pc && (S.starting || S.connected)); },
    connected: function () { return !!S.connected; },
    state: function () {
      return {
        connected: S.connected, starting: S.starting, lease: S.lease,
        leaseLeft: MAX_SECONDS, transport: netMode(), lastError: NET.last,
        dc: S.dc ? S.dc.readyState : 'none', reconnects: S.reconnects
      };
    },
    langPref: prefLang,
    // 轻点打断（界面入口）；返回 false 表示 Lumi 当前没在说
    interrupt: function () { return interrupt('tap'); },
    speaking: function () { return !!S.speaking; },
    bargeInfo: function () { return { auto: BARGE.auto, attached: !!BARGE.an, floor: BARGE.floor, echo: BARGE.echo, falseHits: BARGE.falseHits, last: BARGE.last }; },
    // 免费预热：进 Lumi 页先发一个 OPTIONS，提前唤醒海外 Supabase Edge Function + 建立 TLS
    prewarm: function () {
      if (!supabaseUrl() || S.starting || S.connected) return;
      try { token().catch(function () {}); } catch (e0) {}
      try { netFetch(endpoint(), { method: 'OPTIONS', timeout: 8000 }, true).catch(function () {}); } catch (e) {}
    },
    timing: function () { return Object.assign({}, S.timing || {}); },
    // 测试用：直接喂一条服务端事件
    _feed: function (e) { onEvent(e); }
  };
  // 页面打开 300ms 后自动静默预热（不产生任何计费）
  setTimeout(function () { try { window.LumiVoice && window.LumiVoice.prewarm(); } catch (e) {} }, 300);
})();