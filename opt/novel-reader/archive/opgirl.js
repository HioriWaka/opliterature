/* ------------------------------------------------------------------
   OP娘 · 书架问答（静态前端版）

   界面层。数据与回复来自 mock.js（window.OPMOCK.reply）。
   接真实服务时，把 send() 里的假延迟换成 POST /opgirl/chat 的 SSE 流即可，
   其余渲染逻辑（编号、时间、出处链接）都能直接复用。
   ------------------------------------------------------------------ */
(function () {
  'use strict';

  var MOCK = window.OPMOCK || { reply: function () { return '……'; }, quickPrompts: [] };

  var els = {};
  var state = {
    seq: 0,
    asks: 0,
    mode: 'pro',
    thinking: false
  };

  var MODE_LABEL = { pro: 'OP娘-pro', flash: 'OP娘-flash' };
  var OPENING = '晚上好。书店还没打烊，架上的书都在。想聊哪一本，或者要我随便说点什么？';

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function now() {
    var d = new Date();
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    return hh + ':' + mm;
  }

  function bookTitle(id) {
    var works = (window.OP && window.OP.works) || [];
    for (var i = 0; i < works.length; i += 1) if (works[i].id === id) return works[i].title;
    return '';
  }

  function turnEl(role, text, meta) {
    if (!(meta && meta.silent)) state.seq += 1;
    var n = (meta && meta.num) || String(state.seq).padStart(2, '0');
    var who = role === 'ai' ? 'OP娘' : ((window.AUTH && window.AUTH.username) || '访客');
    var tag = '';
    if (role === 'ai' && meta && meta.mode) tag = '<span class="og-turn__tag">' + esc(MODE_LABEL[meta.mode]) + '</span>';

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

    if (meta && meta.work) {
      var links = art.querySelector('.og-turn__links');
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'og-book';
      b.setAttribute('data-work-link', meta.work);
      b.innerHTML = '<span>《' + esc(bookTitle(meta.work) || '这本') + '》</span><span class="og-book__go">去看看 ↗</span>';
      links.appendChild(b);
    }
    return art;
  }

  function append(el) {
    els.stream.appendChild(el);
    els.stream.scrollTop = els.stream.scrollHeight;
    return el;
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

  function updateQuota() {
    if (!els.quota) return;
    els.quota.textContent = state.asks ? ('本次对话 ' + state.asks + ' 轮') : '还没有开始对话';
  }

  function welcome() {
    var art = turnEl('ai', OPENING, { mode: state.mode, silent: true, num: '00' });
    art.classList.add('is-welcome');
    if (els.stream.children.length) els.stream.insertBefore(art, els.stream.firstChild);
    else append(art);
    updateQuota();
  }

  function send(text) {
    var q = String(text || '').trim();
    if (!q || state.thinking) return;

    append(turnEl('user', q));
    state.asks += 1;
    els.input.value = '';
    autoGrow();
    updateQuota();

    state.thinking = true;
    var think = append(thinkingEl());
    els.send.disabled = true;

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

  function setMode(mode) {
    if (mode !== 'pro' && mode !== 'flash') return;
    state.mode = mode;
    els.modes.forEach(function (b) {
      var on = b.getAttribute('data-mode-btn') === mode;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (els.status) els.status.textContent = MODE_LABEL[mode];
  }

  function clearAll() {
    state.seq = 0;
    state.asks = 0;
    els.stream.innerHTML = '';
    welcome();
    if (window.OP && window.OP.toast) window.OP.toast('对话已清空');
  }

  function open() {
    if (!els.stream.querySelector('.is-welcome')) welcome();
    window.setTimeout(function () {
      if (els.input) els.input.focus({ preventScroll: true });
    }, 420);
  }

  function init() {
    els.stream = $('ogStream');
    els.input = $('ogInput');
    els.send = $('ogSend');
    els.form = $('ogForm');
    els.quota = $('ogQuota');
    els.status = $('ogStatusMode');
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

    /* 回复里的「去看看」——跳到作品详情 */
    els.stream.addEventListener('click', function (e) {
      var t = e.target.closest('[data-work-link]');
      if (!t) return;
      var id = t.getAttribute('data-work-link');
      if (id) location.hash = '#work/' + encodeURIComponent(id);
    });

    setMode('pro');
  }

  window.OPGirl = { init: init, open: open, send: send, clear: clearAll };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();