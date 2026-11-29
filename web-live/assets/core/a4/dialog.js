/* ============================================================
 * assets/core/a4/dialog.js —— 逐句对话（实时语音的 HTTP 兜底线路）
 *
 * 为什么需要它：
 *   实时语音（a4-webrtc）靠一次 WebRTC 换 SDP 建立长连接。安装版页面跑在
 *   http://127.0.0.1:51820，而 Supabase Edge Function 的 CORS 只放行
 *   https://zhaozihao2752405105.github.io —— 换线请求必须经原生桥（window.LumiNet）
 *   由 URLSession 发出。桥一旦不通（网络抖动、Token 失效、服务端 4xx、服务商拒收 SDP），
 *   整条链路就断，用户只看到「网络中断了」。
 *
 * 逐句对话把一轮拆成四步普通 HTTPS 请求，全部走 window.DB.aiInvoke（内部已过桥）：
 *   录音 → ASR(识别) → chat_text(回复) → TTS(播放)
 *   没有 WebRTC、没有 SDP、没有 ICE，也就没有换线失败这一层。
 *   代价是「一问一答」而不是随时打断，作为实时语音失败后的保底，让用户还能练。
 *
 * 对外接口：
 *   A4Dialog.available()      → 当前环境能不能跑（麦克风 + MediaRecorder + AI 网关）
 *   A4Dialog.hook({...})      → 由 a4/voice.js 注入 UI 回调
 *   A4Dialog.start(opts)      → 开始逐句对话
 *   A4Dialog.stop(reason)     → 停止并释放麦克风
 *   A4Dialog.running()        → 是否在跑
 *   A4Dialog.stats()          → { turns, asrMs, ttsMs, via }
 * ============================================================ */
