/* ------------------------------------------------------------------
   OP娘 · 书架问答（接入主站 /qa 真实服务版）

   数据与回答走同域 /qa/api/*（ai-qa-assistant，SSE 流式）。
   /qa 不存在时（本地只看静态页）自动退回 mock.js 的关键词应答。
   登录态与主站同一枚 session cookie：未登录时输入区锁住，给出登录入口。
   ------------------------------------------------------------------ */
(function () {
  'use strict';

  var MOCK = window.OPMOCK || { reply: function () { return '……'; }, quickPrompts: [] };
  var API = '/qa/api';
  var MODE_KEY = 'skd_og_mode';
  var MODE_LABEL = { pro: 'OP娘-pro', flash: 'OP娘-flash' };

  var els = {};
  var state = {
    seq: 0,
    asks: 0,
    mode: 'flash',
    thinking: false,
    abort: null,
    api: { ready: false, allowed: true, modes: null, ctx: null, username: '' }
  };

  var OPENING = '晚上好。书店还没打烊，架上的书都在。想聊哪一本，或者要我随便说点什么？';
  var KICKER_LIVE = 'OP GIRL&nbsp; / &nbsp;书店问答&nbsp; / &nbsp;LIVE';
  var KICKER_MOCK = 'OP GIRL&nbsp; / &nbsp;书店问答&nbsp; / &nbsp;DEMO';
  var FOOT_LIVE = '回答由 ai-qa-assistant 实时生成 · 与主站 OP娘 同一套检索与模型。';
  var FOOT_MOCK = '演示回答由本地数据生成 —— 接入 ai-qa-assistant 后，这里会走真实的检索与模型。';

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function now() {
    var d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function currentUser() {
    var a = (window.OPAuth && window.OPAuth.auth) || window.AUTH || {};
    return a.username || '';
  }

  function findWork(id) {
    var works = (window.OP && window.OP.works) || [];
    for (var i = 0; i < works.length; i += 1) if (works[i].id === id) return works[i];
    return null;
  }

  function bookTitle(id) {
    var w = findWork(id);
    return w ? w.title : '';
  }

  function ratingOf(w) {
    var n = Number(w.ratingCount || 0);
    var sum = Number(w.ratingSum || 0);
    if (!n) return '暂无评分';
    return (sum / n).toFixed(1) + ' ★';
  }

  function charTotal(w) {
    var total = 0;
    (w.chapters || []).forEach(function (c) {
      total += Number(c.chars != null ? c.chars : (c.charCount || 0));
    });
    if (!total) return '';
    return total >= 10000 ? (total / 10000).toFixed(1) + ' 万字' : total + ' 字';
  }

  /* ---------- 浮窗（悬停预览 / 点击钉住） ---------- */
  var pop = { el: null, timer: 0, pinned: false, workId: '' };

  function ensurePop() {
    if (pop.el && document.body.contains(pop.el)) return pop.el;
    pop.el = document.createElement('div');
    pop.el.className = 'og-pop';
    pop.el.setAttribute('role', 'dialog');
    pop.el.setAttribute('aria-label', '作品预览');
    document.body.appendChild(pop.el);

    pop.el.addEventListener('mouseenter', function () { window.clearTimeout(pop.timer); });
    pop.el.addEventListener('mouseleave', function () { if (!pop.pinned) hidePopSoon(); });
    pop.el.addEventListener('click', function (e) {
      if (e.target.closest('[data-og-pop-close]')) { closePop(); return; }
      var go = e.target.closest('[data-og-pop-go]');
      if (!go) return;
      var id = go.getAttribute('data-og-pop-go');
      closePop();
      if (id) location.hash = '#work/' + encodeURIComponent(id);
    });
    return pop.el;
  }

  function closePop() {
    window.clearTimeout(pop.timer);
    pop.pinned = false;
    pop.workId = '';
    if (pop.el) pop.el.classList.remove('is-open');
    Array.prototype.forEach.call(document.querySelectorAll('.og-book.is-active'), function (b) {
      b.classList.remove('is-active');
    });
  }

  function hidePopSoon() {
    window.clearTimeout(pop.timer);
    pop.timer = window.setTimeout(function () { if (!pop.pinned) closePop(); }, 180);
  }

  function fillPop(w) {
    var cover = w.coverSrc || (w.cover && w.cover.image) || '';
    var desc = String(w.desc || '').replace(/\s+/g, ' ');
    if (desc.length > 96) desc = desc.slice(0, 96) + '……';
    var facts = '<span>' + (w.chapters || []).length + ' 章</span>';
    var chars = charTotal(w);
    if (chars) facts += '<span>' + esc(chars) + '</span>';
    pop.el.innerHTML =
      '<button class="og-pop__close" type="button" data-og-pop-close aria-label="关闭">×</button>' +
      '<div class="og-pop__head">' +
        (cover ? '<img class="og-pop__cover" src="' + esc(cover) + '" alt="" loading="lazy">' : '') +
        '<div class="og-pop__meta">' +
          '<span class="og-pop__kicker">' + (w.status === 'finished' ? 'COMPLETE / 已完结' : 'SERIAL / 连载中') + '</span>' +
          '<h3 class="og-pop__title">' + esc(w.title) + '</h3>' +
          '<p class="og-pop__author">' + esc(w.author || '佚名') + ' · ' + esc(w.meta || '原创') + '</p>' +
          '<p class="og-pop__rate">' + esc(ratingOf(w)) + '<span>' + Number(w.ratingCount || 0) + ' 人评过</span></p>' +
        '</div>' +
      '</div>' +
      '<p class="og-pop__slogan">' + esc(w.slogan || '') + '</p>' +
      '<p class="og-pop__desc">' + esc(desc) + '</p>' +
      '<div class="og-pop__facts">' + facts + '</div>' +
      '<button class="og-pop__go" type="button" data-og-pop-go="' + esc(w.id) + '">打开作品档案 <span>↗</span></button>';
  }

  function openPop(btn, id, pinned) {
    var w = findWork(id);
    if (!w) return false;
    ensurePop();
    fillPop(w);
    pop.workId = id;
    pop.pinned = !!pinned;
    pop.el.classList.add('is-open');

    var r = btn.getBoundingClientRect();
    var pw = pop.el.offsetWidth || 300;
    var ph = pop.el.offsetHeight || 220;
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var M = 12;
    var left = Math.max(M, Math.min(r.left, vw - pw - M));
    var top = r.bottom + 10;
    if (top + ph > vh - M) top = r.top - ph - 10;
    if (top < M) top = Math.max(M, vh - ph - M);
    pop.el.style.left = Math.round(left) + 'px';
    pop.el.style.top = Math.round(top) + 'px';

    Array.prototype.forEach.call(document.querySelectorAll('.og-book.is-active'), function (b) {
      b.classList.remove('is-active');
    });
    btn.classList.add('is-active');
    return true;
  }

  function activeBook() { return document.querySelector('.og-book.is-active'); }

  /* ---------- 模式 ---------- */
  function modeList() {
    return (state.api.modes && state.api.modes.list) || [];
  }

  function modeInfo(key) {
    var list = modeList();
    for (var i = 0; i < list.length; i += 1) if (list[i].key === key) return list[i];
    if (!list.length) return { key: key, name: MODE_LABEL[key] || key, available: true };
    return null;
  }

  function savedMode() {
    var pick = null;
    try { pick = localStorage.getItem(MODE_KEY); } catch (e) { /* ignore */ }
    if (pick && modeInfo(pick)) {
      if (pick === 'pro') {
        var pro = modeInfo('pro');
        if (pro && pro.available === false) return 'flash';
      }
      return pick;
    }
    return (state.api.modes && state.api.modes.default) || 'flash';
  }

  function setStatus(text) {
    if (els.status) els.status.textContent = text;
  }

  function setFlavor(live) {
    if (els.kicker) els.kicker.innerHTML = live ? KICKER_LIVE : KICKER_MOCK;
    if (els.foot) els.foot.textContent = live ? FOOT_LIVE : FOOT_MOCK;
  }

  function setMode(mode, opts) {
    opts = opts || {};
    var info = modeInfo(mode);
    if (!info) return;
    if (info.available === false) {
      if (!opts.quiet && window.OP && window.OP.toast) {
        window.OP.toast('OP娘-pro 现在还没睡醒（本地那台没开机，或隧道没连上），先切 flash 继续用');
      }
      if (mode === 'pro') { mode = 'flash'; info = modeInfo('flash'); }
      if (!info) return;
    }
    state.mode = mode;
    try { localStorage.setItem(MODE_KEY, mode); } catch (e) { /* ignore */ }
    els.modes.forEach(function (b) {
      var key = b.getAttribute('data-mode-btn');
      var on = key === mode;
      var m = modeInfo(key);
      var off = !!(m && m.available === false);
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.classList.toggle('is-off', off);
      b.setAttribute('aria-disabled', off ? 'true' : 'false');
      if (off) b.setAttribute('title', 'OP娘-pro 现在还没睡醒（本地那台没开机，或隧道没连上）');
      else b.removeAttribute('title');
    });
    setStatus(info.name || MODE_LABEL[mode]);
    if (!opts.silent && state.api.ready) refreshCtx();
  }

  /* ---------- 配额 / 登录门 ---------- */
  function updateQuota() {
    if (!els.quota) return;
    if (state.api.ready && state.api.ctx) {
      var limits = state.api.ctx.limits || {};
      var count = Number(state.api.ctx.count || 0);
      els.quota.textContent = '上下文 ' + count + ' / ' + (limits.maxMessages || 24) + ' 条';
    } else {
      els.quota.textContent = state.asks ? ('本次对话 ' + state.asks + ' 轮') : '还没有开始对话';
    }
  }

  function ensureGate() {
    var gate = document.querySelector('.og-gate');
    if (gate) return gate;
    gate = document.createElement('div');
    gate.className = 'og-gate';
    gate.hidden = true;
    gate.innerHTML =
      '<p class="og-gate__text"></p>' +
      '<button class="og-gate__btn" type="button">登录后继续</button>';
    if (els.form && els.form.parentNode) els.form.parentNode.insertBefore(gate, els.form);
    gate.querySelector('.og-gate__btn').addEventListener('click', function () {
      if (window.OPAccount && window.OPAccount.openAuth) window.OPAccount.openAuth('login');
      waitForLogin();
    });
    return gate;
  }

  function showGate(text) {
    var gate = ensureGate();
    gate.querySelector('.og-gate__text').textContent = text;
    gate.hidden = false;
    if (els.input) {
      els.input.disabled = true;
      els.input.placeholder = '登录后再来和 OP娘 说话';
    }
    if (els.send) els.send.disabled = true;
  }

  function hideGate() {
    var gate = document.querySelector('.og-gate');
    if (gate) gate.hidden = true;
    if (els.input && !state.thinking) {
      els.input.disabled = false;
      els.input.placeholder = '想聊哪本书，或者问「最近有什么好看的」…';
    }
    if (els.send && !state.thinking) els.send.disabled = false;
  }

  function waitForLogin() {
    var tries = 0;
    var timer = window.setInterval(function () {
      tries += 1;
      if (tries > 45) { window.clearInterval(timer); return; }
      if (currentUser()) {
        window.clearInterval(timer);
        probe();
      }
    }, 800);
  }

  /* ---------- 后端探测 / 上下文 ---------- */
  async function apiFetch(path, opts) {
    opts = opts || {};
    opts.cache = 'no-store';
    opts.credentials = 'same-origin';
    return fetch(API + path, opts);
  }

  async function refreshCtx() {
    if (!state.api.ready) { updateQuota(); return; }
    var r;
    try {
      r = await apiFetch('/context?mode=' + encodeURIComponent(state.mode));
    } catch (e) { return; }
    if (r.status === 403 || r.status === 401) {
      state.api.allowed = false;
      state.api.ctx = null;
      showGate('和 OP娘 说话要先登录 OP 文学社。');
      updateQuota();
      return;
    }
    if (!r.ok) return;
    var d;
    try { d = await r.json(); } catch (e) { return; }
    if (!d || !d.ok) return;
    state.api.allowed = true;
    state.api.ctx = d;
    state.api.username = d.username || currentUser();
    hideGate();
    updateQuota();
  }

  async function probe() {
    var r;
    try {
      r = await apiFetch('/modes');
      if (!r.ok) throw new Error('no api');
      var d = await r.json();
      if (!d || !d.ok) throw new Error('no api');
      state.api.ready = true;
      state.api.modes = d;
      setFlavor(true);
      setMode(savedMode(), { silent: true });
      await refreshCtx();
      return true;
    } catch (e) {
      state.api.ready = false;
      state.api.allowed = true;
      hideGate();
      setFlavor(false);
      setStatus('本地演示');
      return false;
    }
  }

  /* ---------- 轮次渲染 ---------- */
  function turnEl(role, text, meta) {
    meta = meta || {};
    if (!meta.silent) state.seq += 1;
    var n = meta.num || String(state.seq).padStart(2, '0');
    var who = role === 'ai' ? 'OP娘' : (currentUser() || '访客');
    var tag = '';
    if (role === 'ai' && meta.mode) tag = '<span class="og-turn__tag">' + esc((modeInfo(meta.mode) || MODE_LABEL).name || MODE_LABEL[meta.mode] || '') + '</span>';

    var art = document.createElement('article');
    art.className = 'og-turn og-turn--' + role;
    art.setAttribute('data-n', n);
    art.innerHTML =
      '<div class="og-turn__rail"><span class="og-turn__num">' + n + '</span></div>' +
      '<div class="og-turn__body">' +
        '<div class="og-turn__who">' +
          (role === 'ai' ? '<img class="og-turn__avatar" src="/assets/opgirl-avatar.jpg" alt="" draggable="false">' : '') +
          '<span class="og-turn__name">' + esc(who) + '</span>' + tag +
          '<span class="og-turn__time">' + now() + '</span>' +
        '</div>' +
        '<div class="og-turn__text">' + esc(text) + '</div>' +
        '<div class="og-turn__links"></div>' +
      '</div>';

    if (meta.work) appendBookCard(art, meta.work);
    return art;
  }

  function appendBookCard(art, id) {
    var links = art.querySelector('.og-turn__links');
    if (!links) return;
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'og-book';
    b.setAttribute('data-work-link', id);
    b.setAttribute('aria-haspopup', 'dialog');
    b.innerHTML = '<span>《' + esc(bookTitle(id) || '这本') + '》</span><span class="og-book__go">预览 ↗</span>';
    links.appendChild(b);
  }

  function append(el) {
    els.stream.appendChild(el);
    els.stream.scrollTop = els.stream.scrollHeight;
    return el;
  }

  function scrollBottom() {
    els.stream.scrollTop = els.stream.scrollHeight;
  }

  function thinkingEl() {
    var art = document.createElement('article');
    art.className = 'og-turn og-turn--ai og-turn--thinking';
    art.innerHTML =
      '<div class="og-turn__rail"><span class="og-turn__num">··</span></div>' +
      '<div class="og-turn__body">' +
        '<div class="og-turn__who"><img class="og-turn__avatar" src="/assets/opgirl-avatar.jpg" alt="" draggable="false">' +
        '<span class="og-turn__name">OP娘</span><span class="og-turn__time">翻书中</span></div>' +
        '<div class="og-turn__text og-dots"><i></i><i></i><i></i></div>' +
      '</div>';
    return art;
  }

  function note(art, text) {
    var n = document.createElement('p');
    n.className = 'og-note';
    n.textContent = text;
    var body = art.querySelector('.og-turn__body') || art;
    body.appendChild(n);
    scrollBottom();
  }

  function stripRec(s) {
    return String(s).replace(/\[\s*REC\s*[:：][^\]\n]*\]\s*/g, '').replace(/\n{3,}/g, '\n\n');
  }

  function rewriteLinks(root) {
    Array.prototype.forEach.call(root.querySelectorAll('a'), function (a) {
      var href = a.getAttribute('href') || '';
      var m = href.match(/\/work\/([^\/?#]+)(?:\/(\d+))?/);
      if (!m) return;
      var id = decodeURIComponent(m[1]);
      var ch = parseInt(m[2], 10) || 0;
      var hash = ch > 0
        ? '#read/' + encodeURIComponent(id) + '/' + Math.max(0, ch - 1)
        : '#work/' + encodeURIComponent(id);
      a.setAttribute('href', hash);
      a.classList.add('og-book-link');
    });
  }

  function appendRecs(art, recs) {
    if (!recs || !recs.length) return;
    var box = document.createElement('div');
    box.className = 'og-recs';
    recs.slice(0, 3).forEach(function (rec) {
      var id = rec.workId || rec.id || '';
      if (!id) return;
      var ch = parseInt(rec.chapter, 10) || 0;
      var href = ch > 0
        ? '#read/' + encodeURIComponent(id) + '/' + Math.max(0, ch - 1)
        : '#work/' + encodeURIComponent(id);
      var a = document.createElement('a');
      a.className = 'og-rec';
      a.href = href;
      a.innerHTML =
        '<img class="og-rec__cover" src="' + esc(rec.cover || '') + '" alt="" loading="lazy">' +
        '<span class="og-rec__body">' +
          '<span class="og-rec__kicker">REC / 顺带一提</span>' +
          '<span class="og-rec__title">《' + esc(rec.title || '这本') + '》</span>' +
          '<span class="og-rec__meta">' + esc(rec.author || '佚名') +
            (rec.status ? ' · ' + (rec.status === 'finished' ? '已完结' : '连载中') : '') +
            (rec.chapterCount ? ' · ' + rec.chapterCount + ' 章' : '') + '</span>' +
          '<span class="og-rec__intro">' + esc(String(rec.intro || rec.slogan || '').slice(0, 110)) + '</span>' +
        '</span>';
      box.appendChild(a);
    });
    if (box.children.length) {
      var body = art.querySelector('.og-turn__body');
      var text = art.querySelector('.og-turn__text');
      if (text && text.nextSibling) body.insertBefore(box, text.nextSibling);
      else body.appendChild(box);
      scrollBottom();
    }
  }

  function welcome() {
    var art = turnEl('ai', OPENING, { mode: state.mode, silent: true, num: '00' });
    art.classList.add('is-welcome');
    if (els.stream.children.length) els.stream.insertBefore(art, els.stream.firstChild);
    else append(art);
    updateQuota();
  }

  /* ---------- SSE ---------- */
  async function readStream(resp, art, textEl) {
    var reader = resp.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    var full = '';
    var finalHtml = null;
    var recs = [];
    var truncHint = '';

    function handle(obj) {
      if (obj.error) {
        note(art, obj.error);
        return;
      }
      if (obj.notice) { note(art, obj.notice); return; }
      if (obj.html !== undefined) {
        finalHtml = obj.html;
        recs = obj.recs || [];
        if (obj.truncated && obj.hint) truncHint = obj.hint;
        return;
      }
      if (obj.content) {
        full += obj.content;
        textEl.textContent = stripRec(full);
        scrollBottom();
      }
    }

    while (true) {
      var chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      var parts = buffer.split('\n\n');
      buffer = parts.pop();
      for (var i = 0; i < parts.length; i += 1) {
        var trimmed = parts[i].trim();
        if (trimmed.indexOf('data:') !== 0) continue;
        var data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try { handle(JSON.parse(data)); } catch (e) { /* 忽略不完整 JSON */ }
      }
      scrollBottom();
    }

    if (finalHtml !== null) {
      textEl.innerHTML = finalHtml || '';
      rewriteLinks(textEl);
      art.dataset.done = '1';
      appendRecs(art, recs);
      if (truncHint) note(art, '✂️ ' + truncHint);
    } else {
      textEl.textContent = stripRec(full).trim() || '（无内容）';
      art.dataset.done = '1';
      Array.prototype.forEach.call(textEl.querySelectorAll('a'), function (a) { a.classList.add('og-book-link'); });
      if (truncHint) note(art, '✂️ ' + truncHint);
    }
    scrollBottom();
  }

  /* ---------- 清空 ---------- */
  function resetTurns() {
    state.seq = 0;
    state.asks = 0;
    els.stream.innerHTML = '';
    welcome();
  }

  function clearAll() {
    closePop();
    var ready = state.api.ready;
    if (ready && state.api.allowed) {
      apiFetch('/context/clear?mode=' + encodeURIComponent(state.mode), { method: 'POST' })
        .then(function () { refreshCtx(); })
        .catch(function () { /* ignore */ });
    }
    if (state.abort) { try { state.abort.abort(); } catch (e) { /* ignore */ } }
    resetTurns();
    if (window.OP && window.OP.toast) window.OP.toast('对话已清空');
  }

  /* ---------- 发送 ---------- */
  function send(text) {
    var q = String(text || '').trim();
    if (!q || state.thinking) return;

    if (state.api.ready && !state.api.allowed) {
      showGate('和 OP娘 说话要先登录 OP 文学社。');
      return;
    }

    append(turnEl('user', q));
    state.asks += 1;
    els.input.value = '';
    autoGrow();
    updateQuota();

    state.thinking = true;
    var think = append(thinkingEl());
    els.send.disabled = true;

    if (!state.api.ready) {
      fallbackReply(q, think);
      return;
    }

    var art = turnEl('ai', '', { mode: state.mode });
    var textEl = art.querySelector('.og-turn__text');
    textEl.textContent = '';
    think.replaceWith(art);
    scrollBottom();

    var ctrl = new AbortController();
    state.abort = ctrl;

    fetch(API + '/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: q, mode: state.mode }),
      credentials: 'same-origin',
      signal: ctrl.signal
    }).then(async function (resp) {
      if (!resp.ok) {
        var err = {};
        try { err = await resp.json(); } catch (e) { /* ignore */ }
        if (resp.status === 403 || resp.status === 401) {
          state.api.allowed = false;
          showGate('和 OP娘 说话要先登录 OP 文学社。');
          note(art, '（未登录，回答发不出去）');
        } else if (err.code === 'context_full') {
          note(art, '⚠️ ' + (err.error || '上下文已满'));
        } else if (err.code === 'rate_limited') {
          note(art, '⚠️ ' + (err.error || '提问太快了'));
        } else {
          note(art, '⚠️ ' + (err.error || ('请求失败 ' + resp.status)));
        }
        return;
      }
      await readStream(resp, art, textEl);
    }).catch(function (err) {
      if (err && err.name === 'AbortError') return;
      note(art, '网络或请求异常：' + (err && err.message ? err.message : '连接失败'));
    }).finally(function () {
      state.thinking = false;
      state.abort = null;
      if (state.api.allowed) els.send.disabled = false;
      updateQuota();
      refreshCtx();
      els.input.focus();
    });
  }

  function fallbackReply(q, think) {
    var delay = 520 + Math.random() * 700;
    window.setTimeout(function () {
      var ctx = { works: (window.OP && window.OP.works) || [] };
      var out;
      try { out = MOCK.reply(q, ctx); } catch (err) { out = '……我刚才走神了，你再说一遍？'; }
      if (typeof out === 'string') out = { text: out };
      think.remove();
      append(turnEl('ai', out.text, { mode: state.mode, work: out.work }));
      state.thinking = false;
      els.send.disabled = false;
      updateQuota();
      els.input.focus();
    }, delay);
  }

  function autoGrow() {
    if (!els.input) return;
    els.input.style.height = 'auto';
    els.input.style.height = Math.min(els.input.scrollHeight, 120) + 'px';
  }

  function open() {
    if (!els.stream.querySelector('.is-welcome')) welcome();
    if (!state.api.ready) probe();
    window.setTimeout(function () {
      if (els.input && !els.input.disabled) els.input.focus({ preventScroll: true });
    }, 420);
  }

  /* ---------- 初始化 ---------- */
  function init() {
    els.stream = $('ogStream');
    els.input = $('ogInput');
    els.send = $('ogSend');
    els.form = $('ogForm');
    els.quota = $('ogQuota');
    els.status = $('ogStatusMode');
    els.kicker = $('ogKicker');
    els.foot = $('ogFoot');
    els.modes = Array.prototype.slice.call(document.querySelectorAll('[data-mode-btn]'));
    if (!els.stream) return;

    els.form.addEventListener('submit', function (e) {
      e.preventDefault();
      send(els.input.value);
    });

    els.input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        send(els.input.value);
      }
    });
    els.input.addEventListener('input', autoGrow);

    els.modes.forEach(function (b) {
      b.addEventListener('click', function () { setMode(b.getAttribute('data-mode-btn')); });
    });

    var clearBtn = $('ogClear');
    if (clearBtn) clearBtn.addEventListener('click', clearAll);

    var prompts = $('ogPrompts');
    if (prompts) {
      (MOCK.quickPrompts || []).forEach(function (p) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'og-prompt';
        b.textContent = p;
        b.addEventListener('click', function () { send(p); });
        prompts.appendChild(b);
      });
    }

    bindPopover();

    if (window.OPAuth && window.OPAuth.onChange) {
      window.OPAuth.onChange(function () {
        if (!state.api.ready) probe();
        else refreshCtx();
      });
    }

    setMode('flash', { quiet: true, silent: true });
    probe();
  }

  function bindPopover() {
    els.stream.addEventListener('click', function (e) {
      var t = e.target.closest('.og-book[data-work-link]');
      if (!t) return;
      e.preventDefault();
      var id = t.getAttribute('data-work-link');
      if (!id) return;
      if (pop.pinned && pop.workId === id) { closePop(); return; }
      openPop(t, id, true);
    });

    els.stream.addEventListener('mouseover', function (e) {
      var t = e.target.closest('.og-book[data-work-link]');
      if (!t || pop.pinned) return;
      var id = t.getAttribute('data-work-link');
      if (!id) return;
      window.clearTimeout(pop.timer);
      if (pop.workId === id && pop.el && pop.el.classList.contains('is-open')) return;
      openPop(t, id, false);
    });

    els.stream.addEventListener('mouseout', function (e) {
      var t = e.target.closest('.og-book[data-work-link]');
      if (!t || pop.pinned) return;
      if (e.relatedTarget && t.contains(e.relatedTarget)) return;
      hidePopSoon();
    });

    els.stream.addEventListener('focusin', function (e) {
      var t = e.target.closest('.og-book[data-work-link]');
      if (!t || pop.pinned) return;
      var id = t.getAttribute('data-work-link');
      if (id) openPop(t, id, false);
    });

    els.stream.addEventListener('focusout', function () {
      if (!pop.pinned) hidePopSoon();
    });

    els.stream.addEventListener('scroll', function () {
      if (pop.pinned) {
        var btn = activeBook();
        if (btn && pop.el) {
          var r = btn.getBoundingClientRect();
          var ph = pop.el.offsetHeight || 220;
          var top = r.bottom + 10;
          if (top + ph > window.innerHeight - 12) top = r.top - ph - 10;
          pop.el.style.top = Math.round(Math.max(12, top)) + 'px';
          pop.el.style.left = Math.round(Math.max(12, Math.min(r.left, window.innerWidth - pop.el.offsetWidth - 12))) + 'px';
        }
      } else {
        hidePopSoon();
      }
    });

    document.addEventListener('click', function (e) {
      if (!pop.pinned) return;
      if (e.target.closest('.og-book') || e.target.closest('.og-pop')) return;
      closePop();
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closePop();
    });
  }

  window.OPGirl = { init: init, open: open, send: send, clear: clearAll, probe: probe };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();