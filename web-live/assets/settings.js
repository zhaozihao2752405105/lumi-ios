/* ============================================================
 * assets/settings.js —— 设置页：账号 / 预算 / 功能开关 / 数据导出 / 本机队列 / 退出
 * 只读展示为主；不在这里开放预算修改（要改走数据库，防止误操作击穿 30 元上限）
 * ============================================================ */
(function () {
  'use strict';
  var user = null;
  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function toast(msg) {
    var t = el('toast'); if (!t) return alert(msg);
    t.textContent = msg; t.classList.add('on');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove('on'); }, 2600);
  }
  function kv(label, value) {
    return '<div class="kv"><span class="muted small">' + label + '</span><span>' + esc(value) + '</span></div>';
  }

  /* ---------------- 单词发音（第一批） ----------------
   * 用浏览器自带语音合成：零费用、不发请求。偏好只存本机（换设备重新设）。
   */
  function sp() { return (window.Speech && window.Speech.prefs) ? window.Speech.prefs() : { on: true, auto: false, rate: 1 }; }
  function speechCard() {
    return '<div class="card"><h3 style="margin:0 0 8px">单词发音</h3>' +
      '<p class="muted small">有录音的单词优先播放真人发音，其余使用设备可用的音色。iPhone 上请点喇叭开始。<a href="assets/audio/words/credits.html">录音来源</a></p>' +
      '<div class="kv"><span class="muted small">发音开关</span><span><button class="btn ghost sm" id="spOn" data-act="sp-toggle">开</button></span></div>' +
      '<div class="kv"><span class="muted small">语速</span><span><button class="btn ghost sm" id="spRate" data-act="sp-rate">正常 1.0×</button></span></div>' +
      '<div class="kv"><span class="muted small">答题前自动朗读</span><span><button class="btn ghost sm" id="spAuto" data-act="sp-auto">关</button></span></div>' +
      '<div class="kv"><span class="muted small">连续语音对话</span><span><button class="btn ghost sm" id="contOn" data-act="cont-toggle">关</button></span></div>' +
      '<p class="muted small">开启后，在 Lumi 英语老师里用语音提问，回答播完会自动重新打开麦克风，可以连续对话。安静 8 秒会自动退出；再点 🎤 也能结束。</p>' +
      '<div class="row mt12"><button class="btn ghost block" data-act="sp-test">🔊 试听一句</button></div>' +
      '<div id="spInfo" class="muted small mt8"></div>' +
      '</div>';
  }
  function updateSpeechUI() {
    var p = sp();
    var on = el('spOn'), rate = el('spRate'), auto = el('spAuto'), info = el('spInfo'), cont = el('contOn');
    if (on) on.textContent = p.on ? '开' : '关';
    if (cont) { var cv = false; try { cv = localStorage.getItem('lumi_cont_voice') === '1'; } catch (e) { } cont.textContent = cv ? '开' : '关'; }
    if (rate) rate.textContent = (Math.abs(p.rate - 0.85) < 0.01 ? '慢速 0.85×' : '正常 1.0×');
    if (auto) auto.textContent = p.auto ? '开' : '关';
    if (!info) return;
    var st = (window.Speech && window.Speech.status) ? window.Speech.status() : { supported: false, count: 0, enVoices: [] };
    if (!st.supported) { info.textContent = '这个浏览器不支持朗读，建议用 iPhone Safari 或新版 Edge。'; return; }
    var msg = '本机可用语音 ' + st.count + ' 个';
    if (st.enVoices && st.enVoices.length) msg += '（英语：' + st.enVoices.slice(0, 2).join('、') + (st.enVoices.length > 2 ? ' 等' : '') + '）';
    if (!st.count) msg = '语音列表还没加载好，点「试听一句」后应该会出现。';
    info.textContent = msg;
  }

  /* ---------------- 每天提醒 ----------------
   * 不申请通知权限、不依赖服务端：生成一条每天重复的日历事件（.ics），
   * 由手机/电脑自带日历负责到点提醒。时间只存本机。
   */
  function reminderTime() {
    try { var v = localStorage.getItem('lumi_reminder_time'); if (/^\d{2}:\d{2}$/.test(v || '')) return v; } catch (e) { }
    return '20:00';
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function reminderIcs(time) {
    var hm = String(time || '20:00').split(':');
    var hh = Math.max(0, Math.min(23, parseInt(hm[0], 10) || 0));
    var mm = Math.max(0, Math.min(59, parseInt(hm[1], 10) || 0));
    var start = new Date();
    start.setHours(hh, mm, 0, 0);
    if (start.getTime() <= Date.now()) start.setDate(start.getDate() + 1);
    var dt = start.getFullYear() + pad2(start.getMonth() + 1) + pad2(start.getDate()) + 'T' + pad2(hh) + pad2(mm) + '00';
    var stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    var uid = 'lumi-reminder-' + ((user && user.id) || 'local') + '@lumi';
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Lumi Words//Study Reminder//CN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
      'BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:' + stamp, 'DTSTART:' + dt,
      'RRULE:FREQ=DAILY', 'SUMMARY:Lumi Words 学习提醒',
      'DESCRIPTION:打开 Lumi Words，按自己的节奏学习英语。',
      'BEGIN:VALARM', 'TRIGGER:-PT0M', 'ACTION:DISPLAY', 'DESCRIPTION:打开 Lumi Words 开始学习',
      'END:VALARM', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  }
  function downloadIcs(text) {
    var blob = new Blob([text], { type: 'text/calendar;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = 'lumi-study-reminder.ics';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { try { URL.revokeObjectURL(url); a.remove(); } catch (e) { } }, 1500);
  }
  function reminderCard() {
    var t = reminderTime();
    return '<div class="card"><h3 style="margin:0 0 8px">每天提醒</h3>' +
      '<p class="muted small">选一个固定时间，添加到手机或电脑日历。到点由系统日历提醒，关掉 Lumi Words 也会响；不申请通知权限，也不花 Lumi 费用。</p>' +
      '<div class="kv"><span class="muted small">提醒时间</span><span><input id="rmTime" type="time" step="300" value="' + t + '" style="max-width:132px"></span></div>' +
      '<div class="row mt12"><button class="btn block" data-act="rm-ics">添加到日历（每天重复）</button></div>' +
      '<p class="muted small mt8">iPhone 下载后点「添加」；安卓用日历打开下载的文件。提醒时间以添加时的选择为准。</p>' +
      '</div>';
  }


  /* STAGE 08：手动输入目标数量（保留快捷档位；change 时夹到允许范围并落盘） */
  function bindGoalInputs(root) {
    if (!root || !window.LumiGoals || !window.LumiGoals.RANGE) return;
    var list = root.querySelectorAll('.v2-goal-input');
    Array.prototype.forEach.call(list, function (inp) {
      if (inp.__bound) return;
      inp.__bound = true;
      inp.addEventListener('change', function () {
        var k = inp.dataset.k;
        var rg = window.LumiGoals.RANGE[k] || [0, 9999];
        var v = Math.round(Number(inp.value));
        if (!isFinite(v)) v = window.LumiGoals.get()[k];
        if (v < rg[0]) v = rg[0];
        if (v > rg[1]) v = rg[1];
        var patch = {}; patch[k] = v;
        window.LumiGoals.set(patch);
        inp.value = v;
        render();
      });
    });
  }

  /* STAGE 08：自定义学习目标（本机 + 按账号隔离，不改服务端表） */
  function goalRows() {
    if (!window.LumiGoals) return '';
    var g = window.LumiGoals.get();
    var keys = ['newWords', 'review', 'listening', 'reading', 'minutes'];
    var html = '';
    keys.forEach(function (k) {
      // 只保留输入框：快捷档位按钮已按用户要求移除
      var range = window.LumiGoals.RANGE[k];
      var unit = k === 'newWords' ? '个新词' : k === 'review' ? '个复习' : k === 'minutes' ? '分钟'
        : k === 'listening' ? '篇听力' : '篇阅读';
      html += '<div class="v2-set-row"><div class="v2-set-label">' + window.LumiGoals.LABELS[k] +
        '<small>' + (k === 'minutes' ? '0 表示不按时间、只按任务量' : '0 表示今天不安排') + '</small></div>' +
        '<div class="v2-set-value"><input class="v2-goal-input" type="number" inputmode="numeric" min="' + range[0] +
        '" max="' + range[1] + '" step="1" value="' + Number(g[k]) + '" data-k="' + k + '" aria-label="' +
        window.LumiGoals.LABELS[k] + '（' + unit + '）"><span class="v2-goal-unit">' + unit + '</span></div></div>';
    });
    html += '<p class="v2-kv-note">目标只影响今日计划与进度环的显示，不会删掉已安排的任务；跨日按 ' +
      window.LumiGoals.tzLabel() + ' 结算，同一天不会重复扣减。</p>';
    return '<details class="v2-set-details" open><summary>今日目标</summary>' + html + '</details>';
  }

  function entryCard(href, title, sub) {
    return '<a class="v2-entry-card" href="' + href + '"><b>' + title + '</b><i>' + sub + '</i></a>';
  }
  function srow(label, value, sub) {
    return '<div class="v2-set-row"><div class="v2-set-label">' + label +
      (sub ? '<small>' + sub + '</small>' : '') + '</div><div class="v2-set-value">' + value + '</div></div>';
  }
  function sgroup(title, inner, id) {
    return '<section class="v2-set-group"' + (id ? ' id="' + id + '"' : '') + '><h2 class="v2-set-title">' + title + '</h2>' + inner + '</section>';
  }

  var lastProf = null, lastBudget = null, lastPending = 0;
  function render(prof, budget, pending) {
    lastProf = prof; lastBudget = budget; lastPending = pending;
    var f = (window.APP_CONFIG && window.APP_CONFIG.FEATURES) || {};
    var labels = {
      AI_GENERATE: 'Lumi 生成学习内容', AI_CHAT: 'Lumi 对话', SPEECH_TTS: '语音朗读（TTS）',
      SPEECH_ASR: '语音识别（ASR）', WEEKLY_TEST: '每周测试', NEWS_MATERIAL: '新闻素材'
    };
    var h = [];
    h.push('<div class="v2-pagehead"><p class="v2-eyebrow">Your space</p><h1 class="v2-h1">设置</h1></div>');
    h.push('<div class="card v2-profile">' +
      '<span class="v2-profile-avatar">L</span>' +
      '<div class="v2-profile-main"><b>' + esc(user.email || 'Lumi Words 学习者') + '</b>' +
      '<span>' + esc((prof && prof.plan ? prof.plan : 'free') + ' 套餐' + (prof && prof.created_at ? ' · ' + String(prof.created_at).slice(0, 10) + ' 加入' : '')) + '</span></div>' +
      '<span class="v2-profile-state">' + (prof && prof.memory_enabled !== false ? '记忆开启' : '记忆关闭') + '</span></div>');
    h.push('<nav class="v2-entry-grid" aria-label="学习入口">' +
      entryCard('stats.html', '学习统计', '时长 · 掌握度 · 趋势') +
      entryCard('memory.html', '学习档案', (prof && prof.memory_enabled !== false) ? '记忆开启' : '记忆关闭') +
      entryCard('usage.html', 'Lumi 用量', budget && budget.limit_cny ? ('本月 ' + (Number(budget.spent_cny || 0) + Number(budget.reserved_cny || 0)).toFixed(2) + ' / ' + Number(budget.limit_cny).toFixed(0) + ' 元') : '本月无记录') +
      entryCard('books.html', '词书中心', '换书不重置进度') +
      '</nav>');

    /* 学习与发音 */
    var learn = '';
    learn += srow('单词发音', '<button class="btn ghost sm" id="spOn" data-act="sp-toggle">开</button>', '真人录音优先，其余用设备音色');
    learn += srow('语速', '<button class="btn ghost sm" id="spRate" data-act="sp-rate">正常 1.0×</button>');
    learn += srow('答题前自动朗读', '<button class="btn ghost sm" id="spAuto" data-act="sp-auto">关</button>');
    learn += srow('连续语音对话', '<button class="btn ghost sm" id="contOn" data-act="cont-toggle">关</button>', '回答播完自动重新开麦');
    learn += '<div class="v2-set-action"><button class="btn ghost block" data-act="sp-test">🔊 试听一句</button></div>';
    learn += '<div id="spInfo" class="v2-set-note"></div>';
    learn += goalRows();

    /* 体验：声音与触感（并入体验组，不再单独成组） */
    var soundHtml = '';
    if (window.Sound && window.Sound.settingsHtml) {
      soundHtml = '<div id="soundSettings">' + window.Sound.settingsHtml() + '</div>';
    } else {
      soundHtml = '<p class="v2-set-note">音效模块未加载，学习流程不受影响。</p>';
    }

    /* 每天提醒 */
    var t = reminderTime();
    var rem = srow('提醒时间', '<input id="rmTime" type="time" step="300" value="' + t + '">', '由系统日历提醒，关闭应用也会响');
    rem += '<div class="v2-set-action"><button class="btn block" data-act="rm-ics">添加到日历（每天重复）</button></div>';
    rem += '<p class="v2-set-note">不申请通知权限，也不花 Lumi 费用。iPhone 下载后点「添加」。</p>';

    /* Lumi 与记忆 */
    var ai = '';
    // Lumi 英语老师入口由 dock 的「Lumi」承担，这里不再重复
    var memOn = !!(prof && prof.memory_enabled !== false);
    var feat = '';
    Object.keys(labels).forEach(function (k) {
      feat += srow(labels[k], f[k] === true ? '开' : '关');
    });
    ai += '<details class="v2-set-details"><summary>功能开关（本版本预置）</summary>' + feat +
      '<p class="v2-kv-note">语音优先用设备自带能力，不花 Lumi 费用；服务端付费语音只对测试白名单开放。Lumi 生成与对话受每月预算上限限制。</p></details>';
    var bud = '';
    if (prof) {
      bud += srow('每月上限', (prof.monthly_budget_cny != null ? prof.monthly_budget_cny : 30) + ' 元');
      bud += srow('每日上限', (prof.daily_budget_cny != null ? prof.daily_budget_cny : 5) + ' 元');
    }
    if (budget) {
      var lim = Number(budget.limit_cny) || 0;
      var spent = Number(budget.spent_cny) || 0;
      var resv = Number(budget.reserved_cny) || 0;
      var pct = lim > 0 ? Math.min(100, Math.round((spent + resv) * 100 / lim)) : 0;
      bud += srow('本月账本', esc(budget.month_key || ''));
      bud += srow('已用 / 上限', (spent + resv).toFixed(4) + ' / ' + lim.toFixed(2) + ' 元');
      bud += '<div class="v2-set-note"><div class="meter ' + (pct >= 100 ? 'danger' : pct >= 80 ? 'warn' : '') + '"><span style="width:' + pct + '%"></span></div></div>';
    } else {
      bud += '<p class="v2-set-note">本月还没有 Lumi 调用记录。</p>';
    }
    ai += '<details class="v2-set-details"><summary>预算（只读）</summary>' + bud +
      '<p class="v2-kv-note">达到月上限后 Lumi 会自动停止，内置内容照常可用；下月 1 日恢复。</p></details>';

    /* 学习记录 */
    var data = '';
    data += srow('学习统计与报告', '<a class="btn ghost sm" href="stats.html">查看</a>', '学习时长、掌握度、周测与错题趋势');
    data += srow('本机待补交', pending + ' 条');
    data += '<div class="v2-set-action"><button class="btn block" data-act="export">导出学习数据（JSON）</button></div>';
    data += '<div class="v2-set-action" style="padding-top:0"><button class="btn ghost block" data-act="restore">从备份恢复（只补缺）</button></div>';
    data += '<input type="file" id="restoreFile" accept="application/json,.json" style="display:none">';
    data += '<div id="restoreReport"></div>';
    data += '<div class="v2-set-action" style="padding-top:0"><button class="btn ghost block" data-act="flush">立即补交本机记录</button></div>';
    data += '<details class="v2-set-details"><summary>导出与恢复说明</summary><p class="v2-kv-note">导出：词进度、学习会话、答题事件、四模块内容与成绩、错题、周测、Lumi 用量；不含密码和密钥。恢复只补当前账号缺的错题、周测和模块进度，已存在或较新的跳过；词进度与答题记录不恢复，避免复习安排错乱。</p></details>';
    /* 学习资源 */
    var res = '';
    res += srow('待复查知识点', '<a class="btn ghost sm" href="knowledge.html">查看</a>', '语法 · 拼写 · 搭配的状态与证据');
    res += srow('错题本', '<a class="btn ghost sm" href="mistake-book.html">查看</a>', '按词归类，可专项重练');

    /* 关于 */

    var about = '';
    about += srow('版本', esc((window.APP_CONFIG && window.APP_CONFIG.APP_VERSION) || '未知'));
    about += srow('数据模式', window.DB.mode === 'mock' ? '本地 Mock' : '云端（Supabase）');
    about += srow('安装', '<a class="btn ghost sm" href="install.html">安装到手机</a>');
    about += srow('账号', esc(user.id), '退出登录在页面最下方');
    about += '<details class="v2-set-details"><summary>账号信息</summary>' +
      kv('用户 ID', user.id) + (prof ? kv('角色', prof.role || 'owner') + kv('注册时间', prof.created_at ? String(prof.created_at).slice(0, 10) : '—') : '') + '</details>';
    /* 我的：五个分组，iPhone 设置式层级 */
    h.push(sgroup('学习设置', learn));
    h.push(sgroup('学习记录', data));
    h.push(sgroup('学习资源', res));
    h.push(sgroup('体验', soundHtml + rem));
    h.push(sgroup('账号与高级', ai + about));

    el('view').innerHTML = h.join('');
    bindGoalInputs(el('view'));
    updateSpeechUI();
    try { if (window.Sound && window.Sound.bindSettings) window.Sound.bindSettings(el('view')); } catch (e) { }
  }

  async function collect() {
    var uid = user.id;
    var safe = function (p) { return p.catch(function () { return []; }); };
    var r = await Promise.all([
      safe(window.DB.select('word_progress', { user_id: uid, limit: 2000 })),
      safe(window.DB.select('study_session', { user_id: uid, order: 'started_at.desc', limit: 500 })),
      safe(window.DB.select('study_event', { user_id: uid, order: 'created_at.desc', limit: 1000 })),
      safe(window.DB.select('lesson_content', { user_id: uid, order: 'lesson_date.desc', limit: 200 })),
      safe(window.DB.select('mistakes', { user_id: uid, order: 'created_at.desc', limit: 500 })),
      safe(window.DB.select('weekly_tests', { user_id: uid, order: 'week_start.desc', limit: 100 })),
      safe(window.DB.select('daily_ai_usage', { user_id: uid, order: 'usage_date.desc', limit: 100 })),
      safe(window.DB.select('daily_task', { user_id: uid, order: 'study_date.desc', limit: 200 }))
    ]);
    return {
      exported_at: new Date().toISOString(),
      user: { id: user.id, email: user.email || '' },
      word_progress: r[0], study_session: r[1], study_event: r[2], lesson_content: r[3],
      mistakes: r[4], weekly_tests: r[5], daily_ai_usage: r[6], daily_task: r[7]
    };
  }

  async function doExport() {
    toast('正在整理数据…');
    try {
      var data = await collect();
      var text = JSON.stringify(data, null, 2);
      var blob = new Blob([text], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'english-learning-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
      toast('已导出（' + Math.round(text.length / 1024) + ' KB）');
    } catch (err) { toast('导出失败：' + ((err && err.message) || '未知')); }
  }

  /* ---------------- 从备份恢复（只补缺） ----------------
   * 能恢复：mistakes（按用户+题面判重）、weekly_tests（按 week_start）、
   *        lesson_content（按 lesson_date+module，只在云端还没做完时写入）
   * 不恢复：word_progress / study_event / study_session / daily_ai_usage / daily_task
   *        —— 词进度由 RPC 重新计算，事件与账本是审计记录，导回去会与真实学习过程冲突。
   */
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  var ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

  function isObj(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }
  function tsOf(v) {
    if (!v) return 0;
    var s = String(v);
    if (!ISO_RE.test(s)) return 0;
    var t = Date.parse(s);
    return isFinite(t) ? t : 0;
  }
  function strField(v, max) {
    if (v == null) return '';
    return String(v).slice(0, max || 500);
  }
  // 错题判重键必须与写入时的规范化规则完全一致（kind 默认 word、题面截 500），
  // 否则同一道题会被当成两道题反复插入。
  function mKey(kind, refId, q) {
    return String(kind || 'word') + '|' + String(refId || '') + '|' + strField(q, 500);
  }
  function isDupErr(e) {
    var m = (e && e.message) || '';
    return /duplicate key|23505|already exists|已存在/i.test(m);
  }
  // 恢复期间账号被切换（例如另一个标签页退出/换号）必须立刻停手，绝不能把 A 的备份写进 B 的账号
  function assertSameAccount(uid) {
    return Promise.resolve(window.DB.auth.getUserId()).then(function (now) {
      if (!now || now !== uid) throw new Error('登录账号已变化，本次恢复已停止');
      return true;
    });
  }
  function takeArr(data, name, cap) {
    if (data[name] == null) return [];
    if (!Array.isArray(data[name])) throw new Error('备份文件格式不正确：' + name + ' 不是数组');
    return data[name].slice(0, cap);
  }

  async function restoreFrom(text) {
    var data;
    try { data = JSON.parse(text); } catch (e) { throw new Error('备份文件不是合法的 JSON'); }
    if (!isObj(data)) throw new Error('备份文件内容不正确（顶层不是对象）');
    if (!data.exported_at || !tsOf(data.exported_at)) throw new Error('这个文件不是本系统导出的备份（缺少 exported_at）');
    if (data.user != null && !isObj(data.user)) throw new Error('备份文件格式不正确：user 字段异常');

    var uid = user.id;
    var rep = {
      mistakes: { add: 0, skip: 0, fail: 0, invalid: 0 },
      weekly_tests: { add: 0, skip: 0, fail: 0, invalid: 0 },
      lesson_content: { add: 0, skip: 0, fail: 0, invalid: 0 }
    };
    var oldM = takeArr(data, 'mistakes', 5000);
    var oldW = takeArr(data, 'weekly_tests', 200);
    var oldL = takeArr(data, 'lesson_content', 400);

    // 先把云端三张表的现状一次读完：任何一张读失败就整体中止，绝不「读不到＝当没有」把备份全量插一遍
    var curM = [], curW = [], curL = [];
    try {
      await assertSameAccount(uid);
      curM = await window.DB.select('mistakes', { user_id: uid, limit: 5000 });
      curW = await window.DB.select('weekly_tests', { user_id: uid, limit: 200 });
      curL = await window.DB.select('lesson_content', { user_id: uid, limit: 1000 });
    } catch (e) {
      if (e && /登录账号已变化/.test(e.message || '')) throw e;
      throw new Error('无法读取云端已有数据，本次恢复已停止（没有写入任何数据）');
    }

    // 1) 错题：按 (kind, ref_id, question) 判断是否已有；再叠加确定性 id 兜底（双保险）
    if (oldM.length) {
      var seen = {};
      (curM || []).forEach(function (r) { seen[mKey(r.kind, r.ref_id, r.question)] = true; });
      var canId = window.Learn && typeof window.Learn.mistakeId === 'function';
      for (var i = 0; i < oldM.length; i++) {
        var m = oldM[i];
        if (!isObj(m)) { rep.mistakes.invalid++; continue; }
        var kind = (m.kind && String(m.kind)) || 'word';
        var q = strField(m.question, 500);
        if (!q) { rep.mistakes.invalid++; continue; }
        var key = mKey(kind, m.ref_id, q);
        if (seen[key]) { rep.mistakes.skip++; continue; }
        var row = {
          kind: kind,
          ref_id: m.ref_id == null ? null : String(m.ref_id).slice(0, 100),
          question: q,
          user_answer: strField(m.user_answer, 500),
          correct_answer: strField(m.correct_answer, 500),
          explain_zh: strField(m.explain_zh, 1000),
          resolved: m.resolved === true
        };
        if (canId) row.id = window.Learn.mistakeId(uid, kind, row.ref_id, q);
        // 写到一半换号也要停：每批前复核一次
        if (i > 0 && i % 20 === 0) { try { await assertSameAccount(uid); } catch (e) { throw e; } }
        try {
          row.user_id = uid;
          await window.DB.insert('mistakes', [row]);
          seen[key] = true; rep.mistakes.add++;
        } catch (e) {
          if (isDupErr(e)) { seen[key] = true; rep.mistakes.skip++; } else { rep.mistakes.fail++; }
        }
      }
    }

    // 2) 周测：同一周只保留云端已有的那份；分数必须是 0~100 的整数
    if (oldW.length) {
      var haveW = {};
      (curW || []).forEach(function (r) { haveW[String(r.week_start || '').slice(0, 10)] = true; });
      for (var j = 0; j < oldW.length; j++) {
        var w = oldW[j];
        if (!isObj(w)) { rep.weekly_tests.invalid++; continue; }
        var ws = String(w.week_start || '').slice(0, 10);
        if (!DATE_RE.test(ws)) { rep.weekly_tests.invalid++; continue; }
        var sc = Number(w.score);
        if (!isFinite(sc) || sc < 0 || sc > 100) { rep.weekly_tests.invalid++; continue; }
        if (haveW[ws]) { rep.weekly_tests.skip++; continue; }
        var detail = isObj(w.detail) ? w.detail : {};
        try {
          await assertSameAccount(uid);
          await window.DB.insert('weekly_tests', [{ user_id: uid, week_start: ws, score: Math.round(sc), detail: detail }]);
          haveW[ws] = true; rep.weekly_tests.add++;
        } catch (e) {
          if (isDupErr(e)) { haveW[ws] = true; rep.weekly_tests.skip++; } else { rep.weekly_tests.fail++; }
        }
      }
    }

    // 3) 模块进度：只在「云端没做完」且「备份比云端新」时写入，避免旧备份覆盖新进度
    if (oldL.length) {
      var byKey = {};
      function lessonKey(date, module, variant) {
        return [String(date || '').slice(0, 10), module, variant || 'legacy'].join('|');
      }
      (curL || []).forEach(function (r) { byKey[lessonKey(r.lesson_date, r.module, r.difficulty_variant)] = r; });
      for (var k = 0; k < oldL.length; k++) {
        var l = oldL[k];
        if (!isObj(l)) { rep.lesson_content.invalid++; continue; }
        var ld = String(l.lesson_date || '').slice(0, 10);
        var mod = String(l.module || '').slice(0, 40);
        if (!DATE_RE.test(ld) || !mod) { rep.lesson_content.invalid++; continue; }
        if (!isObj(l.result)) { rep.lesson_content.invalid++; continue; }
        if (l.result.done !== true) { rep.lesson_content.skip++; continue; }     // 只恢复「已完成」的模块
        var cur = byKey[lessonKey(ld, mod, l.difficulty_variant)];
        if (!cur) { rep.lesson_content.skip++; continue; }                       // 云端没有这一天：不硬塞
        if (isObj(cur.result) && cur.result.done === true) { rep.lesson_content.skip++; continue; }
        var bt = tsOf(l.updated_at), ct = tsOf(cur.updated_at);
        var curVer = Number(cur.client_ver || 0);
        if (!isFinite(curVer)) curVer = 0;
        if (!bt) { rep.lesson_content.skip++; continue; }                        // 备份没时间戳：保守跳过
        // 新旧判断必须同时看 updated_at 和 client_ver：实时写入会推进 client_ver，
        // 而 updated_at 可能是历史遗留值；只看其中一个都可能让旧备份覆盖新进度。
        var curBest = Math.max(ct || 0, curVer);
        if (bt <= curBest) { rep.lesson_content.skip++; continue; }
        // 版本号直接用备份时间：不能把旧备份「抬」成比云端更大的版本（那会反过来覆盖新进度）
        var ver = bt;
        try {
          await assertSameAccount(uid);
          var hit = await window.DB.update('lesson_content',
            { result: l.result, client_ver: ver },
            { id: cur.id, user_id: uid, 'client_ver.lt': ver }, { select: true });
          if (hit && hit.length) rep.lesson_content.add++;
          else rep.lesson_content.skip++;
        } catch (e) { rep.lesson_content.fail++; }
      }
    }
    return rep;
  }

  function showRestoreReport(rep, fileName) {
    var box = el('restoreReport');
    if (!box) return;
    function line(name, label) {
      var r = rep[name];
      return '<div class="kv"><span class="muted small">' + label + '</span><span>补 ' + r.add + ' · 跳过 ' + r.skip +
        (r.fail ? ' · 失败 ' + r.fail : '') + (r.invalid ? ' · 忽略 ' + r.invalid : '') + '</span></div>';
    }
    box.innerHTML = '<div class="card tight mt12"><h3 style="margin:0 0 6px">恢复完成</h3>' +
      '<p class="muted small">文件：' + esc(fileName || '') + '</p>' +
      line('mistakes', '错题') + line('weekly_tests', '周测成绩') + line('lesson_content', '模块进度') + '</div>';
  }

  async function doRestore(file) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) return toast('备份文件超过 2 MB，为避免页面卡死已停止导入');
    toast('正在读取备份…');
    try {
      var text = await file.text();
      var rep = await restoreFrom(text);
      var total = rep.mistakes.add + rep.weekly_tests.add + rep.lesson_content.add;
      await boot();                       // 先刷新页面，再显示报告（否则报告会被重渲染冲掉）
      showRestoreReport(rep, file.name);
      toast(total ? '恢复完成：补回 ' + total + ' 条记录' : '没有需要补的记录（都已在云端）');
    } catch (err) {
      toast('恢复失败：' + ((err && err.message) || '未知'));
    }
  }

  var SETTINGS_CACHE_KEY = 'lumi_settings_cache_v1';
  function readSettingsCache() {
    try {
      var raw = localStorage.getItem(SETTINGS_CACHE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function saveSettingsCache(u, prof, budget, pending) {
    try {
      localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify({
        uid: u && u.id || '', email: u && u.email || '',
        prof: prof || null, budget: budget || null, pending: Number(pending) || 0, at: Date.now()
      }));
    } catch (e) {}
  }

  async function boot() {
    // 0ms 秒渲染本地缓存，彻底消除切进「我的」时闪出「正在读取设置…」
    var cached = readSettingsCache();
    if (cached && cached.uid) {
      user = user || { id: cached.uid, email: cached.email || '' };
      try { render(cached.prof, cached.budget, cached.pending || 0); } catch (eC) {}
    }
    user = await window.AppAuth.requireLogin();
    if (!user) return;
    el('userName').textContent = (window.AppAuth.displayName(user) || '') + ' · 已登录';
    // 若尚无缓存，先用当前 user 立即渲染首屏骨架，不等海外接口
    if (!cached || cached.uid !== user.id) {
      try { render(null, null, 0); } catch (e0) {}
    }
    var prof = null, budget = null, pending = 0;
    await Promise.all([
      window.DB.select('profiles', { id: user.id }).then(function (ps) { prof = ps && ps[0]; }).catch(function () {}),
      window.DB.select('budget_monthly', { user_id: user.id, order: 'month_key.desc', limit: 1 }).then(function (bs) { budget = bs && bs[0]; }).catch(function () {}),
      (window.Learn && window.Learn.pendingCount ? window.Learn.pendingCount().then(function (n) { pending = n || 0; }).catch(function () {}) : Promise.resolve())
    ]);
    saveSettingsCache(user, prof, budget, pending);
    render(prof || null, budget || null, pending);
  }

  document.addEventListener('change', function (ev) {
    if (ev.target && ev.target.id === 'restoreFile') {
      var f = ev.target.files && ev.target.files[0];
      if (f) doRestore(f);
    }
  });

  document.addEventListener('click', function (ev) {
    var t = ev.target.closest('[data-act]');
    if (!t) return;
    var act = t.getAttribute('data-act');
    if (act === 'export') return doExport();
    if (act === 'restore') {
      var fi = el('restoreFile');
      if (!fi) return toast('页面还没准备好，请刷新重试');
      fi.value = ''; fi.click();
      return;
    }
    if (act === 'sp-toggle') {
      var p1 = window.Speech ? window.Speech.savePrefs({ on: !sp().on }) : null;
      updateSpeechUI();
      return toast(p1 && p1.on ? '已打开发音' : '已关闭发音');
    }
    if (act === 'sp-rate') {
      var p2 = window.Speech ? window.Speech.savePrefs({ rate: Math.abs(sp().rate - 0.85) < 0.01 ? 1 : 0.85 }) : null;
      updateSpeechUI();
      return toast(p2 && p2.rate < 1 ? '已切换为慢速' : '已切换为正常语速');
    }
    if (act === 'sp-auto') {
      var p3 = window.Speech ? window.Speech.savePrefs({ auto: !sp().auto }) : null;
      updateSpeechUI();
      return toast(p3 && p3.auto ? '答题前会自动读一遍' : '答题前不再自动朗读');
    }
    if (act === 'cont-toggle') {
      var cv = false; try { cv = localStorage.getItem('lumi_cont_voice') === '1'; } catch (e) { }
      try { localStorage.setItem('lumi_cont_voice', cv ? '0' : '1'); } catch (e) { }
      updateSpeechUI();
      return toast(cv ? '已关闭连续语音对话' : '已开启：语音回答播完会自动开麦');
    }
    if (act === 'rm-ics') {
      var rt = el('rmTime');
      var val = rt ? rt.value : '';
      if (!/^\d{2}:\d{2}$/.test(val)) return toast('请先选择提醒时间');
      try { localStorage.setItem('lumi_reminder_time', val); } catch (e) { }
      downloadIcs(reminderIcs(val));
      return toast('已生成每日提醒：' + val + '，请在日历里确认添加');
    }
    if (act === 'goalSet' && window.LumiGoals) {
      window.LumiGoals.set({ [t.dataset.k]: t.dataset.v }, (user && user.id) || null);
      render(lastProf, lastBudget, lastPending);
      toast('目标已更新');
      return;
    }
    if (act === 'sp-test') {
      if (!window.Speech || !window.Speech.supported()) return toast('这个浏览器不支持朗读');
      var said = window.Speech.say(window.Speech.testSentence, { force: true });
      updateSpeechUI();
      return toast(said ? '正在朗读：' + window.Speech.testSentence : '朗读失败，点一下页面再试');
    }
    if (act === 'logout') return window.AppAuth.logout();
    if (act === 'flush') {
      if (!window.Learn || !window.Learn.flush) return toast('本机队列未加载');
      window.Learn.flush().then(function (r) {
        var n = r && r.sent ? r.sent.length : 0;
        var d = r && r.dead ? r.dead.length : 0;
        toast(n ? '已补交 ' + n + ' 条' + (d ? '（另有 ' + d + ' 条被服务端拒绝）' : '') : '没有可补交的记录');
        boot();
      })
        .catch(function (e) { toast('补交失败：' + ((e && e.message) || '未知')); });
    }
  });
  
  // 语音列表是异步加载的（尤其 iPhone 首次），加载完刷新一下提示文字
  if (window.speechSynthesis) {
    try {
      window.speechSynthesis.addEventListener('voiceschanged', function () { try { updateSpeechUI(); } catch (e) {} });
    } catch (e) {}
  }
  // 顶栏退出按钮：settings.html 不加载 app.js，必须在这里单独绑定，否则点击无反应
  var btnLogoutTop = document.getElementById('btnLogout');
  if (btnLogoutTop) btnLogoutTop.addEventListener('click', function () { window.AppAuth.logout(); });

  window.addEventListener('error', function (e) { toast('页面脚本错误：' + (e && e.message ? e.message : '未知')); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
