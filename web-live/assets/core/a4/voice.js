/* A4 实时对话：浏览器原生 WebRTC 直连 Qwen-Omni-Realtime。
 * 服务端只做三件事：鉴权/名单/预算 + 换 Answer SDP（Edge Function a4-webrtc）。长期 Key 永不下发。
 * 媒体（麦克风与模型语音）走 WebRTC 轨道，不再由 Edge Function 转发。
 */
(function () {
  'use strict';
  var cfg = window.APP_CONFIG || window.CONFIG || window.LUMI_CONFIG || {};
  var SUPABASE_URL = String(cfg.SUPABASE_URL || '').replace(/\/+$/, '');
  var ANON_KEY = String(cfg.ANON_KEY || cfg.SUPABASE_ANON_KEY || '');
  var ENDPOINT = SUPABASE_URL + '/functions/v1/a4-webrtc';
  // 预热到 Supabase 的 DNS/TLS，点「开始对话」后换 SDP 少一次冷连接；不发起计费请求。
  try {
    if (SUPABASE_URL) {
      var pre = document.createElement('link');
      pre.rel = 'preconnect'; pre.href = SUPABASE_URL; pre.crossOrigin = 'anonymous';
      document.head.appendChild(pre);
      var dns = document.createElement('link');
      dns.rel = 'dns-prefetch'; dns.href = SUPABASE_URL;
      document.head.appendChild(dns);
    }
  } catch (e) {}
  var MAX_SECONDS = 600;            // 服务端也会给上限；这里做客户端硬闸
  var statusEl = document.getElementById('a4Status');
  var timerEl = document.getElementById('a4Timer');
  var avatar = window.LumiAvatar;
  var orb = document.getElementById('a4Orb');
  var orbView = (window.LumiA4Orb && document.getElementById('a4OrbCv'))
    ? window.LumiA4Orb.create(document.getElementById('a4OrbCv')) : null;
  function notifyAvatar(method, value) {
    try { if (avatar) avatar[method](value); } catch (e) {}
  }
  function syncOrb() {
    if (!orbView) return;
    if (document.hidden || orb.getClientRects().length === 0) orbView.stop();
    else orbView.setState(orb.dataset.state);
  }
  function setOrb(state) {
    if (orb) orb.dataset.state = state;
    syncOrb();
  }
  var avatarStage = document.getElementById('lumiAvatar');
  if (avatarStage && window.MutationObserver) {
    new MutationObserver(syncOrb).observe(avatarStage, {
      attributes: true, attributeFilter: ['data-poster-missing', 'data-video-ready']
    });
  }
  document.addEventListener('visibilitychange', syncOrb);
  syncOrb();
  var startBtn = document.getElementById('a4Start');
  var endBtn = document.getElementById('a4End');
  var clearBtn = document.getElementById('a4Clear');
  var historyEl = document.getElementById('a4History');
  var draftEl = document.getElementById('a4Draft');
  var noteEl = document.getElementById('a4Note');
  var remoteEl = document.getElementById('a4Remote');
  // 远端音轨真正开始播放才算“可听”，track 到达不等于用户已经听到。
  if (remoteEl) {
    remoteEl.addEventListener('playing', function () { mark('audible'); });
    remoteEl.addEventListener('timeupdate', function () {
      if (MARKS.audible == null && remoteEl.currentTime > 0) mark('audible');
    });
  }

  // iOS 静音拨片：WebRTC 的远端声音走的是录音音频单元，拨到静音时会被苹果直接静掉。
  // 两条对策都在用户点击（手势）链里做：把 audioSession 设成 play-and-record，
  // 并让一个零样本的 <audio> 循环播放，把音频通路固定在「媒体播放」上。
  var keepAliveEl = null;
  function silentWav() {
    try { if (window.LumiA3 && LumiA3.silentMediaSource) return LumiA3.silentMediaSource(); } catch (e) {}
    var bytes = new Uint8Array(44 + 1600), view = new DataView(bytes.buffer);
    [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']].forEach(function (pair) {
      for (var i = 0; i < pair[1].length; i++) bytes[pair[0] + i] = pair[1].charCodeAt(i);
    });
    view.setUint32(4, bytes.length - 8, true); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true); view.setUint32(28, 16000, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    view.setUint32(40, 1600, true);
    var out = '';
    for (var k = 0; k < bytes.length; k++) out += String.fromCharCode(bytes[k]);
    return 'data:audio/wav;base64,' + btoa(out);
  }
  function iosAudioKeepAlive(on) {
    try {
      if (navigator.audioSession) navigator.audioSession.type = on ? 'play-and-record' : 'auto';
    } catch (e) {}
    if (!on) {
      if (keepAliveEl) { try { keepAliveEl.pause(); } catch (e) {} }
      return;
    }
    try {
      if (!keepAliveEl) {
        keepAliveEl = document.createElement('audio');
        keepAliveEl.loop = true;
        keepAliveEl.playsInline = true;
        keepAliveEl.preload = 'auto';
        keepAliveEl.hidden = true;
        keepAliveEl.src = silentWav();
        document.body.appendChild(keepAliveEl);
      }
      var job = keepAliveEl.play();
      if (job && job.catch) job.catch(function () {});
    } catch (e) {}
  }

  var S = {
    pc: null, mic: null, sender: null, dc: null, lease: null,
    connected: false, sessionReady: false, updateSent: false, starting: false,
    timer: null, elapsed: 0, usage: { textIn: 0, audioIn: 0, textOut: 0, audioOut: 0 },
    lastInputId: null, renewTimer: null, reconnects: 0, closing: false, greeted: false,
    continuations: 0, totalElapsed: 0, keepTranscript: false,
    said: [], heard: []
  };

  function setStatus(text, state) {
    statusEl.textContent = text;
    if (state && orb) orb.dataset.state = state;
  }
  function setButtons(running) {
    if (running) document.body.dataset.lumiAudioFocus = 'voice';
    else delete document.body.dataset.lumiAudioFocus;
    startBtn.disabled = running;
    endBtn.disabled = !running;
    clearBtn.disabled = !running && !historyEl.children.length;
  }
  function fmt(sec) {
    var m = Math.floor(sec / 60), s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }
  var RECALL = [];
  // 字幕容器是 .a4-captions（<ol> 自己不滚动），而且用户往上翻的时候不能强行拽回底部。
  function capbox() {
    return (historyEl && historyEl.closest) ? (historyEl.closest('.a4-captions') || historyEl.parentNode) : historyEl;
  }
  function nearBottom(box) {
    if (!box) return true;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 48;
  }
  var stickBottom = true;
  function scrollCaps(force) {
    var box = capbox();
    if (!box) return;
    if (!force && !stickBottom) return;
    box.scrollTop = box.scrollHeight;
    stickBottom = true;
    hideJump();
  }
  var jumpBtn = null;
  function hideJump() { if (jumpBtn) { jumpBtn.hidden = true; } }
  function ensureJump() {
    if (jumpBtn) return jumpBtn;
    var box = capbox();
    if (!box || !box.parentNode) return null;
    jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'a4-jump';
    jumpBtn.textContent = '↓ 回到最新';
    jumpBtn.hidden = true;
    jumpBtn.addEventListener('click', function () { scrollCaps(true); });
    box.parentNode.insertBefore(jumpBtn, box.nextSibling);
    return jumpBtn;
  }
  function watchCaps() {
    var box = capbox();
    if (!box || box.dataset.stickReady) return;
    box.dataset.stickReady = '1';
    box.addEventListener('scroll', function () {
      stickBottom = nearBottom(box);
      var b = ensureJump();
      if (b) b.hidden = stickBottom;
    }, { passive: true });
    ensureJump();
  }

  function appendLine(who, text, before) {
    if (!text) return null;
    RECALL.push((who === 'me' ? 'Learner: ' : 'Lumi: ') + String(text).slice(0, 160));
    if (who === 'me') S.said.push(String(text).slice(0, 400));
    else S.heard.push(String(text).slice(0, 400));
    if (RECALL.length > 8) RECALL.splice(0, RECALL.length - 8);
    // 只有最新一句高亮，旧的退成普通样式
    var prev = historyEl.querySelectorAll('.a4-line.is-last');
    for (var i = 0; i < prev.length; i++) prev[i].classList.remove('is-last');
    var li = document.createElement('li');
    li.className = 'a4-line' + (who === 'me' ? ' is-me' : ' is-lumi');
    var tag = document.createElement('b');
    tag.textContent = who === 'me' ? '我' : 'Lumi';
    li.appendChild(tag);
    li.appendChild(document.createTextNode(text));
    if (before && before.parentNode === historyEl) historyEl.insertBefore(li, before);
    else historyEl.appendChild(li);
    // 高亮永远给 DOM 里最后一行：补字幕时新行插在中间，不能让中间行冒充「最新」。
    var all = historyEl.querySelectorAll('.a4-line');
    for (var k = 0; k < all.length; k++) {
      if (k === all.length - 1) all[k].classList.add('is-last');
      else all[k].classList.remove('is-last');
    }
    watchCaps();
    scrollCaps(true);
    return li;
  }

  // 实时接口不一定回 input_audio_transcription（我们的 session.update 没开这一项），
  // 那样「我」这一侧就永远是空的。这里本地录一段，只在服务端 900ms 内没给字幕时
  // 走一次 ASR 补上，既保住记录又能正确显示中文。
  var CAP = { rec: null, chunks: [], seq: 0, serverSaid: {}, localLi: {}, lastLumiLi: null };
  function capMime() {
    try {
      if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
      var list = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
      for (var i = 0; i < list.length; i++) if (MediaRecorder.isTypeSupported(list[i])) return list[i];
    } catch (e) {}
    return '';
  }
  function capStart() {
    if (!S.mic || !window.MediaRecorder || CAP.rec) return;
    try {
      var m = capMime();
      CAP.rec = m ? new MediaRecorder(S.mic, { mimeType: m }) : new MediaRecorder(S.mic);
      CAP.chunks = [];
      CAP.seq++;
      var seq = CAP.seq;
      CAP.rec.ondataavailable = function (e) { if (e.data && e.data.size) CAP.chunks.push(e.data); };
      CAP.rec.onstop = function () { capFinish(seq); };
      CAP.rec.start();
    } catch (e) { CAP.rec = null; }
  }
  function capStop() {
    try { if (CAP.rec && CAP.rec.state !== 'inactive') CAP.rec.stop(); } catch (e) {}
  }
  function capFinish(seq) {
    var rec = CAP.rec;
    CAP.rec = null;
    var chunks = CAP.chunks;
    CAP.chunks = [];
    var mime = (rec && rec.mimeType) || 'audio/mp4';
    var blob = new Blob(chunks, { type: mime });
    if (!blob.size || blob.size > 1800 * 1024) return;
    setTimeout(function () { capTranscribe(seq, blob, mime); }, 900);
  }
  function capTranscribe(seq, blob, mime) {
    if (CAP.serverSaid[seq]) return;
    if (!window.DB || typeof DB.aiInvoke !== 'function') return;
    var fr = new FileReader();
    fr.onload = function () {
      var b64 = String(fr.result || '').split(',')[1] || '';
      if (!b64) return;
      var fmt = /mp4/.test(mime) ? 'mp4' : (/webm/.test(mime) ? 'webm' : (/ogg/.test(mime) ? 'ogg' : 'wav'));
      DB.aiInvoke('asr', { audio: b64, format: fmt, sample_rate: '16000' }).then(function (r) {
        var t = (r && r.body && r.body.data && r.body.data.text) || '';
        if (!t || CAP.serverSaid[seq]) return;
        CAP.serverSaid[seq] = true;
        var before = (CAP.lastLumiLi && CAP.lastLumiLi.parentNode === historyEl) ? CAP.lastLumiLi : null;
        CAP.localLi[seq] = appendLine('me', t, before);
      }).catch(function () {});
    };
    try { fr.readAsDataURL(blob); } catch (e) {}
  }


  // iOS 自用包（WKWebView）暴露了原生音频桥，用来把 AVAudioSession 切到 playAndRecord，
  // 这样静音拨片打开时远端声音也能出来，蓝牙/听筒切换也由系统负责。
  function nativeAudio(cmd) {
    try {
      var mb = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.lumiAudio;
      if (mb) mb.postMessage({ cmd: cmd });
    } catch (e) { /* 浏览器里没有这个桥，忽略 */ }
  }

  // 麦克风电平（只读本地采集，不额外录音、不上传）
  var micRaf = 0, micCtx = null, micAnalyser = null;
  function startMicMeter() {
    if (!orbView || !S.mic || micAnalyser) return;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      micCtx = new AC();
      var src = micCtx.createMediaStreamSource(S.mic);
      micAnalyser = micCtx.createAnalyser();
      micAnalyser.fftSize = 512;
      micAnalyser.smoothingTimeConstant = 0.7;
      src.connect(micAnalyser);
      var buf = new Uint8Array(micAnalyser.frequencyBinCount);
      var tick = function () {
        if (!micAnalyser || !orbView) return;
        micAnalyser.getByteTimeDomainData(buf);
        var sum = 0;
        for (var i = 0; i < buf.length; i++) { var d = (buf[i] - 128) / 128; sum += d * d; }
        var rms = Math.sqrt(sum / buf.length);
        // 说话时大约 0.02–0.25，压缩成 0..1 并放大对小声的敏感度
        var lv = Math.min(1, Math.pow(rms * 5.2, 0.85));
        if (orbView.getState() !== 'speaking') orbView.setLevel(lv);
        micRaf = requestAnimationFrame(tick);
      };
      tick();
    } catch (e) { /* 电平表失败不影响通话 */ }
  }
  function stopMicMeter() {
    if (micRaf) { cancelAnimationFrame(micRaf); micRaf = 0; }
    micAnalyser = null;
    if (micCtx) { try { micCtx.close(); } catch (e) {} micCtx = null; }
  }

  var MSG = {
    login_required: '登录状态失效了，请重新登录后再试。',
    voice_forbidden: '实时对话还在内测，当前账号暂时用不了；其他练习不受影响。',
    session_busy: '还有一段对话正在结束，请等两三秒再开始。',
    budget_rejected: '今天的语音额度用完了，明天再试；普通练习不受影响。',
    provider_rejected: '语音服务暂时不可用，请稍后再试。',
    provider_unreachable: '连不上语音服务，检查一下网络再试。',
    server_not_configured: '服务端还没配置好，请联系管理员。',
    mic_denied: '没有麦克风权限。请在系统设置里允许 Lumi Words 使用麦克风。',
    mic_hint: '浏览器地址栏左侧的图标里可以重新允许麦克风。',
    network: '网络中断了，对话已经停下；网络恢复后点「开始对话」重新连接。'
  };

  function setNote(text) { noteEl.textContent = text; }

  // 连接分段计时：权限 / 换 SDP / 媒体连通 / 首音。出问题时能一眼看出卡在哪一段。
  var MARKS = {};
  function mark(name) {
    if (!S.t0 || MARKS[name] != null) return;
    MARKS[name] = Math.round(Date.now() - S.t0);
  }
  function stageLine() {
    var parts = [];
    if (MARKS.token != null) parts.push('登录 ' + (MARKS.token / 1000).toFixed(1) + 's');
    if (MARKS.mic != null) parts.push('麦克风 ' + (MARKS.mic / 1000).toFixed(1) + 's');
    if (MARKS.sdp != null) parts.push('换线 ' + (MARKS.sdp / 1000).toFixed(1) + 's');
    if (MARKS.media != null) parts.push('媒体 ' + (MARKS.media / 1000).toFixed(1) + 's');
    if (MARKS.audible != null) parts.push('可听 ' + (MARKS.audible / 1000).toFixed(1) + 's');
    if (MARKS.voice != null) parts.push('首音 ' + (MARKS.voice / 1000) .toFixed(1) + 's');
    return parts.length ? '连接分段 ' + parts.join(' · ') : '';
  }
  // 只读诊断：供本地自动化读取，不参与业务逻辑、不上传、不写库。
  window.A4VoiceTiming = function () {
    return {
      marks: Object.assign({}, MARKS),
      state: {
        starting: !!S.starting, connected: !!S.connected,
        mic: !!S.mic, pc: S.pc ? S.pc.connectionState : '',
        dc: S.dc ? S.dc.readyState : '', t0: S.t0 || 0
      }
    };
  };
  window.__a4Marks = MARKS;
  window.__a4Continue = { continueSession: continueSession };

  function startTimer() {
    stopTimer();
    S.elapsed = 0;
    timerEl.hidden = false;
    timerEl.textContent = '已聊 ' + fmt(S.totalElapsed);
    S.timer = setInterval(function () {
      S.elapsed += 1;
      timerEl.textContent = '已聊 ' + fmt(S.totalElapsed + S.elapsed);
      var left = MAX_SECONDS - S.elapsed;
      if (left === 60) setStatus('这一段还有 1 分钟，会自动无缝续上，不用你操作。', 'live');
      if (left <= 0) { continueSession(); }
    }, 1000);
  }
  function stopTimer() { if (S.timer) { clearInterval(S.timer); S.timer = null; } }

  function bindChannel(ch) {
    if (!ch) return;
    ch.onopen = function () { if (ch.label === 'oai-events') S.dc = ch; sendUpdate(); };
    ch.onclose = function () { /* 关闭由整体流程处理 */ };
    ch.onmessage = function (ev) {
      // 上游可能发字符串、Blob 或 ArrayBuffer；只认字符串会把字幕和状态全丢掉。
      function parse(text) {
        var e; try { e = JSON.parse(text); } catch (x) { return; }
        onEvent(e, ch);
      }
      var raw = ev.data;
      if (typeof raw === 'string') return parse(raw);
      if (raw && typeof raw.text === 'function') { raw.text().then(parse).catch(function () {}); return; }
      if (raw instanceof ArrayBuffer) {
        try { parse(new TextDecoder('utf-8').decode(raw)); } catch (x) {}
      }
    };
    if (ch.readyState === 'open') ch.onopen();
  }

  function send(obj) {
    if (S.dc && S.dc.readyState === 'open') S.dc.send(JSON.stringify(obj));
  }

  function speakingGuidance() {
    try {
      var D = window.LumiDifficulty;
      if (!D) return '';
      var lv = D.requestLevel(D.preference ? D.preference(null, 'speaking') : null) || 4;
      return D.guidance ? D.guidance('speaking', lv) : '';
    } catch (e) { return ''; }
  }

  function focusWordsLine() {
    try {
      var P = window.LumiPlan;
      if (!P || !P.focusWords) return '';
      var lv = 4;
      try { var D = window.LumiDifficulty; if (D && D.requestLevel) lv = D.requestLevel(D.preference ? D.preference(null, 'speaking') : null) || 4; } catch (e) {}
      var list = P.focusWords('speaking', lv, 4) || [];
      if (!list.length) return '';
      return 'If it fits naturally, work these words the learner is studying into the conversation: ' + list.join(', ') + '. Never force them or change the topic.';
    } catch (e) { return ''; }
  }

  function sendUpdate() {
    if (S.updateSent || !S.sessionReady) return;
    S.updateSent = true;
    var guide = speakingGuidance();
    var focusLine = focusWordsLine();
    var recall = RECALL.length
      ? ' Earlier in this lesson (keep continuity, do not repeat these questions): ' + RECALL.slice(-6).join(' | ') + '.'
      : '';
    send({
      type: 'session.update',
      session: {
        modalities: ['text', 'audio'],
        voice: 'Tina',
        turn_detection: { type: 'server_vad', silence_duration_ms: 700 },
        instructions: 'You are Lumi, a warm bilingual conversation partner for a Chinese learner of English. ' +
          'Always match the learner\'s language: if the learner speaks or writes Chinese, answer in natural spoken Chinese ' +
          '(1-2 short sentences) and add the English expression for the key phrase in brackets; ' +
          'if the learner speaks English, answer in short spoken English (1-2 sentences) and add one very short Chinese hint ' +
          'in brackets only when the learner seems stuck. ' +
          'Never insist on English-only, never say you cannot speak Chinese, and never answer a Chinese question in English only. ' +
          'Keep the conversation going with one simple question.' + (guide ? ' ' + guide : '') + (focusLine ? ' ' + focusLine : '') + recall
      }
    });
  }

  function onEvent(e) {
    notifyAvatar('event', e);
    var type = e.type;
    if (type === 'session.created') { S.sessionReady = true; sendUpdate(); return; }
    if (type === 'session.updated') { setStatus('可以开始说了。', 'live'); return; }
    if (type === 'input_audio_buffer.speech_started') { mark('speechStart'); setOrb('listening'); draftEl.textContent = ''; capStart(); return; }
    if (type === 'input_audio_buffer.speech_stopped') { setOrb('thinking'); capStop(); return; }
    if (type === 'conversation.item.input_audio_transcription.delta') {
      if (typeof scrollCaps === 'function') setTimeout(function () { scrollCaps(); }, 0);
      draftEl.textContent = (draftEl.textContent || '') + (e.delta || '');
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.completed') {
      var seq = CAP.seq;
      var said = e.transcript || draftEl.textContent || '';
      CAP.serverSaid[seq] = true;
      var localLi = CAP.localLi[seq];
      if (localLi && localLi.parentNode && said) {
        // 本地 ASR 先出来的话，用服务端版本覆盖，别出现两句
        var nodes = localLi.childNodes;
        if (nodes && nodes.length) nodes[nodes.length - 1].nodeValue = said;
      } else {
        appendLine('me', said);
      }
      draftEl.textContent = '';
      return;
    }
    if (type === 'response.created') { mark('responseCreated'); setOrb('speaking'); return; }
    if (type === 'response.audio.delta') {
      if (orbView) {
        var dl = String(e.delta || '');
        orbView.pulse(Math.min(1, dl.length / 2600));
      }
      if (MARKS.voice == null) {
        mark('voice');
        var line = stageLine();
        if (line) setDiag([line]);
      }
    }
    if (type === 'response.audio_transcript.delta') {
      draftEl.textContent = (draftEl.textContent || '') + (e.delta || '');
      return;
    }
    if (type === 'response.audio_transcript.done') {
      CAP.lastLumiLi = appendLine('lumi', e.transcript || draftEl.textContent || '') || CAP.lastLumiLi;
      draftEl.textContent = '';
      return;
    }
    if (type === 'response.done') {
      mark('responseDone');
      setOrb('live');
      var u = (e.response && e.response.usage) || {};
      var id = u.input_tokens_details || {}, od = u.output_tokens_details || {};
      S.usage.textIn += Number(id.text_tokens) || 0;
      S.usage.audioIn += Number(id.audio_tokens) || 0;
      S.usage.textOut += Number(od.text_tokens) || 0;
      S.usage.audioOut += Number(od.audio_tokens) || 0;
      return;
    }
    if (type === 'error') {
      var msg = (e.error && e.error.message) || '';
      var code = (e.error && e.error.code) || '';
      if (code === 'response_idle_timeout' || /idle_timeout|session was closed/i.test(msg)) {
        scheduleReconnect('空闲太久服务端关了会话，正在重新接上…');
        return;
      }
      if (/already active|conversation/i.test(msg)) return; // 可忽略的并发提示
      setNote('服务端提示：' + (msg || '未知错误'));
    }
  }

  async function token() {
    var t = await window.DB.auth.getAccessToken();
    if (!t) throw new Error('login_required');
    return t;
  }


  // App 内页面跑在 http://127.0.0.1，Edge Function 的 CORS 只放行线上域名，
  // 浏览器直连必然 Failed to fetch。原生壳注入 window.LumiNet 时改走 URLSession。
  // 所有 Supabase 调用（换 SDP/续租/中止/结算/名单查询）都必须走这里，
  // 否则一旦漏掉某个 fetch，就会出现「有的接口能用、语音永远连不上」。
  var NET = { mode: 'fetch', ok: 0, fail: 0, last: '' };
  function netMode() {
    return (window.LumiNet && typeof window.LumiNet.request === 'function') ? 'bridge' : 'fetch';
  }
  function netLabel() {
    if (NET.mode === 'bridge') {
      return '桥' + (window.LumiNet && window.LumiNet.version ? 'v' + window.LumiNet.version : '');
    }
    return '直连';
  }
  function shortErr(err) {
    if (!err) return '未知错误';
    var name = err.name || 'Error';
    var text = err.message || String(err);
    return (name + ': ' + text).slice(0, 180);
  }
  // 失败原因直接写在提示行：用户照着一张截图就能说清卡在哪一步，
  // 不用连 Mac 看 Console，也不用猜「网络中断了」到底是哪一段断了。
  function noteFailure(text) {
    NET.last = String(text || '').slice(0, 220);
    setNote('诊断：' + NET.last);
  }
  function makeRes(status, body, h, viaBridge) {
    var text0 = String(body == null ? '' : body);
    return {
      ok: status >= 200 && status < 300,
      status: status,
      viaBridge: !!viaBridge,
      headers: {
        get: function (k) {
          var v = (h || {})[String(k || '').toLowerCase()];
          return v == null ? null : v;
        }
      },
      text: function () { return Promise.resolve(text0); },
      json: function () {
        try { return Promise.resolve(JSON.parse(text0 || '{}')); }
        catch (e) { return Promise.resolve({}); }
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
  // 统一出口：桥优先；桥报错重试一次（偶发 TLS 抖动）；没有桥才退回 fetch。
  // silent=true 用于结算这类「失败也不该抢屏」的后台请求，免得覆盖真正的连接原因。
  async function netFetch(url, init, silent) {
    var o = init || {};
    NET.mode = netMode();
    if (NET.mode === 'fetch') {
      try {
        var r = await fetch(url, o);
        NET.ok++;
        return r;
      } catch (e) {
        NET.fail++;
        if (!silent) noteFailure('页面没有原生桥，浏览器直连被 CORS/网络拦住 · ' + shortErr(e));
        throw e;
      }
    }
    try {
      var res = await bridgeFetch(url, o, 25000);
      NET.ok++;
      return res;
    } catch (e1) {
      if (!silent) noteFailure(netLabel() + '请求失败（第 1 次）· ' + shortErr(e1) + '，正在重试');
      await new Promise(function (done) { setTimeout(done, 400); });
      try {
        var res2 = await bridgeFetch(url, o, 25000);
        NET.ok++;
        return res2;
      } catch (e2) {
        NET.fail++;
        if (!silent) {
          noteFailure(netLabel() + '请求失败（重试后仍失败）· ' + shortErr(e2) +
            ' · ' + String(url).replace(/^https?:\/\//, '').slice(0, 70));
        }
        throw e2;
      }
    }
  }
  var ICE_DIAG = '';
  function updateIceDiag(kinds) {
    var parts = [];
    ['host','srflx','prflx','relay'].forEach(function (k) { if (kinds[k]) parts.push(k + ':' + kinds[k]); });
    ICE_DIAG = parts.length ? '候选 ' + parts.join(' ') : '候选 无';
    setDiag([ICE_DIAG]);
  }


  // 百炼返回的 Answer SDP 把 a=setup / ice-ufrag / ice-pwd / fingerprint / candidate 写在「会话层」，
  // 而浏览器要求这些属性只能出现在 m= 段内，直接 setRemoteDescription 会抛
  // 「Failed to parse SessionDescription. a=setup:passive Invalid SDP line」，连接就永远建不起来。
  // 这里把会话层的媒体属性下放到各 m 段（段内已有同名属性的丢弃），其余原样保留。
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
      // 早发出、早连通：拿到公网候选（srflx/relay）后最多再等 0.65 秒就发 offer，
  // 不再死等 6.5 秒；手机网络确实慢时也有 1.8 秒硬上限兜底。
      setTimeout(finish, 1800);
      var t0 = Date.now();
      var publicSeen = 0;
      pc.addEventListener('icegatheringstatechange', function () { if (pc.iceGatheringState === 'complete') finish(); });
      pc.addEventListener('icecandidate', function (e) {
        if (!e.candidate) return finish();
        var c = String(e.candidate.candidate || '');
        if (/ typ (srflx|relay)/.test(c)) {
          publicSeen = publicSeen || Date.now();
          var wait = Math.max(0, 650 - (Date.now() - publicSeen));
          setTimeout(finish, wait);
        }
      });
    });
  }

  async function start() {
    if (S.starting || S.connected) return;
    S.starting = true;
    setButtons(true);
    // 连接过程分阶段提示：慢的时候用户能看出卡在哪一步，而不是干等一个「正在连接…」
    S.t0 = Date.now();
    mark('click');
    NET.last = '';
    S.failStage = '';
    // 每轮开始清掉上一轮的失败行，但保留启动时的「已登录 / 语音已开通」信息
    DIAG = DIAG.filter(function (x) { return x.indexOf('失败') < 0 && x.indexOf('诊断') < 0; });
    setDiag([]);
    setStatus('正在连接…', 'connecting');
    setNote('第一次会请求麦克风权限。');
    stopTick();
    S.tick = setInterval(function () {
      if (!S.starting) { stopTick(); return; }
      var sec = Math.round((Date.now() - S.t0) / 100) / 10;
      setStatus('正在连接… ' + sec.toFixed(1) + ' 秒' + (sec > 6 ? '（网络有点慢，继续等）' : ''), 'connecting');
    }, 300);
    try {
      // 先确认页面真的有麦克风接口：iOS 里如果不是安全上下文（比如被塞进非回环地址），
      // mediaDevices 直接缺失，而这个错误原来会一路被报成「网络中断了」。
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('no_mediadevices');
      }
      // 登录换 token 与麦克风授权互不依赖，并行做能把首连时间砍掉一半
      var jwtP = token();
      mark('jwtStart');
      var micP = Promise.race([
        navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
        }),
        new Promise(function (_, rej) {
          setTimeout(function () { rej(new Error('mic_timeout')); }, 10000);
        })
      ]);
      mark('micStart');
      micP.catch(function () {});   // 避免 mic 先失败时出现未处理的 rejection
      var jwt = await jwtP;
      mark('token');
      S.mic = await micP;
      mark('mic');
      startMicMeter();
      nativeAudio('start');
      iosAudioKeepAlive(true);   // 必须在点击后的手势链里调用，iOS 才认
    } catch (err) {
      S.starting = false; setButtons(false);
      stopTick();
      var code = err && err.message;
      var timedOut = code === 'mic_timeout';
      var denied = timedOut || (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError'));
      var iosHint = /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
      // 三种情况原来全报「网络中断了」，用户被误导去查网络，其实一步都没走到网络上。
      if (code === 'login_required') {
        setStatus(MSG.login_required, 'idle');
        noteFailure('登录态没读到（token() 为空），跟网络无关 · 传输 ' + netLabel());
        return;
      }
      if (code === 'no_mediadevices') {
        setStatus('这个页面拿不到麦克风接口，没法通话。', 'idle');
        noteFailure('navigator.mediaDevices 不存在 · secure=' + (window.isSecureContext ? 1 : 0) +
          ' · ' + String(location.origin || ''));
        return;
      }
      if (denied) {
        setStatus(timedOut
          ? '没拿到麦克风：系统没有弹出授权，也没有给声音。请点地址栏左侧的图标允许麦克风后再试。'
          : MSG.mic_denied, 'idle');
        setNote(iosHint
          ? '打开 设置 → Safari → 麦克风，选「允许」；从主屏打开的 App 则在 设置 → Lumi Words 里打开。'
          : MSG.mic_hint);
        return;
      }
      setStatus(MSG.network, 'idle');
      noteFailure('启动失败（登录 或 麦克风阶段）· ' + shortErr(err));
      return;
    }

    // STUN 决定能不能在 NAT 后面拿到 srflx 候选：手机在国内网络直连 Google 的 STUN 常被拦，
    // 所以优先用国内可达的公共 STUN，Google 只做兜底。
    var pc = new RTCPeerConnection({
      iceServers: [
        { urls: ['stun:stun.qq.com:3478', 'stun:stun.miwifi.com:3478'] },
        { urls: ['stun:stun.chat.bilibili.com:3478', 'stun:stun.l.google.com:19302'] }
      ],
      iceCandidatePoolSize: 2
    });
    S.pc = pc;
    mark('pc');
    var remoteStream = new MediaStream();
    pc.ontrack = function (ev) {
      if (ev.track.kind === 'audio') {
        remoteStream.addTrack(ev.track);
        remoteEl.srcObject = remoteStream;
        notifyAvatar('attach', remoteStream);
        remoteEl.play().catch(function () { setNote('点一下页面任意位置即可听到声音。'); });
      }
    };
    pc.ondatachannel = function (ev) { bindChannel(ev.channel); };
    var iceKinds = {};
    pc.onicecandidate = function (ev) {
      if (!ev.candidate) { updateIceDiag(iceKinds); return; }
      var c = String(ev.candidate.candidate || '');
      var m = / typ (\w+)/.exec(c);
      if (m) { iceKinds[m[1]] = (iceKinds[m[1]] || 0) + 1; }
    };
    bindChannel(pc.createDataChannel('oai-events'));

    var tx = pc.addTransceiver(S.mic.getAudioTracks()[0], { direction: 'sendrecv' });
    S.sender = tx.sender;

    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'connected') {
        S.connected = true; S.starting = false;
        try {
          window.LumiVoiceActive = true;
          if (!S.greeted) { S.greeted = true; if (window.Sound) window.Sound.connect(); }
        } catch (e) {}
        mark('media');
        setStatus('可以开始说了。', 'live');
        setNote('说完停一下就好，不用点任何按钮。');
        startTimer();
        S.reconnects = 0;
        startRenew();
        var sl = stageLine();
        if (sl) setDiag([sl]);
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        if ((S.connected || S.starting) && !S.closing) {
          var noSrflx = ICE_DIAG && ICE_DIAG.indexOf('srflx') < 0 && ICE_DIAG.indexOf('relay') < 0;
          setDiag([noSrflx ? '连接失败（只拿到内网候选，可能被运营商 NAT 拦了）' : '连接失败']);
          scheduleReconnect(MSG.network);
        }
      }
    };

    try {
      var offer = await pc.createOffer();
      mark('offer');
      await pc.setLocalDescription(offer);
      await waitIce(pc);
      mark('ice');
      S.lease = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
        : '00000000-0000-4000-8000-' + String(Date.now()).slice(-12);
      mark('postStart');
      S.failStage = 'sdp-exchange';
      var res = await postSdp(jwt, pc.localDescription.sdp);
      mark('postDone');
      if (!res.ok) {
        // 把状态码 + 服务端 error + 原文片段留在诊断行：CORS、额度、鉴权、
        // 服务端没配好这几种情况以前都塌成一句「网络中断了」，没法区分。
        var raw = '';
        try { raw = await res.text(); } catch (x) {}
        var data = {};
        try { data = JSON.parse(raw || '{}'); } catch (x) {}
        var key = String((data && data.error) || '');
        var detail = netLabel() + ' HTTP ' + res.status + (key ? ' ' + key : '') +
          (!key && raw ? ' ' + raw.slice(0, 100) : '');
        noteFailure('换 SDP 被拒 · ' + detail);
        throw new Error(MSG[key] ? key : 'provider_rejected');
      }
      var maxSec = Number(res.headers.get('X-A4-Max-Seconds'));
      if (maxSec > 0) MAX_SECONDS = Math.min(MAX_SECONDS, maxSec);
      var answer = normalizeAnswer(await res.text());
      mark('answer');
      try {
        await pc.setRemoteDescription({ type: 'answer', sdp: answer });
      } catch (sdpErr) {
        // 万一格式还是被拒，至少把原因写进诊断行和提示行，而不是只显示「连不上」
        var sdpMsg = (sdpErr && sdpErr.message ? sdpErr.message : String(sdpErr));
        S.failStage = 'sdp-parse';
        setDiag(['换线失败：' + sdpMsg]);
        noteFailure('Answer SDP 被 WebRTC 拒收 · ' + sdpMsg.slice(0, 120) +
          ' · ' + netLabel() + ' 长度 ' + answer.length);
        throw sdpErr;
      }
      mark('sdp');
      stopTick();
      var cost = S.t0 ? ((Date.now() - S.t0) / 1000).toFixed(1) + ' 秒' : '';
      setStatus('已连上' + (cost ? '（' + cost + '）' : '') + '，正在准备老师…', 'connecting');
    } catch (err) {
      S.starting = false;
      stopTick();
      var code = err && err.message;
      // 主状态行必须说人话、而且必须区分阶段：用户只看这一行，
      // 全都写「网络中断了」等于什么都没说，还会把人引去查网络。
      var msg = MSG[code];
      if (!msg) {
        if (S.failStage === 'sdp-parse') msg = '语音服务回的线路信息对不上（不是网络问题），我们已经在查。';
        else if (S.failStage === 'sdp-exchange') msg = '换线请求没走通，稍后再点一次试试。';
        else msg = MSG.network;
      }
      setStatus(msg, 'idle');
      // 关键：这里绝对不能清空提示行。上一行往往就是唯一的失败原因
      // （换 SDP 的 HTTP 状态码 / WebRTC 拒收原文），清掉就只剩「网络中断了」。
      if (!NET.last) noteFailure('连接失败 · ' + shortErr(err) + ' · 卡在 ' + (stageLine() || '未知阶段'));
      else setNote('诊断：' + NET.last);
      var stuckAt = S.failStage;
      stop(true);
      // 换线失败不再以一句「网络中断了」收场：安装版里自动落到逐句对话，
      // 让用户还能练口语（ASR / 文本回复 / TTS 都是普通请求，过原生桥就能跑）。
      var blockFallback = /login_required|voice_forbidden|budget|month_limit|daily_limit|402/.test(
        String(code || '') + ' ' + String(NET.last || ''));
      if (!blockFallback && dialogAvailable()) {
        setStatus(msg + ' 已切到逐句对话。', 'connecting');
        startDialog(stuckAt ? ('实时语音卡在 ' + stuckAt) : '实时语音没连上');
      }
    }
  }

  // ── 逐句对话（实时语音的 HTTP 兜底）───────────────────────────
  // 实时语音要换 SDP；桥、服务商、鉴权任何一环不通，整段就作废。
  // 逐句对话只发 ASR / 文本回复 / TTS 三个普通请求（都走 DB.aiInvoke → 原生桥），
  // 因此能保证用户在最坏情况下也真的说得上话。
  var DLG = window.A4Dialog || null;
  function dlgWire() {
    if (!DLG || typeof DLG.hook !== 'function') return;
    DLG.hook({
      onStatus: function (text, state) { setStatus(text, state); },
      onNote: function (text) { setNote(text); },
      onOrb: function (state) { setOrb(state); },
      onDiag: function (text) { setDiag([String(text || '').slice(0, 160)]); },
      onLine: function (who, text) { appendLine(who === 'lumi' ? 'lumi' : 'me', text); }
    });
  }
  function dialogAvailable() {
    return !!(DLG && typeof DLG.available === 'function' && DLG.available());
  }
  function startDialog(reason) {
    if (!dialogAvailable()) return Promise.resolve(false);
    dlgWire();
    S.starting = false;
    S.dialogMode = true;
    setButtons(true);
    startTimer();
    setStatus('逐句对话已开始：说一句，Lumi 回一句。', 'connecting');
    // 提示行必须保留实时语音那一条原始原因：那往往是唯一可复现的证据。
    setNote('实时语音没连上，已切到逐句对话（' + String(reason || '').slice(0, 60) + '）。' +
      (NET.last ? '诊断：' + NET.last : ''));
    return DLG.start({ level: 4, audioEl: document.getElementById('a4TtsAudio') })
      .then(function () { return true; })
      .catch(function (e) {
        S.dialogMode = false;
        stopTimer();
        setButtons(false);
        var why = String((e && e.message) || e).slice(0, 100);
        setStatus('逐句对话也起不来：' + why, 'idle');
        setNote('诊断：逐句对话启动失败（' + why + '）' + (NET.last ? '；实时语音原始诊断：' + NET.last : ''));
        return false;
      });
  }
  // 便于真机自测 / 手工切换
  window.A4DialogStart = function () { return startDialog('手动切换'); };
  window.A4DialogState = function () { return (DLG && DLG.state) ? DLG.state() : null; };

  // 上一次会话没有正常结束（关页面/断网/切后台）时，服务端会先回 409；
  // 这里自动等一会儿重试，并把状态写成「上一段对话正在收尾」，而不是丢一句「连不上」。
  async function postSdp(jwt, sdpBody) {
    var waits = [1200, 1800, 2500];
    var attempt = 0;
    for (;;) {
      var r = await netFetch(ENDPOINT + '?requestId=' + encodeURIComponent(S.lease), {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp', Authorization: 'Bearer ' + jwt },
        body: sdpBody
      });
      if (r.status !== 409 || attempt >= waits.length) return r;
      setStatus(MSG.session_busy, 'connecting');
      await new Promise(function (done) { setTimeout(done, waits[attempt++]); });
    }
  }

  function stopTick() {
    if (S.tick) { clearInterval(S.tick); S.tick = null; }
  }

  // 每 90 秒续一次租约：服务端顺手查本月剩余额度，不足 0.01 元就拒绝，客户端立刻收尾。
  function startRenew() {
    stopRenew();
    S.renewTimer = setInterval(function () {
      if (!S.lease) return;
      var lease = S.lease;
      token().then(function (jwt) {
        return netFetch(ENDPOINT + '?action=renew', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({ leaseId: lease })
        });
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.ok && data && data.ok) return;
          var code = String((data && data.error) || 'network');
          setNote(MSG[code] || MSG.network);
          stop(false);
        });
      }).catch(function () { /* 单次续租失败先不打断，下一轮再试 */ });
    }, 90000);
  }
  function stopRenew() { if (S.renewTimer) { clearInterval(S.renewTimer); S.renewTimer = null; } }

  // 服务端会因为「5 分钟没有生成回复」主动关会话（response_idle_timeout），
  // 网络抖动也会把 Transceiver 打断。两者都做透明重连，最多 3 次，字幕与用量不清空。
  function scheduleReconnect(reasonText) {
    if (S.closing || !S.lease) return;
    if (S.reconnects >= 3) { setNote(reasonText || '连接断开，请重新开始。'); stop(false); return; }
    S.reconnects += 1;
    var lease = S.lease;
    stopRenew();
    try { if (S.pc) S.pc.close(); } catch (e) {}
    stopMicMeter();
    nativeAudio('stop');
    try { if (S.mic) S.mic.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    S.pc = null; S.mic = null; S.dc = null; S.connected = false; S.sessionReady = false;
    S.updateSent = false; S.starting = false; S.lease = null;
    token().then(function (jwt) {
      return netFetch(ENDPOINT + '?action=abort', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt },
        body: JSON.stringify({ leaseId: lease })
      });
    }).catch(function () {});
    var wait = Math.min(4000, 400 * Math.pow(2, S.reconnects - 1));
    setStatus('连接断了一下，正在自动接回（第 ' + S.reconnects + '/3 次）…', 'connecting');
    stopTimer();
    setTimeout(function () { start(); }, wait);
  }


  // ---------- 结束小结（纯本地 + 现有词库，不调用 AI） ----------
  var STOP = {};
  ('a,an,the,i,me,my,you,your,he,she,it,we,they,us,them,and,or,but,so,because,if,when,while,that,this,these,those,'
    + 'is,am,are,was,were,be,been,being,do,does,did,have,has,had,will,would,can,could,shall,should,may,might,must,'
    + 'not,no,yes,ok,okay,well,very,really,just,also,too,then,than,there,here,what,which,who,whom,whose,how,why,'
    + 'about,for,with,without,from,into,onto,in,on,at,to,of,off,by,as,up,down,out,over,under,again,before,after,'
    + 'good,great,nice,like,want,know,think,say,tell,ask,get,got,go,went,come,came,make,made,take,took,see,saw,look,'
    + 'today,now,later,maybe,please,thanks,thank,hello,hi,yeah,yep,nope,sure,one,two,three,thing,things,lot,'
    + 'a.m,p.m,lumi,teacher,english,practice,practise,learn,learning,study,speak,speaking,say,saying').split(',').forEach(function (w) { STOP[w] = 1; });

  function candidates() {
    var seen = {}, out = [];
    S.said.forEach(function (line) {
      String(line).toLowerCase().replace(/[^a-z'\-\s]/g, ' ').split(/\s+/).forEach(function (w) {
        w = w.replace(/^['\-]+|['\-]+$/g, '');
        if (w.length < 4 || w.length > 20 || STOP[w] || seen[w]) return;
        seen[w] = 1; out.push(w);
      });
    });
    return out.slice(0, 40);
  }

  function sumHtml(words, turns) {
    var mm = Math.floor(S.elapsed / 60), ss = S.elapsed % 60;
    var h = '<p class="a4-sum-line">说了 ' + turns + ' 轮，用时 ' + mm + ' 分 ' + ss + ' 秒。</p>';
    if (!words.length) {
      h += '<p class="a4-sum-line muted">这一段没有出现新的、和词库里对得上的词。多说几句、用上刚学的词，这里就会有可收藏的内容。</p>';
      return h;
    }
    h += '<p class="a4-sum-line">对话里可以用起来的词（来自真实词库）：</p><p class="a4-sum-chips">';
    words.forEach(function (w) {
      h += '<span class="a4-sum-chip" title="' + (w.meaning || '').replace(/"/g, '&quot;') + '">' + w.word + '</span>';
    });
    h += '</p>';
    return h;
  }

  async function summarize(turns) {
    var box = document.getElementById('a4Sum');
    var body = document.getElementById('a4SumBody');
    var saveBtn = document.getElementById('a4SumSave');
    if (!box || !body) return;
    box.hidden = false;
    body.innerHTML = '<p class="a4-sum-line muted">正在对照词库…</p>';
    if (saveBtn) saveBtn.hidden = true;
    var found = [];
    var list = candidates();
    for (var i = 0; i < list.length && found.length < 8 && i < 14; i++) {
      try {
        var r = await window.DB.rpc('word_lookup', { p_word: list[i] });
        if (r && r.ok && r.word_id) found.push({ word: r.word, meaning: r.meaning || '', word_id: r.word_id });
      } catch (e) { /* 忽略单个查询失败 */ }
    }
    body.innerHTML = sumHtml(found, turns);
    if (saveBtn && found.length) {
      saveBtn.hidden = false;
      saveBtn.onclick = async function () {
        saveBtn.disabled = true;
        saveBtn.textContent = '正在收…';
        try {
          var book = await window.DB.rpc('create_personal_wordbook', { p_title: '对话生词' });
          var id = book && (book.id || book.book_id);
          if (!id) throw new Error('no_book');
          var res = await window.DB.rpc('add_personal_book_words', {
            p_book_id: id,
            p_words: found.map(function (x) { return x.word; })
          });
          saveBtn.textContent = '已收进「对话生词」';
          setNote('已收进个人词书「对话生词」，可以在「自由练习」里选它复习。');
          if (res && res.added != null) setNote('已收进「对话生词」（新增 ' + res.added + ' 个词），可以在「自由练习」里选它复习。');
        } catch (e) {
          saveBtn.disabled = false;
          saveBtn.textContent = '收进词书';
          setNote('收进词书失败，稍后再试。');
        }
      };
    }
  }

  // 一段的服务端租约到点后，静默续下一段：不结束对话、不清字幕，也不要求用户再点开始。
  function continueSession() {
    if (S.closing || S.continuations >= 8) {
      if (S.continuations >= 8) setStatus('已经聊了很久，先休息一下。点「开始对话」可以继续。', 'idle');
      return;
    }
    S.continuations += 1;
    S.totalElapsed += S.elapsed;
    S.keepTranscript = true;
    setStatus('正在无缝续上，稍等一下…', 'connecting');
    stop(true);
    setTimeout(function () { start(); }, 1300);
  }

  function stop(silent) {
    notifyAvatar('reset');
    iosAudioKeepAlive(false);
    capStop();
    CAP.serverSaid = {};
    CAP.localLi = {};
    CAP.lastLumiLi = null;
    if (S.dialogMode) {
      S.dialogMode = false;
      try { if (DLG && DLG.stop) DLG.stop('turn'); } catch (e) {}
    }
    var wasOpen = S.lease;
    var seconds = S.elapsed;
    S.closing = true;
    stopRenew();
    stopTimer();
    stopTick();
    S.starting = false;
    stopMicMeter();
    nativeAudio('stop');
    try { if (S.mic) S.mic.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    try { if (S.pc) S.pc.close(); } catch (e) {}
    S.pc = null; S.mic = null; S.dc = null; S.connected = false; S.sessionReady = false;
    S.updateSent = false; S.starting = false;
    try { window.LumiVoiceActive = false; if (window.Sound) window.Sound.disconnect(); } catch (e) {}
    S.lease = null;
    setButtons(false);
    if (!silent) setStatus('已结束。点「开始对话」再来一段。', 'idle');
    setOrb('idle');
    timerEl.hidden = true;
    setTimeout(function () { S.closing = false; }, 1200);
    if (!silent && S.said.length) {
      var turns = Math.min(S.said.length, S.heard.length);
      try { summarize(turns); } catch (e) {}
    }
    if (wasOpen) {
      // 结算：服务端按真实用量扣费并释放租约；失败也不影响本地体验
      token().then(function (jwt) {
        return netFetch(ENDPOINT + '?action=settle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({ leaseId: wasOpen, seconds: seconds, usage: S.usage })
        }, true);
      }).catch(function () {});
    }
  }


  var DIAG = [];
  function setDiag(parts) {
    DIAG = DIAG.filter(function (x) { return parts.indexOf(x) < 0; }).concat(parts);
    var el = document.getElementById('a4Ver');
    if (!el) return;
    el.textContent = [cfg.APP_VERSION || ''].concat(DIAG).filter(Boolean).join(' · ');
  }

  function showUpdateHint() {
    var el = document.getElementById('a4Ver');
    if (!el) return;
    el.textContent = (cfg.APP_VERSION ? cfg.APP_VERSION + ' · ' : '') + '语音打不开？点这里更新缓存';
    el.classList.add('warn');
  }

  // 旧 Service Worker 缓存会让手机一直停在老页面：给一个手动更新的入口。
  (function bindVersion() {
    var el = document.getElementById('a4Ver');
    if (!el) return;
    setDiag([]);
    el.addEventListener('click', async function () {
      try {
        if (navigator.serviceWorker) {
          var regs = await navigator.serviceWorker.getRegistrations();
          for (var i = 0; i < regs.length; i++) await regs[i].unregister();
        }
        if (window.caches) {
          var keys = await caches.keys();
          for (var j = 0; j < keys.length; j++) await caches.delete(keys[j]);
        }
      } catch (e) {}
      location.reload();
    });
  })();

  startBtn.addEventListener('click', function () {
    if (S.dialogMode) { try { stop(true); } catch (e) {} }
    notifyAvatar('arm');
    // 用户主动开始新的一段：清空上一段字幕；连续续段走 continueSession()，不会走这里
    S.said = []; S.heard = [];
    S.reconnects = 0; S.elapsed = 0; S.greeted = false; S.continuations = 0; S.totalElapsed = 0;
    var box0 = document.getElementById('a4Sum');
    if (box0) box0.hidden = true;
    start();
  });
  endBtn.addEventListener('click', function () { stop(false); });
  // 调试钩子：只在 ?a4debug=1 时挂上，用来在测试里驱动「我」这一侧的字幕补齐。
  if (/[?&]a4debug=1/.test(location.search)) {
    window.__a4dbg = {
      cap: CAP,
      startWith: function (stream) { S.mic = stream; capStart(); },
      stopCap: capStop,
      setServerSaid: function (seq) { CAP.serverSaid[seq] = true; }
    };
  }

  clearBtn.addEventListener('click', function () {
    historyEl.innerHTML = ''; draftEl.textContent = '';
    CAP.serverSaid = {}; CAP.localLi = {}; CAP.lastLumiLi = null;
  });

  // 启动自检：登录 + 灰度名单
  (async function boot() {
    try {
      var uid = await window.DB.auth.getUserId();
      if (!uid) {
        setStatus('还没登录，去登录后再回来。', 'idle');
        startBtn.disabled = true;
        var a = document.createElement('a');
        a.href = 'login.html?next=a4-voice.html';
        a.textContent = '去登录';
        a.className = 'btn';
        startBtn.parentNode.insertBefore(a, startBtn.nextSibling);
        return;
      }
      setDiag(['已登录 ' + String(uid).slice(0, 8)]);
      var jwt = await token();
      function askAccess() {
        // 也走统一出口：App 里这段以前用裸 fetch，查询必然被 CORS 拦，
        // 于是每次进页面都显示「权限查询失败」，看着像没开通。
        return netFetch(SUPABASE_URL + '/rest/v1/rpc/voice_access', {
          method: 'POST',
          headers: { apikey: ANON_KEY, Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
          body: '{}'
        });
      }
      var res = await askAccess();
      if (!res.ok) { await new Promise(function (r) { setTimeout(r, 400); }); res = await askAccess(); }
      var access = {};
      try { access = await res.json(); } catch (e) { access = {}; }
      // 只有服务端明确说「不在名单」才拦；网络抖动/接口异常不拦，真正的拦截在边缘函数里。
      setDiag([res.ok ? (access && access.allowed === false ? '语音未开通' : '语音已开通') : ('权限查询失败（HTTP ' + res.status + '）')]);
      if (res.ok && access && access.allowed === false) {
        setStatus(MSG.voice_forbidden, 'idle');
        startBtn.disabled = true;
        showUpdateHint();
        return;
      }
      setStatus('准备好了。点「开始对话」，允许麦克风后直接说话。', 'idle');
    } catch (err) {
      setStatus('准备好了。点「开始对话」试试。', 'idle');
    }
  })();

  // 手动自检：长按底部版本号那一行 1 秒就会跑一遍，结果写在同一行诊断里。
  // 手机上没有控制台，这一行就是唯一能带回来的证据，所以每一项都要短。
  async function runSelfTest() {
    var out = [];
    function mark2(cond, yes, no) { return cond ? yes : no; }
    NET.mode = netMode();
    out.push('桥' + mark2(NET.mode === 'bridge',
      '✓' + ((window.LumiNet && window.LumiNet.version) ? 'v' + window.LumiNet.version : ''),
      '✗（走浏览器直连）'));
    out.push('安全上下文' + mark2(window.isSecureContext, '✓', '✗'));
    out.push('WebRTC' + mark2(!!window.RTCPeerConnection, '✓', '✗'));
    out.push('麦克风接口' + mark2(!!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia), '✓', '✗'));
    var recMime = '';
    try {
      if (window.MediaRecorder) {
        var cands = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
        for (var ci = 0; ci < cands.length; ci++) {
          if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(cands[ci])) { recMime = cands[ci]; break; }
        }
        out.push('录音' + (recMime ? '✓' + recMime.replace('audio/', '').replace(';codecs=opus', '') : '✗格式都不支持'));
      } else {
        out.push('录音✗没有MediaRecorder');
      }
    } catch (e) { out.push('录音✗'); }
    // 桥到底通不通：只用 anon key 打一个不需要登录的接口，跟登录态无关。
    try {
      var r0 = await netFetch(SUPABASE_URL + '/rest/v1/', {
        method: 'GET',
        headers: { apikey: ANON_KEY, Accept: 'application/json' }
      }, true);
      out.push('桥连通 HTTP' + r0.status);
    } catch (e) {
      out.push('桥连通✗ ' + shortErr(e).slice(0, 40));
    }
    try {
      var jwt = await token();
      out.push('登录' + mark2(!!jwt, '✓', '✗'));
      if (jwt) {
        var r1 = await netFetch(SUPABASE_URL + '/rest/v1/rpc/voice_access', {
          method: 'POST',
          headers: { apikey: ANON_KEY, Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
          body: '{}'
        });
        var a = {};
        try { a = await r1.json(); } catch (e) {}
        out.push('名单 HTTP' + r1.status + (a && a.allowed === false ? ' 未开通' : ''));
        var r2 = await netFetch(ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/sdp', Authorization: 'Bearer ' + jwt },
          body: 'v=0\r\n'
        });
        var raw = '';
        try { raw = String(await r2.text()).slice(0, 48); } catch (e) {}
        out.push('换线接口 HTTP' + r2.status + (raw ? ' ' + raw.replace(/\s+/g, ' ') : ''));
      }
    } catch (e) {
      out.push('请求失败 ' + shortErr(e).slice(0, 70));
    }
    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        var stream = await Promise.race([
          navigator.mediaDevices.getUserMedia({ audio: true }),
          new Promise(function (_, rej) { setTimeout(function () { rej(new Error('mic_timeout')); }, 6000); })
        ]);
        out.push('麦克风✓');
        // 顺手量一下真实电平：iOS 上 AudioContext 若被挂起，电平会恒为 0，
        // 逐句对话就会退化成「定时收尾」——这一项能直接看出是不是这种情形。
        var lv = -1;
        try {
          var AC = window.AudioContext || window.webkitAudioContext;
          if (AC) {
            var ac = new AC();
            if (ac.state === 'suspended' && ac.resume) { try { ac.resume(); } catch (e) {} }
            var src2 = ac.createMediaStreamSource(stream);
            var an2 = ac.createAnalyser();
            an2.fftSize = 1024;
            src2.connect(an2);
            var buf2 = new Uint8Array(an2.fftSize);
            for (var li = 0; li < 6; li++) {
              await new Promise(function (r) { setTimeout(r, 100); });
              an2.getByteTimeDomainData(buf2);
              var sum2 = 0;
              for (var bi = 0; bi < buf2.length; bi++) { var dv = (buf2[bi] - 128) / 128; sum2 += dv * dv; }
              var rr = Math.sqrt(sum2 / buf2.length);
              if (rr > lv) lv = rr;
            }
            try { if (ac.close) ac.close(); } catch (e) {}
          }
        } catch (e) {}
        out.push('电平 ' + (lv < 0 ? '读不到' : lv.toFixed(3) + (lv <= 0.0001 ? '（静音/挂起）' : '')));
        try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      }
    } catch (e) {
      out.push('麦克风✗ ' + shortErr(e).slice(0, 40));
    }
    var line = '自检：' + out.join(' · ');
    setDiag([line]);
    setNote('自检结果写在这一页最下面一行，截图发我就能定位。');
    try { console.log('[A4 selftest]', line); } catch (e) {}
    return line;
  }
  window.A4VoiceSelfTest = runSelfTest;
  (function bindSelfTest() {
    var el = document.getElementById('a4Ver');
    if (!el) return;
    var timer = null;
    var justPressed = false;
    function arm() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () {
        timer = null;
        justPressed = true;
        setTimeout(function () { justPressed = false; }, 1500);
        runSelfTest();
      }, 900);
    }
    function disarm() { if (timer) { clearTimeout(timer); timer = null; } }
    el.addEventListener('touchstart', arm, { passive: true });
    el.addEventListener('touchend', disarm);
    el.addEventListener('touchcancel', disarm);
    el.addEventListener('mousedown', arm);
    el.addEventListener('mouseup', disarm);
    el.addEventListener('mouseleave', disarm);
    // 长按之后浏览器还会补一次 click，这里吃掉它，别顺带把缓存清了并重载
    document.addEventListener('click', function (ev) {
      if (!justPressed) return;
      justPressed = false;
      if (el.contains(ev.target)) { ev.stopPropagation(); ev.preventDefault(); }
    }, true);
  })();

  window.addEventListener('pagehide', function () { if (S.lease) stop(true); });

  /* App 切到后台（锁屏、切应用）时 iOS 不会触发 pagehide，
   * 但麦克风与 WebRTC 会被系统掐断，留着的租约就会让下次「开始对话」撞上 409。
   * 所以隐藏超过 20 秒就主动收尾（结算 + 释放租约），回到前台时提示重新开始。 */
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (!S.lease) return;
      if (S.hideTimer) clearTimeout(S.hideTimer);
      S.hideTimer = setTimeout(function () {
        S.hideTimer = null;
        if (S.lease) { stop(true); setStatus('你离开了 App，这段对话已经结束。点「开始对话」可以再来一段。', 'idle'); }
      }, 20000);
    } else if (S.hideTimer) {
      clearTimeout(S.hideTimer);
      S.hideTimer = null;
    }
  });
})();