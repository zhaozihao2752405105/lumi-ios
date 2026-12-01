/* Lumi 动态形象状态机（分层管理 + AI 语义驱动 + 防误打断 + iOS 无闪烁叠化与无缝循环） */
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
  var BASE_SET = { idle: 1, listening: 1, thinking: 1, speaking: 1 };
  var MOOD_SET = { shy: 1, playful: 1, happy: 1, wink: 1, pout: 1, surprised: 1, tsundere: 1, angry: 1 };
  var SEAMLESS_LOOP = { idle: 1, listening: 1, thinking: 1, speaking: 1 };

  // 版本号跟着脚本自己的 ?v= 走，发版时自动带最新参数
  var VER = (function () {
    var tags = document.querySelectorAll('script[src*="assets/lumi-avatar/avatar.js"]');
    var src = tags.length ? String(tags[tags.length - 1].src) : '';
    var m = src.match(/[?&]v=([^&]+)/);
    return m ? m[1] : '20261201perf25';
  })();

  var slots = Array.from(stage.querySelectorAll('video')).slice(0, 2);
  var canvas = stage.querySelector('canvas');
  var still = stage.querySelector('img');
  var stillSrc = still ? still.getAttribute('src') : '';

  // 确保两槽位始终挂在可视 DOM 内（绝不用 display:none / visibility:hidden / 0x0 / opacity:0，防止 iOS 冻结 currentTime）
  slots.forEach(function (v, idx) {
    v.muted = true;
    v.defaultMuted = true;
    v.playsInline = true;
    v.setAttribute('muted', '');
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.style.position = 'fixed';
    v.style.left = '0';
    v.style.top = '0';
    v.style.width = '2px';
    v.style.height = '2px';
    v.style.opacity = '0.001';
    v.style.pointerEvents = 'none';
    v.style.display = 'block';
    v.style.visibility = 'visible';
    v.style.zIndex = idx === 0 ? '2' : '1';
  });

  /* ---------- fetch + Blob URL 内存缓存（彻底绕开 iOS AVPlayer 本地 206 Range stalled） ---------- */
  var blobUrlCache = new Map();
  var blobFetchPending = new Map();
  var corePrewarmed = false;

  function rawClipUrl(name) {
    return media + clips[name] + '.matte.mp4?v=' + VER;
  }

  function getClipUrl(name) {
    if (!clips[name]) return Promise.reject(new Error('unknown_clip'));
    if (blobUrlCache.has(name)) return Promise.resolve(blobUrlCache.get(name));
    if (blobFetchPending.has(name)) return blobFetchPending.get(name);
    var raw = rawClipUrl(name);
    if (typeof fetch !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return Promise.resolve(raw);
    }
    var p = fetch(raw, { credentials: 'same-origin' })
      .then(function (res) {
        if (!res || !res.ok) throw new Error('http_' + (res ? res.status : 0));
        return res.blob();
      })
      .then(function (blob) {
        var objUrl = URL.createObjectURL(blob);
        blobUrlCache.set(name, objUrl);
        blobFetchPending.delete(name);
        if (name === 'idle' || name === (emotionState || baseState || 'idle')) {
          if (stage.hasAttribute('data-stalled') || (!active && !pending && !crossfade)) {
            setTimeout(function () { recoverFromStalled('blob:' + name); }, 0);
          }
        }
        return objUrl;
      })
      .catch(function () {
        blobFetchPending.delete(name);
        return raw;
      });
    blobFetchPending.set(name, p);
    return p;
  }

  function prewarmCoreClips() {
    if (corePrewarmed) return;
    corePrewarmed = true;
    // 温和预热：只后台缓预热最高频的 5 个片段（待机/说话 + 纯待机日常 3 动作），间隔 1200ms 且避开通话叠化高峰，
    // 避免一进页狂下 17MB MP4 挤爆 iOS WKWebView 内存与本地服务导致聊天卡顿；其余 7 个片段本地 127.0.0.1 按需 20ms 秒取并缓存
    var warmList = ['idle', 'speaking', 'wink', 'happy', 'playful'];
    var idx = 0;
    function step() {
      if (idx >= warmList.length) return;
      if (document.hidden || parked) { setTimeout(step, 2000); return; }
      var busy = !!crossfade || !!pending;
      try { if (window.LumiVoice && LumiVoice.speaking && LumiVoice.speaking()) busy = true; } catch (e) {}
      if (busy) { setTimeout(step, 1200); return; }
      var name = warmList[idx++];
      if (blobUrlCache.has(name)) { setTimeout(step, 300); return; }
      getClipUrl(name).catch(function () {}).then(function () { setTimeout(step, 1200); });
    }
    setTimeout(step, 800);
  }
  // 进入 chat.html 即静默预取 01_idle，点「动态形象」时同步手势内可直接命中 Blob 秒播，绝不进 data-stalled 上下浮动静态图
  setTimeout(function () {
    if (!document.hidden && !blobUrlCache.has('idle')) getClipUrl('idle').catch(function () {});
  }, 60);

  var renderer = null;
  function setupRenderer() {
    try { renderer = window.LumiAvatarMatte && window.LumiAvatarMatte.create(canvas); } catch (e) { renderer = null; }
  }
  setupRenderer();

  /* ---------- 播放槽位与叠化状态 ---------- */
  var active = null;           // 当前主播放 <video>
  var pending = null;          // 正在预解码的切换请求 { token, name, video, cleanup, isLoop }
  var crossfade = null;        // 正在叠化 { token, from, to, start, dur, finishTimer, name }
  var switchToken = 0;         // 递增竞态锁：任何新切换立刻作废旧解码/旧叠化
  var rafId = 0;
  var parked = false;
  var unlocked = false;
  var loopCount = 0;           // 统计无缝自叠化循环次数（供测试与调试）
  var lastErr = '-';
  var fpsCount = 0, matteFps = 0, fpsWindowAt = performance.now();
  var switchLog = [];          // 最近 20 次切换记录（供调试）

  /* ---------- 分层状态机（底层循环态 + 上层情绪态） ---------- */
  var baseState = 'idle';      // idle | listening | thinking | speaking
  var emotionState = null;     // null | shy | playful | happy | wink | pout | surprised | tsundere | angry
  var emotionSource = null;    // ai | keyword | tap | ambient
  var emotionStartAt = 0;
  var emotionMidTimer = 0;     // 3.2s 检查：若仍在 speaking 则平滑淡回 speaking
  var emotionEndTimer = 0;     // 5.0s 兜底结束回底层态
  var idleDelayTimer = 0;      // 结束对话后 480ms 再回 idle，保留呼吸感
  var ambientTimer = 0;        // 纯待机日常小动作（首次 8~10s，之后每 12~15s 穿插 wink / happy / playful）
  var AMBIENT_CLIPS = ['wink', 'happy', 'playful'];
  var ambientIdx = 0;
  var ambientFired = 0;
  var voiceDraft = '';
  var thinkTimer = 0;
  var speechSafetyTimer = 0;
  var currentTurnId = 0;
  var activeResponseId = null;
  var aiMoodSetInTurn = false;
  var aiMoodLastInTurn = null;
  var keywordMoodSetInTurn = false;
  var directMoodInTurn = null;
  var queuedAfterReply = null;
  var lastRate = 1;

  function logSwitch(kind, name) {
    switchLog.push({ t: Date.now(), kind: kind, name: name, turn: currentTurnId, base: baseState, emo: emotionState });
    if (switchLog.length > 20) switchLog.shift();
  }

  function clearAmbientTimer() {
    if (ambientTimer) { clearTimeout(ambientTimer); ambientTimer = 0; }
  }

  function scheduleAmbientIdle(retryMs) {
    clearAmbientTimer();
    if (!isStageVisible() || baseState !== 'idle' || emotionState) return;
    var delay;
    if (typeof retryMs === 'number' && retryMs > 0) {
      delay = retryMs;
    } else if (ambientFired === 0) {
      delay = 8000 + Math.floor(Math.random() * 2000);
    } else {
      delay = 12000 + Math.floor(Math.random() * 3000);
    }
    ambientTimer = setTimeout(function () {
      ambientTimer = 0;
      if (!isStageVisible() || baseState !== 'idle' || emotionState) return;
      // 撞上 01_idle 无缝循环叠化或仍在说话时，600ms 后重检，绝不再白等 12~15s 或断链
      var voiceBusy = false;
      try { voiceBusy = !!(window.LumiVoice && LumiVoice.speaking && LumiVoice.speaking()); } catch (e) {}
      if (pending || crossfade || voiceBusy) {
        scheduleAmbientIdle(600);
        return;
      }
      ambientFired += 1;
      var emo = AMBIENT_CLIPS[ambientIdx++ % AMBIENT_CLIPS.length];
      triggerMood(emo, { source: 'ambient', turnId: currentTurnId });
    }, delay);
  }

  function clearEmotionTimers() {
    if (emotionMidTimer) { clearTimeout(emotionMidTimer); emotionMidTimer = 0; }
    if (emotionEndTimer) { clearTimeout(emotionEndTimer); emotionEndTimer = 0; }
  }

  function clearAllTurnTimers() {
    clearEmotionTimers();
    clearAmbientTimer();
    if (idleDelayTimer) { clearTimeout(idleDelayTimer); idleDelayTimer = 0; }
    if (thinkTimer) { clearTimeout(thinkTimer); thinkTimer = 0; }
    if (speechSafetyTimer) { clearTimeout(speechSafetyTimer); speechSafetyTimer = 0; }
  }

  function applySlotSource(video, name, url) {
    if (!video || !clips[name]) return;
    if (video.dataset.clip === name && video.dataset.blobSrc === url && !video.error && video.readyState >= 2) {
      return;
    }
    video._intentionalPause = true;
    try { video.pause(); } catch (e) {}
    video.preload = 'auto';
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.loop = false; // 底层循环态统一走自叠化无缝循环，不用原生 loop 硬跳帧
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.dataset.clip = name;
    video.dataset.blobSrc = url;
    video.src = url;
    video.load();
  }

  function pickSpeakingRate() {
    // 10_speaking 每轮循环在 0.93~1.06 间微调，避免 15~20s 长对话出现机械重复感
    var r = 0.93 + Math.random() * 0.13;
    if (Math.abs(r - lastRate) < 0.025) r = lastRate > 1.0 ? 0.95 : 1.04;
    lastRate = Math.round(r * 1000) / 1000;
    return lastRate;
  }

  function cancelPending() {
    if (!pending) return;
    var p = pending;
    pending = null;
    try { p.cleanup(); } catch (e) {}
    if (p.video && p.video !== active && (!crossfade || p.video !== crossfade.from)) {
      p.video._intentionalPause = true;
      try { p.video.pause(); } catch (e) {}
    }
  }

  function finishCrossfadeNow() {
    if (!crossfade) return;
    var cf = crossfade;
    crossfade = null;
    if (cf.finishTimer) clearTimeout(cf.finishTimer);
    var oldV = cf.from;
    var newV = cf.to;
    if (oldV && oldV !== newV) {
      oldV._intentionalPause = true;
      try { oldV.pause(); } catch (e) {}
      oldV.style.zIndex = '1';
      oldV.classList.remove('is-visible');
    }
    if (newV) {
      newV.style.zIndex = '2';
      newV.classList.add('is-visible');
      active = newV;
      stage.dataset.action = cf.name;
      stage.dataset.videoReady = 'true';
    }
  }

  function startRenderLoop() {
    if (rafId) return;
    function tick() {
      rafId = 0;
      if (document.hidden || parked || !renderer) return;
      if (crossfade) {
        var cf = crossfade;
        var elapsed = performance.now() - cf.start;
        var p = Math.min(1, elapsed / cf.dur);
        // 平滑 ease-out
        var ease = 1 - (1 - p) * (1 - p);
        var drawn = false;
        if (cf.from && cf.to && cf.from.readyState >= 2 && cf.to.readyState >= 2 && renderer.drawBlend) {
          drawn = renderer.drawBlend(cf.from, cf.to, ease);
        } else if (cf.to && cf.to.readyState >= 2) {
          drawn = renderer.draw(cf.to);
        }
        if (drawn) fpsCount++; else if (renderer.lastError && renderer.lastError()) lastErr = 'm:' + renderer.lastError();
        if (p >= 1) finishCrossfadeNow();
      } else if (active && active.readyState >= 2) {
        var drawn2 = renderer.draw(active);
        if (drawn2) fpsCount++; else if (renderer.lastError && renderer.lastError()) lastErr = 'm:' + renderer.lastError();
        // 底层循环态按实际 duration 提前 0.35s 自叠化衔接，绝不停在 p:1
        var curName = active.dataset.clip;
        var dur = active.duration;
        if (SEAMLESS_LOOP[curName] && !pending && dur && isFinite(dur) && dur > 1.0 && active.currentTime >= dur - 0.25) {
          loopCount += 1;
          switchTo(curName, { duration: 180, isLoop: true });
        }
      }
      rafId = requestAnimationFrame(tick);
    }
    rafId = requestAnimationFrame(tick);
  }

  function stopRenderLoop() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }

  function safePlay(video) {
    if (!video) return;
    video._intentionalPause = false;
    var pr;
    try { pr = video.play(); } catch (e) { pr = null; }
    if (!pr || !pr.then) { stage.removeAttribute('data-stalled'); return; }
    pr.then(function () {
      stage.removeAttribute('data-stalled');
      startRenderLoop();
    }).catch(function (err) {
      if (video._intentionalPause || (err && err.name === 'AbortError')) return;
      lastErr = 'play:' + String((err && (err.name || err.message)) || err).slice(0, 28);
      if (!document.hidden) stage.setAttribute('data-stalled', '1');
    });
  }

  /* ---------- 核心切换函数（fetch+Blob 内存缓存 + 严格 A/B 双槽 + switchToken 竞态锁 + rs>=3 && ct>0 就绪门控） ---------- */
  function switchTo(name, opts) {
    opts = opts || {};
    if (!clips[name]) return;
    var fadeDur = opts.duration || 260;
    var isLoop = !!opts.isLoop;

    if (!isLoop && active && active.dataset.clip === name && !pending && !crossfade && !active.ended && !active.error) {
      stage.dataset.action = name;
      safePlay(active);
      startRenderLoop();
      return;
    }
    if (!isLoop && pending && pending.name === name) {
      stage.dataset.action = name;
      return;
    }

    if (parked || document.hidden || !renderer) {
      stage.dataset.action = name;
      return;
    }

    // 若正在叠化中被打断，先把当前叠化收尾，避免两槽位状态错乱
    if (crossfade) finishCrossfadeNow();
    cancelPending();

    var myToken = ++switchToken;
    var next = slots[active === slots[0] ? 1 : 0];
    if (!next) return;

    next.style.zIndex = '1';
    if (active) active.style.zIndex = '2';

    var pollTimer = 0;
    var deadlineTimer = 0;
    var retryTimer = 0;
    var vfcId = null;
    var playStartedAt = 0;

    function cleanup() {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
      if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = 0; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0; }
      if (vfcId != null && next.cancelVideoFrameCallback) {
        try { next.cancelVideoFrameCallback(vfcId); } catch (e) {}
        vfcId = null;
      }
      next.removeEventListener('playing', onPlaying);
      next.removeEventListener('error', onFailed);
    }

    function isSlotReady(v) {
      if (!v || v.paused || v.error) return false;
      if (v.readyState >= 3 && v.currentTime > 0) return true;
      // 兜底：部分桌面/无头环境首帧回调时 currentTime 仍为 0，播满 180ms 且 rs>=3 也可安全切换
      if (v.readyState >= 3 && playStartedAt && (Date.now() - playStartedAt) >= 180) return true;
      return false;
    }

    function commitFirstFrame() {
      if (myToken !== switchToken || !pending || pending.token !== myToken) return;
      if (!isSlotReady(next)) return;
      cleanup();
      pending = null;
      lastErr = '-';
      stage.removeAttribute('data-stalled');
      stage.dataset.action = name;
      stage.dataset.videoReady = 'true';
      logSwitch(isLoop ? 'loop' : 'switch', name);
      prewarmCoreClips();

      if (!active || active === next || active.readyState < 2) {
        next.style.zIndex = '2';
        next.classList.add('is-visible');
        active = next;
        if (renderer) renderer.draw(next);
        startRenderLoop();
        return;
      }

      var prev = active;
      next.style.zIndex = '2';
      prev.style.zIndex = '1';
      crossfade = {
        token: myToken,
        from: prev,
        to: next,
        name: name,
        start: performance.now(),
        dur: fadeDur,
        finishTimer: setTimeout(function () {
          if (crossfade && crossfade.token === myToken) finishCrossfadeNow();
        }, fadeDur + 90)
      };
      startRenderLoop();
    }

    function onPlaying() {
      if (myToken !== switchToken || !pending || pending.token !== myToken) return;
      stage.removeAttribute('data-stalled');
      if (!playStartedAt) playStartedAt = Date.now();
      if (next.requestVideoFrameCallback) {
        vfcId = next.requestVideoFrameCallback(function () {
          if (isSlotReady(next)) commitFirstFrame();
        });
      }
      if (!pollTimer) {
        pollTimer = setInterval(function () {
          if (myToken !== switchToken || !pending || pending.token !== myToken) {
            clearInterval(pollTimer); pollTimer = 0; return;
          }
          if (isSlotReady(next)) commitFirstFrame();
        }, 40);
      }
    }

    function onFailed() {
      if (myToken !== switchToken || !pending || pending.token !== myToken) return;
      cleanup();
      pending = null;
      // 如果是循环衔接失败，绝不让当前 active 停在结尾 p:1，立刻重播兜底
      if (isLoop && active && SEAMLESS_LOOP[active.dataset.clip]) {
        try {
          if (active.ended || (active.duration && active.currentTime >= active.duration - 0.15)) {
            active.currentTime = 0;
          }
          safePlay(active);
          startRenderLoop();
        } catch (eL) {}
        return;
      }
      // 非循环切源兜底：复用已解锁的 active 槽切到 Blob URL
      if (!isLoop && active && active !== next && name !== active.dataset.clip) {
        getClipUrl(name).then(function (url) {
          if (myToken !== switchToken || !active) return;
          try {
            applySlotSource(active, name, url);
            active.playbackRate = name === 'speaking' ? pickSpeakingRate() : 1;
            stage.dataset.action = name;
            safePlay(active);
            startRenderLoop();
            logSwitch('fallback-active', name);
          } catch (e0) {}
        }).catch(function () {});
        return;
      }
      if (!active) stage.setAttribute('data-stalled', '1');
    }

    pending = { token: myToken, name: name, video: next, cleanup: cleanup, isLoop: isLoop };
    deadlineTimer = setTimeout(onFailed, 6000);

    function startPlayOnNext(attempt) {
      if (myToken !== switchToken || !pending || pending.token !== myToken) return;
      next._intentionalPause = false;
      playStartedAt = Date.now();
      var pr;
      try { pr = next.play(); } catch (e) { pr = null; }
      if (pr && pr.catch) {
        pr.catch(function (err) {
          // 已被更新的切换作废，静默忽略，绝不污染 lastErr 或误触发 onFailed
          if (myToken !== switchToken || !pending || pending.token !== myToken) return;
          var en = String((err && (err.name || err.message)) || err);
          if (en === 'AbortError' && attempt < 2) {
            retryTimer = setTimeout(function () { retryTimer = 0; startPlayOnNext(attempt + 1); }, 80);
            return;
          }
          lastErr = 'sw:' + en.slice(0, 28);
          onFailed();
        });
      }
      if (next.readyState >= 2 && !next.paused) onPlaying();
    }

    function launchWithUrl(clipUrl) {
      if (myToken !== switchToken || !pending || pending.token !== myToken) return;
      applySlotSource(next, name, clipUrl);
      next.loop = false;
      next.playbackRate = name === 'speaking' ? pickSpeakingRate() : 1;
      try { if (next.currentTime > 0) next.currentTime = 0; } catch (e) {}
      next.addEventListener('playing', onPlaying, { once: true });
      next.addEventListener('error', onFailed, { once: true });
      startPlayOnNext(0);
    }

    // 命中内存 Blob 缓存时在当前同步调用栈（含点击手势内）立刻起播，不等微任务，彻底杜绝 NotAllowedError
    if (blobUrlCache.has(name)) {
      launchWithUrl(blobUrlCache.get(name));
    } else {
      getClipUrl(name).then(launchWithUrl).catch(function () {
        if (myToken === switchToken) onFailed();
      });
    }
  }

  /* ---------- 槽位结束、进度与防 iOS 意外暂停恢复 ---------- */
  // 缓存可见性，避免 300ms 定时器和 rAF 里反复读 stage.offsetWidth 强制触发 iOS 同步布局重排造成卡顿
  var cachedVisible = false;
  function refreshStageVisible() {
    cachedVisible = !document.hidden && !parked && stage.offsetWidth > 0 && stage.offsetHeight > 0;
    return cachedVisible;
  }
  function isStageVisible() {
    if (document.hidden || parked) return false;
    if (cachedVisible) return true;
    return refreshStageVisible();
  }
  var resumeThrottle = 0;
  function scheduleAutoResume(v) {
    if (resumeThrottle || !isStageVisible()) return;
    resumeThrottle = setTimeout(function () {
      resumeThrottle = 0;
      if (!isStageVisible()) return;
      if (v === active && v.paused && !v._intentionalPause) {
        if (v.ended && SEAMLESS_LOOP[v.dataset.clip]) {
          try { v.currentTime = 0; } catch (e) {}
        }
        safePlay(v);
      }
    }, 150);
  }
  var lastStallRecoverAt = 0;
  function recoverFromStalled() {
    if (parked || document.hidden || !isStageVisible()) return false;
    if (!renderer) setupRenderer();
    if (!renderer) return false;
    var isStalled = stage.hasAttribute('data-stalled');
    var needsVideo = !active || active.paused || active.error || active.readyState < 2;
    if (!isStalled && !needsVideo) return false;
    if (pending || crossfade) return false;
    var target = emotionState || baseState || 'idle';
    stage.removeAttribute('data-stalled');
    if (active && active.dataset.clip === target && !active.error && active.readyState >= 2) {
      safePlay(active);
      startRenderLoop();
    } else {
      switchTo(target, { duration: 200 });
      startRenderLoop();
    }
    if (baseState === 'idle' && !emotionState && !ambientTimer) scheduleAmbientIdle();
    return true;
  }
  function ensurePlaying() {
    if (!isStageVisible()) return false;
    if (!renderer) setupRenderer();
    var target = emotionState || baseState || 'idle';
    if (stage.hasAttribute('data-stalled')) stage.removeAttribute('data-stalled');
    if (!active) {
      if (!pending) switchTo(target, { duration: 200 });
      startRenderLoop();
      return true;
    }
    if (active.ended && SEAMLESS_LOOP[active.dataset.clip]) {
      try { active.currentTime = 0; } catch (e) {}
      safePlay(active);
    } else if (active.paused) {
      safePlay(active);
    }
    startRenderLoop();
    if (!ambientTimer && baseState === 'idle' && !emotionState) scheduleAmbientIdle();
    return !active.paused;
  }
  slots.forEach(function (v) {
    v.addEventListener('pause', function () {
      if (v._intentionalPause || v.ended || document.hidden || parked) return;
      if (v === active && isStageVisible()) scheduleAutoResume(v);
    });
    v.addEventListener('stalled', function () {
      lastErr = 'stalled';
      if (v === active && isStageVisible()) scheduleAutoResume(v);
    });
    v.addEventListener('error', function () {
      var code = v.error ? v.error.code : '?';
      lastErr = 'vid_err_' + code;
    });
    v.addEventListener('timeupdate', function () {
      if (v !== active || pending || crossfade) return;
      var cur = v.dataset.clip;
      var dur = v.duration;
      if (SEAMLESS_LOOP[cur] && dur && isFinite(dur) && dur > 1.0 && v.currentTime >= dur - 0.25) {
        loopCount += 1;
        switchTo(cur, { duration: 180, isLoop: true });
      }
    });
    v.addEventListener('ended', function () {
      if (v !== active) return;
      var cur = v.dataset.clip;
      if (MOOD_SET[cur] && emotionState === cur) {
        if (!pending && !crossfade) endEmotionAndReturn();
      } else if (SEAMLESS_LOOP[cur]) {
        // 兜底：无论是否有 pending，绝不允许停在 p:1 结尾
        if (!pending && !crossfade) {
          loopCount += 1;
          switchTo(cur, { duration: 240, isLoop: true });
        } else if (!crossfade) {
          try { v.currentTime = 0; } catch (e) {}
          safePlay(v);
        }
      }
    });
  });

  function endEmotionAndReturn() {
    clearEmotionTimers();
    emotionState = null;
    emotionSource = null;
    emotionStartAt = 0;
    var target = BASE_SET[baseState] ? baseState : 'idle';
    switchTo(target, { duration: 280 });
    if (target === 'idle') scheduleAmbientIdle();
  }

  /* ---------- 分层状态机调度（P0 / P1 / P2） ---------- */

  // P2：底层循环态切换（受情绪前 2.0s 保护期约束；纯待机自动小动作 ambient 可随时被说话/对话打断）
  function setBaseState(nextBase, opts) {
    opts = opts || {};
    if (!BASE_SET[nextBase]) return;
    if (idleDelayTimer) { clearTimeout(idleDelayTimer); idleDelayTimer = 0; }
    baseState = nextBase;
    if (nextBase !== 'idle') clearAmbientTimer();

    if (emotionState && emotionSource === 'ambient' && nextBase !== 'idle') {
      clearEmotionTimers();
      emotionState = null;
      emotionSource = null;
      emotionStartAt = 0;
    }

    // 若之前因 01_idle 尚未预取完掉入 data-stalled 静态兜底，下一次状态更新立即清除并起播真实视频
    if (stage.hasAttribute('data-stalled') && isStageVisible()) {
      stage.removeAttribute('data-stalled');
      if (!active && !pending && !crossfade) {
        switchTo(emotionState || nextBase, { duration: opts.duration || 220 });
        if (nextBase === 'idle' && !emotionState) scheduleAmbientIdle();
        return;
      }
    }

    // 情绪起播前 2.0s 内，禁止被 speaking / idle 抢占（仅更新 baseState 记住回落目标）
    if (emotionState && !opts.force) {
      var age = Date.now() - emotionStartAt;
      if (age < 2000 && (nextBase === 'speaking' || nextBase === 'idle')) return;
      // 超过 3.2s 且 Lumi 仍在说长句子：平滑淡回 10_speaking
      if (age >= 3200 && nextBase === 'speaking') {
        endEmotionAndReturn();
        return;
      }
      // 2.0~3.2s 之间，等待 3.2s 定时器或自然播完再回落
      if (nextBase === 'speaking' || nextBase === 'idle') return;
    }
    switchTo(nextBase, { duration: opts.duration || 260 });
    if (nextBase === 'idle' && !emotionState) scheduleAmbientIdle();
  }

  // P1：上层情绪态触发（每轮防反复重播；direct 显式表情点名 > ai 语义 > keyword 兜底单轮仅 1 次）
  function triggerMood(mood, opts) {
    opts = opts || {};
    var m = String(mood || '').toLowerCase().trim();
    if (!m || m === 'none' || !MOOD_SET[m]) return false;

    var source = opts.source || 'keyword';
    var turn = opts.turnId != null ? Number(opts.turnId) : currentTurnId;

    // 丢弃上一轮迟到的情绪事件
    if (turn < currentTurnId) return false;

    if (source === 'direct') {
      // 用户显式点名做某表情（如「做个生气的表情」）：本轮锁定，同一表情绝不重复播
      if (directMoodInTurn === m) return false;
      directMoodInTurn = m;
      aiMoodSetInTurn = true;
      aiMoodLastInTurn = m;
      keywordMoodSetInTurn = true;
    } else if (source === 'ai') {
      // 若本轮用户已显式点名某个表情，不允许 AI 泛化情绪顶掉用户点名的表情
      if (directMoodInTurn && directMoodInTurn !== m) return false;
      if (aiMoodLastInTurn === m) return false;
      aiMoodSetInTurn = true;
      aiMoodLastInTurn = m;
    } else if (source === 'keyword') {
      // 每轮关键词兜底最多触发 1 次，且不覆盖 direct / ai；彻底消灭聊天分句/说完后的反复触发
      if (directMoodInTurn || aiMoodSetInTurn || keywordMoodSetInTurn) return false;
      keywordMoodSetInTurn = true;
    }

    // 若与当前正在播放的情绪完全相同，忽略不从头重播（防鬼畜）；但若正卡在静态兜底则立刻恢复播放
    if (emotionState === m) {
      if (stage.hasAttribute('data-stalled') || (!active && !pending && !crossfade && isStageVisible())) {
        recoverFromStalled();
      }
      return false;
    }

    // P1 立即响应（无冷却）：直接叠化切到新情绪
    clearEmotionTimers();
    clearAmbientTimer();
    if (idleDelayTimer) { clearTimeout(idleDelayTimer); idleDelayTimer = 0; }
    if (stage.hasAttribute('data-stalled')) stage.removeAttribute('data-stalled');
    emotionState = m;
    emotionSource = source;
    emotionStartAt = Date.now();
    switchTo(m, { duration: 260 });

    // 3.2s 检查：若 Lumi 仍在说长句子，平滑淡回 10_speaking
    var myTurn = currentTurnId;
    var myMood = m;
    emotionMidTimer = setTimeout(function () {
      emotionMidTimer = 0;
      if (currentTurnId !== myTurn || emotionState !== myMood) return;
      if (baseState === 'speaking') endEmotionAndReturn();
    }, 3200);

    // 5.0s 兜底自然淡回当前底层态
    emotionEndTimer = setTimeout(function () {
      emotionEndTimer = 0;
      if (currentTurnId !== myTurn || emotionState !== myMood) return;
      endEmotionAndReturn();
    }, 5000);

    return true;
  }

  // P0：用户语音打断（立即解除情绪保护期 + 递增 turnId + 清旧定时器 + 250ms 叠化切 09_listening）
  function onUserBargeIn(newTurnId) {
    if (newTurnId != null && isFinite(Number(newTurnId))) {
      currentTurnId = Math.max(currentTurnId, Number(newTurnId));
    } else {
      currentTurnId += 1;
    }
    aiMoodSetInTurn = false;
    aiMoodLastInTurn = null;
    keywordMoodSetInTurn = false;
    directMoodInTurn = null;
    queuedAfterReply = null;
    activeResponseId = null;
    voiceDraft = '';
    clearAllTurnTimers();
    emotionState = null;
    emotionSource = null;
    emotionStartAt = 0;
    baseState = 'listening';
    switchTo('listening', { duration: 250 });
    return currentTurnId;
  }

  function newTurn(turnId) {
    currentTurnId = turnId != null ? Math.max(currentTurnId + 1, Number(turnId)) : (currentTurnId + 1);
    aiMoodSetInTurn = false;
    aiMoodLastInTurn = null;
    keywordMoodSetInTurn = false;
    directMoodInTurn = null;
    queuedAfterReply = null;
    return currentTurnId;
  }

  /* ---------- 用户显式表情点名识别（如「做个生气的表情」「眨眨眼」「凶我一下」「委屈一下」→ 全 8 种直达锁定） ---------- */
  function parseDirectMoodRequest(text) {
    var s = String(text || '').trim();
    if (!s) return null;
    var hasAskCue = /表情|样子|给我看|给我听|一下|一个|个气|个眼|个嘴|个脸|个娇|扮|装作|假装|演|做个|来个|露个|试试|看看|一点|一声|show\s+me|make\s+a|look\s+|give\s+me|act\s+|be\s+|face\b/i.test(s);
    var isShortCmd = s.length <= 10;
    if (!hasAskCue && !isShortCmd) return null;
    var explicitAngryAsk = /(?:做个|来个|露个|装作|假装|演|给我看|给我做).{0,6}(?:生个?气|气鼓鼓|发脾气|凶|愤怒|angry|mad)/i.test(s);
    var noAngry = !explicitAngryAsk && /(?:不|没|别|不要|没有|并未)\s*(?:生气|发火|发脾气|凶)|not\s+(?:angry|mad)|don'?t\s+be\s+(?:mad|angry)/i.test(s);
    if (!noAngry && /生个?气|生生气|气鼓鼓|发个?脾气|发个?火|凶我|凶一下|凶一点|愤怒|怒了|angry|mad\s+face|furious/i.test(s)) return 'angry';
    if (!/(?:不|没|别|不要)\s*(?:害羞|脸红)/i.test(s) && /害羞|脸红|羞涩|腼腆|羞羞|捂脸|shy|blush/i.test(s)) return 'shy';
    if (/眨个?眼|眨眨眼|眨一下眼|抛媚眼|放电|飞眼|wink/i.test(s)) return 'wink';
    if (/嘟个?嘴|撇撇?嘴|噘嘴|委屈|撒个?娇|卖萌|不开森|pout|sulky|sad\s+face/i.test(s)) return 'pout';
    if (/惊讶|吃惊|震惊|吓一?跳|目瞪口呆|惊呆|surprised|shocked/i.test(s)) return 'surprised';
    if (/傲娇|哼一声|别扭|口是心非|tsundere|hmph/i.test(s)) return 'tsundere';
    if (/俏皮|调皮|搞怪|鬼脸|吐舌头|皮一下|playful|silly|goofy/i.test(s)) return 'playful';
    var explicitHappyAsk = /(?:做个|来个|露个|装作|假装|给我看|给我做).{0,6}(?:开心|高兴|笑|微笑|happy|smile)/i.test(s);
    var noHappy = !explicitHappyAsk && /(?:不|没|别|不要)\s*(?:开心|高兴|笑)|not\s+(?:happy|glad)/i.test(s);
    if (!noHappy && /开心|高兴|笑一个|笑一下|笑给我看|微笑|大笑|happy|smile|laugh/i.test(s)) return 'happy';
    return null;
  }

  /* ---------- 关键词兜底（均衡覆盖 8 情绪 + 严格否定词过滤 + 移除泛滥填充词防止 happy/playful 霸屏） ---------- */
  function classify(text) {
    var s = String(text || '').trim();
    if (!s) return null;
    var direct = parseDirectMoodRequest(s);
    if (direct) return direct;
    // 先检查否定情绪：例如「不开心 / 不高兴 / 没开心 / not happy」→ pout（绝不返回 happy）
    if (/(?:不|没|别|并不|不太|一点都不)\s*(?:开心|高兴|快乐|愉快|顺心)|not\s+(?:happy|glad|excited)/i.test(s)) return 'pout';
    // 否定生气：「没生气 / 不生气 / 别生气 / not angry / don't be mad」→ 不触发 angry
    var noAngry = /(?:不|没|别|没有|并未)\s*(?:生气|发火|发脾气|讨厌|怪你)|not\s+(?:angry|mad)|don'?t\s+be\s+(?:mad|angry)/i.test(s);
    // 否定夸奖：「别夸 / 不要夸」→ 不触发 shy
    var noShy = /(?:别|不要|不用)\s*(?:夸|谢)/i.test(s);

    if (!noAngry && /生个?气|气鼓鼓|发脾气|发火|愤怒|怒了|凶一点|不想学|不背了|摆烂|摸鱼|明天再|今天算了|忘了复习|没复习|懒得|熬夜|通宵|换个老师|你好笨|讨厌|气死|烦死|quit|give up|too lazy|skip today|didn't study|stay up late|angry|mad|annoyed|furious|hate/i.test(s)) return 'angry';
    if (/原来是这样|还能这样|真的假的|考了满分|过了四级|过了六级|过了雅思|过了托福|拿到\s*offer|猜猜看|吓一?跳|吓我一跳|目瞪口呆|惊呆|没想到|太意外|惊讶|吃惊|震惊|居然|天哪|不会吧|真的吗|哇塞|哇哦|passed|got an offer|guess what|wait what|seriously\?|no way|wow|unbelievable|omg|whoa|surpris|shocked/i.test(s)) return 'surprised';
    if (/帮我写作业|直接告诉我答案|直接给答案|你是不是想我|你管我|拿你没办法|下不为例|傲娇|口是心非|别扭|才不是|才不呢|勉强|笨蛋|哼唧|哼！|哼,|谁管你|do my homework|give me the answer|miss me|this time only|tsundere|hmph|whatever/i.test(s)) return 'tsundere';
    if (!noShy && /多亏你|幸好有你|讲得真清楚|讲得很好|听懂了谢谢|声音好听|好聪明|有你真好|想你了|害羞|脸红|羞涩|腼腆|捂脸|不好意思|夸你|你真棒|你真好|你真可爱|你太可爱|好可爱|教得真好|喜欢你|爱你|makes sense|explained.*well|you're the best|best teacher|cute|blush|shy|love you/i.test(s)) return 'shy';
    if (/怎么记|怎么区分|有什么技巧|怎么背|顺口溜|记忆法|小窍门|秘诀|秘密|悄悄|记住哦|小技巧|眨个?眼|眨眨眼|眨一下眼|抛媚眼|放电|how to remember|difference between|any trick|memory hack|pro tip|shortcut|fun fact|secret|wink|here's a tip/i.test(s)) return 'wink';
    if (/我要走了|先走了|拜拜|再见|下次聊|好久没来|记不住|背不下|考砸|好难|太难了|头疼|累死|累坏|好累|疲惫|难过|沮丧|委屈|撒娇|嘟个?嘴|撇撇?嘴|噘嘴|不开森|哭哭|呜呜|gotta go|bye|see you|can't remember|failed|stressed|headache|so tired|exhausted|too hard|difficult|sad|pout|sulky/i.test(s)) return 'pout';
    if (/俏皮|调皮|搞怪|鬼脸|吐舌头|皮一下|猜谜|笑话|搞笑|嘻嘻|嘿嘿|好玩|逗你|逗我|幽默|开玩笑|playful|kidding|joking|funny|hehe|lol|silly|goofy/i.test(s)) return 'playful';
    if (/学会了|懂了|明白了|记住了|背完了|学完了|做完了|完成了|打卡成功|进步了|答对|全对|对啦|完全正确|考得不错|恭喜|开心|高兴|快乐|太好了|棒极了|太棒了|笑死|good job|well done|congrats|awesome|wonderful|brilliant|nailed it|yay|so happy/i.test(s)) return 'happy';
    return null;
  }

  function noteUserText(text) {
    var dm = parseDirectMoodRequest(text);
    if (dm) {
      triggerMood(dm, { source: 'direct', turnId: currentTurnId });
      return dm;
    }
    var m = classify(text);
    if (m && !directMoodInTurn && !aiMoodSetInTurn && !keywordMoodSetInTurn) {
      triggerMood(m, { source: 'keyword', turnId: currentTurnId });
      return m;
    }
    return null;
  }

  /* ---------- WebRTC 实时语音事件接入 ---------- */
  function scheduleIdleAfterReply() {
    if (idleDelayTimer) clearTimeout(idleDelayTimer);
    var myTurn = currentTurnId;
    // 结束对话后延迟 480ms（400~600ms）再回 01_idle，保留自然呼吸感
    idleDelayTimer = setTimeout(function () {
      idleDelayTimer = 0;
      if (currentTurnId !== myTurn) return;
      if (queuedAfterReply) {
        var q = queuedAfterReply;
        queuedAfterReply = null;
        baseState = 'idle';
        triggerMood(q.mood, { source: q.source, turnId: myTurn });
      } else {
        setBaseState('idle', { duration: 280 });
      }
    }, 480);
  }

  function event(message) {
    if (!message || !message.type) return;
    var type = message.type;
    if (type === 'input_audio_buffer.speech_started') {
      onUserBargeIn();
      return;
    }
    if (type === 'input_audio_buffer.speech_stopped') {
      clearTimeout(thinkTimer);
      setBaseState('thinking', { duration: 250 });
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.completed') {
      var uTxt = String(message.transcript || '');
      noteUserText(uTxt);
      return;
    }
    if (type === 'response.created') {
      activeResponseId = message.response && message.response.id || null;
      voiceDraft = '';
      clearTimeout(thinkTimer);
      clearTimeout(speechSafetyTimer);
      setBaseState('speaking', { duration: 260 });
      speechSafetyTimer = setTimeout(scheduleIdleAfterReply, 22000);
      return;
    }
    if (type === 'output_audio_buffer.started' ||
        type === 'response.audio.delta' || type === 'response.output_audio.delta') {
      if (baseState !== 'speaking') setBaseState('speaking', { duration: 260 });
      return;
    }
    if (type === 'response.audio_transcript.delta' || type === 'response.output_audio_transcript.delta') {
      if (baseState !== 'speaking') setBaseState('speaking', { duration: 260 });
      if (message.delta) {
        voiceDraft += String(message.delta);
        // 边说边实时匹配情绪（满首句标点≥6字，或累计≥14字即判断），开口 0.4s 就切表情，不再等到整段说完！
        if (!directMoodInTurn && !aiMoodSetInTurn && !keywordMoodSetInTurn) {
          var readyClause = (voiceDraft.length >= 6 && /[，。！？,.!?\n]/.test(voiceDraft)) || voiceDraft.length >= 14;
          if (readyClause) {
            var dMood = classify(voiceDraft);
            if (dMood) triggerMood(dMood, { source: 'keyword', turnId: currentTurnId });
          }
        }
      }
      return;
    }
    if (type === 'response.audio_transcript.done' || type === 'response.output_audio_transcript.done') {
      var lt = String(message.transcript || voiceDraft || '');
      voiceDraft = '';
      if (!directMoodInTurn && !aiMoodSetInTurn && !keywordMoodSetInTurn) {
        var lMood = classify(lt);
        if (lMood) triggerMood(lMood, { source: 'keyword', turnId: currentTurnId });
      }
      return;
    }
    if (type === 'output_audio_buffer.stopped' || type === 'output_audio_buffer.cleared' ||
        type === 'response.output_audio.done' || type === 'response.audio.done' ||
        type === 'lumi.turn_end' || type === 'error') {
      clearTimeout(speechSafetyTimer);
      voiceDraft = '';
      if (baseState !== 'listening') scheduleIdleAfterReply();
      return;
    }
    if (type === 'response.done') {
      var res = message.response || {};
      if (activeResponseId && res.id && activeResponseId !== res.id) return;
      clearTimeout(speechSafetyTimer);
      // 仅含 function_call（如 set_lumi_mood）且尚未产出语音的 response.done 不回落 idle，避免与紧随其后的语音回复闪烁
      var outArr = Array.isArray(res.output) ? res.output : [];
      var toolOnly = outArr.length > 0 && outArr.every(function (it) { return it && it.type === 'function_call'; });
      if (toolOnly) return;
      if (res.status === 'cancelled' || res.status === 'failed') {
        if (baseState !== 'listening') setBaseState('idle', { duration: 250 });
      } else {
        scheduleIdleAfterReply();
      }
    }
  }

  /* ---------- 文字对话 / TTS / 轻点互动统一入口 ---------- */
  function setSpeaking(on, text) {
    if (on) {
      if (idleDelayTimer) { clearTimeout(idleDelayTimer); idleDelayTimer = 0; }
      setBaseState('speaking', { duration: 260 });
      if (text && !directMoodInTurn && !aiMoodSetInTurn && !keywordMoodSetInTurn) {
        var m = classify(text);
        if (m) triggerMood(m, { source: 'keyword', turnId: currentTurnId });
      }
    } else {
      // 朗读结束直接平滑回落 idle，绝不在说完后把刚播过的情绪塞进 queuedAfterReply 重播一遍
      scheduleIdleAfterReply();
    }
  }

  function reactText(text, who) {
    if (who === 'me') return noteUserText(text);
    if (directMoodInTurn || aiMoodSetInTurn || keywordMoodSetInTurn) return null;
    var m = classify(text);
    if (!m) return null;
    triggerMood(m, { source: 'keyword', turnId: currentTurnId });
    return m;
  }

  /* ---------- 双槽手势解锁（iOS WKWebView 必选：同步手势内同时解锁 A/B 双槽，绝不进 data-stalled 上下浮动静态图） ---------- */
  function unlock() {
    if (document.hidden) return;
    var seedUrl = blobUrlCache.get('idle') || rawClipUrl('idle');
    slots.forEach(function (v) {
      try {
        v.muted = true; v.defaultMuted = true; v.playsInline = true;
        if (v === active || (pending && pending.video === v) || (crossfade && (crossfade.from === v || crossfade.to === v))) return;
        if (v._slotUnlocked) return;
        if (!v.src) {
          v.preload = 'metadata';
          v.dataset.clip = 'idle';
          v.dataset.blobSrc = seedUrl;
          v.src = seedUrl;
        }
        if (v.paused) {
          var pr = v.play();
          v._slotUnlocked = true;
          if (pr && pr.then) {
            pr.then(function () {
              if (v !== active && (!pending || pending.video !== v) && (!crossfade || (crossfade.from !== v && crossfade.to !== v))) {
                v._intentionalPause = true;
                try { v.pause(); } catch (e0) {}
              }
            }).catch(function () { v._slotUnlocked = false; });
          }
        } else {
          v._slotUnlocked = true;
        }
      } catch (e) {}
    });
    unlocked = true;
    if (active && active.paused) safePlay(active);
    else if (!active && !pending) switchTo(emotionState || baseState || 'idle');
  }

  function arm() {
    parked = false;
    refreshStageVisible();
    if (!renderer) setupRenderer();
    var target = emotionState || baseState || 'idle';
    if (pending && pending.name !== target) cancelPending();
    unlock();
    if ((!pending || pending.name !== target) && (!active || active.paused || active.dataset.clip !== target)) {
      switchTo(target, { duration: 220 });
    }
    startRenderLoop();
    if (baseState === 'idle' && !emotionState) scheduleAmbientIdle();
  }

  function reset() {
    clearAllTurnTimers();
    emotionState = null;
    emotionSource = null;
    emotionStartAt = 0;
    baseState = 'idle';
    aiMoodSetInTurn = false;
    aiMoodLastInTurn = null;
    keywordMoodSetInTurn = false;
    directMoodInTurn = null;
    queuedAfterReply = null;
    activeResponseId = null;
    voiceDraft = '';
    switchTo('idle', { duration: 250 });
    scheduleAmbientIdle();
  }

  /* ---------- 轻点 Lumi 形象互动换表情 ---------- */
  var TAP_CLIPS = ['wink', 'happy', 'playful', 'shy', 'pout', 'tsundere', 'surprised', 'angry'];
  var tapIdx = 0;
  stage.addEventListener('click', function () {
    if (!unlocked) unlock();
    var emo = TAP_CLIPS[tapIdx++ % TAP_CLIPS.length];
    triggerMood(emo, { source: 'tap', turnId: currentTurnId });
  });

  ['pointerdown', 'touchstart', 'click'].forEach(function (ev) {
    document.addEventListener(ev, function () {
      if (!unlocked) unlock();
      else if (active && active.paused && !document.hidden) safePlay(active);
      else if ((!active || stage.hasAttribute('data-stalled')) && !pending && !crossfade && isStageVisible()) recoverFromStalled();
    }, { capture: true, passive: true });
  });

  /* ---------- 静态底图兜底（idle-mask.png 失败时退回 lumi-face.jpg，永不黑屏） ---------- */
  if (still) {
    still.addEventListener('error', function () {
      if (still.dataset.fallback) { stage.dataset.posterMissing = 'true'; return; }
      still.dataset.fallback = '1';
      still.src = 'assets/lumi-avatar/lumi-face.jpg?v=' + VER;
    });
  }

  /* ---------- 前后台 / WebGL 恢复 ---------- */
  function wake() {
    if (document.hidden) return;
    parked = false;
    refreshStageVisible();
    if (!renderer) setupRenderer();
    var target = emotionState || baseState || 'idle';
    if (active && active.dataset.clip === target) {
      safePlay(active);
      startRenderLoop();
    } else {
      switchTo(target, { duration: 220 });
    }
    if (!ambientTimer && baseState === 'idle' && !emotionState) scheduleAmbientIdle();
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      cachedVisible = false;
      stopRenderLoop();
      clearAmbientTimer();
      if (active) { active._intentionalPause = true; try { active.pause(); } catch (e) {} }
    } else {
      wake();
      if (baseState === 'idle' && !emotionState) scheduleAmbientIdle();
    }
  });
  window.addEventListener('pageshow', wake);
  window.addEventListener('focus', wake);
  canvas.addEventListener('webglcontextlost', function (ev) {
    ev.preventDefault();
    renderer = null;
    stopRenderLoop();
  });
  canvas.addEventListener('webglcontextrestored', function () {
    setupRenderer();
    wake();
  });

  var stageRO = null, faceMO = null;
  function setupObservers() {
    if (!stageRO && window.ResizeObserver) {
      try {
        stageRO = new ResizeObserver(function () {
          if (refreshStageVisible()) requestAnimationFrame(ensurePlaying);
        });
        stageRO.observe(stage);
      } catch (eR) {}
    }
    var faceHost = document.getElementById('faceView');
    if (!faceMO && window.MutationObserver && faceHost) {
      try {
        faceMO = new MutationObserver(function () {
          if (refreshStageVisible()) requestAnimationFrame(ensurePlaying);
          else clearAmbientTimer();
        });
        faceMO.observe(faceHost, { attributes: true, attributeFilter: ['class', 'style', 'aria-hidden'] });
      } catch (eM) {}
    }
  }
  function dispose() {
    parked = true;
    cachedVisible = false;
    stopRenderLoop();
    cancelPending();
    if (crossfade) { if (crossfade.finishTimer) clearTimeout(crossfade.finishTimer); crossfade = null; }
    clearAllTurnTimers();
    if (resumeThrottle) { clearTimeout(resumeThrottle); resumeThrottle = 0; }
    if (stageRO) { try { stageRO.disconnect(); } catch (e) {} stageRO = null; }
    if (faceMO) { try { faceMO.disconnect(); } catch (e) {} faceMO = null; }
    slots.forEach(function (v) {
      try {
        v._intentionalPause = true;
        v._slotUnlocked = false;
        v.pause();
        v.removeAttribute('src');
        delete v.dataset.clip;
        delete v.dataset.blobSrc;
        v.load();
      } catch (e) {}
    });
    active = null;
    delete stage.dataset.videoReady;
  }
  window.addEventListener('pagehide', dispose);
  window.addEventListener('beforeunload', dispose);
  window.addEventListener('pageshow', function (ev) {
    if (ev && ev.persisted) { parked = false; setupObservers(); if (isStageVisible()) ensurePlaying(); }
  });
  // iOS WKWebView 60fps WebGL 保活心跳节点：不可见 1px×1px（严禁删除或改为 display:none/visibility:hidden/opacity:0，避免画布冻结）
  var hudEl = document.createElement('div');
  hudEl.id = 'lumiAvatarHud';
  hudEl.setAttribute('aria-hidden', 'true');
  hudEl.style.cssText = 'position:absolute;top:0;left:0;width:1px;height:1px;opacity:0.001;pointer-events:none;overflow:hidden;font-size:1px;line-height:1;white-space:nowrap;z-index:1';
  stage.appendChild(hudEl);
  setInterval(function () {
    var now = performance.now();
    if (now - fpsWindowAt >= 1000) {
      matteFps = Math.round(fpsCount * 1000 / (now - fpsWindowAt));
      fpsCount = 0;
      fpsWindowAt = now;
    }
    if (!isStageVisible()) return;
    // 首开/热更若曾掉入 data-stalled 静态兜底，01_idle 或目标片段 Blob 就绪后自动退出静态状态并起播
    if ((!active || stage.hasAttribute('data-stalled')) && !pending && !crossfade) {
      var want = emotionState || baseState || 'idle';
      if (blobUrlCache.has(want) && (now - lastStallRecoverAt >= 1200)) {
        lastStallRecoverAt = now;
        recoverFromStalled();
      } else if (!blobUrlCache.has(want) && !blobFetchPending.has(want) && (now - lastStallRecoverAt >= 2000)) {
        lastStallRecoverAt = now;
        getClipUrl(want).catch(function () {});
      }
    }
    // 看门狗：底层循环态绝不允许停在 p:1 结尾
    if (active && !pending && !crossfade && SEAMLESS_LOOP[active.dataset.clip]) {
      var adur = active.duration;
      if (active.ended || (active.paused && !active._intentionalPause)) {
        if (active.ended || (adur && isFinite(adur) && active.currentTime >= adur - 0.1)) {
          try { active.currentTime = 0; } catch (eW) {}
        }
        safePlay(active);
      }
    }
    var v = active || (pending && pending.video) || slots[0];
    var st = emotionState || stage.dataset.action || '-';
    var rs = v ? v.readyState : -1;
    var ps = v ? (v.paused ? 1 : 0) : -1;
    var ct = v ? (Math.round((v.currentTime || 0) * 10) / 10).toFixed(1) : '0.0';
    var vw = v ? (v.videoWidth || 0) : 0;
    var vh = v ? (v.videoHeight || 0) : 0;
    hudEl.textContent = 'v93 ' + st + ' rs:' + rs + ' p:' + ps + ' ct:' + ct + ' fps:' + matteFps + ' ' + vw + 'x' + vh + ' e:' + lastErr;
  }, 300);

  setupObservers();
  if (isStageVisible()) requestAnimationFrame(ensurePlaying);

  function debug() {
    return {
      wanted: emotionState || baseState,
      base: baseState,
      emotion: emotionState,
      turnId: currentTurnId,
      aiMoodSetInTurn: aiMoodSetInTurn,
      switchToken: switchToken,
      loopCount: loopCount,
      active: active ? active.dataset.clip : null,
      activeRate: active ? active.playbackRate : 1,
      pending: pending ? pending.name : null,
      crossfading: !!crossfade,
      renderer: !!renderer,
      matteFps: matteFps,
      lastErr: lastErr,
      ready: stage.dataset.videoReady || null,
      log: switchLog.slice(-8)
    };
  }

  window.LumiAvatar = {
    arm: arm,
    unlock: unlock,
    ensurePlaying: ensurePlaying,
    dispose: dispose,
    attach: function () {}, // 保留兼容签名；不再依赖 WebKit 坏掉的 WebRTC AnalyserNode
    event: event,
    reset: reset,
    setBaseState: setBaseState,
    setSpeaking: setSpeaking,
    triggerMood: triggerMood,
    onUserBargeIn: onUserBargeIn,
    newTurn: newTurn,
    noteUserText: noteUserText,
    reactText: reactText,
    classify: classify,
    parseDirectMoodRequest: parseDirectMoodRequest,
    play: function (name) {
      if (MOOD_SET[name]) return triggerMood(name, { source: 'tap', turnId: currentTurnId });
      if (BASE_SET[name]) return setBaseState(name, { force: true });
    },
    debug: debug
  };
}());
