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
    pc: null, dc: null, mic: null, sender: null, lease: null,
    connected: false, starting: false, sessionReady: false, updateSent: false,
    reconnects: 0, closing: false, renewTimer: null, nudgeTimer: null,
    audioEl: null, hooks: {}, draft: '', say: [], last: null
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
      setTimeout(finish, 1800);
      var publicSeen = 0;
      pc.addEventListener('icegatheringstatechange', function () { if (pc.iceGatheringState === 'complete') finish(); });
      pc.addEventListener('icecandidate', function (e) {
        if (!e.candidate) return finish();
        var c = String(e.candidate.candidate || '');
        if (/ typ (srflx|relay)/.test(c)) {
          publicSeen = publicSeen || Date.now();
          setTimeout(finish, Math.max(0, 650 - (Date.now() - publicSeen)));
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
        'Always match the learner\'s language: if the learner speaks or writes Chinese, answer in natural spoken Chinese ' +
        '(1-2 short sentences) and add the English expression for the key phrase in brackets; ' +
        'if the learner speaks English, answer in short spoken English (1-2 sentences) and add one very short Chinese hint ' +
        'in brackets only when the learner seems stuck. ' +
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
    send({
      type: 'session.update',
      session: {
        modalities: ['text', 'audio'],
        voice: 'Tina',
        turn_detection: { type: 'server_vad', silence_duration_ms: 700 },
        input_audio_transcription: { model: 'whisper-1' },
        instructions: instructionsText()
      }
    });
  }

  function bindChannel(ch) {
    ch.onopen = function () { if (ch.label === 'oai-events') { S.dc = ch; sendUpdate(); } };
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

  function rawEvent(e) {
    try { if (typeof S.hooks.onEvent === 'function') S.hooks.onEvent(e); } catch (err) {}
  }

  function onEvent(e) {
    rawEvent(e);
    var type = e.type;
    if (type === 'session.created') { S.sessionReady = true; sendUpdate(); return; }
    if (type === 'session.updated') { hook('onStatus', '可以开始说了。', 'live'); return; }
    if (type === 'input_audio_buffer.speech_started') { S.draft = ''; hook('onDraft', ''); hook('onStatus', '在听你说…', 'listening'); return; }
    if (type === 'input_audio_buffer.speech_stopped') { hook('onStatus', 'Lumi 在想…', 'thinking'); return; }
    if (type === 'conversation.item.input_audio_transcription.delta') {
      S.draft = (S.draft || '') + (e.delta || '');
      hook('onDraft', S.draft);
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.completed') {
      var said = String(e.transcript || S.draft || '').trim();
      S.draft = ''; hook('onDraft', '');
      if (said) { S.say.push(said); hook('onCaption', 'me', said); }
      return;
    }
    if (type === 'response.created') { micGate(true); hook('onStatus', 'Lumi 在说…', 'speaking'); return; }
    if (type === 'response.output_audio.delta' || type === 'response.audio.delta') { micGate(true); return; }
    if (type === 'response.audio_transcript.delta') {
      S.draft = (S.draft || '') + (e.delta || '');
      hook('onDraft', S.draft);
      return;
    }
    if (type === 'response.audio_transcript.done') {
      var said2 = String(e.transcript || S.draft || '').trim();
      S.draft = ''; hook('onDraft', '');
      if (said2) hook('onCaption', 'lumi', said2);
      return;
    }
    if (type === 'response.output_audio.done' || type === 'response.audio.done') { micGate(false); return; }
    if (type === 'response.done') {
      setTimeout(function () { micGate(false); }, 250); micGate(false); hook('onStatus', '可以开始说了。', 'live'); return; }
    if (type === 'error') {
      var msg = (e.error && e.error.message) || '';
      var code = (e.error && e.error.code) || '';
      if (code === 'response_idle_timeout' || /idle_timeout|session was closed/i.test(msg)) {
        reconnect('空闲太久，正在重新接上…');
        return;
      }
      if (/already active|conversation/i.test(msg)) return;
      hook('onError', { code: code || 'server', message: msg || '服务端提示' }, 'event');
    }
  }

  async function postSdp(jwt, sdpBody) {
    var waits = [1200, 1800, 2500];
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
    S.renewTimer = setInterval(function () {
      if (!S.lease) return;
      var lease = S.lease;
      token().then(function (jwt) {
        return netFetch(endpoint() + '?action=renew', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({ leaseId: lease })
        });
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.ok && data && data.ok) return;
          var code = String((data && data.error) || 'network');
          hook('onError', { code: code, message: code === 'login_required' ? '登录已过期' : '续租失败' }, 'renew');
          stop(false);
        });
      }).catch(function () {});
    }, 90000);
  }
  function stopRenew() { if (S.renewTimer) { clearInterval(S.renewTimer); S.renewTimer = null; } }

  function reconnect(reason) {
    if (S.closing || !S.lease) return;
    if (S.reconnects >= 3) { hook('onError', { code: 'closed', message: reason || '连接断开' }, 'reconnect'); stop(false); return; }
    S.reconnects += 1;
    var lease = S.lease;
    stopRenew();
    teardown(false);
    token().then(function (jwt) {
      return netFetch(endpoint() + '?action=abort', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt },
        body: JSON.stringify({ leaseId: lease })
      });
    }).catch(function () {});
    hook('onStatus', '连接断了一下，正在接回（第 ' + S.reconnects + '/3 次）…', 'connecting');
    setTimeout(function () { start({ audioEl: S.audioEl }).catch(function () {}); }, Math.min(4000, 400 * Math.pow(2, S.reconnects - 1)));
  }

  function teardown(keepAudio) {
    stopRenew();
    try { if (S.pc) S.pc.close(); } catch (e) {}
    MUTED = false;
    try { if (S.mic) S.mic.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    try { if (S.audioEl && !keepAudio) S.audioEl.srcObject = null; } catch (e) {}
    S.pc = null; S.dc = null; S.mic = null; S.sender = null;
    S.connected = false; S.starting = false; S.sessionReady = false; S.updateSent = false;
  }

  async function start(opts) {
    opts = opts || {};
    if (opts.audioEl) S.audioEl = opts.audioEl;
    if (opts.instructions) S.hooks.instructions = opts.instructions;
    ['onStatus', 'onCaption', 'onDraft', 'onError', 'onEvent', 'onStream'].forEach(function (k) { if (typeof opts[k] === 'function') S.hooks[k] = opts[k]; });
    if (S.starting || S.connected) return true;
    if (!supabaseUrl()) {
      var e0 = new Error('no_supabase');
      e0.detail = 'config.SUPABASE_URL 为空';
      throw e0;
    }
    S.starting = true; S.closing = false; S.reconnects = 0; NET.last = '';
    hook('onStatus', '正在连接…', 'connecting');
    var gum = getGum();
    if (!gum) {
      S.starting = false;
      var why = support();
      var err = new Error('no_mediadevices');
      err.detail = 'secure=' + (why.secure ? 1 : 0) + ' proto=' + why.proto + ' mediaDevices=' + (why.md ? 1 : 0);
      throw err;
    }
    var jwtP = token();
    var micP = Promise.race([
      gum({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
      }),
      new Promise(function (_, rej) { setTimeout(function () { rej(new Error('mic_timeout')); }, 10000); })
    ]);
    micP.catch(function () {});
    var jwt, mic;
    try {
      jwt = await jwtP;
      mic = await micP;
    } catch (err) {
      S.starting = false;
      try { if (mic && mic.getTracks) mic.getTracks().forEach(function (t) { t.stop(); }); } catch (e3) {}
      var wrapped = err instanceof Error ? err : new Error('mic_failed');
      if (!/^mic_timeout$/.test(wrapped.message)) {
        wrapped.detail = micErrText(err);
        // 统一带 name，界面按类型给中文提示
        if (!wrapped.name || wrapped.name === 'Error') wrapped.name = String((err && err.name) || 'Error');
      }
      throw wrapped;
    }
    S.mic = mic;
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
    pc.ontrack = function (ev) {
      if (ev.track.kind !== 'audio') return;
      remoteStream.addTrack(ev.track);
      if (S.audioEl) {
        S.audioEl.srcObject = remoteStream;
        S.audioEl.play().catch(function () {
          hook('onError', { code: 'autoplay', message: '点一下页面就能听到声音' }, 'audio');
        });
      }
    };
    pc.ondatachannel = function (ev) { bindChannel(ev.channel); };
    bindChannel(pc.createDataChannel('oai-events'));
    var tx = pc.addTransceiver(mic.getAudioTracks()[0], { direction: 'sendrecv' });
    S.sender = tx.sender;
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'connected') {
        S.connected = true; S.starting = false; S.reconnects = 0;
        hook('onStatus', '可以开始说了。', 'live');
        startRenew();
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        if ((S.connected || S.starting) && !S.closing) reconnect('连接断开了');
      }
    };

    var offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIce(pc);
    S.lease = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
      : '00000000-0000-4000-8000-' + String(Date.now()).slice(-12);
    var res = await postSdp(jwt, pc.localDescription.sdp);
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
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    hook('onStatus', '已连上，正在准备 Lumi…', 'connecting');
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
    running: function () { return !!(S.pc && (S.starting || S.connected)); },
    connected: function () { return !!S.connected; },
    state: function () {
      return {
        connected: S.connected, starting: S.starting, lease: S.lease,
        leaseLeft: MAX_SECONDS, transport: netMode(), lastError: NET.last,
        dc: S.dc ? S.dc.readyState : 'none', reconnects: S.reconnects
      };
    },
    langPref: prefLang
  };
})();