window.A4Dialog = (function () {
  var cfg = window.APP_CONFIG || window.CONFIG || window.LUMI_CONFIG || {};

  var D = {
    running: false,
    stopping: false,
    stream: null,
    rec: null,
    ac: null,
    analyser: null,
    chunks: [],
    turns: 0,
    asrMs: 0,
    ttsMs: 0,
    msgs: [],
    lastErr: '',
    gen: 0,
    audio: null,
    hooks: {},
    level: 1,
    maxMs: 15000,
    sessionHint: ''
  };

  function call(name, a, b) {
    try { if (D.hooks && typeof D.hooks[name] === 'function') D.hooks[name](a, b); } catch (e) {}
  }
  function status(text, state) { call('onStatus', text, state); }
  function note(text) { call('onNote', text); }
  function diag(text) { call('onDiag', text); }
  function line(who, text) { call('onLine', who, text); }
  function orb(state) { call('onOrb', state); }

  function now() { return (window.performance && performance.now) ? performance.now() : Date.now(); }
  function sleepMs(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function aiInvoke(kind, payload) {
    if (!window.DB || typeof window.DB.aiInvoke !== 'function') {
      return Promise.resolve({ status: 0, body: { ok: false, code: 'no_db', message: '页面没有加载数据层' } });
    }
    var rid = 'a4d-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    return window.DB.aiInvoke(kind, payload || {}, rid);
  }

  function b64OfBlob(blob) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onerror = function () { reject(new Error('read_failed')); };
      fr.onload = function () {
        var s = String(fr.result || '');
        resolve(s.slice(s.indexOf(',') + 1));
      };
      fr.readAsDataURL(blob);
    });
  }

  // MediaRecorder 的 mime → 网关认识的格式名（与 core/voice.js 的 fmtOfMime 保持一致）
  function fmtOfMime(mime) {
    var m = String(mime || '').toLowerCase();
    if (m.indexOf('mp4') >= 0 || m.indexOf('aac') >= 0) return 'mp4';
    if (m.indexOf('ogg') >= 0) return 'ogg';
    if (m.indexOf('wav') >= 0) return 'wav';
    if (m.indexOf('mpeg') >= 0 || m.indexOf('mp3') >= 0) return 'mp3';
    return 'webm';
  }
  function pickMime() {
    if (!window.MediaRecorder) return '';
    var list = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
    for (var i = 0; i < list.length; i++) {
      try { if (MediaRecorder.isTypeSupported(list[i])) return list[i]; } catch (e) {}
    }
    return '';
  }

  async function openMic() {
    if (D.stream) return D.stream;
    var stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    D.stream = stream;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      D.ac = new AC();
      // iOS 上 AudioContext 可能默认 suspended，分析器就会一直读到 0（听起来像麦克风坏了）
      if (D.ac.state === 'suspended' && D.ac.resume) { try { D.ac.resume(); } catch (e) {} }
      var src = D.ac.createMediaStreamSource(stream);
      D.analyser = D.ac.createAnalyser();
      D.analyser.fftSize = 1024;
      src.connect(D.analyser);
    } catch (e) { D.analyser = null; }
    return stream;
  }

  function rms() {
    // 测试/自检可以替换电平来源（真机上永远走真实 analyser）
    if (typeof D.rmsOverride === 'function') { try { return Number(D.rmsOverride()) || 0; } catch (e) { return 0; } }
    if (!D.analyser) return 0;
    var buf = new Uint8Array(D.analyser.fftSize);
    D.analyser.getByteTimeDomainData(buf);
    var sum = 0;
    for (var i = 0; i < buf.length; i++) {
      var v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / buf.length);
  }

  function closeMic() {
    if (D.ac) { try { D.ac.close(); } catch (e) {} }
    D.ac = null; D.analyser = null;
    if (D.stream) {
      try { D.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      D.stream = null;
    }
  }

  // 录一句：等到有声音再开录，静下来 900ms 收尾；没有声音 12 秒就放弃这一轮。
  function recordOnce(maxMs) {
    return new Promise(function (resolve, reject) {
      var mime = pickMime();
      var rec;
      try { rec = mime ? new MediaRecorder(D.stream, { mimeType: mime }) : new MediaRecorder(D.stream); }
      catch (e) { reject(new Error('recorder_failed')); return; }
      D.rec = rec;
      D.chunks = [];
      var speechMs = 0, silenceMs = 0, spoken = false, done = false;
      var zeroMs = 0, blind = false, blindFrom = 0, blindTold = false;
      var t0 = now(), tick = null;

      function finish(reason) {
        if (done) return;
        done = true;
        if (tick) { clearInterval(tick); tick = null; }
        try { if (rec.state !== 'inactive') rec.stop(); } catch (e) {}
        if (reason !== 'ok') { reject(new Error(reason)); }
      }

      rec.ondataavailable = function (ev) { if (ev.data && ev.data.size) D.chunks.push(ev.data); };
      rec.onerror = function () { finish('recorder_error'); };
      rec.onstop = function () {
        // 关键：被 stop() 直接掐断时 finish() 没跑过，取样定时器必须在这里收掉，
        // 否则旧的一轮永远在后台读电平（会和下一轮抢麦克风、也会白耗电）。
        if (tick) { clearInterval(tick); tick = null; }
        if (done && !D.chunks.length) return;
        if (D.rec === rec) D.rec = null;
        var blob = new Blob(D.chunks, { type: rec.mimeType || mime || 'audio/webm' });
        D.chunks = [];
        if (D.stopping) { reject(new Error('stopped')); return; }
        if (blob.size < 800 || speechMs < 300) { reject(new Error('too_short')); return; }
        resolve({ blob: blob, mime: rec.mimeType || mime || 'audio/webm', ms: Math.round(now() - t0) });
      };

      try { rec.start(200); } catch (e) { reject(new Error('start_failed')); return; }
      orb('listening');

      // VAD：requestAnimationFrame 在后台标签会被节流，这里用 setInterval 保证节拍
      tick = setInterval(function () {
        if (done) return;
        if (D.stopping) { finish('stopped'); return; }
        var r = rms();
        if (r > 0.025) { spoken = true; speechMs += 60; silenceMs = 0; zeroMs = 0; blind = false; }
        else {
          if (spoken) { silenceMs += 60; }
          if (r <= 0.0001) { zeroMs += 60; } else { zeroMs = 0; }
        }
        // 电平一直是死零：多半是 WebKit 里 AudioContext 还没跑起来（分析器读不到数据），
        // 这时候 VAD 等不到「说完」，用户明明说了话却会被判成没声音。
        // 兜底：录满 6 秒就按定时收尾，交给 ASR 判断有没有内容。
        if (!spoken && zeroMs >= 1200 && !blind) {
          blind = true; blindFrom = now();
          if (!blindTold) { blindTold = true; diag('麦克风电平读不到，改成定时收尾'); }
        }
        if (blind && now() - blindFrom > 6000) { speechMs = Math.max(speechMs, 320); finish('ok'); return; }
        if (spoken && silenceMs >= 900) { finish('ok'); return; }
        if (now() - t0 > (maxMs || 15000)) {
          if (spoken || blind) { speechMs = Math.max(speechMs, 320); finish('ok'); }
          else finish('no_speech');
        }
      }, 60);
    });
  }

  async function recognize(blob, mime) {
    var b64 = await b64OfBlob(blob);
    var t0 = now();
    var r = await aiInvoke('asr', { audio: b64, format: fmtOfMime(mime), sample_rate: '16000' });
    D.asrMs = Math.round(now() - t0);
    var body = (r && r.body) || {};
    if (r.status === 200 && body.ok === true && body.data) {
      return { text: String(body.data.text || '').trim(), seconds: body.data.seconds || 0 };
    }
    var code = body.code || ('asr_' + (r && r.status));
    var msg = body.message || '';
    // 网关对过期/无效 token 回的是 UNAUTHORIZED_INVALID_JWT_FORMAT，直接翻译成人话，
    // 否则用户只会看到一串英文常量，还可能以为是网络问题一直重试。
    if (/UNAUTHORIZED|jwt|token/i.test(code)) msg = '登录已过期，请重新登录';
    throw new Error('asr:' + code + (msg ? ' ' + String(msg).slice(0, 100) : ''));
  }

  // 文本回复：优先流式出口（App 内由桥改发 stream:false，一次回整段），
  // 万一网关拒绝这个 kind，退回 chat_text 一次性调用。
  function withLangHint(messages) {
    // 网关的 tutor 人设默认偏英文；在最后一条 user 消息后面挂一句要求，
    // 这样我说中文会用中文回，不至于一直只讲英文（人设本身不改）。
    var out = messages.map(function (m) { return { role: m.role, content: m.content }; });
    for (var i = out.length - 1; i >= 0; i--) {
      if (out[i].role === 'user') {
        out[i].content = String(out[i].content) +
          '\n\n[要求：如果我说的是中文，就用自然中文回我（1-2 句），并把关键说法用英文给出来；' +
          '如果我说英文，就用英文回我，必要时加一句很短的中文提示。不要只用英文回答中文问题。]';
        break;
      }
    }
    return out;
  }

  function askText(messages) {
    return new Promise(function (resolve, reject) {
      var got = '', finished = false;
      var handle;
      try {
        handle = window.DB.chatStream({
          mode: 'tutor',
          level: D.level,
          messages: withLangHint(messages),
          requestId: 'a4d-' + Date.now().toString(36),
          onDelta: function (d) { if (!finished) got += String(d || ''); },
          onDone: function () {
            if (finished) return;
            finished = true;
            if (got.trim()) resolve(got.trim());
            else reject(new Error('empty_reply'));
          },
          onError: function (code, message) {
            if (finished) return;
            finished = true;
            reject(new Error('chat:' + (code || 'error') + (message ? ' ' + String(message).slice(0, 100) : '')));
          }
        });
      } catch (e) { reject(new Error('chat:throw ' + String((e && e.message) || e))); return; }
      setTimeout(function () {
        if (finished) return;
        finished = true;
        try { if (handle && handle.abort) handle.abort(); } catch (e) {}
        reject(new Error('chat:timeout'));
      }, 60000);
    });
  }

  function playMp3(b64, mime) {
    return new Promise(function (resolve) {
      var audio = D.audio;
      if (!audio) { resolve(false); return; }
      var url = 'data:' + (mime || 'audio/mpeg') + ';base64,' + b64;
      var done = false;
      function end(ok) {
        if (done) return;
        done = true;
        audio.onended = null; audio.onerror = null;
        resolve(ok);
      }
      audio.onended = function () { end(true); };
      audio.onerror = function () { end(false); };
      try {
        audio.src = url;
        var p = audio.play();
        if (p && p.catch) p.catch(function () { end(false); });
      } catch (e) { end(false); return; }
      setTimeout(function () { end(true); }, 30000);
    });
  }

  async function speak(text) {
    var clean = String(text || '').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    var t0 = now();
    var r = await aiInvoke('tts', { text: clean, voice: 'loongbella_v3.1', format: 'mp3' });
    var body = (r && r.body) || {};
    var d = body.data || {};
    if (r.status === 200 && body.ok === true && d.audio) {
      D.ttsMs = Math.round(now() - t0);
      await playMp3(d.audio, d.mime);
      return;
    }
    // TTS 失败不该让对话断掉：字幕已经给出了，用户能读。
    diag('TTS 没拿到音频（' + (body.code || ('tts_' + r.status)) + '），这一句只显示字幕');
    if (/UNAUTHORIZED|jwt/i.test(String(body.code || ''))) throw new Error('tts:UNAUTHORIZED 登录已过期，请重新登录');
  }

  async function turn() {
    orb('listening');
    status('轮到你了，英语中文都行。', 'live');
    var clip;
    try {
      clip = await recordOnce(D.maxMs || 15000);
    } catch (e) {
      var why = String((e && e.message) || e);
      if (why === 'no_speech') { status('没听到声音，再靠近一点说一次。', 'live'); return; }
      if (why === 'too_short') { status('这句太短了，说完整一点。', 'live'); return; }
      throw e;
    }
    orb('thinking');
    status('正在识别…', 'connecting');
    var asr = await recognize(clip.blob, clip.mime);
    if (!asr.text) { status('没听清，再说一次试试。', 'live'); return; }
    line('me', asr.text);
    D.msgs.push({ role: 'user', content: asr.text });

    status('Lumi 在想…', 'connecting');
    orb('thinking');
    var reply = await askText(D.msgs);
    D.msgs.push({ role: 'assistant', content: reply });
    line('lumi', reply);
    D.turns++;
    status('Lumi 在说…', 'live');
    orb('speaking');
    await speak(reply);
    orb('idle');
  }

  async function run(gen) {
    if (gen !== D.gen) return;          // 这一轮已经被 stop()/新一轮取代
    D.running = true;
    D.stopping = false;
    status('逐句对话已就绪：说一句，Lumi 回一句。', 'live');
    while (D.running && !D.stopping && gen === D.gen) {
      try {
        await turn();
      } catch (e) {
        var msg = String((e && e.message) || e);
        if (D.stopping) break;
        D.lastErr = msg;
        // 登录失效 / 额度 / 网络：这类错继续循环只会刷屏，直接停。
        var fatal = /login_required|not_authenticated|UNAUTHORIZED|invalid_jwt|402|month_limit|daily_limit|budget/.test(msg);
        D.fatal = !!fatal;
        status(fatal ? '逐句对话停了：' + msg : '这一轮没走通（' + msg + '），可以继续说。', 'idle');
        diag('逐句对话失败：' + msg);
        if (fatal) break;
        await sleepMs(700);
      }
    }
    D.running = false;
    // 只有仍是当前这一轮才收尾：否则会把用户刚点开的新一轮一起关掉。
    if (gen === D.gen) stop(D.fatal ? 'fatal' : 'done');
  }

  function stop(reason) {
    D.gen++;                            // 让所有在飞的 loop/录音立即失效
    D.stopping = true;
    D.running = false;
    if (D.rec && D.rec.state !== 'inactive') { try { D.rec.stop(); } catch (e) {} }
    D.rec = null;
    if (D.audio) { try { D.audio.pause(); D.audio.src = ''; } catch (e) {} }
    closeMic();
    orb('idle');
    // fatal / turn：状态行已经被更具体的失败原因占着，不要盖掉
    if (reason !== 'turn' && reason !== 'fatal') status('逐句对话已结束。', 'idle');
    return true;
  }

  function available() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia &&
      window.MediaRecorder && window.DB && typeof window.DB.aiInvoke === 'function');
  }

  return {
    available: available,
    hook: function (h) { D.hooks = h || {}; },
    start: function (opts) {
      opts = opts || {};
      if (D.running) return Promise.resolve(true);
      D.level = Number(opts.level) || 1;
      D.msgs = [];
      D.turns = 0;
      D.lastErr = '';
      D.audio = opts.audioEl || null;
      D.maxMs = Number(opts.maxMs) || 15000;
      if (!available()) return Promise.reject(new Error('no_media_or_db'));
      // 上一轮 loop 可能还在收尾（麦克风已关、promise 未结束）；串起来，
      // 否则「结束再开始」会出现两个 loop 抢同一个麦克风和状态行。
      var prev = D.loopPromise || Promise.resolve();
      var begin = prev.catch(function () {}).then(function () {
        if (!available()) throw new Error('no_media_or_db');
        var gen = ++D.gen;
        D.stopping = false;
        return openMic().then(function () { return run(gen); });
      }).then(function () { return true; });
      D.loopPromise = begin.catch(function () {});
      return begin;
    },
    stop: stop,
    setRms: function (fn) { D.rmsOverride = (typeof fn === 'function') ? fn : null; },
    running: function () { return D.running; },
    state: function () { return { running: D.running, turns: D.turns, asrMs: D.asrMs, ttsMs: D.ttsMs, lastErr: D.lastErr, msgs: D.msgs.length }; }
  };
})();