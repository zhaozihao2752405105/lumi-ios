/* ============================================================
 * assets/chat.js —— 第 14 步 P1：Lumi 英语老师（独立聊天页）
 * 约束：唯一 Lumi 出口是 DB.chatStream（底层仍是 ai-gateway）；B1 起按需附带本人学习档案（DB.learnerProfile），不读取他人数据。
 * 消息由网关写入 conversation_messages，前端只读；前端只写 conversation_sessions。
 * ============================================================ */
(function () {
  'use strict';
  var S = {
    user: null,
    sid: null,            // 当前会话 id；null = 还没建（第一次发消息时创建）
    mode: 'tutor',        // tutor | friend
    level: 1,
    hist: [],             // [{role:'user'|'assistant', content}] 发送上下文
    sessions: [],
    busy: false,
    stream: null,
    started: false,
    autoRead: false,      // Lumi 回复自动朗读（本机音色，localStorage 记住）
    muted: false,         // 顶栏静音：静音时一律不自动朗读，也不自动播语音回复
    rec: null,            // 正在进行的录音句柄
    voice: 'idle',        // idle|opening|recording|recognizing|thinking|speaking
    voiceTimer: null,
    voiceTurn: false,     // 本次提问来自语音：回答完要语音回复
    cont: false,          // 连续语音对话：回答播完自动重新开麦（设置页开关）
    contArmed: false,     // 这一轮由语音发起，播完可以接着听
    contTimer: null
  };
  var ERR = {
    not_authenticated: '登录已过期，请回登录页重新登录。',
    month_limit: '本月 Lumi 预算已用完，下月 1 日自动恢复。学习记录不受影响。',
    daily_limit: '今天的 Lumi 额度已用完，明天会自动恢复；可以先做单词和学习内容。',
    rate_limited: '刚才调用太频繁，等 1 分钟再问。',
    in_progress: '上一条还在生成，稍等一下。',
    estimate_too_high: '这次内容太长，请分几次问。',
    provider_unavailable: 'Lumi 服务暂时不可用，已自动停止扣费，过一会儿重试。',
    stream_broken: '网络中断，这次回答不完整；重发一次即可。',
    network: '连不上 Lumi 服务（网络不通，或被跨域策略拦下）。',
    mock_mode: '离线体验模式没有 Lumi：这是没有后端的演示页，换成线上地址再聊。',
    bad_response: 'Lumi 返回内容无法解析，稍后重试。',
    session_required: '会话不存在，已为你新建一个。',
    session_not_owned: '会话不存在，已为你新建一个。',
    gateway_misconfigured: '服务端还没配好 Lumi 密钥，请联系管理员（见教程 B3 步）。'
  };
  // 错误码 → 中文提示（末尾带状态码，方便定位是哪一层出的问题）
  function errText(code, message, status) {
    var c = String(code || '');
    var note = message ? String(message).slice(0, 120) : '';
    var m = /^http_(\d{3})$/.exec(c);
    var st = String(status || (m ? m[1] : '') || '');
    var tail = st ? '（' + st + '）' : '';
    if (ERR[c]) return ERR[c] + (note && c === 'network' ? '（' + note + '）' : '') + tail;
    if (m) {
      if (st === '401') return '需要登录：登录已过期，请重新登录' + tail;
      if (st === '403') return '这个账号没有权限用 Lumi' + tail;
      if (st === '402') return 'Lumi 预算用完了，下个周期恢复' + tail;
      if (st === '429') return '请求太频繁，等一分钟再试' + tail;
      if (/^5/.test(st)) return 'Lumi 服务端出错，过一会儿重试' + tail;
      return (note || 'Lumi 服务返回异常') + tail;
    }
    if (c === 'not_authenticated') return '需要登录：登录已过期，请重新登录' + (tail || '（401）');
    if (/^5/.test(st)) return 'Lumi 服务端出错，过一会儿重试' + tail;
    if (st) return (note || 'Lumi 服务返回异常') + tail;
    return (note || 'Lumi 生成失败，请重试') + (c ? '（' + c.slice(0, 40) + '）' : '');
  }

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function toast(msg) {
    var t = el('toast'); if (!t) return;
    t.textContent = msg; t.classList.add('on');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove('on'); }, 2800);
  }
  function newId() {
    var s = 'chat-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    return s.length >= 8 ? s : s + '-0000';
  }
  function hashSid() {
    var m = /(?:^|[#&])s=([^&]+)/.exec(location.hash || '');
    return m ? decodeURIComponent(m[1]) : '';
  }
  function setHash(id) {
    var h = id ? '#s=' + encodeURIComponent(id) : '';
    if ((location.hash || '') !== h) history.replaceState(null, '', location.pathname + location.search + h);
  }
  function fmtTime(s) {
    if (!s) return '';
    var d = new Date(s); if (isNaN(d.getTime())) return '';
    function p2(n) { return n < 10 ? '0' + n : '' + n; }
    return (d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }
  function scrollBottom(force) {
    var m = el('chatScroll'); if (!m) return;
    var near = (m.scrollHeight - m.scrollTop - m.clientHeight) < 160;
    if (force || near) m.scrollTop = m.scrollHeight + 400;
  }

  /* ---------- 消息气泡 ---------- */
  var list, inp, btnSend, btnStop, btnMode, btnHist, histPanel, histList, btnNew, btnMic, btnAuto, btnMute;

  function clearList() { try { window.Voice && Voice.stop(); } catch (e) {} list.innerHTML = ''; }
  function addBubble(role, text) {
    var wrap = document.createElement('div');
    wrap.className = 'msg ' + (role === 'user' ? 'me' : 'ai');
    var b = document.createElement('div');
    b.className = 'bubble';
    b.textContent = text || '';
    wrap.appendChild(b);
    var meta = document.createElement('div');
    meta.className = 'meta';
    wrap.appendChild(meta);
    list.appendChild(wrap);
    scrollBottom(true);
    return { wrap: wrap, bubble: b, meta: meta };
  }
  function setBubbleText(node, text) {
    node.bubble.textContent = text;
    scrollBottom(false);
  }

  /* ---------- 朗读 / 语音输入 ---------- */
  // 朗读诊断日志：?debug=1 或 window.__ttsProbe 时打控制台，同时留在 window.__ttsLog 里方便取证
  var TTS_LOGS = (window.__ttsLog = window.__ttsLog || []);
  function ttsDbgOn() {
    try { return !!window.__ttsProbe || /[?&]debug=1\b/.test(location.search); } catch (e) { return false; }
  }
  function ttsLog(name, data) {
    var row = { t: Math.round(performance.now()), evt: name };
    if (data) for (var k in data) if (Object.prototype.hasOwnProperty.call(data, k)) row[k] = data[k];
    TTS_LOGS.push(row);
    if (TTS_LOGS.length > 80) TTS_LOGS.shift();
    if (ttsDbgOn()) { try { console.info('[tts]', name, row); } catch (e) {} }
    return row;
  }

  function canSpeak() { return !!(window.Voice && Voice.ttsSupported); }

  // 统一朗读入口：在线语音可用就走网关（真人音色、中英混读），否则用本机音色
  function inLiveCall() {
    try { return !!(window.LumiVoice && window.LumiVoice.running && window.LumiVoice.running()); } catch (e) { return false; }
  }

  function speakAny(text, opts) {
    opts = opts || {};
    // 通话中由 WebRTC 这一路出声，文字回复再叠一遍 TTS 会变成两路同时响（听着就是杂音）
    if (inLiveCall()) { ttsLog('speak.skip', { why: 'livecall' }); setVoice('idle'); return null; }
    var hasVoice = !!(window.Voice && typeof window.Voice.speak === 'function');
    var server = false;
    try { server = !!(window.Voice && window.Voice.serverTTSReady && window.Voice.serverTTSReady()); } catch (e) {}
    ttsLog('speak.start', { chars: String(text || '').length, channel: server ? 'server' : 'speechSynthesis', ttsSupported: !!canSpeak(), hasVoice: hasVoice });
    if (server) return Voice.serverSpeak(text, opts);
    if (!hasVoice) return null;
    var h = Voice.speak(text, opts) ? { total: 1 } : null;
    ttsLog('speak.return', { handle: !!h });
    return h;
  }

  // 每条回复下面的「🔊 朗读」按钮已取消：回复默认自动朗读，顶栏 🔊/🔇 控制开关，输入框右边的 ■ 可随时停止。

  // 朗读只读英文：去掉括注里的中文说明（苹果）、整句中文，留下英文主体。
  function englishOnly(text) {
    var t = String(text == null ? '' : text);
    // 中文括注整段丢掉，英文括注保留（如 (noun)）
    t = t.replace(/[（(][^（）()]*[）)]/g, function (m) { return /[\u4e00-\u9fff]/.test(m) ? ' ' : m; });
    var keep = [];
    t.split(/([\u4e00-\u9fff]+)/).forEach(function (seg) {
      if (!seg) return;
      if (/[\u4e00-\u9fff]/.test(seg)) return;
      if (!/[A-Za-z]/.test(seg)) return;
      keep.push(seg);
    });
    return keep.join(' ').replace(/[\u3000-\u303f\uff01-\uff65]/g, ' ').replace(/\s+/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim();
  }

  // 朗读用文本；整条都是中文时返回空串（调用方决定退不退回原文）
  // 朗读用文本：中文回复用中文音色读，英文用英文音色（voice.js 按句按语言切）
  // 只丢三种东西：代码块、中文括注（解释注释）、链接
  /* ---------- 流式情绪标签解析器（[mood:xxx] / 【mood：xxx】） ---------- */
  var MOOD_HEAD_RE = /^\s*[\[【]\s*mood\s*[:：]\s*([a-z]+)\s*[\]】]\s*/i;
  var MOOD_ANY_RE = /[\[【]\s*mood\s*[:：]\s*[a-z]+\s*[\]】]\s*/gi;
  function stripMoodTags(s) {
    return String(s == null ? '' : s).replace(MOOD_ANY_RE, '');
  }
  function createMoodParser(onMood) {
    var state = 'head'; // head | pass
    var buf = '';
    function emitMood(m) {
      if (typeof onMood === 'function') { try { onMood(String(m || '').toLowerCase()); } catch (e) {} }
    }
    return {
      push: function (chunk) {
        var s = String(chunk == null ? '' : chunk);
        if (!s) return '';
        if (state === 'pass') return stripMoodTags(s);
        buf += s;
        // 去掉前导空白检查首个有效字符：非 [ / 【 立刻零延迟直出
        var trimmed = buf.replace(/^\s+/, '');
        if (!trimmed) return '';
        var ch0 = trimmed.charAt(0);
        if (ch0 !== '[' && ch0 !== '【') {
          state = 'pass';
          var out0 = stripMoodTags(buf);
          buf = '';
          return out0;
        }
        // 已收齐闭合括号：尝试解析标签
        var closeIdx = trimmed.search(/[\]】]/);
        if (closeIdx >= 0) {
          state = 'pass';
          var m = MOOD_HEAD_RE.exec(buf);
          var rest = buf;
          buf = '';
          if (m) {
            emitMood(m[1]);
            rest = rest.slice(m[0].length);
          }
          return stripMoodTags(rest);
        }
        // 超过 28 字符仍未闭合，说明不是情绪标签，立刻吐出不卡字幕
        if (trimmed.length > 28) {
          state = 'pass';
          var out1 = stripMoodTags(buf);
          buf = '';
          return out1;
        }
        return '';
      },
      flush: function () {
        if (state === 'pass' || !buf) { buf = ''; state = 'pass'; return ''; }
        state = 'pass';
        var m = MOOD_HEAD_RE.exec(buf);
        var rest = buf;
        buf = '';
        if (m) {
          emitMood(m[1]);
          rest = rest.slice(m[0].length);
        }
        return stripMoodTags(rest);
      },
      reset: function () { state = 'head'; buf = ''; }
    };
  }
  window.LumiMoodParser = { create: createMoodParser, strip: stripMoodTags };

  function speechText(text) {
    var t = String(text == null ? '' : text).replace(/[\[【]\s*mood\s*[:：]\s*[a-z]+\s*[\]】]\s*/gi, '');
    t = t.replace(/```[\s\S]*?```/g, ' ');
    t = t.replace(/[（(][^（）()]*[）)]/g, function (m) { return /[\u4e00-\u9fff]/.test(m) ? ' ' : m; });
    t = t.replace(/https?:\/\/\S+/g, ' ');
    t = t.replace(/[*_#`>]+/g, ' ');
    // 正文（括号外）有中文：括号里的英文是对照注释，读了就是「中文说一遍、英文再说一遍」→ 一起去掉
    var outside = t.replace(/[（(][^（）()]*[）)]/g, ' ');
    if (/[\u4e00-\u9fff]/.test(outside) && outside.replace(/\s+/g, '')) t = outside;
    t = t.replace(/\s+/g, ' ').trim();
    if (!t) return '';
    // 英文够多就只读英文：苹果的英文音色自然，中文音色读英文单词会发"机械音"。
    // 纯中文回复（英文不足 6 个字母）才整条读中文，避免"没有声音"。
    var en = englishOnly(t);
    var enN = en.replace(/[^A-Za-z]/g, '').length;
    if (en && enN >= 6) return en;
    return t;
  }

  function updateMuteBtn() {
    if (!btnMute) return;
    btnMute.textContent = S.muted ? '🔇' : '🔊';
    btnMute.classList.toggle('off', !!S.muted);
    btnMute.setAttribute('aria-pressed', S.muted ? 'false' : 'true');
    btnMute.title = S.muted ? '已静音：不自动朗读（点击开启）' : '自动朗读：开（点击静音）';
  }

  function toggleMute() {
    S.muted = !S.muted;
    try { localStorage.setItem('lumi_read_muted', S.muted ? '1' : '0'); } catch (e) {}
    updateMuteBtn();
    if (S.muted) {
      // 静音立刻生效：正在读的这条马上停
      try { window.Voice && Voice.stop(); } catch (e) {}
      setVoice('idle');
      toast('已静音：Lumi 回复只显示文字');
    } else {
      toast('已开启自动朗读');
    }
  }

  function updateAutoBtn() {
    if (!btnAuto) return;
    btnAuto.textContent = S.autoRead ? '朗读：开' : '朗读：关';
    btnAuto.classList.toggle('on', !!S.autoRead);
    btnAuto.title = S.autoRead
      ? 'Lumi 回复会自动朗读（点击关闭）'
      : 'Lumi 回复不自动朗读（点击打开；用浏览器本机音色，不花钱）';
  }

  function toggleAuto() {
    S.autoRead = !S.autoRead;
    try { localStorage.setItem('lumi_autoread', S.autoRead ? '1' : '0'); } catch (e) {}
    updateAutoBtn();
    if (!S.autoRead) { try { window.Voice && Voice.stop(); } catch (e) {} }
    toast(S.autoRead ? '以后 Lumi 回复会自动朗读' : '已关闭自动朗读');
  }

  function micLabel(label, description) {
    if (!btnMic) return;
    btnMic.textContent = label;
    btnMic.title = description;
    btnMic.setAttribute('aria-label', description);
  }

  function micReset() {
    S.rec = null;
    if (btnMic) btnMic.classList.remove('on');
    micLabel('语音', '开始语音输入');
  }

  /* ---------- 语音对话（A2）：一次录音 → 识别 → 自动提问 → 语音回复 ---------- */
  var VOICE_ERR = {
    'not-allowed': '没有麦克风权限：请在浏览器地址栏左侧允许麦克风',
    'no_mic': '没有找到麦克风',
    'too_short': '说话时间太短，说完停顿约 1.2 秒再试',
    'no_speech': '没有听到说话声，点「语音」再说一次',
    'unsupported': '这个浏览器不支持录音，可以直接打字；iPhone 可用键盘话筒键',
    'mic_failed': '麦克风打开失败，检查是否被其他程序占用',
    'recorder_failed': '录音机启动失败，换一个浏览器试试',
    'network': '语音识别需要联网，检查一下网络',
    'timeout': '语音服务响应超时，请再点麦克风试一次',
    'speech_daily_limit': '今天的语音次数已用完，明天自动恢复；还可以打字聊天'
  };

  function voiceBarEl() { return el('voiceBar'); }

  function placeVoiceBar() {
    var b = el('voiceBar'), c = document.querySelector('.composer');
    if (!b || !c) return;
    // 用输入框的实际上边缘定位，输入框因底栏/Netlify 徽标抬升时状态条跟着走。
    var r = c.getBoundingClientRect();
    var bottom = window.innerHeight - r.top + 8;
    b.style.bottom = Math.max(8, Math.round(bottom)) + 'px';
    // 提示条与语音状态条不叠在一起：状态条出现时，toast 抬到状态条上方
    var t = el('toast');
    if (t) {
      var br = b.getBoundingClientRect();
      t.style.bottom = Math.max(8, window.innerHeight - br.top + 10) + 'px';
    }
  }

  function setVoice(st, msg) {
    S.voice = st;
    var bar = voiceBarEl();
    if (S.voiceTimer) { clearInterval(S.voiceTimer); S.voiceTimer = null; }
    if (btnMic) { btnMic.classList.remove('on'); btnMic.classList.remove('busy'); }
    if (st === 'opening') micLabel('取消', '取消打开麦克风');
    else if (st === 'recording') micLabel('说完', '结束录音并发送');
    else if (st === 'speaking') micLabel('打断', '打断朗读并开始录音');
    else if (st === 'recognizing' || st === 'thinking') micLabel('等待', '正在处理语音');
    else micLabel('语音', '开始语音输入');
    if (typeof updateComposer === 'function') updateComposer();
    if (!bar) return;
    if (st === 'idle') {
      bar.classList.add('hide'); bar.innerHTML = '';
      var tt = el('toast'); if (tt) tt.style.bottom = '';
      return;
    }
    if (st === 'speaking') {
      // 输入框右边的红色 ■ 就是停止键，不再单独弹状态条（它会压在输入框后面，露出一层多余的框）
      bar.classList.add('hide'); bar.innerHTML = '';
      var tt3 = el('toast'); if (tt3) tt3.style.bottom = '';
      return;
    }
    bar.classList.remove('hide');
    placeVoiceBar();
    if (st === 'opening') { bar.innerHTML = '<span>' + esc(msg || '正在打开麦克风…') + '</span> <button type="button" class="linkbtn" data-vact="cancel">取消</button>'; return; }
    if (st === 'recording') {
      if (btnMic) btnMic.classList.add('on');
      bar.innerHTML = '<span class="dot-rec"></span><span>录音中 <b id="vsec">0.0</b> / 15 秒 · 说完停顿约 1.2 秒自动发送</span>' +
        ' <button type="button" class="linkbtn" data-vact="cancel">取消</button>';
      var t0 = Date.now();
      S.voiceTimer = setInterval(function () {
        var s = el('vsec');
        if (!s) return;
        s.textContent = ((Date.now() - t0) / 1000).toFixed(1);
      }, 100);
      return;
    }
    if (st === 'recognizing') { bar.innerHTML = '<span>' + esc(msg || '正在识别这段语音…') + '</span>'; return; }
    if (st === 'thinking') { bar.innerHTML = '<span>' + esc(msg || 'Lumi 正在想，稍等…') + '</span> <button type="button" class="linkbtn" data-vact="stop">停止</button>'; return; }
    if (st === 'speaking') { bar.innerHTML = '<span>' + esc(msg || '正在朗读回复…') + '</span> <button type="button" class="linkbtn" data-vact="stopvoice">停止朗读</button>'; return; }
  }

  function cancelVoice() {
    S.contArmed = false;
    if (S.contTimer) { clearTimeout(S.contTimer); S.contTimer = null; }
    if (S.rec) { try { S.rec.abort(); } catch (e) {} }
    micReset();
    setVoice('idle');
  }

  // Lumi 回答的语音回复：在线语音失败时退回本机音色，并说明原因
  function speakReply(text) {
    // 生成途中被静音：这条只显示文字（手动「🔊 朗读」不受影响）
    if (S.muted) { ttsLog('auto.skip', { why: 'muted' }); setVoice('idle'); return; }
    // 只读英文：括注里的中文说明整段丢掉；整条没有英文就不出声
    var say = speechText(text);
    var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    ttsLog('auto.enter', { chars: String(text || '').length, speakable: String(say || '').length });
    if (!say) { ttsLog('auto.skip', { why: 'no-speakable-text' }); setVoice('idle'); return; }
    setVoice('speaking');
    try { window.VoiceLoop && VoiceLoop.noteSpeakStart(); } catch (e) { }
    armBarge();
    // 在线语音（网关 TTS）可能返回了但播不出来（额度、被拦、音轨异常）：
    // 2.5 秒还没有第一句出声就退回本机音色，避免「看到文字听不到声」。
    var viaServer = false;
    try { viaServer = !!(window.Voice && window.Voice.serverTTSReady && window.Voice.serverTTSReady()); } catch (e) {}
    var spoke = false;
    var watchdog = null;
    function armWatchdog(ms) {
      if (!viaServer) return;
      watchdog = setTimeout(function tick() {
        if (spoke || S.muted) return;
        // 云端合成还在路上（移动网络首句常要 1–3 秒）时不退回本机音色：
        // 否则用户听到的是苹果机械音，还多等一轮，比直接等云端更差。
        var busy = false;
        try { busy = !!(window.Voice && Voice.serverPending && Voice.serverPending()); } catch (e) {}
        if (busy) { watchdog = 0; armWatchdog(2500); return; }
        ttsLog('auto.fallback', { why: 'no-audio-timeout' });
        try { window.Voice && Voice.stop && Voice.stop(); } catch (e) {}
        try {
          Voice.speak(say, { rate: 0.92, onState: function (s) { if (s === 'end' || s === 'error') setVoice('idle'); } });
          setVoice('speaking');
        } catch (e) {}
      }, ms);
    }
    armWatchdog(3500);
    speakAny(say, {
      rate: 0.92,
      onState: function (st, p) {
        if (st === 'end') {
          if (watchdog) { clearTimeout(watchdog); watchdog = null; }
          try { if (window.LumiAvatar && LumiAvatar.setSpeaking) LumiAvatar.setSpeaking(false, text); } catch (e0) {}
          setVoice('idle');
          try { window.VoiceLoop && VoiceLoop.disarm(); } catch (e) { }
          maybeContinue();
          return;
        }
        if (st === 'start') {
          spoke = true;
          if (watchdog) { clearTimeout(watchdog); watchdog = null; }
          try { if (window.LumiAvatar && LumiAvatar.setSpeaking) LumiAvatar.setSpeaking(true, text); } catch (e0) {}
          ttsLog('auto.audible', { ms: Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0) });
          return;
        }
        if (st !== 'error') return;
        if (watchdog) { clearTimeout(watchdog); watchdog = null; }
        setVoice('idle');
        var code = (p && p.code) || '';
        if (code === 'blocked') { toast('浏览器拦截了自动播放，点回复下面的「🔊 朗读」听'); return; }
        if (code === 'speech_daily_limit' || code === 'month_limit' || code === 'site_limit') {
          toast((p && p.message) || '在线语音额度用完了，这条改用本机音色朗读');
        } else {
          toast('在线语音不可用，改用本机音色');
        }
        try {
          Voice.speak(say, { rate: 0.92, onState: function (s) { if (s === 'end' || s === 'error') setVoice('idle'); } });
          setVoice('speaking');
        } catch (e) {}
      }
    });
  }

  /* ---------- A3 免提：朗读期间监听开口，直接打断 ---------- */
  function loopOn() {
    return !!(window.VoiceLoop && VoiceLoop.enabled() && VoiceLoop.supported());
  }

  // 用户开口打断：停音频、停生成、立刻转回录音（不用再点麦克风）
  function bargeIn() {
    try { if (window.LumiAvatar && LumiAvatar.onUserBargeIn) LumiAvatar.onUserBargeIn(); } catch (e) { }
    try { if (window.VoiceLoop) VoiceLoop.noteBargeDone(); } catch (e) { }
    try { window.Voice && Voice.stop && Voice.stop(); } catch (e) { }
    if (S.busy) { try { stop(); } catch (e) { } }
    setVoice('idle');
    S.contArmed = true;
    setTimeout(function () { if (S.voice === 'idle' && !S.busy) startVoiceTurn(); }, 60);
  }

  // 朗读期间的监听开/关；开关关着就完全不碰麦克风
  function armBarge() {
    if (!loopOn()) return;
    try {
      VoiceLoop.arm({
        threshold: 0.022,
        needMs: 260,
        guardMs: 420,
        onBarge: bargeIn
      });
    } catch (e) { }
  }

  // 连续对话：一轮语音问答播完，等 0.45 秒再自动开麦；关掉开关立即停止
  function maybeContinue() {
    if (!S.cont || !S.contArmed || S.busy) return;
    if (S.contTimer) { clearTimeout(S.contTimer); }
    // 免提模式下不等：播完立刻可以接着说
    var delay = loopOn() ? 0 : 450;
    S.contTimer = setTimeout(function () {
      S.contTimer = null;
      if (!S.cont || !S.contArmed || S.busy || S.voice !== 'idle') return;
      S.contArmed = false;
      startVoiceTurn();
    }, delay);
  }

  function startVoiceTurn() {
    if (S.contTimer) { clearTimeout(S.contTimer); S.contTimer = null; }
    try { window.VoiceLoop && VoiceLoop.disarm(); } catch (e) { }
    if (window.Voice && Voice.primeAudio) { try { Voice.primeAudio(); } catch (e) { } }
    if (!(window.Voice && Voice.serverASRReady && Voice.serverASRReady())) return legacyMic();
    if (S.voice === 'opening') { cancelVoice(); return; }
    if (S.voice === 'recording') { try { S.rec.stop(); } catch (e) {} return; }
    if (S.voice === 'thinking') { toast('等 Lumi 回答完，或点「停止」'); return; }
    if (S.voice === 'recognizing') { toast('还在识别上一段，稍等'); return; }
    // 打断：朗读中点麦克风 = 停掉当前音频（如果还在生成就一并停掉），然后直接开始录音。
    // 不在这里 return，否则用户要再点一次才能说话。
    if (S.voice === 'speaking') {
      try { Voice.stop(); } catch (e) {}
      setVoice('idle');
      if (S.busy) stop();
    }
    if (S.busy) { toast('等 Lumi 回答完再说，或点「停止」'); return; }
    // 语音提问默认开自动朗读：否则录完只有文字回答，语音对话不成立；静音状态下不强行打开
    if (!S.muted && !S.autoRead) {
      S.autoRead = true;
      try { localStorage.setItem('lumi_autoread', '1'); } catch (e) {}
      updateAutoBtn();
      toast('语音对话已开启自动朗读（点顶栏「朗读：开」可关闭）');
    }
    setVoice('opening');
    S.rec = Voice.serverRecord({
      maxMs: 15000,
      onState: function (st) { if (st === 'recording') setVoice('recording'); },
      onText: function (text, meta) {
        S.rec = null;
        S.contArmed = !!S.cont;
        if (window.VoiceLoop) { try { VoiceLoop.noteUserSpeechEnd(); } catch (e) { } }
        if (!text) { setVoice('idle'); toast('没听清，点击麦克风再说一次'); return; }
        inp.value = text; resizeInp();
        S.voiceTurn = true;
        setVoice('thinking');
        send();
      },
      onError: function (code, message, status) {
        S.rec = null; setVoice('idle'); S.contArmed = false;
        if (code === 'cancelled') return;
        if (code === 'speech_daily_limit') { toast(message || VOICE_ERR[code]); return; }
        toast(VOICE_ERR[code] || message || ('语音识别失败：' + code));
      }
    });
    if (!S.rec) setVoice('idle');
  }

  function micToggle() {
    if (window.Voice && Voice.serverASRReady && Voice.serverASRReady()) return startVoiceTurn();
    return legacyMic();
  }

  // 浏览器本机听写（没有服务端语音时的降级路径）
  function legacyMic() {
    if (!(window.Voice && Voice.asrSupported)) {
      toast('这个浏览器不支持语音输入，可以直接打字；iPhone 可用键盘右下角的话筒键');
      return;
    }
    if (S.rec) { try { S.rec.stop(); } catch (e) {} return; }
    var base = (inp.value || '').trim();
    S.rec = Voice.listen({
      lang: 'en-US',
      onStart: function () {
        if (btnMic) btnMic.classList.add('on');
        micLabel('说完', '结束听写');
        toast('在听…说完会自动变成文字');
      },
      onPartial: function (t) {
        inp.value = base ? base + ' ' + t : t;
        resizeInp();
      },
      onEnd: function (t) {
        micReset();
        if (t) { inp.value = base ? base + ' ' + t : t; }
        resizeInp();
        try { inp.focus(); } catch (e) {}
      },
      onError: function (code) {
        micReset();
        if (code === 'cancelled') return;
        var map = {
          'not-allowed': '没有麦克风权限：请在浏览器地址栏左侧允许麦克风',
          'service-not-allowed': '浏览器不允许语音识别，可以直接打字',
          'no-speech': '没听到声音，再说一次',
          'audio-capture': '没有找到麦克风',
          'network': '语音识别需要联网，检查一下网络',
          'unsupported': '这个浏览器不支持语音输入'
        };
        toast(map[code] || ('语音输入失败：' + code));
      }
    });
  }
  function welcome() {
    clearList();
    var box = document.createElement('div');
    box.className = 'card chat-welcome';
    box.innerHTML = '<h3 style="margin:0 0 6px">我是你的 Lumi 英语老师</h3>' +
      '<p class="muted small" style="margin:0 0 10px">可以直接用中文或英文问我：解释单词和句子、陪我练口语、分析我的问题、讲语法。' +
      (window.Voice && Voice.serverASRReady && Voice.serverASRReady()
        ? '点输入框旁的「语音」开始对话，说完稍作停顿即可发送，也可以点「说完」。朗读时点「打断」可以继续说。<br>'
        : '点输入框旁的「语音」可进行英文听写（需浏览器支持），确认文字后点发送。<br>') +
      '老师会参考你的学习记录（最近错题、到期词、近 14 天正确率）来回答；只读你自己的数据，可在<a href="memory.html">学习档案</a>里查看或关闭。</p>' +
      '<div class="chips" id="chips">' +
      '<button class="chip" data-q="Explain the word arrange with an example.">解释 arrange</button>' +
      '<button class="chip" data-q="Please chat with me about my weekend in simple English.">简单英语陪聊</button>' +
      '<button class="chip" data-q="为什么我总是记不住单词？给我一个能坚持的方法。">背单词方法</button>' +
      '<button class="chip" data-q="Explain the present simple tense in Chinese, with 3 examples.">一般现在时</button>' +
      (window.VoiceLoop && VoiceLoop.supported()
        ? '<button class="chip" id="chipRtv">免提模式：' + (VoiceLoop.enabled() ? '开' : '关') + '</button>'
        : '') +
      '</div>';
    list.appendChild(box);
    Array.prototype.forEach.call(box.querySelectorAll('.chip'), function (c) {
      c.addEventListener('click', function () {
        inp.value = c.getAttribute('data-q') || '';
        resizeInp(); inp.focus();
      });
    });
    var rtv = box.querySelector('#chipRtv');
    if (rtv) {
      rtv.addEventListener('click', function () {
        var on = !VoiceLoop.enabled();
        VoiceLoop.setEnabled(on);
        rtv.textContent = '免提模式：' + (on ? '开' : '关');
        toast(on ? '免提模式已开：Lumi 说话时直接开口就能打断，播完自动接着听' : '免提模式已关');
      });
    }
    scrollBottom(true);
  }

  /* ---------- 会话 ---------- */
  async function ensureSession() {
    if (S.sid) return S.sid;
    var uid = S.user && S.user.id;
    if (!uid) throw new Error('未登录');
    var res = await DB.insert('conversation_sessions', { user_id: uid, mode: S.mode, status: 'active' });
    var row = (res && res[0]) || null;
    if (!row || !row.id) throw new Error('会话创建失败');
    S.sid = row.id;
    setHash(S.sid);
    S.sessions.unshift(row);
    return S.sid;
  }

  async function loadSessions() {
    try {
      var rows = await DB.select('conversation_sessions', { order: 'last_message_at.desc.nullslast', limit: 30 });
      S.sessions = (rows || []).filter(function (r) { return r && r.status !== 'deleted'; });
    } catch (e) { S.sessions = []; }
    renderHistList();
  }

  function renderHistList() {
    if (!histList) return;
    var rows = S.sessions || [];
    if (!rows.length) { histList.innerHTML = '<p class="muted small" style="padding:10px">还没有历史对话。</p>'; return; }
    var h = '';
    rows.forEach(function (r) {
      var t = r.title || '（新对话）';
      var act = (r.id === S.sid) ? ' active' : '';
      h += '<div class="hist-item' + act + '" data-id="' + esc(r.id) + '">' +
        '<div class="hist-main"><div class="hist-t">' + esc(t) + '</div>' +
        '<div class="muted small">' + esc(fmtTime(r.last_message_at || r.started_at)) + ' · ' + (r.mode === 'friend' ? '陪聊' : '老师') + '</div></div>' +
        '<button class="icon-btn hist-del" data-del="' + esc(r.id) + '" title="删除">✕</button>' +
        '</div>';
    });
    histList.innerHTML = h;
  }

  function openHistPanel() { if (histPanel) { histPanel.classList.remove('hide'); renderHistList(); } }
  function closeHistPanel() { if (histPanel) histPanel.classList.add('hide'); }

  async function openSession(id) {
    if (S.busy) { toast('还在生成，先点「停止」或稍等'); return; }
    var sid = String(id || '');
    if (!sid || sid === S.sid) return;
    clearList();
    list.innerHTML = '<div class="card center"><p class="muted">正在打开…</p></div>';
    var sess = (S.sessions || []).filter(function (r) { return r.id === sid; })[0];
    try {
      if (!sess) {
        var arr = await DB.select('conversation_sessions', { id: sid, limit: 1 });
        sess = (arr && arr[0]) || null;
      }
      if (!sess) { toast('这个对话找不到了'); newChat(); return; }
      S.sid = sid; S.mode = (sess.mode === 'friend') ? 'friend' : 'tutor'; updateModeBtn();
      setHash(sid);
      var msgs = await DB.select('conversation_messages', { session_id: sid, order: 'created_at.asc', limit: 100 });
      clearList();
      S.hist = [];
      var shown = 0;
      (msgs || []).forEach(function (m) {
        if (!m || !m.content) return;
        if (m.role !== 'user' && m.role !== 'assistant') return;
        var bn = addBubble(m.role, m.content);
        S.hist.push({ role: m.role, content: m.content });
        shown++;
      });
      if (!shown) welcome();
      else scrollBottom(true);
    } catch (e) {
      clearList();
      list.innerHTML = '<div class="card center"><p class="muted">打开失败：' + esc(e && e.message ? e.message : '未知错误') + '</p>' +
        '<button class="btn ghost mt12" id="btnRetryOpen">重试</button></div>';
      var b = el('btnRetryOpen'); if (b) b.addEventListener('click', function () { S.sid = ''; openSession(sid); });
    }
  }

  function newChat(goHash) {
    if (S.busy) { toast('还在生成，先点「停止」或稍等'); return; }
    S.sid = null; S.hist = [];
    if (goHash !== false) setHash('');
    welcome();
    renderHistList();
    updateComposer();
    if (inp) inp.focus();
  }

  async function archiveCurrent() {
    if (!S.sid) { newChat(); closeHistPanel(); return; }
    if (S.busy) { toast('还在生成，先点「停止」'); return; }
    try { await DB.update('conversation_sessions', { status: 'archived' }, { id: S.sid }); } catch (e) {}
    toast('已结束这个对话');
    closeHistPanel();
    newChat();
    await loadSessions();
  }

  async function deleteSession(id) {
    if (!id) return;
    try { var ok = window.confirm('删除这个对话？删除后聊天记录一起删除，不能恢复。'); if (!ok) return; } catch (e) {}
    try {
      await DB.remove('conversation_sessions', { id: id });
      S.sessions = (S.sessions || []).filter(function (r) { return r.id !== id; });
      if (S.sid === id) newChat();
      renderHistList();
      toast('已删除');
    } catch (e) { toast('删除失败：' + (e && e.message ? e.message : '未知错误')); }
  }

  /* ---------- 发送 ---------- */
  // 学习档案缓存：B1 个性化教学用；只缓存成功结果，失败不缓存。
  // 必须按 uid 隔离：同一浏览器换账号后不能把上一个账号的到期词/错题带给 AI（B1 补充要求）。
  var PROFILE_CACHE = { uid: null, at: 0, data: null };
  function clearProfileCache() { PROFILE_CACHE = { uid: null, at: 0, data: null }; }
  window.addEventListener('app:session-changed', clearProfileCache);
  async function getLearnerProfile() {
    var uid = null;
    try { uid = await DB.auth.getUserId(); } catch (e) { uid = null; }
    if (!uid) { clearProfileCache(); return null; }
    var now = Date.now();
    if (PROFILE_CACHE.uid === uid && PROFILE_CACHE.data && now - PROFILE_CACHE.at < 600000) return PROFILE_CACHE.data;
    if (PROFILE_CACHE.uid !== uid) clearProfileCache();
    var p = await DB.learnerProfile();
    if (p) { PROFILE_CACHE = { uid: uid, at: now, data: p }; }
    return p;
  }

  var MOOD_SYSTEM_PROMPT = '情绪协议：每轮回复最开头必须仅输出一个标签 [mood:none|shy|playful|happy|wink|pout|surprised|tsundere|angry]，根据对话真实语境与语气判断（绝不只看字面词，例如“我不开心”绝不要输出 happy），普通平淡陈述用 [mood:none]；标签后紧接正常回复内容，不要解释标签。';
  function buildContext(text) {
    var out = [{ role: 'system', content: MOOD_SYSTEM_PROMPT }];
    var hist = (S.hist || []).filter(function (m) { return !m.stopped; }).slice(-10);
    hist.forEach(function (m) { out.push({ role: m.role, content: stripMoodTags(m.content || '').slice(0, 1200) }); });
    out.push({ role: 'user', content: String(text).slice(0, 1200) });
    return out.slice(-12);
  }

  function updateComposer() {
    // 输入框有字时始终允许直接点「↑ 发送」（发送时自动打断上一轮，不再逼用户先点 ■）
    var hasText = !!(inp && (inp.value || '').trim().length);
    var stopShown = !hasText && (!!S.busy || S.voice === 'speaking');
    if (btnSend) btnSend.classList.toggle('hide', stopShown);
    if (btnStop) btnStop.classList.toggle('hide', !stopShown);
    if (inp) inp.disabled = false;
  }
  function resizeInp() {
    if (!inp) return;
    inp.style.height = 'auto';
    inp.style.height = Math.min(120, Math.max(24, inp.scrollHeight)) + 'px';
  }

  async function send() {
    // 上一段还没生成完或还在朗读：直接自动打断并立刻发新消息
    if (S.busy) { try { stop(); } catch (e0) {} }
    // 用户点发送就在手势里解锁一次音频，避免手机浏览器把稍后的自动朗读当自动播放拦掉
    if (!S.muted && window.Voice && Voice.primeAudio) { try { Voice.primeAudio(); } catch (e) { } }
    // iOS Safari：第一次 speechSynthesis 必须在手势里发起，否则回复生成完再读是静音
    if (!S.muted && window.Voice && Voice.primeSpeech) {
      try { ttsLog('prime', { ok: Voice.primeSpeech() }); } catch (e) { ttsLog('prime', { ok: false, err: String(e && e.message || e) }); }
    }
    var text = (inp.value || '').trim();
    if (!text) return;
    if (text.length > 1200) { text = text.slice(0, 1200); toast('单条最多 1200 字，已截断'); }
    // 上一条回复还在朗读时发新消息：先停掉旧音频，避免两条声音叠在一起
    if (S.voice === 'speaking') { try { Voice.stop(); } catch (e) {} setVoice('idle'); }
    var chips = el('chips'); if (chips) { var w = chips.closest('.chat-welcome'); if (w) w.remove(); }
    // 用户消息
    inp.value = ''; resizeInp();
    addBubble('user', text);
    S.hist.push({ role: 'user', content: text });
    var node = addBubble('assistant', '');
    node.bubble.classList.add('typing');
    S.busy = true; updateComposer();
    // 本次发送的代次：用户停止后马上再发，旧请求的收尾不能覆盖新请求的状态
    var myGen = (S.gen = (S.gen || 0) + 1);
    var aborted = false;
    S.markAborted = function () { aborted = true; };
    var acc = '';
    var done = false;
    var myTurn = 0;
    try {
      if (window.LumiAvatar) {
        myTurn = LumiAvatar.newTurn ? LumiAvatar.newTurn() : 0;
        if (LumiAvatar.setBaseState) LumiAvatar.setBaseState('thinking');
      }
    } catch (e0) {}
    var moodParser = createMoodParser(function (m) {
      try { if (window.LumiAvatar && LumiAvatar.triggerMood) LumiAvatar.triggerMood(m, { source: 'ai', turnId: myTurn }); } catch (e1) {}
    });
    // 流式按句 TTS：首句完整标点一到就立刻送云端合成，不等整段生成完（省 2~4 秒延迟）
    var ttsStream = null, ttsCursor = 0, ttsStreamed = false;
    function ensureTtsStream() {
      if (ttsStream || !wantSpeech || S.muted || inLiveCall()) return ttsStream;
      if (!(window.Voice && Voice.serverTTSReady && Voice.serverTTSReady() && Voice.serverStream)) return null;
      setVoice('speaking');
      ttsStream = Voice.serverStream({
        onState: function (st) {
          if (st === 'start') {
            try { if (window.LumiAvatar && LumiAvatar.setSpeaking) LumiAvatar.setSpeaking(true, acc); } catch (e0) {}
          } else if (st === 'end') {
            try { if (window.LumiAvatar && LumiAvatar.setSpeaking) LumiAvatar.setSpeaking(false, acc); } catch (e0) {}
            setVoice('idle');
            maybeContinue();
          } else if (st === 'error') {
            setVoice('idle');
          }
        }
      });
      return ttsStream;
    }
    function feedTtsStream(finalFlush) {
      if (!wantSpeech || S.muted || inLiveCall()) return;
      var rem = acc.slice(ttsCursor);
      if (!rem) { if (finalFlush && ttsStream) ttsStream.finish(); return; }
      if (!finalFlush) {
        // 找完整句子边界（. ! ? 。 ！ ？ 或换行），且括号已闭合
        var cut = -1;
        var m = rem.match(/^[\s\S]*?[.!?。！？\n](?=\s|$)/);
        if (m && m[0]) {
          var cand = m[0];
          var openP = (cand.match(/[（(]/g) || []).length;
          var closeP = (cand.match(/[）)]/g) || []).length;
          if (openP <= closeP && speechText(cand).length >= 8) cut = cand.length;
        }
        if (cut > 0) {
          var seg = rem.slice(0, cut);
          ttsCursor += cut;
          var saySeg = speechText(seg);
          if (saySeg) {
            var h = ensureTtsStream();
            if (h) { h.push(saySeg); ttsStreamed = true; }
          }
        }
      } else {
        if (ttsStream) {
          var sayRest = speechText(rem);
          if (sayRest) ttsStream.push(sayRest);
          ttsStream.finish();
        }
      }
    }
    // 语音提问 / 自动朗读：在生成开始时就建流式朗读句柄，边生成边按句合成。
    // 旧路径只在 onDone 整段朗读，首句要等整段生成完。
    var voiceAsk = !!S.voiceTurn;
    S.voiceTurn = false;
    if (!voiceAsk) S.contArmed = false;
    var wantSpeech = !S.muted && (voiceAsk || !!S.autoRead);
    ttsLog('send', {
      muted: !!S.muted, autoRead: !!S.autoRead, voiceAsk: voiceAsk, wantSpeech: wantSpeech,
      lsAutoRead: (function () { try { return localStorage.getItem('lumi_autoread'); } catch (e) { return 'n/a'; } })(),
      lsMuted: (function () { try { return localStorage.getItem('lumi_read_muted'); } catch (e) { return 'n/a'; } })()
    });
    try { await ensureSession(); }
    catch (e) {
      S.busy = false; updateComposer();
      node.bubble.classList.remove('typing');
      node.meta.textContent = '开会话失败：' + (e && e.message ? e.message : '未知错误') +
        (window.__PREVIEW_MOCK ? '（离线体验模式没有云端会话，换线上地址再聊）' : '');
      node.meta.classList.add('err');
      return;
    }
    // B1：带上学习档案（到期词、近 7 天出勤、常错词、未解决错题），让老师能按真实进度回答。
    // 读取失败就按无档案继续聊，不阻塞发送；10 分钟内复用，避免每条消息都查一遍。
    var profile = null;
    try { profile = await getLearnerProfile(); } catch (e) { profile = null; }
    var reqId = newId();
    var st = null;
    // 空闲看门狗：90 秒没有任何数据就按「超时」处理，要和「主动停止」「断网」区分开
    var idleTimer = null;
    var armIdle = function () {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(function () {
        if (done || aborted) return;
        aborted = true;
        if (st && st.abort) { try { st.abort(); } catch (e) {} }
        node.bubble.classList.remove('typing');
        node.bubble.textContent = acc || '（没有收到回复）';
        node.meta.classList.add('err');
        node.meta.textContent = '等待超时：90 秒没有收到 Lumi 回复，请检查网络后重试。';
        S.busy = false; updateComposer();
      }, 90000);
    };
    try {
      // 同步拿到句柄（含 abort），再等 promise：否则生成期间点「停止」拿不到句柄，
      // 请求不会真的中断（P1-10 实测缺陷，2026-11-20）。
      st = DB.chatStream({
        requestId: reqId,
        sessionId: S.sid,
        mode: S.mode,
        level: S.level,
        messages: buildContext(text),
        profile: profile,
        onMeta: function (m) {
          armIdle();
          if (m && m.duplicate) node.meta.textContent = '（这条之前已经生成过，直接回放）';
        },
        onDelta: function (d) {
          armIdle();
          if (aborted) return;
          var clean = moodParser.push(d);
          if (clean) {
            acc += clean;
            node.bubble.classList.remove('typing');
            setBubbleText(node, acc);
            feedTtsStream(false);
          }
        },
        onDone: function (m) {
          if (aborted) return; // 用户已停止：不把这次结果当作正常完成
          done = true;
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
          var tail = moodParser.flush();
          if (tail) acc += tail;
          acc = stripMoodTags(acc);
          node.bubble.classList.remove('typing');
          if (!acc) setBubbleText(node, '（没有生成内容）');
          else setBubbleText(node, acc);
          var bits = [];
          // 费用默认不打扰用户，只在 ?debug=1 时露出
          var dbg = /[?&]debug=1\b/.test(location.search);
          var u = (m && m.usage) || {};
          if (dbg && u.cost_cny != null) bits.push('本次约 ' + Number(u.cost_cny).toFixed(4) + ' 元');
          if (m && m.meta && m.meta.saved === false) bits.push('未保存到云端，刷新后会丢');
          if (dbg && m && m.meta && m.meta.billing) bits.push(m.meta.billing === 'settled' ? '已结算' : m.meta.billing);
          node.meta.textContent = bits.join(' · ');
          ttsLog('done', { chars: acc.length, wantSpeech: wantSpeech, english: String(speechText(acc) || '').length });
          // 若已在流式生成中按句送完，补发尾句即可；否则整段朗读（含本机音色兜底）
          if (wantSpeech) {
            if (ttsStreamed && ttsStream) feedTtsStream(true);
            else speakReply(acc);
          } else if (window.LumiAvatar) {
            try {
              if (acc && LumiAvatar.reactText) LumiAvatar.reactText(acc, 'lumi');
              if (LumiAvatar.setBaseState) LumiAvatar.setBaseState('idle', { duration: 280 });
            } catch (eAv) {}
          }
          S.hist.push({ role: 'assistant', content: acc });
          if (S.hist.length > 24) S.hist = S.hist.slice(-24);
        },
        onError: function (code, message, status) {
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
          if (aborted) return;
          node.bubble.classList.remove('typing');
          node.meta.classList.add('err');
          node.meta.textContent = errText(code, message, status);
          if (!acc) node.bubble.textContent = '（这次没有生成成功）';
          if (code === 'not_authenticated') {
            node.meta.innerHTML += ' <a href="login.html">去登录</a>';
          } else if (code === 'network' || code === 'stream_broken' || code === 'timeout') {
            node.meta.textContent += '（再点一次发送即可重试）';
            if (code === 'network' && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname)) {
              node.meta.textContent += ' 本地打开的页面会被后端跨域策略拦下，请在 https://zhaozihao2752405105.github.io 上试。';
            }
          }
        }
      });
      S.stream = st;
      armIdle();
      await st.promise;
    } catch (e) {
      node.bubble.classList.remove('typing');
      node.meta.textContent = '发送失败：' + (e && e.message ? e.message : '未知错误');
    }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (S.gen !== myGen) return; // 已被新一次发送接管
    if (!done && !aborted && !acc) {
      // onError 已写过提示，这里只兜底网络中断
      if (!node.meta.textContent) node.meta.textContent = '没有收到回复，请重试。';
    }
    S.busy = false; S.stream = null;
    updateComposer();
    scrollBottom(false);
    loadSessions();
  }

  function stop() {
    S.contArmed = false;
    if (S.contTimer) { clearTimeout(S.contTimer); S.contTimer = null; }
    // 「■ 停止」同时停朗读：回复已经生成完、正在读的时候按钮也得管用
    var wasSpeaking = (S.voice === 'speaking') || !!(window.Voice && Voice.speaking && Voice.speaking());
    if (wasSpeaking) {
      try { window.Voice && Voice.stop && Voice.stop(); } catch (e) {}
      setVoice('idle');
    }
    if (!S.busy) { if (wasSpeaking) updateComposer(); return; } // 已经完成/已停止
    // 这条提问没有对应回答：从后续上下文里排除，避免下一条请求被"上一题没答"带偏
    for (var i = (S.hist || []).length - 1; i >= 0; i--) {
      if (S.hist[i].role === 'user') { S.hist[i].stopped = true; break; }
    }
    if (S.markAborted) { try { S.markAborted(); } catch (e) {} }
    if (S.stream && S.stream.abort) { try { S.stream.abort(); } catch (e) {} }
    S.busy = false; S.stream = null;
    updateComposer();
    var nodes = list.querySelectorAll('.msg.ai .typing');
    Array.prototype.forEach.call(nodes, function (n) { n.classList.remove('typing'); });
    var last = list.querySelector('.msg.ai:last-child .meta');
    if (last && !last.textContent) last.textContent = '已停止生成（这条不会保存成完整回答）';
  }

  /* ---------- 模式 ---------- */
  function updateModeBtn() {
    if (!btnMode) return;
    btnMode.textContent = S.mode === 'friend' ? '陪聊' : '老师';
    btnMode.title = S.mode === 'friend' ? '当前：英文陪聊（点击切换到老师讲解）' : '当前：老师讲解（点击切换到英文陪聊）';
  }
  async function toggleMode() {
    S.mode = (S.mode === 'friend') ? 'tutor' : 'friend';
    updateModeBtn();
    try { await DB.update('profiles', { preferred_mode: S.mode }, { id: S.user.id }); } catch (e) {}
    if (S.sid && !S.busy) {
      try { await DB.update('conversation_sessions', { mode: S.mode }, { id: S.sid }); } catch (e) {}
      var last = list.querySelector('.msg.ai:last-child .meta');
      if (last && !last.textContent) last.textContent = '下一条起使用「' + (S.mode === 'friend' ? '陪聊' : '老师') + '」模式';
    }
  }

  /* ---------- 事件 ---------- */
  function bind() {
    if (bind._done) return;
    bind._done = true;
    btnSend.addEventListener('click', send);
    btnStop.addEventListener('click', stop);
    btnMode.addEventListener('click', toggleMode);
    if (btnMic) btnMic.addEventListener('click', micToggle);
    var bar = voiceBarEl();
    if (bar) bar.addEventListener('click', function (ev) {
      var t = ev.target.closest ? ev.target.closest('[data-vact]') : null;
      if (!t) return;
      var act = t.getAttribute('data-vact');
      if (act === 'cancel') return cancelVoice();
      if (act === 'stop') { stop(); setVoice('idle'); return; }
      if (act === 'stopvoice') { Voice.stop(); setVoice('idle'); return; }
    });
    if (btnAuto) btnAuto.addEventListener('click', toggleAuto);
    btnNew.addEventListener('click', function () { newChat(); });
    if (btnHist) btnHist.addEventListener('click', openHistPanel);
    if (el('btnHistClose')) el('btnHistClose').addEventListener('click', closeHistPanel);
    if (histList) {
      histList.addEventListener('click', function (ev) {
        var del = ev.target.closest('[data-del]');
        if (del) { ev.stopPropagation(); deleteSession(del.getAttribute('data-del')); return; }
        var item = ev.target.closest('.hist-item');
        if (item && item.getAttribute('data-id')) { closeHistPanel(); openSession(item.getAttribute('data-id')); }
      });
    }
    inp.addEventListener('input', function () { resizeInp(); updateComposer(); });
    var composing = false;
    inp.addEventListener('compositionstart', function () { composing = true; });
    inp.addEventListener('compositionend', function () { composing = false; });
    inp.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter') return;
      if (ev.shiftKey || composing || ev.isComposing) return;
      if (window.innerWidth <= 600) return;   // 手机上回车换行，用「发送」按钮
      ev.preventDefault(); send();
    });
    window.addEventListener('resize', function () { if (S.voice !== 'idle') placeVoiceBar(); });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        try { window.Voice && window.Voice.stop(); } catch (e) {}
        if (S.rec) { try { S.rec.abort(); } catch (e) {} micReset(); }
        setVoice('idle');
        return;
      }
      scrollBottom(false);
    });
    window.addEventListener('pagehide', function () {
      try { window.Voice && window.Voice.stop(); } catch (e) {}
      if (S.rec) { try { S.rec.abort(); } catch (e) {} micReset(); }
      setVoice('idle');
    });
  }

  function boot() {
    list = el('msgList'); inp = el('inp'); btnSend = el('btnSend'); btnStop = el('btnStop');
    btnMode = el('btnMode'); btnHist = el('btnHist'); histPanel = el('histPanel'); histList = el('histList');
    btnNew = el('btnNew');
    btnMic = el('btnMic'); btnAuto = el('btnAuto');
    btnMute = el('btnMute');
    try {
      var _ar = localStorage.getItem('lumi_autoread');
      S.autoRead = (_ar === null) ? true : (_ar === '1');   // 默认开：文字回复同时出声，可用偏好面板关掉
    } catch (e) { S.autoRead = true; }
    try { S.muted = localStorage.getItem('lumi_read_muted') === '1'; } catch (e) { S.muted = false; }
    try { S.cont = localStorage.getItem('lumi_cont_voice') === '1'; } catch (e) {}
    updateAutoBtn();
    updateMuteBtn();
    // 静音是纯本地偏好：不等登录/网关就绪，点一下就该生效
    if (btnMute) btnMute.addEventListener('click', toggleMute);
    start().catch(function (e) {
      if (list) list.innerHTML = '<div class="card center"><p class="muted">页面初始化失败：' + esc(e && e.message ? e.message : '未知错误') + '</p></div>';
      console.error(e);
    });
  }

  async function start() {
    var cfg = window.APP_CONFIG || {};
    if (!(cfg.FEATURES && cfg.FEATURES.AI_CHAT === true)) {
      list.innerHTML = '<div class="card center"><h3>Lumi 英语老师还没开启</h3>' +
        '<p class="muted small">需要先在 assets/core/config.js 里把 FEATURES.AI_CHAT 设为 true。</p></div>';
      return;
    }
    // 0ms 首屏秒渲染：先绑事件并立刻展示欢迎卡（不再干等 3 个海外接口才替换「正在准备…」）
    bind();
    var initSid = hashSid();
    if (!initSid) welcome();
    updateComposer();
    resizeInp();
    try { S.user = await window.AppAuth.requireLogin(); }
    catch (e) {
      list.innerHTML = '<div class="card center"><p class="muted">暂时无法读取登录状态，请刷新重试。</p></div>';
      return;
    }
    if (!S.user || !S.user.id) {
      if (!document.getElementById('auth-retry')) list.innerHTML = '<div class="card center"><p class="muted">正在确认登录状态…</p></div>';
      return;
    }
    // 打开 Chat 就预热网关：首次语音/文字请求不再吃 4–6 秒冷启动。
    if (DB.warm) { try { DB.warm(); } catch (e) {} }
    // 历史面板底部操作
    if (histPanel && !el('btnArchive')) {
      var foot = document.createElement('div');
      foot.className = 'hist-foot';
      foot.innerHTML = '<button class="btn ghost sm" id="btnArchive">结束当前对话</button>' +
        '<button class="btn sm" id="btnNew2">新建对话</button>';
      histPanel.appendChild(foot);
      el('btnArchive').addEventListener('click', archiveCurrent);
      el('btnNew2').addEventListener('click', function () { closeHistPanel(); newChat(); });
    }
    // 后台并行拉取灰度权限、偏好与历史列表，不阻塞首屏交互
    Promise.resolve().then(function () {
      if (window.Voice && Voice.initServerAccess) return Voice.initServerAccess().catch(function () {});
    });
    DB.select('profiles', { id: S.user.id, limit: 1 }).then(function (ps) {
      if (ps && ps[0] && ps[0].preferred_mode) {
        S.mode = ps[0].preferred_mode === 'friend' ? 'friend' : 'tutor';
        updateModeBtn();
      }
    }).catch(function () {});
    loadSessions().catch(function () {});
    if (initSid) await openSession(initSid);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();