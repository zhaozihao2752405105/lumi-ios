(function () {
  'use strict';

  var stage = document.getElementById('lumiAvatar');
  if (!stage) return;
  var media = 'assets/lumi-avatar/media/';
  var clips = {
    idle: '01_idle', shy: '02_shy', playful: '03_playful', happy: '04_happy',
    wink: '05_wink', pout: '06_pout', surprised: '07_surprised',
    thinking: '08_thinking', listening: '09_listening', speaking: '10_speaking',
    tsundere: '11_tsundere', angry: '12_angry'
  };
  var slots = Array.from(stage.querySelectorAll('video'));
  var canvas = stage.querySelector('canvas');
  var renderer;
  var renderedVideo;
  var renderFrame;
  function setupRenderer() {
    try { renderer = window.LumiAvatarMatte.create(canvas); } catch (error) { renderer = null; }
  }
  setupRenderer();
  var active = null;
  var pending = null;
  var wanted = 'idle';
  var cooldown = Object.create(null);
  var lastReaction = 0;
  var warmTimer;
  var listeningTimer;
  var parked = false;
  var motion = window.matchMedia('(prefers-reduced-motion: reduce)');

  function load(video, name) {
    if (video.dataset.clip === name && !video.error) return;
    video.preload = 'auto';
    video.muted = true;
    video.loop = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute('muted', '');
    video.setAttribute('autoplay', '');
    video.setAttribute('loop', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.dataset.clip = name;
    video.src = media + clips[name] + '.matte.mp4?v=20261201perf25';
    video.load();
  }

  // iOS 低电量模式/后台恢复时常把 play() 拦下，视频就停在第一帧 —— 这里重试并在必要时给 CSS 兜底动画
  var playRetry = 0;
  function safePlay(video) {
    var pr;
    try { pr = video.play(); } catch (e) { pr = null; }
    if (!pr || !pr.then) { stage.removeAttribute('data-stalled'); return; }
    pr.then(function () {
      playRetry = 0;
      stage.removeAttribute('data-stalled');
      if (renderedVideo === video) drawContinuously(video);
    }).catch(function () {
      if (document.hidden) return;
      stage.setAttribute('data-stalled', '1');
      if (playRetry < 6) {
        playRetry += 1;
        setTimeout(function () { if (renderedVideo === video || active === video) safePlay(video); }, 300 * playRetry);
      } else {
        poster();
      }
    });
  }
  // 每 2 秒确认视频真的在走；暂停了就再拉一把（静音视频允许程序化播放）
  setInterval(function () {
    if (document.hidden || parked) return;
    var v = active;
    if (!v || !renderer) return;
    if (v.paused) { safePlay(v); return; }
    if (v.readyState >= 2 && v.currentTime === v._lastT) {
      // 卡在同一帧超过一轮：重新 seek 一下，常见于 iOS 休眠恢复
      v._stuck = (v._stuck || 0) + 1;
      if (v._stuck >= 2) { v._stuck = 0; try { v.currentTime = 0; } catch (e) {} safePlay(v); }
    } else {
      v._stuck = 0;
    }
    v._lastT = v.currentTime;
  }, 2000);
  // 同步解锁两个 <video> 槽位（iOS WKWebView 要求每个 video 元素都在用户手势内触发过 play()）
  var unlocked = false;
  function unlock() {
    if (document.hidden) return;
    slots.forEach(function (v) {
      try {
        v.muted = true; v.defaultMuted = true; v.playsInline = true;
        if (!v.dataset.clip) load(v, v === slots[0] ? 'idle' : 'speaking');
        if (v.paused) {
          var pr = v.play();
          if (pr && pr.then) {
            pr.then(function () {
              // 非当前显示槽位解锁后先暂停省电，已拿到 iOS 播放许可
              if (v !== active && (!pending || pending.video !== v)) {
                try { v.pause(); } catch (e0) {}
              }
            }).catch(function () {});
          }
        }
      } catch (e) {}
    });
    unlocked = true;
    if (active && active.paused) safePlay(active);
    else if (!active && !pending) play(wanted || 'idle');
  }
  // 首次触摸/点击时同步解锁双槽 + 唤醒暂停的视频
  ['pointerdown', 'touchstart', 'click'].forEach(function (ev) {
    document.addEventListener(ev, function () {
      if (!unlocked) unlock();
      else if (active && active.paused && !document.hidden) safePlay(active);
    }, { capture: true, passive: true });
  });

  function cancelPending() {
    if (!pending) return;
    pending.cleanup();
    pending.video.pause();
    pending = null;
  }

  function stopDrawing() {
    if (!renderedVideo) return;
    if (renderedVideo.cancelVideoFrameCallback) renderedVideo.cancelVideoFrameCallback(renderFrame);
    else cancelAnimationFrame(renderFrame);
    renderedVideo = null;
  }

  function drawContinuously(video) {
    stopDrawing();
    renderedVideo = video;
    var lastTime = -1;
    function update() {
      if (renderedVideo !== video || document.hidden || !renderer) return;
      if (video.currentTime !== lastTime && video.readyState >= 2) {
        if (!renderer.draw(video)) { poster(); return; }
        lastTime = video.currentTime;
      }
      renderFrame = video.requestVideoFrameCallback ? video.requestVideoFrameCallback(update) : requestAnimationFrame(update);
    }
    var pumped = false;
    function pump() { if (renderedVideo !== video) return; update(); }
    renderFrame = video.requestVideoFrameCallback ? video.requestVideoFrameCallback(function () { pumped = true; update(); }) : requestAnimationFrame(update);
    // 看门狗：rVFC 注册了却一直不回调（旧 WebKit / 后台恢复）时，改用 rAF 驱动
    setTimeout(function () {
      if (pumped || renderedVideo !== video || !video.requestVideoFrameCallback) return;
      if (renderFrame && video.cancelVideoFrameCallback) { try { video.cancelVideoFrameCallback(renderFrame); } catch (e) {} }
      renderFrame = requestAnimationFrame(pump);
    }, 1200);
  }

  function poster() {
    stopDrawing();
    stage.dataset.action = 'idle';
    delete stage.dataset.videoReady;
    if (active) {
      active.pause();
      active.classList.remove('is-visible');
      active = null;
    }
  }

  function play(name) {
    if (!clips[name]) return;
    wanted = name;
    clearTimeout(warmTimer);
    if (!renderer || parked || document.hidden) return;
    if (pending && pending.name === name) return;
    cancelPending();
    if (active && active.dataset.clip === name && !active.ended && !active.error) {
      var current = active;
      safePlay(current);
      drawContinuously(current);
      return;
    }

    var next = slots[active === slots[0] ? 1 : 0];
    var deadline;
    var frame;
    var painting;
    var frameFallback;
    function cleanup() {
      clearTimeout(deadline);
      clearInterval(frameFallback);
      cancelAnimationFrame(painting);
      if (frame != null) next.cancelVideoFrameCallback(frame);
      next.removeEventListener('playing', ready);
      next.removeEventListener('error', failed);
    }
    function failed() {
      if (!pending || pending.cleanup !== cleanup) return;
      cancelPending();
      // 关键兜底：若备用槽被 iOS 自动播放策略拦截或解码失败，直接在已解锁的 active 槽上切源播放目标视频，绝不退回 idle
      if (active && active !== next && name !== active.dataset.clip) {
        try {
          load(active, name);
          active.loop = (name === 'idle' || name === 'speaking');
          active.playbackRate = name === 'speaking' ? 0.97 + Math.random() * 0.06 : 1;
          stage.dataset.action = name;
          safePlay(active);
          drawContinuously(active);
          return;
        } catch (e0) {}
      }
      if (wanted === 'idle') poster();
      else if (!active) play('idle');
    }
    function show() {
      if (!pending || pending.cleanup !== cleanup || next.readyState < 2) return;
      if (!renderer.draw(next)) { failed(); return; }
      cleanup();
      pending = null;
      if (active) {
        active.pause();
        active.classList.remove('is-visible');
      }
      next.classList.add('is-visible');
      active = next;
      stage.dataset.action = name;
      stage.dataset.videoReady = 'true';
      drawContinuously(next);
      warmTimer = setTimeout(function () {
        if (document.hidden || motion.matches || pending || active !== next ||
            (navigator.connection && navigator.connection.saveData)) return;
        var neighbor = slots[next === slots[0] ? 1 : 0];
        if (name === 'listening' || name === 'thinking' || (name === 'idle' && (waiting || voice === 'speaking'))) {
          load(neighbor, 'speaking');
        } else if (name === 'idle') {
          load(neighbor, 'listening');
        } else {
          load(neighbor, 'idle');
        }
      }, name === 'thinking' ? 100 : 400);
    }
    function ready() {
      if (next.requestVideoFrameCallback && next.cancelVideoFrameCallback) {
        frame = next.requestVideoFrameCallback(show);
      }
      // iOS WKWebView 对隐藏 <video> 会节流 rVFC，且 1.5MB MP4 首帧解码常超过 180ms；
      // 改为每 80ms 轮询，只要首帧就绪立刻切换显示，彻底解决切不动一直停在 idle。
      clearInterval(frameFallback);
      frameFallback = setInterval(function () {
        if (!pending || pending.cleanup !== cleanup) { clearInterval(frameFallback); return; }
        if (next.readyState >= 2 && !next.paused) show();
      }, 80);
    }

    pending = { name: name, video: next, cleanup: cleanup };
    load(next, name);
    next.loop = (name === 'idle' || name === 'speaking');
    next.playbackRate = name === 'speaking' ? 0.97 + Math.random() * 0.06 : 1;
    if (next.currentTime > 0) next.currentTime = 0;
    next.addEventListener('playing', ready, { once: true });
    next.addEventListener('error', failed, { once: true });
    deadline = setTimeout(failed, 5000);
    // Keep the visible frame until the next slot has a decoded frame.
    if (active && active.dataset.clip === 'speaking' && name !== 'speaking') active.pause();
    next.play().catch(failed);
  }

  slots.forEach(function (video) {
    video.addEventListener('ended', function () {
      if (active !== video || pending) return;
      var name = video.dataset.clip;
      if (name === 'speaking' && voice === 'speaking') betweenGestures = true;
      play('idle');
      if (name === 'listening' && voice === 'listening') scheduleListening();
    });
    video.addEventListener('error', function () {
      if (active === video && !pending) {
        poster();
        if (wanted !== 'idle') play('idle');
      }
    });
  });
  window.addEventListener('online', function () { play(wanted); });
  function syncVisibility() {
    cancelPending();
    clearTimeout(warmTimer);
    if (document.hidden) {
      clearTimeout(listeningTimer);
      stopDrawing();
      if (active) active.pause();
    } else {
      play(wanted);
      if (voice === 'listening' && wanted === 'idle') scheduleListening();
    }
  }
  document.addEventListener('visibilitychange', syncVisibility);
  window.addEventListener('pagehide', function () {
    parked = true;
    cancelPending();
    clearTimeout(warmTimer);
    clearTimeout(listeningTimer);
    poster();
    slots.forEach(function (video) {
      video.removeAttribute('src');
      delete video.dataset.clip;
      video.load();
    });
  });
  window.addEventListener('pageshow', function (event) {
    if (!event.persisted) return;
    parked = false;
    play(wanted);
  });
  if (motion.addEventListener) motion.addEventListener('change', syncVisibility);
  canvas.addEventListener('webglcontextlost', function (event) {
    event.preventDefault();
    renderer = null;
    cancelPending();
    poster();
  });
  canvas.addEventListener('webglcontextrestored', function () {
    setupRenderer();
    play(wanted);
  });
  var still = stage.querySelector('img');
  var stillSrc = still.getAttribute('src');
  var posterTries = 0;
  // iOS 挂后台回来常把解码后的图丢掉，<img> 会抛 error。以前这里直接标 posterMissing 就再也不清了，
  // 结果人物永久退成球体。现在改成重试几次，装回来的图立刻恢复。
  function posterMissing() {
    if (document.hidden) return;
    if (posterTries >= 3) { stage.dataset.posterMissing = 'true'; return; }
    posterTries++;
    setTimeout(function () {
      if (document.hidden || stage.dataset.posterMissing) return;
      still.src = stillSrc + (stillSrc.indexOf('?') < 0 ? '?' : '&') + 'r=' + posterTries + Date.now();
    }, 260 * posterTries);
  }
  function posterLoaded() {
    posterTries = 0;
    delete stage.dataset.posterMissing;
  }
  still.addEventListener('error', posterMissing);
  still.addEventListener('load', posterLoaded);
  if (still.complete && !still.naturalWidth) posterMissing();

  // 回到前台：WebGL 上下文可能已经被系统回收，_rerenderer 为空就会一直只有静态图。
  function wake() {
    if (!renderer) setupRenderer();
    if (stage.dataset.posterMissing) {
      posterTries = 0;
      delete stage.dataset.posterMissing;
      still.src = stillSrc + (stillSrc.indexOf('?') < 0 ? '?' : '&') + 'w=' + Date.now();
    }
    parked = false;
    if (!document.hidden) play(wanted);
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) wake(); });
  window.addEventListener('pageshow', wake);
  window.addEventListener('focus', wake);

  function reaction(name) {
    var now = Date.now();
    if (!name || !clips[name] || document.hidden || voice === 'speaking' || voice === 'listening' || waiting ||
        (lastReaction && now - lastReaction < 1200) ||
        (cooldown[name] && now - cooldown[name] < 2400)) return;
    cooldown[name] = lastReaction = now;
    play(name);
  }

  var voice;
  var audioContext;
  var analyser;
  var input;
  var waveform;
  var sampleTimer;
  var thinkTimer;
  var silenceTimer;
  var waitingTimer;
  var responseId;
  var inputTurn;
  var candidate;
  var lastHeard;
  var loudSamples;
  var interrupted;
  var waiting;
  var reactionAfterVoice;
  var betweenGestures = false;

  // 空闲轮播：没有语音事件时，在几个温和表情之间慢慢换，别让形象看起来是张静止图
  var IDLE_ROTATE = ['idle', 'happy', 'playful', 'wink', 'shy'];
  var idleIdx = 0;
  var idleTimer = null;
  function scheduleIdleVariety() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      // 通话中或正在思考/听/说时不做随机轮播，避免把对应表情冲掉
      if (document.hidden || parked || waiting || voice === 'listening' || voice === 'speaking' || voice === 'thinking') return scheduleIdleVariety();
      if (window.LumiVoice && window.LumiVoice.connected && window.LumiVoice.connected()) return scheduleIdleVariety();
      if (wanted !== 'idle') return scheduleIdleVariety();
      idleIdx = (idleIdx + 1) % IDLE_ROTATE.length;
      var name = IDLE_ROTATE[idleIdx];
      play(name);
      setTimeout(function () { if (!document.hidden && !parked && wanted === name) play('idle'); scheduleIdleVariety(); }, 4200);
    }, 6000);
  }

  function scheduleListening() {
    clearTimeout(listeningTimer);
    listeningTimer = setTimeout(function () {
      if (voice === 'listening' && !document.hidden) play('listening');
    }, 10000 + Math.random() * 7000);
  }

  function phase(next) {
    voice = next;
    betweenGestures = false;
    clearTimeout(thinkTimer);
    clearTimeout(silenceTimer);
    clearTimeout(listeningTimer);
    play(next);
  }

  function finishSpeech() {
    if (voice !== 'speaking' && voice !== 'thinking' && !waiting) return;
    clearTimeout(waitingTimer);
    var queued = reactionAfterVoice;
    responseId = null;
    waiting = false;
    reactionAfterVoice = null;
    phase('idle');
    reaction(queued);
  }

  function heardAudio() {
    if (interrupted || voice === 'listening') return;
    waiting = false;
    clearTimeout(waitingTimer);
    var now = performance.now();
    var pause = now - lastHeard;
    lastHeard = now;
    if (voice !== 'speaking') phase('speaking');
    else if (betweenGestures && pause >= 185 && pause < 480) {
      betweenGestures = false;
      play('speaking');
    }
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(finishSpeech, 12000);
  }

  function sample() {
    if (!input || !audioContext || audioContext.state !== 'running' || document.hidden) return;
    analyser.getByteTimeDomainData(waveform);
    var power = 0;
    for (var i = 0; i < waveform.length; i++) {
      var level = (waveform[i] - 128) / 128;
      power += level * level;
    }
    if (power / waveform.length > 0.000045) loudSamples++;
    else loudSamples = 0;
    if (loudSamples >= 2) heardAudio();
    /* 不再用 AnalyserNode 静音 480ms 掐断 speaking：iOS WebKit 对 WebRTC 远端音轨常输出全 0，会误杀 10_speaking */
  }

  function arm() {
    scheduleIdleVariety();
    try {
      var spare = slots[active === slots[0] ? 1 : 0];
      if (spare && !spare.dataset.clip) load(spare, 'speaking');
    } catch (e0) {}
    var Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    try {
      if (!audioContext) audioContext = new Audio();
      audioContext.resume().catch(function () {});
    } catch (error) {}
  }

  function attach(stream) {
    if (!audioContext) return;
    try {
      if (input) input.disconnect();
      clearInterval(sampleTimer);
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 1024;
      waveform = new Uint8Array(analyser.fftSize);
      input = audioContext.createMediaStreamSource(stream);
      input.connect(analyser);
      sampleTimer = setInterval(sample, 45);
    } catch (error) {
      input = null;
    }
  }

  // 按日常对话情境自然触发 8 种表情（不用刻意下指令）
  function classify(text) {
    var s = String(text || '');
    if (!s) return null;
    // 12_angry：摆烂/逃避学习/熬夜/抱怨/挑衅
    if (/不想学|不背了|摆烂|摸鱼|明天再|今天算了|忘了复习|没复习|懒得|熬夜|通宵|换个老师|你好笨|讨厌|生气|发火|气死|烦死|quit|give up|too lazy|skip today|didn't study|stay up late|boring|angry|mad|annoyed|hate/i.test(s)) return 'angry';
    // 07_surprised：意外消息/突然顿悟/考过或拿offer/震惊
    if (/原来是这样|还能这样|真的假的|考了满分|过了四级|过了六级|过了雅思|过了托福|拿到\s*offer|出国|猜猜看|吓我一跳|没想到|太意外|惊讶|吃惊|震惊|居然|天哪|不会吧|真的吗|哇塞|哇哦|passed|got an offer|guess what|wait what|seriously\?|no way|wow|unbelievable|omg|whoa|surpris/i.test(s)) return 'surprised';
    // 11_tsundere：逗她/偷懒要答案/傲娇拌嘴
    if (/帮我写作业|直接告诉我答案|直接给答案|你是不是想我|你管我|随便说说|拿你没办法|下不为例|傲娇|才不是|勉强|笨蛋|哼|谁管你|do my homework|give me the answer|miss me|this time only|tsundere|hmph|whatever/i.test(s)) return 'tsundere';
    // 02_shy：真诚夸奖/感谢/讲清楚了/温暖互动
    if (/多亏你|幸好有你|讲得真清楚|讲得很好|听懂了谢谢|声音好听|好聪明|有你真好|想你了|害羞|脸红|不好意思|夸你|你真棒|你真好|你真可爱|你太可爱|好可爱|教得真好|喜欢你|爱你|谢谢|感谢|多谢|辛苦了|makes sense|explained.*well|appreciate|you're the best|best teacher|thank|cute|sweet|blush|shy|love you/i.test(s)) return 'shy';
    // 05_wink：问记忆技巧/区分方法/小窍门/分享干货
    if (/怎么记|怎么区分|有什么技巧|怎么背|顺口溜|记忆法|小窍门|秘诀|秘密|悄悄|记住哦|小技巧|眨眼|眨个眼|how to remember|difference between|any trick|memory hack|pro tip|shortcut|fun fact|secret|wink|here's a tip/i.test(s)) return 'wink';
    // 06_pout：告别要走/没空陪聊/学累了/受挫委屈
    if (/我要走了|先走了|拜拜|再见|下次聊|没空|好忙|好久没来|记不住|背不下|考砸|好难|太难了|头疼|累死|累坏|好累|疲惫|难过|沮丧|委屈|撒娇|嘟嘴|呜呜|gotta go|bye|see you|too busy|can't remember|failed|stressed|headache|so tired|exhausted|too hard|difficult|sad|pout/i.test(s)) return 'pout';
    // 03_playful：轻松闲聊（美食/宠物/电影/周末/游戏/笑话）
    if (/周末|吃什么|好吃|奶茶|咖啡|火锅|看电影|追剧|小猫|小狗|猫|狗|旅游|旅行|打游戏|玩游戏|猜谜|笑话|搞笑|哈哈|嘻嘻|嘿嘿|好玩|有趣|逗我|幽默|开玩笑|调皮|weekend|coffee|movie|pizza|food|cat|dog|travel|game|joke|funny|haha|hehe|lol|playful|kidding/i.test(s)) return 'playful';
    // 04_happy：打招呼/学会了/完成任务/正反馈
    if (/早上好|早安|晚上好|下午好|你好|嗨|学会了|懂了|明白了|记住了|背完了|学完了|做完了|完成了|打卡|进步了|答对|全对|对啦|完全正确|没错|考得不错|恭喜|不错|很棒|厉害|优秀|加油|开心|高兴|快乐|太好了|棒极了|太棒了|good morning|good evening|hello|hi\b|correct|exactly|spot on|nailed it|brilliant|got it|i understand|finished|done|progress|happy|great|awesome|wonderful|nice|congrats|good job|well done|excellent|yay|perfect/i.test(s)) return 'happy';
    return null;
  }

  // 每句话兜底表情：先走精准情境词，没命中时按语气与轮换挑一个自然反应（不连续重复）
  var SOFT_POOL = ['happy', 'playful', 'wink', 'shy'];
  var softIdx = 0;
  var lastSoft = '';
  function pickEmotion(text) {
    var exact = classify(text);
    if (exact) { lastSoft = exact; return exact; }
    var s = String(text || '').trim();
    if (!s) return null;
    if (/[？?]|吗$|怎么|为什么|什么|what|how|why|can you/i.test(s)) {
      lastSoft = lastSoft === 'wink' ? 'playful' : 'wink';
      return lastSoft;
    }
    if (/[！!]/.test(s)) {
      lastSoft = lastSoft === 'happy' ? 'surprised' : 'happy';
      return lastSoft;
    }
    var pick = SOFT_POOL[softIdx++ % SOFT_POOL.length];
    if (pick === lastSoft) pick = SOFT_POOL[softIdx++ % SOFT_POOL.length];
    lastSoft = pick;
    return pick;
  }

  function event(message) {
    var type = message.type;
    if (type === 'input_audio_buffer.speech_started') {
      interrupted = true;
      waiting = false;
      loudSamples = 0;
      clearTimeout(waitingTimer);
      inputTurn = message.item_id || null;
      responseId = null;
      candidate = reactionAfterVoice = null;
      phase('listening');
    } else if (type === 'input_audio_buffer.speech_stopped') {
      waiting = true;
      candidate = message.item_id || inputTurn || true;
      phase('idle');
      thinkTimer = setTimeout(function () {
        if (waiting) phase('thinking');
      }, 650);
      clearTimeout(waitingTimer);
      waitingTimer = setTimeout(finishSpeech, 12000);
    } else if (type === 'conversation.item.input_audio_transcription.completed') {
      if (candidate && (candidate === true || !message.item_id || candidate === message.item_id)) {
        reactionAfterVoice = pickEmotion(String(message.transcript || '')) || reactionAfterVoice;
        candidate = null;
      }
    } else if (type === 'response.created') {
      responseId = message.response && message.response.id;
      interrupted = false;
      waiting = false;
      // 立刻切到说话视频，不依赖音频采样器（iOS 上 WebRTC 远端音频常拿不到 PCM）
      heardAudio();
    } else if (type === 'output_audio_buffer.started' ||
               type === 'response.audio.delta' || type === 'response.output_audio.delta' ||
               type === 'response.audio_transcript.delta' || type === 'response.output_audio_transcript.delta') {
      if (!interrupted && (!message.response_id || !responseId || message.response_id === responseId)) heardAudio();
    } else if (type === 'response.audio_transcript.done' || type === 'response.output_audio_transcript.done') {
      var lt = String(message.transcript || '');
      if (lt) reactionAfterVoice = pickEmotion(lt) || reactionAfterVoice;
    } else if (type === 'output_audio_buffer.stopped' || type === 'output_audio_buffer.cleared' ||
               type === 'response.audio.done' || type === 'response.output_audio.done') {
      if (!interrupted && (!message.response_id || !responseId || message.response_id === responseId)) {
        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(finishSpeech, 250);
      }
    } else if (type === 'response.done') {
      var result = message.response || {};
      if (responseId && result.id && responseId !== result.id) return;
      if (result.status === 'cancelled' || result.status === 'failed') finishSpeech();
      else if (voice === 'speaking' || waiting) {
        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(finishSpeech, 900);
      }
    }
  }

  function reset() {
    clearTimeout(idleTimer);
    idleIdx = 0;
    clearInterval(sampleTimer);
    clearTimeout(waitingTimer);
    if (input) input.disconnect();
    if (audioContext) audioContext.close().catch(function () {});
    audioContext = input = null;
    candidate = responseId = inputTurn = reactionAfterVoice = null;
    waiting = false;
    interrupted = false;
    loudSamples = 0;
    phase('idle');
  }

  function consumeAnswer() {
    try {
      var at = Number(sessionStorage.getItem('lumi-avatar-correct') || 0);
      sessionStorage.removeItem('lumi-avatar-correct');
      if (at > 0 && Date.now() - at < 15000) reaction('happy');
    } catch (error) {}
  }
  window.addEventListener('pageshow', consumeAnswer);

  loudSamples = 0;
  interrupted = false;
  phase('idle');
  function debug() {
    return {
      wanted: wanted, voice: voice, parked: parked, hidden: document.hidden, idleIdx: idleIdx,
      active: active ? active.dataset.clip : null, pending: pending ? pending.name : null,
      renderer: !!renderer, ready: stage.dataset.videoReady || null
    };
  }
  // 普通文字聊天 TTS 联动：开始朗读切 speaking，结束切回 idle 并按内容给一次表情
  function setSpeaking(on, text) {
    if (on) {
      interrupted = false;
      waiting = false;
      if (text) reactionAfterVoice = pickEmotion(text) || reactionAfterVoice;
      phase('speaking');
    } else {
      if (text && !reactionAfterVoice) reactionAfterVoice = pickEmotion(text);
      finishSpeech();
    }
  }
  // 文字聊天/用户发消息时直接触发对应表情（即使静音也能立刻看到动作变化）
  function reactText(text, who) {
    var emo = pickEmotion(text);
    if (!emo) return null;
    if (voice === 'speaking') { reactionAfterVoice = emo; return emo; }
    if (who === 'me') {
      // 用户主动说/打触发词，立刻给反馈
      cooldown[emo] = 0; lastReaction = 0;
      play(emo);
      return emo;
    }
    reaction(emo);
    return emo;
  }
  // 轻点人物形象时给一个俏皮互动表情
  var TAP_CLIPS = ['wink', 'happy', 'playful', 'shy', 'pout', 'tsundere'];
  var tapIdx = 0;
  stage.addEventListener('click', function () {
    if (voice === 'speaking' || voice === 'listening') return;
    var emo = TAP_CLIPS[tapIdx++ % TAP_CLIPS.length];
    play(emo);
  });
  window.LumiAvatar = { arm: arm, unlock: unlock, attach: attach, event: event, reset: reset, setSpeaking: setSpeaking, reactText: reactText, classify: classify, play: play, debug: debug };
}());

