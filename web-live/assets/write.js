/* ============================================================
 * write.js — 写作训练：按九级难度出题 + Lumi 批改（error/style/acceptable）
 * 批改只标记客观错误并按 confidence>=0.90 入「语法错题本」，
 * 不因与参考答案不同就判错；查词/统计不耗 AI。
 * ============================================================ */
(function () {
  'use strict';

  var S = {
    gradeIdx: 0, hintUsed: false, hintOpen: false, lastRewrite: '',
    level: 3,
    scene: 'daily',
    wmode: 'essay',
    task: null,
    text: '',
    busy: false,
    result: null,
    saved: 0
  };

  var SCENES = [
    ['daily', '日常'], ['work', '工作'], ['study', '学习'], ['travel', '旅行'], ['diary', '日记'], ['rewrite', '改写'], ['free', '随手写']
  ];
  var LV = [
    [1, 'L1'], [2, 'L2'], [3, 'L3'], [4, 'L4'], [5, 'L5'], [6, 'L6'], [7, 'L7'], [8, 'L8'], [9, 'L9']
  ];
  var LS_TASK = 'lumi.write.task.v1';
  var LS_TEXT = 'lumi.write.text.v1';

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function words(t) {
    var m = String(t || '').trim().match(/[A-Za-z][A-Za-z'\-]*/g);
    return m ? m.length : 0;
  }
  function store(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 忽略 */ } }
  function read(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }

  /* ---------- 出题 ---------- */
  function taskHtml() {
    var t = S.task;
    if (t && t.zh && t.ref_en) {
      var hrefs = '<section class="card w-task">' +
        '<div class="w-task-top"><b>把这句话翻成英文</b><span class="w-task-lv">L' + S.level + '</span></div>' +
        '<div class="w-zh">' + esc(t.zh) + '</div>';
      if (Array.isArray(t.notes) && t.notes.length) {
        if (S.hintOpen) {
          hrefs += '<div class="w-tips">' + t.notes.map(function (x) { return '<span class="w-tip">' + esc(x) + '</span>'; }).join('') + '</div>';
        } else {
          hrefs += '<div class="w-hintbtn"><button type="button" class="btn ghost sm" data-act="hint">看提示（会记成“提示后表达”）</button></div>';
        }
      }
      hrefs += '<textarea id="wText" class="w-text" rows="4" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="none" placeholder="Write the English sentence…">' + esc(S.text) + '</textarea>' +
        '<div class="w-bar"><span id="wCount" class="w-count">' + words(S.text) + ' 词</span>' +
        '<button type="button" class="btn sm" data-act="grade">让 Lumi 批改</button></div>' +
        '</section>';
      return hrefs;
    }
    if (!t) {
      return '<section class="card w-card"><p class="muted">还没有题目，点「换一题」让 Lumi 出一道。</p>' +
        '<button type="button" class="btn" data-act="newtask">换一题</button></section>';
    }
    var h = '<section class="card w-task">' +
      '<div class="w-task-top"><b>' + esc(t.prompt_zh || '') + '</b><span class="w-task-lv">L' + S.level + '</span></div>' +
      '<div class="w-task-en">' + esc(t.prompt_en || '') + '</div>';
    if (Array.isArray(t.tips) && t.tips.length) {
      if (S.hintOpen) {
        h += '<div class="w-tips">' + t.tips.map(function (x) { return '<span class="w-tip">' + esc(x) + '</span>'; }).join('') + '</div>';
      } else {
        h += '<div class="w-hintbtn"><button type="button" class="btn ghost sm" data-act="hint">看提示（会记成“提示后表达”）</button></div>';
      }
    }
    if (Array.isArray(t.zh_hints) && t.zh_hints.length) {
      h += '<div class="w-hints"><div class="w-hints-k">可以顺手翻译这几句：</div>' +
        t.zh_hints.map(function (x) { return '<div class="w-hint-line">' + esc(x) + '</div>'; }).join('') + '</div>';
    }
    h += '<div class="w-meta">建议 ' + (t.min_words || 40) + '–' + (t.max_words || 80) + ' 词</div>';
    h += '<textarea id="wText" class="w-text" rows="7" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="none" placeholder="Write here in English…">' + esc(S.text) + '</textarea>';
    h += '<div class="w-bar"><span id="wCount" class="w-count">' + words(S.text) + ' 词</span>' +
      '<button type="button" class="btn sm" data-act="grade">让 Lumi 批改</button></div>';
    h += '</section>';
    return h;
  }

  /* ---------- 批改结果 ---------- */
  function typeZh(t) {
    return ({ error: '错误', style: '更自然', acceptable: '也可以' })[t] || '建议';
  }

  function markedHtml(text, items) {
    var list = (items || []).filter(function (it) {
      return typeof it.start === 'number' && typeof it.end === 'number' && it.end > it.start && it.end <= text.length;
    }).sort(function (a, b) { return a.start - b.start; });
    var out = '', pos = 0;
    list.forEach(function (it) {
      if (it.start < pos) return;
      out += esc(text.slice(pos, it.start));
      out += '<mark class="w-mk ' + esc(it.type || 'style') + '">' + esc(text.slice(it.start, it.end)) + '</mark>';
      pos = it.end;
    });
    out += esc(text.slice(pos));
    return out;
  }

  function resultHtml() {
    var r = S.result;
    if (!r) return '';
    var items = Array.isArray(r.items) ? r.items : [];
    var h = '<section class="card w-res">' +
      '<div class="w-res-head"><b>' + (r.local ? '本机规则检查' : '批改结果') + '</b><span class="small muted">' +
      (r.local ? 'Lumi 批改未连上，只标规则能判断的问题' : (S.saved ? ('已记入语法错题本 ' + S.saved + ' 条') : '只标客观错误，写法差异不扣分')) +
      '</span></div>' +
      '<p class="w-overall">' + esc(r.overall_zh || '') + '</p>';
    var rev = r.review || {};
    var scores = Array.isArray(rev.scores) ? rev.scores : [];
    if (scores.length) {
      h += '<div class="w-review">';
      if (rev.focus) h += '<div class="w-review-focus">重点：' + esc(rev.focus) + '</div>';
      scores.forEach(function (x) {
        var v = Math.max(1, Math.min(5, Number(x.v) || 0));
        h += '<div class="w-score"><span class="w-score-k">' + esc(x.k || '') + '</span>' +
          '<span class="w-score-bar"><i class="s' + v + '" style="width:' + (v * 20) + '%"></i></span>' +
          '<span class="w-score-v">' + v + '/5</span>' +
          (x.why_zh ? '<div class="w-score-why">' + esc(x.why_zh) + '</div>' : '') + '</div>';
      });
      h += '</div>';
    }
    if (S.prev) {
      var errNow = items.filter(function (x) { return x && x.type === 'error'; }).length;
      var dErr = errNow - Number(S.prev.err || 0);
      h += '<div class="w-cmp">跟上次同类型对比：客观错误 ' + S.prev.err + ' → ' + errNow +
        (dErr < 0 ? '（少 ' + (-dErr) + ' 处，进步）' : (dErr > 0 ? '（多 ' + dErr + ' 处）' : '（持平）')) + '</div>';
      h += revisionHtml(items, rev);
    }
    if (S.kp && (S.kp.evidence || []).length) {
      var kpName = { article_a_an: '冠词 a/an', third_person_s: '第三人称单数', past_tense: '一般过去时',
        plural_noun: '名词复数', modal_base_verb: '情态动词', gerund_after_preposition: '介词后接 doing',
        preposition_in_on_at: '介词 in/on/at', subject_verb_agreement: '主谓一致', word_order_question: '疑问句语序',
        collocation: '固定搭配', word_family: '词形变化', double_letter: '双写辅音', silent_letter: '不发音字母',
        ie_ei_order: 'ie / ei 顺序' };
      function kpLink(code) {
        var nm = kpName[code] || code;
        return '<a href="drill.html?from=write&kp=' + encodeURIComponent(code) + '">' + nm + '</a>';
      }
      var okList = [], badList = [], softList = [], softNote = '';
      (S.kp.evidence || []).forEach(function (x) {
        var nm = kpLink(x.kp);
        if (x.kind === 'use_ok') {
          if (x.counted === false) {
            softList.push(nm);
            if (!softNote) {
              softNote = ({ revised: '改稿后写对，记一次纠错成果', hinted: '看提示后才用对，只留痕', copied: '照抄参考答案，不算掌握' })[x.source] || (x.note || '有辅助，只留痕');
            }
          } else {
            okList.push(nm);
          }
        } else {
          badList.push(nm);
        }
      });
      var line = [];
      if (okList.length) line.push('自己写对的语法点：' + okList.join('、') + '（已记一次掌握证据）');
      if (softList.length) line.push(softList.join('、') + '：' + softNote);
      if (badList.length) line.push('还要练：' + badList.join('、'));
      h += '<div class="w-kp">' + line.join('　') + ' <a href="knowledge.html" class="w-kp-all">全部知识点 →</a></div>';
    }
    h += '<div class="w-acts2"><button type="button" class="btn ghost sm" data-act="reedit">改一稿再批改</button></div>';
    h += '<div class="w-orig">' + markedHtml(S.text, items) + '</div>';
    if (items.length) {
      h += '<div class="w-items">';
      items.forEach(function (it) {
        var conf = typeof it.confidence === 'number' ? Math.round(it.confidence * 100) + '%' : '';
        h += '<div class="w-item t-' + esc(it.type || 'style') + '">' +
          '<div class="w-item-top"><span class="w-badge">' + typeZh(it.type) + '</span>' +
          '<span class="w-pair"><s>' + esc(it.original || '') + '</s> → <b>' + esc(it.suggestion || '') + '</b></span>' +
          (conf ? '<span class="w-conf">把握 ' + conf + '</span>' : '') + '</div>' +
          '<div class="w-why">' + esc(it.reason_zh || '') + '</div>' +
          '</div>';
      });
      h += '</div>';
    }
    if (S.task && S.task.ref_en) {
      h += '<div class="w-ref"><div class="w-rewrite-k">参考译法</div>' +
        '<div class="w-rewrite-en">' + esc(S.task.ref_en) + '</div>' +
        '<button type="button" class="btn ghost sm" data-act="sayref">听一遍</button></div>';
    }
    if (r.rewrite_en) {
      h += '<div class="w-rewrite"><div class="w-rewrite-k">更自然的整段写法</div>' +
        '<div class="w-rewrite-en">' + esc(r.rewrite_en) + '</div>' +
        (r.rewrite_zh ? '<div class="w-rewrite-zh">' + esc(r.rewrite_zh) + '</div>' : '') +
        '<button type="button" class="btn ghost sm" data-act="sayrewrite">听一遍</button></div>';
    }
    h += '<div class="w-acts"><button type="button" class="btn ghost sm" data-act="newtask">换一题</button>' +
      '<button type="button" class="btn ghost sm" data-act="edit">再改改</button></div>';
    h += '</section>';
    return h;
  }

  function render() {
    var h = '<section class="v2-welcome"><div class="v2-welcome-date">写作训练</div><h1>写一段，改一遍。</h1>' +
      '<p>按你的难度出题，批改只标客观错误；写法和参考不同不算错。</p></section>';
    h += '<div class="card v2-levels"><div class="v2-levels-tip">练什么</div><div class="v2-seg w-seg">';
    [['essay', '作文'], ['translate', '中译英']].forEach(function (m) {
      var on = S.wmode === m[0] ? ' aria-pressed="true"' : ' aria-pressed="false"';
      h += '<button type="button" class="v2-seg-btn" data-act="wmode" data-wm="' + m[0] + '"' + on + '>' + m[1] + '</button>';
    });
    h += '</div><div class="v2-levels-tip mt10">难度</div><div class="v2-seg w-seg">';
    LV.forEach(function (p) {
      var on = S.level === p[0] ? ' aria-pressed="true"' : ' aria-pressed="false"';
      h += '<button type="button" class="v2-seg-btn" data-act="level" data-lv="' + p[0] + '"' + on + '>' + p[1] + '</button>';
    });
    h += '</div>';
    if (S.wmode !== 'translate') {
      h += '<div class="v2-levels-tip mt10">场景</div><div class="v2-seg w-seg">';
    SCENES.forEach(function (p) {
      var on = S.scene === p[0] ? ' aria-pressed="true"' : ' aria-pressed="false"';
      h += '<button type="button" class="v2-seg-btn" data-act="scene" data-sc="' + p[0] + '"' + on + '>' + p[1] + '</button>';
    });
      h += '</div>';
    }
    h += '</div>';
    h += taskHtml();
    h += resultHtml();
    h += '<p class="small muted w-tip">写作练习不占背单词的复习安排；只有被标为「错误」且把握 ≥ 90% 的条目会进语法错题本。</p>';
    el('view').innerHTML = h;
    var ta = el('wText');
    if (ta) {
      ta.addEventListener('input', function () {
        S.text = ta.value;
        var c = el('wCount');
        if (c) c.textContent = words(S.text) + ' 词';
        store(LS_TEXT, S.text);
        armAutoGrade();
      });
      armAutoGrade();
    }
  }

  /* ---------- 动作 ---------- */
  async function newTask() {
    if (S.busy) return;
    S.busy = true;
    var btn = document.querySelector('[data-act="newtask"]');
    if (btn) { btn.disabled = true; btn.textContent = '正在出题…'; }
    var r = null;
    try {
      r = await window.AI.invoke('writing', {
        mode: S.wmode === 'translate' ? 'translate' : 'task',
        level: S.level,
        scene: S.scene,
        focus_words: (window.LumiPlan && window.LumiPlan.focusWords) ? window.LumiPlan.focusWords('writing', S.level, 4) : undefined
      }, {});
    } catch (e) { r = null; }
    S.busy = false;
    var d = r && r.data ? r.data : (r && r.body && r.body.data ? r.body.data : null);
    if (!d || (!d.prompt_zh && !d.zh)) {
      render();
      alert((r && (r.message || (r.body && r.body.message))) || '出题暂时不可用，稍后再试。');
      return;
    }
    S.task = d;
    S.gradeIdx = 0; S.hintUsed = false; S.hintOpen = false; S.lastRewrite = '';
    S.result = null;
    S.saved = 0;
    store(LS_TASK, { level: S.level, scene: S.scene, wmode: S.wmode, task: d });
    render();
  }

  var LS_PREV = 'lumi.write.prev.v1';

  function gradeMode() {
    if (S.wmode === 'translate') return 'translate';
    if (S.scene === 'diary') return 'diary';
    if (S.scene === 'rewrite') return 'rewrite';
    return 'essay';
  }

  function prevOf() {
    var v = read(LS_PREV) || {};
    return v[gradeMode()] || null;
  }

  function itemKey(x) { return ((x && x.original) || '').trim().toLowerCase(); }

  function revisionHtml(items, rev) {
    var prev = S.prev || {};
    var before = Array.isArray(prev.items) ? prev.items : [];
    if (!before.length) return '';
    var now = {}; items.forEach(function (x) { var k = itemKey(x); if (k) now[k] = x; });
    var was = {}; before.forEach(function (x) { var k = itemKey(x); if (k) was[k] = x; });
    var fixed = 0, same = 0, fresh = 0, fixedList = [];
    before.forEach(function (x) {
      var k = itemKey(x);
      if (!k) return;
      if (now[k]) same++; else { fixed++; if (fixedList.length < 3) fixedList.push(x); }
    });
    items.forEach(function (x) { var k = itemKey(x); if (k && !was[k]) fresh++; });
    var h = '<div class="w-rev">' +
      '<div class="w-rev-line"><b>改稿对比</b>已纠正 ' + fixed + ' · 仍然存在 ' + same + ' · 新出现 ' + fresh + '</div>';
    if (fixedList.length) {
      h += '<div class="w-rev-fixed">已改正：' + fixedList.map(function (x) { return esc(x.original || ''); }).join('、') + '</div>';
    }
    var psc = prev.scores || {}, csc = {};
    ((rev && rev.scores) || []).forEach(function (x) { if (x && x.k) csc[String(x.k).replace(/[（(].*$/, '').trim()] = Number(x.v) || 0; });
    var deltas = [];
    Object.keys(csc).forEach(function (k) {
      if (psc[k] == null) return;
      var dv = csc[k] - psc[k];
      if (dv !== 0) deltas.push(k + ' ' + psc[k] + '→' + csc[k]);
    });
    if (deltas.length) h += '<div class="w-rev-delta">维度变化：' + esc(deltas.join(' · ')) + '</div>';
    h += '<div class="w-rev-next">同一个错误反复出现只累计次数，不会重复建错题，也不会虚增能力。</div>';
    h += '</div>';
    return h;
  }

  function savePrev(d) {
    var v = read(LS_PREV) || {};
    var all = (d.items || []).filter(function (x) { return x && x.original; });
    var errN = all.filter(function (x) { return x.type === 'error'; }).length;
    var sc = {};
    ((d.review || {}).scores || []).forEach(function (x) {
      if (x && x.k) sc[String(x.k).replace(/[（(].*$/, '').trim()] = Number(x.v) || 0;
    });
    v[gradeMode()] = {
      err: errN,
      score: Object.keys(sc).reduce(function (a, k) { return a + sc[k]; }, 0),
      items: all.slice(0, 12).map(function (x) { return { original: x.original, type: x.type || 'style' }; }),
      scores: sc,
      at: Date.now()
    };
    store(LS_PREV, v);
  }

  /* ---------- 自动批改（停止输入 1.6 秒后自己跑，不用点按钮） ---------- */
  var AG_T = null, AG_LAST = '';
  function armAutoGrade() {
    if (AG_T) { clearTimeout(AG_T); AG_T = null; }
    AG_T = setTimeout(function () {
      AG_T = null;
      if (S.busy) return;
      var text = String(S.text || '');
      if (words(text) < 8) return;
      var norm = text.replace(/\s+/g, ' ').trim();
      if (norm === AG_LAST) return;
      AG_LAST = norm;
      grade(true);
    }, 1600);
  }

  /* ---------- 本地规则评分：Lumi 不可用（断网/额度）时的兜底，不调模型 ---------- */
  function localGrade(raw) {
    var t = String(raw || '').replace(/[ \t]+/g, ' ').replace(/\s+\n/g, '\n').trim();
    var items = [];
    function add(type, original, suggestion, reason_zh, at) {
      if (!original) return;
      var start = at == null ? t.indexOf(original) : at;
      if (start < 0) start = 0;
      items.push({ type: type, original: original, suggestion: suggestion, reason_zh: reason_zh,
        confidence: 1, start: start, end: start + original.length });
    }
    var m;
    // 句首小写
    var reCap = /(^|[.!?]["')\]]?\s+)([a-z])/g;
    while ((m = reCap.exec(t))) {
      var ch = m[2], at = m.index + m[1].length;
      add('error', ch, ch.toUpperCase(), '句子开头要大写。', at);
    }
    // 单独的小写 i
    var reI = /(^|[\s("'])(i)(?=[\s,.!?'"):;]|$)/g;
    while ((m = reI.exec(t))) add('error', 'i', 'I', '英语里的「我」永远大写 I。', m.index + m[1].length);
    // 重复词
    var reDup = /\b(\w+)\s+\1\b/gi;
    while ((m = reDup.exec(t))) add('error', m[0], m[1], '这里重复了同一个词。', m.index);
    // 标点后没空格
    var reSp = /[,.;:!?]([A-Za-z])/g;
    while ((m = reSp.exec(t))) add('style', m[0], m[0][0] + ' ' + m[1], '英文标点后面要留一个空格。', m.index);
    // 常见中式表达
    if (/\bthere\s+(have|has)\b/i.test(t)) {
      m = /\bthere\s+(have|has)\b/i.exec(t);
      add('error', m[0], 'there is / there are', 'there be 句型里用 be 动词，不用 have。', m.index);
    }
    if (/\balthough\b/i.test(t) && /\bbut\b/i.test(t)) {
      m = /\bbut\b/i.exec(t);
      add('style', m[0], '（删掉）', 'although 和 but 不同时出现，留一个就够。', m.index);
    }
    if (/\bbecause\b/i.test(t) && /\bso\b/i.test(t)) {
      m = /\bso\b/i.exec(t);
      add('style', m[0], '（删掉）', 'because 和 so 不同时用，中文的「因为…所以…」在英文里只留一个。', m.index);
    }
    // 结尾标点
    if (/[A-Za-z0-9]$/.test(t)) add('error', t.slice(-1), t.slice(-1) + '.', '整句结尾要有标点。', t.length - 1);
    // 长句
    var sents = t.split(/([.!?])\s+/).filter(function (x, i) { return i % 2 === 0; });
    sents.forEach(function (sn) {
      var wn = words(sn);
      if (wn > 30) add('style', sn.slice(0, 36).trim() + '…', '拆成两三个短句', '一句 ' + wn + ' 个词有点长，拆开更好读。', t.indexOf(sn.slice(0, 20)));
    });

    var errN = items.filter(function (x) { return x.type === 'error'; }).length;
    var wc = words(t);
    var uniq = {};
    (t.toLowerCase().match(/[a-z']+/g) || []).forEach(function (w) { uniq[w] = 1; });
    var ratio = wc ? Object.keys(uniq).length / wc : 0;
    var scores = [
      { k: '语法', v: Math.max(1, 5 - Math.min(3, errN)), why_zh: errN ? ('标出 ' + errN + ' 处可改的硬错误。') : '没发现明显语法硬错误。' },
      { k: '词汇', v: ratio > 0.75 ? 4 : (ratio > 0.6 ? 3 : 2), why_zh: '不同词占比 ' + Math.round(ratio * 100) + '%，重复不多就算不错。' },
      { k: '结构', v: sents.length >= 3 ? 4 : (sents.length === 2 ? 3 : 2), why_zh: '共 ' + sents.length + ' 句、' + wc + ' 个词。' },
      { k: '连贯', v: /\b(and|but|because|so|then|when|while|after|before)\b/i.test(t) ? 4 : 3, why_zh: '有连接词串起句子会更顺。' }
    ];
    // 机械修正版：大写句首、i→I、去重复词、补结尾标点
    var fix = t.replace(/(^|[.!?]\s+)([a-z])/g, function (_, a, b) { return a + b.toUpperCase(); })
      .replace(/(^|[\s("'])i(?=[\s,.!?'"):;]|$)/g, function (_, a) { return a + 'I'; })
      .replace(/\b(\w+)\s+\1\b/gi, '$1');
    if (/[A-Za-z0-9]$/.test(fix)) fix += '.';
    return {
      local: true,
      overall_zh: '这是本机规则检查：Lumi 批改这次没连上（网络或额度），所以只标出能靠规则判断的问题。改完再点一次「让 Lumi 批改」可以拿到完整点评。',
      rewrite_en: fix,
      items: items,
      review: { scores: scores, focus: errN ? '先把标红的硬错误改掉，再看风格建议' : '已经没有硬错误，可以试着把句子写得更具体' }
    };
  }

  async function grade(auto) {
    if (S.busy) return;
    var ta = el('wText');
    var text = ta ? ta.value : S.text;
    S.text = text;
    if (words(text) < 8) { if (!auto) alert('至少写 8 个英文单词再批改。'); return; }
    S.busy = true;
    var btn = document.querySelector('[data-act="grade"]');
    if (btn) { btn.disabled = true; btn.textContent = '正在批改…'; }
    // 表达来源：照抄参考答案 → copied；同题第二次改稿 → revised；看过提示 → hinted；否则 independent
    var src = 'independent';
    var prevRef = String(S.lastRewrite || '').replace(/\s+/g, ' ').trim();
    var nowText = String(text).replace(/\s+/g, ' ').trim();
    if (prevRef && nowText === prevRef) src = 'copied';
    else if (S.gradeIdx > 0) src = 'revised';
    else if (S.hintUsed) src = 'hinted';

    // 先用正则列出「这句可能涉及的知识点」——只作候选，是否用对由批改模型判定
    var kps = [];
    try {
      // 优先用「词库/搭配表核对过」的候选，更准；失败再退回纯正则候选
      var cand = null;
      try { cand = await window.DB.rpc('kp_candidates_db', { p_text: text }); } catch (e1) { cand = null; }
      if (!cand || !cand.ok) { cand = await window.DB.rpc('kp_candidates', { p_text: text }); }
      if (cand && cand.ok && Array.isArray(cand.candidates)) {
        kps = cand.candidates.map(function (x) { return x.code; }).slice(0, 6);
      }
    } catch (e) { kps = []; }
    var r = null;
    try {
      r = await window.AI.invoke('writing', {
        mode: 'grade',
        grade_mode: gradeMode(),
        level: S.level,
        prompt: (S.task && (S.task.prompt_en || S.task.prompt_zh || ('把这句中文翻成英文：' + (S.task.zh || '')))) || '',
        text: text,
        kps: kps
      }, {});
    } catch (e) { r = null; }
    S.busy = false;
    var d = r && r.data ? r.data : (r && r.body && r.body.data ? r.body.data : null);
    if (!d || !d.overall_zh) {
      var why = (r && (r.message || (r.body && r.body.message))) || '';
      var fb = localGrade(text);
      fb.overall_zh += why ? ('（原因：' + String(why).slice(0, 60) + '）') : '';
      S.result = fb;
      S.saved = 0;
      S.kp = null;
      S.prev = null;
      render();
      if (!auto) { try { if (window.Sound) window.Sound.play('switch'); } catch (e) { /* 忽略 */ } }
      return;
    }
    S.result = d;
    S.saved = 0;
    S.kp = null;
    S.gradeIdx += 1;
    S.lastRewrite = String(d.rewrite_en || '');
    var prev = prevOf();
    savePrev(d);
    S.prev = prev;
    render();
    try {
      await window.DB.rpc('log_writing_session', {
        p_level: S.level,
        p_scene: S.scene,
        p_chars: text.replace(/\s+/g, ' ').trim().length,
        p_errors: (d.items || []).filter(function (x) { return x && x.type === 'error'; }).length
      });
    } catch (e) { /* 记录失败不影响批改结果 */ }
    await saveErrors(text, d.items || []);
    // 知识点四态判定（correct / incorrect / not_used / uncertain）随这一次批改一起返回，不额外调模型；
    // 只有 correct 才记掌握证据，uncertain 一律不记——「没被指出错误」不等于用对了。
    try {
      var verdicts = ((d.review || {}).kp || []).filter(function (x) {
        return x && x.code && x.verdict;
      });
      if (verdicts.length) {
        var promptKey = String((S.task && (S.task.prompt_en || S.task.prompt_zh || S.task.zh)) || '').slice(0, 40);
        var evKey = 'w:' + promptKey + ':' + new Date().toISOString().slice(0, 10) + ':' + S.gradeIdx;
        var bp = await window.DB.rpc('kp_backfill', {
          p_text: text,
          p_items: (d.items || []).filter(function (x) { return x && x.type; }),
          p_verdicts: verdicts,
          p_source: src,
          p_event: evKey
        });
        if (bp && bp.ok && (bp.evidence || []).length) { S.kp = bp; render(); }
      }
    } catch (e) { /* 回填失败不影响批改 */ }
  }

  async function saveErrors(text, items) {
    var list = items.filter(function (it) {
      return it && it.type === 'error' && typeof it.confidence === 'number' && it.confidence >= 0.9 &&
        it.suggestion && it.original && String(it.suggestion) !== String(it.original);
    }).slice(0, 6);
    var n = 0;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var seg = (typeof it.start === 'number' && typeof it.end === 'number') ? text.slice(it.start, it.end) : '';
      if (seg !== it.original) continue;
      try {
        var r = await window.DB.rpc('log_writing_mistake', {
          p_original: String(it.original).slice(0, 120),
          p_suggestion: String(it.suggestion).slice(0, 120),
          p_reason: String(it.reason_zh || '').slice(0, 240),
          p_level: S.level
        });
        if (r && r.ok && !r.skipped) n++;
      } catch (e) { /* 忽略 */ }
    }
    S.saved = n;
    var box = document.querySelector('.w-res-head .small');
    if (box) box.textContent = n ? ('已记入语法错题本 ' + n + ' 条') : '只标客观错误，写法差异不扣分';
  }

  /* ---------- 事件 ---------- */
  document.addEventListener('click', async function (ev) {
    var t = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
    if (!t) return;
    var act = t.getAttribute('data-act');
    if (act === 'level') {
      S.level = Number(t.getAttribute('data-lv')) || 3;
      S.task = null; S.result = null;
      render();
      return;
    }
    if (act === 'wmode') {
      var wm = t.getAttribute('data-wm') || 'essay';
      if (wm === S.wmode) return;
      S.wmode = wm; S.task = null; S.result = null; S.text = '';
      store(LS_TASK, null);
      render();
      return;
    }
    if (act === 'sayref') {
      if (window.Speech && S.task && S.task.ref_en) window.Speech.say(S.task.ref_en, { lang: 'en-US', force: true });
      return;
    }
    if (act === 'scene') {
      S.scene = t.getAttribute('data-sc') || 'daily';
      S.task = null; S.result = null;
      render();
      return;
    }
    if (act === 'newtask') { ev.preventDefault(); await newTask(); return; }
    if (act === 'grade') { ev.preventDefault(); await grade(); return; }
    if (act === 'hint') { ev.preventDefault(); S.hintOpen = true; S.hintUsed = true; render(); return; }
    if (act === 'reedit') {
      ev.preventDefault();
      S.result = null; S.saved = 0;
      render();
      var kb = el('wText'); if (kb) { kb.focus(); kb.selectionStart = kb.selectionEnd = kb.value.length; }
      return;
    }
    if (act === 'edit') {
      S.result = null;
      render();
      return;
    }
    if (act === 'sayrewrite') {
      if (!S.result || !S.result.rewrite_en) return;
      if (window.Speech && window.Speech.say) {
        try { window.Speech.say(S.result.rewrite_en, { lang: 'en-US', rate: 0.95, force: true }); } catch (e) { /* 忽略 */ }
      }
      return;
    }
  });

  /* ---------- 启动 ---------- */
  (async function boot() {
    el('view').innerHTML = '<div class="card"><p class="muted">正在准备…</p></div>';
    var user = null;
    try { user = await window.AppAuth.requireLogin(); } catch (e) { user = null; }
    if (!user) return;
    var name = '';
    try { name = window.AppAuth.displayName(user) || ''; } catch (e) { name = ''; }
    var u = el('userName');
    if (u) u.textContent = (name ? name + ' · ' : '') + '已登录';
    var saved = read(LS_TASK);
    var savedText = read(LS_TEXT);
    if (typeof savedText === 'string') S.text = savedText;
    if (saved && saved.task) {
      S.level = saved.level || 3;
      S.scene = saved.scene || 'daily';
      S.task = saved.task;
    } else {
      try {
        var ctx = await window.DB.rpc('learning_context', {});
        if (ctx && ctx.levels && ctx.levels.words) S.level = Math.max(1, Math.min(9, ctx.levels.words));
      } catch (e) { /* 忽略 */ }
    }
    render();
  })();
})();