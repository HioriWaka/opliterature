/* ===== 故事接龙 · Story Relay —— 前端 SPA ===== */
const App = (() => {
  const A = {};
  // 子路径前缀（由后端模板注入 <meta name="app-base">；根部署时为空串）
  const SR_BASE = (function () {
    const m = typeof document.querySelector === 'function'
      ? document.querySelector('meta[name="app-base"]') : null;
    return ((m && m.content) || '').replace(/\/+$/, '');
  })();
  const state = {
    user: null, token: null, theme: 'light',
    stories: [], sort: 'new', q: '',
    currentStory: null, currentNodes: [], currentParticipants: [],
    writeParent: null, writeStoryId: null,
    activePeer: null,
  };
  const API = (method, path, body) => {
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers['X-Auth-Token'] = state.token;
    return fetch(SR_BASE + path, {
      method, headers,
      body: body ? JSON.stringify(body) : undefined,
    }).then(async r => {
      let data = {};
      try { data = await r.json(); } catch (e) {}
      if (!r.ok) throw Object.assign(new Error(data.error || '请求失败'), { status: r.status });
      return data;
    });
  };

  // ---------- 工具 ----------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (sel) => document.querySelector(sel);
  const ce = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };

  // ---------- 图标 ----------
  const ICON = {
    pen: '<path d="M12 20h9"/><path d="M16.6 3.4a2.1 2.1 0 0 1 3 3L7.4 18.6 3 20l1.4-4.4Z"/>',
    book: '<path d="M3 5.6C5.6 4 8.6 4.2 12 6.2c3.4-2 6.4-2.2 9-.6V19c-2.6-1.6-5.6-1.4-9 .6-3.4-2-6.4-2.2-9-.6Z"/><path d="M12 6.2v13.4"/>',
    heart: '<path d="M20.8 5.9a5 5 0 0 0-7.1 0L12 7.6l-1.7-1.7a5 5 0 1 0-7.1 7.1l8.8 8.7 8.8-8.7a5 5 0 0 0 0-7.1Z"/>',
    edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/><path d="M14.5 5.5l4 4"/>',
    users: '<circle cx="9" cy="8" r="3.2"/><path d="M2.6 20a6.4 6.4 0 0 1 12.8 0"/><path d="M16.4 5.4a3.2 3.2 0 0 1 0 5.4"/><path d="M17.6 14.4A6.4 6.4 0 0 1 21.4 20"/>',
    doc: '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/><path d="M9.5 12h5"/><path d="M9.5 16h5"/>',
    link: '<path d="M10 13.5a4.5 4.5 0 0 0 6.4 0l2-2a4.5 4.5 0 0 0-6.4-6.4l-1 1"/><path d="M14 10.5a4.5 4.5 0 0 0-6.4 0l-2 2a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.6" cy="9.6" r="1.6"/><path d="M4 17l4.6-4.4 3.4 3.2 2.6-2.4L20 17.6"/>',
    check: '<path d="M4.5 12.5l5 5 10-11"/>',
    pin: '<path d="M12 16.5V21"/><path d="M8.4 3h7.2l-.9 4.8 2.8 2.9v1.8H6.5v-1.8l2.8-2.9Z"/>',
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    close: '<path d="M6 6l12 12"/><path d="M18 6L6 18"/>',
    trash: '<path d="M4 7h16"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/>',
  };
  function icon(name, size = 14) {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICON[name] || ''}</svg>`;
  }
  const CREST = '<svg viewBox="0 0 100 56" fill="none"><path d="M50 4L60 14V30L50 40L40 30V14L50 4Z" stroke-width="2"/><line x1="50" y1="40" x2="50" y2="52" stroke-width="2"/><circle cx="50" cy="52" r="2.5"/></svg>';
  function imgSrc(url) {
    const u = String(url || '').trim();
    if (/^\/static\/uploads\/[\w\-./]+\.(png|jpe?g|webp|gif|avif)$/i.test(u)) return SR_BASE + u;
    if (/^https?:\/\/[\w\-.:@%/?=&#~+]+$/i.test(u)) return u;
    return '';
  }

  function timeAgo(iso) {
    const d = new Date(iso), now = new Date();
    const s = Math.floor((now - d) / 1000);
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    if (s < 86400 * 30) return Math.floor(s / 86400) + ' 天前';
    return d.toLocaleDateString('zh-CN');
  }
  function avatar(name, color, size = 38) {
    const ch = (name || '?').trim().charAt(0);
    return `<div class="avatar" style="width:${size}px;height:${size}px;background:${color || '#5B7A99'};font-size:${size * 0.42}px">${esc(ch)}</div>`;
  }
  let toastTimer;
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }
  function go(view, url) {
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    const target = $('#view-' + view);
    if (!target) return;
    target.classList.add('active');
    window.scrollTo(0, 0);
    if (url && !state.fromPop) {
      const full = SR_BASE + (url.charAt(0) === '/' ? url : '/' + url);
      if (location.pathname + location.search !== full) history.pushState({ sr: view }, '', full);
    }
  }

  // ---------- 子页面路由 ----------
  function route() {
    let path = location.pathname;
    if (SR_BASE) {
      if (path === SR_BASE) path = '/';
      else if (path.indexOf(SR_BASE + '/') === 0) path = path.slice(SR_BASE.length) || '/';
    }
    const q = new URLSearchParams(location.search);
    let m;
    if ((m = path.match(/^\/story\/(\d+)\/write$/))) return goWrite(+m[1], q.get('parent') ? +q.get('parent') : null);
    if ((m = path.match(/^\/story\/(\d+)\/read$/))) return goRead(+m[1], q.get('node') ? +q.get('node') : null);
    if ((m = path.match(/^\/story\/(\d+)\/edit$/))) return openEdit(+m[1]);
    if ((m = path.match(/^\/node\/(\d+)\/edit$/))) return goNodeEdit(+m[1]);
    if ((m = path.match(/^\/story\/(\d+)$/))) return openStory(+m[1]);
    if (path === '/create') return openCreateStory();
    if ((m = path.match(/^\/user\/(\d+)$/))) return goProfile(+m[1]);
    if ((m = path.match(/^\/messages\/(\d+)$/))) return openDM(+m[1]);
    if (path === '/messages') return goMessages();
    return 'home';
  }
  window.addEventListener('popstate', () => {
    state.fromPop = true;
    try { if (route() === 'home') go('home'); } finally { state.fromPop = false; }
  });

  // ---------- 富文本编辑器 ----------
  function createEditor(placeholder, initialHTML) {
    const wrap = ce('<div class="editor-wrap"></div>');
    const tb = ce('<div class="rte-toolbar"></div>');
    const area = ce('<div class="rte-content" contenteditable="true"></div>');
    area.dataset.placeholder = placeholder || '在这里续写这一段故事…';
    if (initialHTML) area.innerHTML = initialHTML;
    wrap.appendChild(tb); wrap.appendChild(area);

    const btn = (label, title, handler, cls) => {
      const b = ce(`<button type="button" title="${title}">${label}</button>`);
      if (cls) b.classList.add(cls);
      b.addEventListener('mousedown', e => e.preventDefault());
      b.addEventListener('click', () => { area.focus(); handler(b); });
      return b;
    };
    const execCmd = (c, v, useCss) => {
      if (useCss !== undefined) {
        try { document.execCommand('styleWithCSS', false, useCss); } catch (e) {}
      }
      document.execCommand(c, false, v || null);
    };
    // useCss=false → 生成 <b>/<i>/<u> 标签（净化器必保留）；useCss=true → 生成 <span style="color">
    const cmd = (c, v, useCss) => () => execCmd(c, v, useCss);

    tb.appendChild(btn('<b>B</b>', '加粗', cmd('bold', null, false)));
    tb.appendChild(btn('<i>I</i>', '斜体', cmd('italic', null, false)));
    tb.appendChild(btn('<u>U</u>', '下划线', cmd('underline', null, false)));
    tb.appendChild(btn('<s>S</s>', '删除线', cmd('strikeThrough', null, false)));
    tb.appendChild(ce('<span class="sep"></span>'));
    tb.appendChild(btn('H2', '大标题', cmd('formatBlock', 'H2')));
    tb.appendChild(btn('H3', '小标题', cmd('formatBlock', 'H3')));
    tb.appendChild(btn('¶', '正文', cmd('formatBlock', 'P')));
    tb.appendChild(btn('❝', '引用', cmd('formatBlock', 'BLOCKQUOTE')));
    tb.appendChild(ce('<span class="sep"></span>'));
    tb.appendChild(btn('• 列表', '无序列表', cmd('insertUnorderedList'), 'wide'));
    tb.appendChild(btn('1. 列表', '有序列表', cmd('insertOrderedList'), 'wide'));
    tb.appendChild(btn('―', '分割线', cmd('insertHorizontalRule')));
    tb.appendChild(ce('<span class="sep"></span>'));
    tb.appendChild(btn(icon('link', 16), '插入链接', () => {
      const url = prompt('输入链接地址（http/https）：', 'https://');
      if (url) document.execCommand('createLink', false, url);
    }));
    // 颜色：写成语义 class（.tx-*），由 CSS 变量按明暗主题取值。
    // 不用 execCommand('foreColor')——它会把绝对色值写进内联 style，切到暗色主题后深色文字会直接消失。
    const stripColorClasses = (root) => {
      Array.from(root.querySelectorAll('span')).forEach(sp => {
        const keep = (sp.getAttribute('class') || '').split(/\s+/).filter(c => c && !/^tx-/.test(c));
        if (keep.length) { sp.setAttribute('class', keep.join(' ')); return; }
        const p = sp.parentNode;
        if (!p) return;
        while (sp.firstChild) p.insertBefore(sp.firstChild, sp);
        p.removeChild(sp);
      });
    };
    const applyColor = (token) => {
      area.focus();
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || sel.isCollapsed) return;
      const range = sel.getRangeAt(0);
      if (!area.contains(range.commonAncestorContainer)) return;
      const frag = range.extractContents();
      stripColorClasses(frag);              // 先剥掉旧的语义色，避免叠加
      const span = document.createElement('span');
      span.className = 'tx-' + token;
      span.appendChild(frag);
      range.insertNode(span);
      const after = document.createRange();  // 光标落到 span 之后，接着打不会继承颜色
      after.setStartAfter(span);
      after.collapse(true);
      sel.removeAllRanges();
      sel.addRange(after);
    };
    const colors = [
      ['ink', '正文色（跟随主题）', 'var(--ink)'],
      ['muted', '弱化色（跟随主题）', 'var(--ink-2)'],
      ['accent', '强调蓝', 'var(--accent)'],
      ['gold', '金色', 'var(--gold)'],
      ['danger', '强调红', 'var(--danger)'],
    ];
    colors.forEach(([token, title, swatch]) => {
      const b = ce(`<button type="button" title="文字颜色：${title}" style="width:30px;height:30px;border-radius:8px;background:${swatch};"></button>`);
      b.addEventListener('mousedown', e => e.preventDefault());
      b.addEventListener('click', () => applyColor(token));
      tb.appendChild(b);
    });
    tb.appendChild(btn(icon('close', 15), '清除格式', () => {
      area.focus();
      const sel = window.getSelection();
      if (sel && sel.rangeCount && !sel.isCollapsed) {
        const range = sel.getRangeAt(0);
        if (area.contains(range.commonAncestorContainer)) {
          const frag = range.extractContents();
          stripColorClasses(frag);
          range.insertNode(frag);
          sel.removeAllRanges();
        }
      }
      try { document.execCommand('removeFormat', false, null); } catch (e) {}
    }));

    wrap.getHTML = () => area.innerHTML;
    wrap.getText = () => area.textContent.trim();
    wrap.focus = () => area.focus();
    return wrap;
  }

  // ---------- 认证 UI ----------
  let escHandler = null;
  function openAuth(mode = 'login') {
    closeModal(); // 防止重复叠加弹窗
    const m = ce(`<div class="modal-mask"><div class="modal">
      <button type="button" class="modal-close" title="关闭" onclick="App.closeModal()">&times;</button>
      <div class="modal-title">${mode === 'login' ? '账号登录' : '注册账号'}</div>
      <div class="modal-sub">登录后可创建接龙、续写、评论与私信</div>
      <div class="seg auth-seg">
        <button type="button" data-m="login" class="${mode === 'login' ? 'active' : ''}">登录</button>
        <button type="button" data-m="register" class="${mode === 'register' ? 'active' : ''}">注册</button>
      </div>
      <div class="field"><input class="input" id="auUser" maxlength="32" autocomplete="username" placeholder="用户名（3-32位字母/数字/中文）"></div>
      <div class="field" id="auNameField" style="display:${mode === 'register' ? 'block' : 'none'}">
        <input class="input" id="auName" maxlength="32" placeholder="昵称（注册时可选，默认等同用户名）"></div>
      <div class="field pwd-field">
        <input class="input" id="auPwd" type="password" maxlength="64" autocomplete="current-password" placeholder="${mode === 'login' ? '密码' : '密码（至少6位）'}">
        <button type="button" class="pwd-eye" id="auEye" title="显示/隐藏密码">显示</button>
      </div>
      <div class="modal-err" id="auErr"></div>
      <div class="modal-actions">
        <button class="btn ghost" type="button" onclick="App.closeModal()">取消</button>
        <button class="btn primary" type="button" id="auSubmit">确定</button>
      </div>
      <div class="auth-divider"><span>或</span></div>
      <button class="btn auth-main-btn" type="button" id="auMain" title="与主站（OP文学社阅读器）共用一套账号">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
        <span>使用主站账号登录</span>
      </button>
      <a class="auth-goto" id="auGoto" href="/" target="_blank" rel="noopener" style="display:none">还没有主站账号？前往主站注册 / 登录 →</a>
      <div class="auth-main-tip">与主站共用一套账号：主站已登录的用户点击即可一键进入</div>
    </div></div>`);
    m.querySelectorAll('.auth-seg button').forEach(b => b.onclick = () => {
      m.querySelectorAll('.auth-seg button').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      m.querySelector('#auNameField').style.display = (b.dataset.m === 'register') ? 'block' : 'none';
      m.querySelector('#auPwd').placeholder = (b.dataset.m === 'register') ? '密码（至少6位）' : '密码';
      m.querySelector('#auErr').textContent = '';
    });
    // 密码显隐
    m.querySelector('#auEye').onclick = () => {
      const p = m.querySelector('#auPwd');
      p.type = p.type === 'password' ? 'text' : 'password';
      m.querySelector('#auEye').textContent = p.type === 'password' ? '显示' : '隐藏';
    };
    // 回车提交
    ['#auUser', '#auName', '#auPwd'].forEach(sel => {
      m.querySelector(sel).addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); submitAuth(m); }
      });
    });
    $('#modalRoot').appendChild(m);
    m.addEventListener('click', e => { if (e.target === m) closeModal(); });
    m.querySelector('#auSubmit').onclick = () => submitAuth(m);
    m.querySelector('#auMain').onclick = () => mainSiteAuth(m);
    // ESC 关闭 + 锁定背景滚动
    escHandler = e => { if (e.key === 'Escape') closeModal(); };
    document.addEventListener('keydown', escHandler);
    document.body.style.overflow = 'hidden';
    setTimeout(() => m.querySelector('#auUser').focus(), 50);
  }
  async function submitAuth(m) {
    const btn = m.querySelector('#auSubmit');
    if (btn.disabled) return; // 防重复提交
    const mode = m.querySelector('.auth-seg button.active').dataset.m;
    const username = m.querySelector('#auUser').value.trim();
    const password = m.querySelector('#auPwd').value;
    const display_name = m.querySelector('#auName').value.trim();
    const err = m.querySelector('#auErr'); err.textContent = '';
    btn.disabled = true; btn.textContent = '请稍候…';
    try {
      const data = await API('POST', '/api/auth/' + (mode === 'login' ? 'login' : 'register'),
        { username, password, display_name });
      state.token = data.token; state.user = data.user;
      localStorage.setItem('sr_token', data.token);
      closeModal(); applyAuthUI(); toast(mode === 'login' ? '登录成功' : '注册成功，欢迎！');
      refreshDM();
      if (location.pathname === SR_BASE + '/create') openCreateStory();
    } catch (e) {
      err.textContent = e.message;
      btn.disabled = false; btn.textContent = '确定';
      (mode === 'login' ? m.querySelector('#auPwd') : m.querySelector('#auUser')).focus();
    }
  }
  async function mainSiteAuth(m) {
    const btn = m.querySelector('#auMain');
    const err = m.querySelector('#auErr');
    if (btn.disabled) return;
    err.textContent = '';
    btn.disabled = true; btn.classList.add('loading');
    btn.querySelector('span').textContent = '正在核验主站登录态…';
    try {
      const data = await API('POST', '/api/auth/main');
      state.token = data.token; state.user = data.user;
      localStorage.setItem('sr_token', data.token);
      closeModal(); applyAuthUI(); toast(`已同步主站账号：${data.user.display_name}`);
      refreshDM();
      if (location.pathname === SR_BASE + '/create') openCreateStory();
    } catch (e) {
      err.textContent = e.message;
      btn.disabled = false; btn.classList.remove('loading');
      btn.querySelector('span').textContent = '使用主站账号登录';
      if (e.status === 401) m.querySelector('#auGoto').style.display = 'block';
    }
  }
  async function logout() {
    await API('POST', '/api/auth/logout').catch(() => {});
    state.token = null; state.user = null; localStorage.removeItem('sr_token');
    applyAuthUI(); toast('已退出登录'); go('home', '/'); loadStories();
  }
  function applyAuthUI() {
    const auth = $('#authBtn'), me = $('#meBtn'), ns = $('#newStoryBtn'), dm = $('#dmBtn');
    if (state.user) {
      auth.style.display = 'none'; me.style.display = 'inline-flex';
      me.textContent = state.user.display_name; ns.style.display = 'inline-flex';
      dm.style.display = 'grid';
    } else {
      auth.style.display = 'inline-flex'; me.style.display = 'none';
      ns.style.display = 'none'; dm.style.display = 'none';
      $('#dmBadge').style.display = 'none';
    }
  }
  function closeModal() {
    $('#modalRoot').innerHTML = '';
    document.body.style.overflow = '';
    if (escHandler) { document.removeEventListener('keydown', escHandler); escHandler = null; }
  }

  // ---------- 首页 / 接龙列表 ----------
  async function loadStories() {
    try {
      const data = await API('GET', `/api/stories?sort=${state.sort}&q=${encodeURIComponent(state.q)}`);
      state.stories = data.stories;
      renderStories();
    } catch (e) { toast(e.message); }
  }
  function crestThumb(s) {
    const src = imgSrc(s.cover);
    return src
      ? `<div class="sc-crest has-img"><img src="${esc(src)}" alt=""></div>`
      : `<div class="sc-crest">${CREST}</div>`;
  }
  function renderStories() {
    const grid = $('#storyGrid'); grid.innerHTML = '';
    state.stories.forEach(s => {
      const card = ce(`<div class="story-card">
        <div class="sc-top">
          ${crestThumb(s)}
          <div class="sc-meta">
            <div class="sc-creator">发起人 · ${esc(s.creator_name)}</div>
            <span class="status-badge ${s.status}">${s.status === 'finished' ? '已完结' : '连载中'}</span>
          </div>
        </div>
        <h3>${esc(s.title)}</h3>
        <div class="sc-intro">${esc(s.intro)}</div>
        <div class="sc-tags">${s.tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>
        <div class="sc-foot">
          <span>${icon('doc', 13)} <b>${s.node_count}</b> 段</span>
          <span>${icon('users', 13)} <b>${s.participants}</b> 人参与</span>
          <span>${icon('heart', 12)} <b>${s.like_count}</b></span>
        </div>
      </div>`);
      card.onclick = () => openStory(s.id);
      grid.appendChild(card);
    });
    // 创建卡片
    const add = ce(`<div class="add-card" onclick="App.openCreateStory()">
      <div class="plus">＋</div><div class="t">创建接龙</div></div>`);
    if (state.user) grid.appendChild(add);
  }
  function setSort(sort, btn) {
    state.sort = sort;
    document.querySelectorAll('#sortSeg button').forEach(b => b.classList.remove('active'));
    btn.classList.add('active'); loadStories();
  }
  let searchTimer;
  function debounceSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.q = $('#searchInput').value.trim(); loadStories(); }, 300);
  }

  // ---------- 创建接龙（独立子页面） ----------
  function openCreateStory() {
    if (!state.user) { openAuth('register'); return; }
    renderCreate();
    go('create', '/create');
  }
  function renderCreate() {
    $('#createView').innerHTML = `
      <div style="padding:32px 0; max-width:840px; margin:0 auto">
        <button class="btn ghost sm" onclick="App.go('home', '/')">← 返回</button>
        <h2 style="font-family:var(--serif);font-size:30px;letter-spacing:3px;margin:18px 0 6px">创建故事接龙</h2>
        <p style="color:var(--ink-3)">你是发起人，写下开篇，朋友 / 同学会接力续写；每个节点都可分叉出不同剧情。</p>
        <div class="field" style="margin-top:18px"><label>标题</label><input class="input" id="csTitle" placeholder="例如：末班地铁的陌生人"></div>
        <div class="field"><label>开篇正文（与续写相同的富文本编辑器）</label>
          <div id="csEditorHost" style="margin-top:6px"></div>
        </div>
        <div class="field"><label>标签（用逗号分隔，可选）</label><input class="input" id="csTags" placeholder="悬疑, 治愈, 班级活动"></div>
        <div class="modal-err" id="csErr"></div>
        <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:16px">
          <button class="btn ghost" onclick="App.go('home', '/')">取消</button>
          <button class="btn primary" onclick="App.submitCreateStory()">发布接龙</button>
        </div>
      </div>`;
    const host = $('#csEditorHost');
    state.createEditor = createEditor('写下故事的第一段，作为所有分支的起点…');
    host.appendChild(state.createEditor);
    setTimeout(() => { try { state.createEditor.focus(); } catch (e) {} }, 50);
  }
  async function submitCreateStory() {
    const title = $('#csTitle').value.trim();
    const intro = state.createEditor.getText();
    const intro_html = state.createEditor.getHTML();
    const tags = $('#csTags').value.trim();
    const err = $('#csErr'); err.textContent = '';
    try {
      const d = await API('POST', '/api/stories', { title, intro, intro_html, tags });
      toast('接龙已发布！'); openStory(d.id);
    } catch (e) { err.textContent = e.message; }
  }

  // ---------- 编辑接龙（简介 / 封面） ----------
  async function openEdit(sid) {
    if (!requireLogin()) return;
    try {
      const d = await API('GET', '/api/stories/' + sid);
      if (!d.is_creator) { toast('只有发起人可以编辑'); return; }
      state.editStoryId = sid;
      state.editCover = d.story.cover || '';
      renderEdit(d); go('edit', `/story/${sid}/edit`);
    } catch (e) { toast(e.message); }
  }
  function renderEdit(d) {
    const s = d.story;
    const src = imgSrc(state.editCover);
    $('#editView').innerHTML = `
      <div class="edit-page">
        <button class="btn ghost sm" onclick="App.openStory(${s.id})">← 返回接龙</button>
        <h2 style="font-family:var(--serif);font-size:28px;letter-spacing:3px;margin:16px 0 22px">编辑接龙</h2>
        <div class="edit-grid">
          <div>
            <div class="edit-cover${src ? ' has-img' : ''}" id="ecBox">
              ${src ? `<img src="${esc(src)}" alt="">` : ''}
              <div class="ec-empty">${icon('image', 26)}<div>点击或拖入图片<br>作为封面</div></div>
              <div class="ec-ops">
                <button class="btn sm" onclick="App.pickCoverFile()">更换</button>
                <button class="btn sm ghost" onclick="App.removeCover(event)">移除</button>
              </div>
            </div>
            <div class="field" style="margin-top:14px">
              <label>图片链接</label>
              <div style="display:flex;gap:8px">
                <input class="input" id="ecUrl" placeholder="https://…" value="${esc(/^https?:/i.test(state.editCover) ? state.editCover : '')}">
                <button class="btn sm" onclick="App.applyCoverUrl()">使用</button>
              </div>
              <div class="hint">建议竖版，比例接近 3:4</div>
            </div>
          </div>
          <div>
            <div class="field"><label>标题</label><input class="input" id="edTitle" value="${esc(s.title)}"></div>
            <div class="field"><label>简介 / 开篇正文</label><div id="edEditorHost"></div></div>
            <div class="field"><label>标签（逗号分隔）</label><input class="input" id="edTags" value="${esc(s.tags.join(','))}"></div>
            <div class="modal-err" id="edErr"></div>
            <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:8px">
              <button class="btn ghost" onclick="App.openStory(${s.id})">取消</button>
              <button class="btn primary" onclick="App.saveStory()">保存修改</button>
            </div>
          </div>
        </div>
      </div>`;
    state.editEditor = createEditor('写下故事的开篇…', s.intro_html || esc(s.intro));
    $('#edEditorHost').appendChild(state.editEditor);

    const box = $('#ecBox');
    box.addEventListener('click', e => { if (!e.target.closest('.ec-ops')) pickCoverFile(); });
    box.addEventListener('dragenter', e => { e.preventDefault(); box.classList.add('drag'); });
    box.addEventListener('dragover', e => { e.preventDefault(); box.classList.add('drag'); });
    box.addEventListener('dragleave', () => box.classList.remove('drag'));
    box.addEventListener('drop', e => {
      e.preventDefault(); box.classList.remove('drag');
      const f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) uploadCover(f);
    });
  }
  function pickCoverFile() {
    let inp = $('#ecFile');
    if (!inp) {
      inp = ce('<input type="file" id="ecFile" accept="image/*" style="display:none">');
      document.body.appendChild(inp);
      inp.addEventListener('change', () => {
        if (inp.files && inp.files[0]) uploadCover(inp.files[0]);
        inp.value = '';
      });
    }
    inp.click();
  }
  function compressImage(file, maxSide) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => {
        const img = new Image();
        img.onload = () => {
          const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          cv.getContext('2d').drawImage(img, 0, 0, w, h);
          cv.toBlob(b => b ? resolve(b) : reject(new Error('图片处理失败')), 'image/jpeg', 0.88);
        };
        img.onerror = () => reject(new Error('图片无法读取'));
        img.src = fr.result;
      };
      fr.onerror = () => reject(new Error('图片读取失败'));
      fr.readAsDataURL(file);
    });
  }
  async function uploadCover(file) {
    if (!/^image\//.test(file.type)) { toast('请选择图片文件'); return; }
    try {
      const blob = await compressImage(file, 1100);
      const fd = new FormData();
      fd.append('file', blob, 'cover.jpg');
      const r = await fetch(SR_BASE + `/api/stories/${state.editStoryId}/cover`, {
        method: 'POST', headers: { 'X-Auth-Token': state.token }, body: fd,
      });
      let data = {};
      try { data = await r.json(); } catch (e) {}
      if (!r.ok) throw new Error(data.error || '上传失败');
      state.editCover = data.cover;
      refreshCoverBox(); toast('封面已更新');
    } catch (e) { toast(e.message); }
  }
  function refreshCoverBox() {
    const box = $('#ecBox'); if (!box) return;
    const src = imgSrc(state.editCover);
    box.classList.toggle('has-img', !!src);
    const old = box.querySelector('img'); if (old) old.remove();
    if (src) box.insertAdjacentHTML('afterbegin', `<img src="${esc(src)}" alt="">`);
    const urlInput = $('#ecUrl');
    if (urlInput && /^https?:/i.test(src)) urlInput.value = src;
  }
  async function removeCover(ev) {
    if (ev) ev.stopPropagation();
    try {
      await API('DELETE', `/api/stories/${state.editStoryId}/cover`);
      state.editCover = '';
      refreshCoverBox();
      const urlInput = $('#ecUrl'); if (urlInput) urlInput.value = '';
      toast('封面已移除');
    } catch (e) { toast(e.message); }
  }
  function applyCoverUrl() {
    const v = $('#ecUrl').value.trim();
    if (!imgSrc(v)) { toast('请输入有效的图片链接'); return; }
    state.editCover = v;
    refreshCoverBox(); toast('封面已更新，保存后生效');
  }
  async function saveStory() {
    const title = $('#edTitle').value.trim();
    const intro = state.editEditor.getText();
    const intro_html = state.editEditor.getHTML();
    const tags = $('#edTags').value.trim();
    const err = $('#edErr'); err.textContent = '';
    try {
      await API('PUT', `/api/stories/${state.editStoryId}`,
        { title, intro, intro_html, tags, cover: state.editCover });
      toast('已保存'); openStory(state.editStoryId);
    } catch (e) { err.textContent = e.message; }
  }

  // ---------- 接龙详情 ----------
  async function openStory(id) {
    try {
      const d = await API('GET', '/api/stories/' + id);
      state.currentStory = d.story; state.currentNodes = d.nodes; state.currentParticipants = d.participants;
      state.storyIsCreator = !!d.is_creator;
      state.expanded = new Set(); state.pin = null;
      renderStory(d); go('story', `/story/${id}`); mountGraph();
    } catch (e) { toast(e.message); }
  }

  // ---------- 分支网络（圆点图） ----------
  const G = { H: 132, V: 62, PADX: 56, PADY: 44, POPW: 324 };
  const FOLD_AT = 3;

  function computeGraph() {
    const nodes = state.currentNodes || [];
    const byParent = {};
    nodes.forEach(n => { (byParent[n.parent_id ?? 'root'] ||= []).push(n); });
    let cursor = 0;
    const dots = [], wires = [];

    const fold = (key) => {
      const list = byParent[key] || [];
      const k = String(key);
      if (list.length <= FOLD_AT) return { show: list, more: [] };
      if (state.expanded.has(k)) return { show: list, more: [], open: true };
      return { show: list.slice(0, FOLD_AT), more: list.slice(FOLD_AT) };
    };

    const place = (id, node, depth, isRoot) => {
      const { show, more, open } = fold(id);
      const kids = [];
      show.forEach(c => kids.push(place(c.id, c, depth + 1, false)));
      if (more.length) {
        const y = G.PADY + cursor; cursor += G.V;
        const md = { kind: 'more', key: String(id), count: more.length, x: G.PADX + (depth + 1) * G.H, y };
        kids.push(md); dots.push(md);
      } else if (open) {
        const y = G.PADY + cursor; cursor += G.V;
        const ld = { kind: 'less', key: String(id), x: G.PADX + (depth + 1) * G.H, y };
        kids.push(ld); dots.push(ld);
      }
      let y;
      if (kids.length) y = (kids[0].y + kids[kids.length - 1].y) / 2;
      else { y = G.PADY + cursor; cursor += G.V; }
      const dot = { kind: isRoot ? 'root' : 'node', id, node, depth, x: G.PADX + depth * G.H, y };
      dots.push(dot);
      kids.forEach(k => wires.push([dot, k]));
      return dot;
    };

    const story = state.currentStory || {};
    place('root', { creator_name: story.creator_name, intro_html: story.intro_html, intro: story.intro, created_at: story.created_at }, 0, true);

    const maxX = dots.reduce((m, d) => Math.max(m, d.x), 0);
    const maxY = dots.reduce((m, d) => Math.max(m, d.y), 0);
    return { dots, wires, width: maxX + 120, height: Math.max(maxY + 70, 200) };
  }

  function dotHTML(d) {
    if (d.kind === 'more' || d.kind === 'less') {
      const label = d.kind === 'more' ? '+' + d.count : '−';
      const act = d.kind === 'more' ? 'more' : 'less';
      return `<button class="net-dot is-more" data-act="${act}" data-key="${esc(d.key)}"
        data-x="${d.x}" data-y="${d.y}" style="left:${d.x}px;top:${d.y}px">${label}</button>`;
    }
    const isRoot = d.kind === 'root';
    const s = state.currentStory || {};
    const name = isRoot ? s.creator_name : d.node.author_name;
    const color = isRoot ? '#B08A4A' : (d.node.avatar_color || '#5B7A99');
    const pinned = String(state.pin) === String(d.id) ? ' pinned' : '';
    return `<button class="net-dot${isRoot ? ' is-root' : ''}${pinned}" data-kind="${d.kind}" data-id="${d.id}"
      data-x="${d.x}" data-y="${d.y}" style="left:${d.x}px;top:${d.y}px;background:${esc(color)}">${esc(String(name || '?').charAt(0))}</button>`;
  }

  function paintGraph() {
    const map = $('#netMap'), canvas = $('#netCanvas');
    if (!map || !canvas) return;
    const { dots, wires, width, height } = computeGraph();
    const w = Math.max(width, map.clientWidth - 24);
    canvas.style.width = w + 'px';
    canvas.dataset.baseH = height;
    canvas.style.height = height + 'px';
    const paths = wires.map(([a, b]) => {
      const dx = Math.max(20, (b.x - a.x) * 0.46);
      return `<path d="M${a.x} ${a.y} C${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}"/>`;
    }).join('');
    canvas.innerHTML = `<svg class="net-wires" width="${w}" height="${height}">${paths}</svg>` +
      dots.map(dotHTML).join('');
    if (state.pin) showPop(String(state.pin));
  }

  function nodeById(id) {
    if (String(id) === 'root') return null;
    return (state.currentNodes || []).find(n => String(n.id) === String(id)) || null;
  }
  function kidsOf(id) {
    const key = String(id) === 'root' ? 'root' : Number(id);
    return (state.currentNodes || []).filter(n => (n.parent_id ?? 'root') === key);
  }
  // 该节点的后代分支中，是否存在他人创建的（有则作者也失去编辑权）
  function hasForeignDesc(nid, meId) {
    const nodes = state.currentNodes || [];
    const stack = nodes.filter(x => x.parent_id === nid).map(x => x.id);
    const seen = {};
    while (stack.length) {
      const cur = stack.pop();
      if (seen[cur]) continue;
      seen[cur] = true;
      const n = nodes.find(x => x.id === cur);
      if (!n) continue;
      if (n.author_id !== meId) return true;
      nodes.filter(x => x.parent_id === cur).forEach(x => stack.push(x.id));
    }
    return false;
  }

  function popHTML(dot) {
    const isRoot = dot.dataset.kind === 'root';
    const id = dot.dataset.id;
    const s = state.currentStory || {};
    const n = nodeById(id);
    if (!isRoot && !n) return '';
    const name = isRoot ? s.creator_name : n.author_name;
    const color = isRoot ? '#B08A4A' : (n.avatar_color || '#5B7A99');
    const time = isRoot ? '' : timeAgo(n.created_at);
    const body = isRoot ? (s.intro_html || esc(s.intro || '')) : n.content_html;
    const kids = kidsOf(isRoot ? 'root' : n.id).length;
    const idx = isRoot ? 0 : (state.currentNodes || []).findIndex(x => String(x.id) === String(id)) + 1;
    const meta = isRoot
      ? `开篇 · ${kids} 条分支`
      : `第 ${idx} 段 · ${kids} 条分支`;
    return `<div class="net-pop" data-pop="${id}">
      <div class="net-pop-head">
        ${avatar(name, color, 26)}
        <span class="np-name">${esc(name)}</span>
        <span class="np-time">${time}</span>
      </div>
      <div class="net-pop-meta">${meta}</div>
      <div class="net-pop-body">${body}</div>
      <div class="net-pop-foot">
        <button class="mini" onclick="App.goWrite(${s.id}, ${isRoot ? 'null' : n.id})">${icon('pen', 13)} 续写</button>
        <button class="mini" onclick="App.goRead(${s.id}, ${isRoot ? 'null' : n.id})">${icon('book', 13)} 拼接</button>
        ${isRoot ? '' : `<button class="mini ${n.liked ? 'liked' : ''}" id="nlike-${n.id}" onclick="App.toggleNodeLike(${n.id})">${icon('heart', 12)} ${n.like_count}</button>`}
        ${(!isRoot && state.user && n.author_id === state.user.id && !hasForeignDesc(n.id, state.user.id)) ? `<button class="mini" onclick="App.goNodeEdit(${n.id})">${icon('edit', 13)} 编辑</button>` : ''}
      </div>
    </div>`;
  }

  let popEl = null, hidePopTimer = null;

  function showPop(id) {
    const canvas = $('#netCanvas');
    if (!canvas) return;
    const dot = canvas.querySelector(`.net-dot[data-id="${id}"]`);
    if (!dot) return;
    hidePop();
    const pop = ce(popHTML(dot));
    if (!pop) return;
    canvas.appendChild(pop);
    popEl = pop;
    const baseH = Number(canvas.dataset.baseH) || canvas.clientHeight;
    if (baseH + 300 > canvas.clientHeight) canvas.style.height = (baseH + 300) + 'px';
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    const x = Number(dot.dataset.x), y = Number(dot.dataset.y);
    let left = x + 32;
    const toLeft = left + G.POPW > cw;
    if (toLeft) left = Math.max(8, x - 32 - G.POPW);
    const ph = pop.offsetHeight;
    const top = Math.max(8, Math.min(y - ph / 2, Math.max(8, ch - ph - 12)));
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    pop.style.setProperty('--arrow-y', Math.min(Math.max(y - top, 18), ph - 18) + 'px');
    if (toLeft) pop.classList.add('is-left');
    pop.addEventListener('mouseenter', () => clearTimeout(hidePopTimer));
    pop.addEventListener('mouseleave', () => { if (!state.pin) hidePopSoon(); });
  }

  function hidePop() {
    if (popEl) { popEl.remove(); popEl = null; }
    const canvas = $('#netCanvas');
    if (canvas) {
      const baseH = Number(canvas.dataset.baseH);
      if (baseH) canvas.style.height = baseH + 'px';
    }
  }
  function hidePopSoon() {
    clearTimeout(hidePopTimer);
    hidePopTimer = setTimeout(hidePop, 140);
  }

  function setPinned(dot) {
    document.querySelectorAll('#netCanvas .net-dot.pinned').forEach(e => e.classList.remove('pinned'));
    if (dot) dot.classList.add('pinned');
  }

  function mountGraph() {
    const map = $('#netMap');
    if (!map) return;
    const canvas = $('#netCanvas');
    canvas.addEventListener('mouseover', e => {
      const dot = e.target.closest('.net-dot[data-id]');
      if (!dot || dot.contains(e.relatedTarget)) return;
      if (state.pin) return;
      clearTimeout(hidePopTimer);
      showPop(dot.dataset.id);
    });
    canvas.addEventListener('mouseout', e => {
      const dot = e.target.closest('.net-dot[data-id]');
      if (!dot || dot.contains(e.relatedTarget)) return;
      if (state.pin) return;
      hidePopSoon();
    });
    canvas.addEventListener('click', e => {
      if (e.target.closest('.net-pop')) return;
      const foldDot = e.target.closest('.net-dot[data-act]');
      if (foldDot) {
        const key = foldDot.dataset.key;
        if (foldDot.dataset.act === 'more') state.expanded.add(key);
        else state.expanded.delete(key);
        paintGraph();
        return;
      }
      const dot = e.target.closest('.net-dot[data-id]');
      if (!dot) {
        if (state.pin) { state.pin = null; setPinned(null); hidePop(); }
        return;
      }
      const id = dot.dataset.id;
      if (String(state.pin) === String(id)) {
        state.pin = null; setPinned(null); hidePop();
      } else {
        state.pin = id; setPinned(dot); showPop(id);
      }
    });
    let rt;
    window.addEventListener('resize', () => {
      clearTimeout(rt);
      rt = setTimeout(() => { if ($('#view-story').classList.contains('active')) paintGraph(); }, 180);
    });
    paintGraph();
  }

  function renderStory(d) {
    const s = d.story;
    const parts = d.participants.map(p => `<div class="pchip" onclick="App.goProfile(${p.id})">
      ${avatar(p.name, p.avatar_color, 28)}
      <span class="pname">${esc(p.name)}</span>
      ${p.is_creator ? '<span class="badge-creator">发起人</span>' : `<span class="pcount">${p.segments} 段</span>`}
    </div>`).join('');
    const comments = d.comments.map(c => `<div class="cmt-item">
      <div class="cmt-item-head">${avatar(c.author_name, c.avatar_color, 26)}<span class="cmt-user">${esc(c.author_name)}</span><span class="cmt-ts">${timeAgo(c.created_at)}</span></div>
      <div class="cmt-text">${esc(c.content)}</div></div>`).join('') || '<div class="cmt-empty" style="color:var(--ink-3);text-align:center;padding:20px">还没有评论，来抢沙发～</div>';
    const coverSrc = imgSrc(s.cover);

    $('#storyView').innerHTML = `
      <div class="detail-hero">
        <div class="cover-art${coverSrc ? ' has-img' : ''}">
          ${coverSrc ? `<img class="cv-img" src="${esc(coverSrc)}" alt="${esc(s.title)}">` : `<div class="cv-inner">
            <div class="cv-crest">${CREST}</div>
            <div class="cv-title">${esc(s.title)}</div>
            <div class="cv-line"></div>
          </div>`}
        </div>
        <div class="detail-meta">
          <div class="kicker">Story Chain</div>
          <h2>${esc(s.title)}</h2>
          <div class="by">发起人 · ${esc(s.creator_name)} ${d.is_creator ? '（你）' : ''}</div>
          <div class="detail-stats">
            <div class="stat"><b>${d.nodes.length}</b>续写段数</div>
            <div class="stat"><b>${d.participants.length}</b>参与者</div>
            <div class="stat"><b>${s.like_count}</b>点赞</div>
          </div>
          <div class="detail-actions">
            <button class="btn primary" onclick="App.goWrite(${s.id}, null)">${icon('pen', 15)} 加入接龙</button>
            <button class="btn" onclick="App.goRead(${s.id})">${icon('book', 15)} 拼接完整故事</button>
            <button class="btn ${s.liked ? 'danger' : ''}" id="storyLike" onclick="App.toggleStoryLike(${s.id})">${icon('heart', 14)} ${s.like_count}</button>
            <button class="btn" onclick="App.toggleFollow(${s.creator_id}, this)">${d.is_creator ? '我的接龙' : '＋ 关注发起人'}</button>
            ${d.can_edit ? `<button class="btn ghost" onclick="App.openEdit(${s.id})">${icon('edit', 14)} 编辑</button>` : ''}
            ${d.can_edit ? `<button class="btn ghost" onclick="App.finishStory(${s.id})">${s.status === 'finished' ? '↩ 重新连载' : '✔ 完结接龙'}</button>` : ''}
            ${d.can_delete ? `<button class="btn danger" onclick="App.deleteStory(${s.id}, this)">${icon('trash', 14)} 删除${d.is_creator ? '' : '（管理员）'}</button>` : ''}
          </div>
        </div>
      </div>

      <div class="section">
        <div class="section-head"><span>当前进度 · 分支网络</span><div class="rule"></div>
          <span style="font-size:13px;color:var(--ink-3)">${d.nodes.length} 段 · 任选节点续写即可分叉</span></div>
        <div class="intro-box">
          <div class="ib-label">开篇 · ${esc(s.creator_name)}</div>
          <div class="ib-text">${s.intro_html || esc(s.intro)}</div>
        </div>
        ${d.nodes.length ? '<div class="net-map" id="netMap"><div class="net-canvas" id="netCanvas"></div></div>'
          : '<div class="branch-empty">还没有人续写，点击「加入接龙」写下第一段吧！</div>'}
      </div>

      <div class="section">
        <div class="section-head"><span>参与者</span><div class="rule"></div></div>
        <div class="participants">${parts}</div>
      </div>

      <div class="comment-section">
        <div class="cmt-head"><span>评论</span><div class="rule"></div><span class="count">${d.comments.length}</span></div>
        ${state.user ? `<div class="cmt-form"><textarea class="input" id="cmtInput" placeholder="说点什么…"></textarea>
          <div style="display:flex;justify-content:flex-end"><button class="btn primary sm" onclick="App.submitComment(${s.id})">发表评论</button></div></div>` : '<div style="color:var(--ink-3);font-size:13px;padding:10px 0">登录后可参与评论</div>'}
        <div class="cmt-list">${comments}</div>
      </div>`;
  }

  // ---------- 点赞 / 关注 / 完结 ----------
  async function toggleStoryLike(id) {
    if (!requireLogin()) return;
    try {
      const d = await API('POST', `/api/stories/${id}/like`);
      const b = $('#storyLike'); if (b) { b.textContent = '❤ ' + d.like_count; b.classList.toggle('danger', d.liked); }
    } catch (e) { toast(e.message); }
  }
  async function toggleNodeLike(id) {
    if (!requireLogin()) return;
    try {
      const d = await API('POST', `/api/nodes/${id}/like`);
      const b = $('#nlike-' + id); if (b) { b.textContent = '❤ ' + d.like_count; b.classList.toggle('liked', d.liked); }
    } catch (e) { toast(e.message); }
  }
  async function toggleFollow(uid, btn) {
    if (!requireLogin()) return;
    try {
      const d = await API('POST', `/api/users/${uid}/follow`);
      btn.textContent = d.following ? '✓ 已关注' : '＋ 关注发起人';
      toast(d.following ? '已关注' : '已取消关注');
    } catch (e) { toast(e.message); }
  }
  async function finishStory(id) {
    try { const d = await API('POST', `/api/stories/${id}/finish`); toast(d.status === 'finished' ? '接龙已完结' : '已重新连载'); openStory(id); }
    catch (e) { toast(e.message); }
  }
  async function deleteStory(id, btn) {
    // 二次确认弹窗：删除整部接龙（含全部分支与评论），不可恢复
    const m = ce(`<div class="modal-mask"><div class="modal">
      <div class="modal-title">删除接龙</div>
      <div class="modal-sub">将永久删除该接龙的<strong>开篇、全部分支、评论与点赞</strong>，此操作不可恢复。确认删除？</div>
      <div class="modal-err" id="dsErr"></div>
      <div class="modal-actions">
        <button class="btn ghost" onclick="App.closeModal()">取消</button>
        <button class="btn danger" id="dsGo">确认删除</button>
      </div>
    </div></div>`);
    $('#modalRoot').appendChild(m);
    m.addEventListener('click', e => { if (e.target === m) closeModal(); });
    m.querySelector('#dsGo').onclick = async () => {
      const go = m.querySelector('#dsGo');
      go.disabled = true; go.textContent = '删除中…';
      try {
        await API('DELETE', '/api/stories/' + id);
        closeModal(); toast('接龙已删除');
        go('home', '/');
      } catch (e) { go.disabled = false; go.textContent = '确认删除'; m.querySelector('#dsErr').textContent = e.message; }
    };
  }
  async function submitComment(id) {
    const v = $('#cmtInput').value.trim(); if (!v) return;
    try { await API('POST', `/api/stories/${id}/comments`, { content: v }); openStory(id); }
    catch (e) { toast(e.message); }
  }

  // ---------- 写作页 ----------
  async function goWrite(storyId, parentId) {
    if (!requireLogin()) return;
    state.writeStoryId = storyId; state.writeParent = parentId ?? null;
    try {
      const d = await API('GET', '/api/stories/' + storyId);
      state.currentStory = d.story;
      renderWrite(d); go('write', `/story/${storyId}/write${state.writeParent != null ? '?parent=' + state.writeParent : ''}`);
    } catch (e) { toast(e.message); }
  }
  function renderWrite(d) {
    const s = d.story;
    state.writeNodes = d.nodes || [];
    // 续写位置选择器（扁平化，横向 chip 排布，不挤占编辑器空间）
    const byParent = {};
    d.nodes.forEach(n => { (byParent[n.parent_id ?? 'root'] ||= []).push(n); });
    const flat = [];
    const walk = (key, depth) => {
      (byParent[key] || []).forEach(n => { flat.push({ n, depth }); walk(n.id, depth + 1); });
    };
    walk('root', 0);
    const chips = flat.map(({ n, depth }) => `<div class="bp-chip" data-pid="${n.id}"
        onclick="App.selectBranch(${n.id})" title="${esc(n.preview)}">
        ${avatar(n.author_name, n.avatar_color, 22)}
        <span class="pname">${esc(n.author_name)}</span>
        <span class="bp-prev">${esc(n.preview)}</span>
        <span class="bp-depth">L${depth + 1}</span>
      </div>`).join('');

    $('#writeView').innerHTML = `
      <div class="write-page">
        <div class="write-head">
          <button class="btn ghost sm" onclick="App.openStory(${s.id})">← 返回接龙</button>
          <h2>${esc(s.title)}</h2>
          <span class="ws-sub">选好续写位置，直接把这一段写下去</span>
        </div>
        <div class="branch-pick">
          <div class="bp-head">
            <span>续写位置</span>
            <span class="bp-now" id="bpNow"></span>
            <span style="margin-left:auto">${flat.length + 1} 个节点可选</span>
          </div>
          <div class="bp-row">
            <div class="bp-chip" id="bpRoot" data-pid="root" onclick="App.selectBranch(null)">
              ${avatar(s.creator_name, '#B08A4A', 22)}
              <span class="pname">紧接开篇</span>
              <span class="bp-prev">${esc(s.creator_name)}</span>
            </div>
            ${chips}
          </div>
        </div>
        <div id="editorHost"></div>
        <div class="write-actions">
          <button class="btn ghost" onclick="App.openStory(${s.id})">取消</button>
          <button class="btn primary" onclick="App.submitNode()">提交续写</button>
        </div>
      </div>`;
    const host = $('#editorHost');
    state.editor = createEditor('在这里续写这一段故事，让剧情继续生长…');
    host.appendChild(state.editor);
    selectBranch(state.writeParent);
  }
  function selectBranch(pid) {
    state.writeParent = pid;
    document.querySelectorAll('#writeView .bp-chip').forEach(c => {
      const on = (pid === null || pid === undefined) ? c.dataset.pid === 'root' : c.dataset.pid === String(pid);
      c.classList.toggle('active', on);
    });
    const now = $('#bpNow');
    if (now) {
      if (pid === null || pid === undefined) now.textContent = '· 紧接开篇';
      else {
        const n = (state.writeNodes || []).find(x => x.id === pid);
        now.textContent = n ? `· 接在 ${n.author_name}「${String(n.preview || '').slice(0, 14)}…」之后` : '';
      }
    }
  }
  async function submitNode() {
    const html = state.editor.getHTML();
    const text = state.editor.getText();
    if (!text) { toast('续写内容不能为空'); return; }
    try {
      await API('POST', `/api/stories/${state.writeStoryId}/nodes`,
        { parent_id: state.writeParent, content_html: html });
      toast('续写已提交！'); openStory(state.writeStoryId);
    } catch (e) { toast(e.message); }
  }

  // ---------- 分支编辑（独立页面，非浮窗） ----------
  async function goNodeEdit(nid) {
    if (!requireLogin()) return;
    try {
      const d = await API('GET', '/api/nodes/' + nid);
      if (!d.node || !d.node.can_edit) {
        toast((d.node && d.node.can_edit_reason) || '无法编辑该分支'); return;
      }
      state.editNodeId = nid;
      state.editNodeStoryId = d.story.id;
      renderNodeEdit(d);
      go('nodeedit', `/node/${nid}/edit`);
    } catch (e) { toast(e.message); }
  }
  function renderNodeEdit(d) {
    const n = d.node, s = d.story;
    $('#nodeEditView').innerHTML = `
      <div class="edit-page">
        <button class="btn ghost sm" onclick="App.openStory(${s.id})">← 返回接龙</button>
        <h2 style="font-family:var(--serif);font-size:28px;letter-spacing:3px;margin:16px 0 6px">编辑分支</h2>
        <div class="ne-meta">
          接龙《${esc(s.title)}》 · 我创建的分支 · 发布于 ${timeAgo(n.created_at)}${n.edited ? ' · <span class="ne-edited">已编辑</span>' : ''}
        </div>
        <div class="field" style="margin-top:18px"><label>分支正文（富文本）</label><div id="neEditorHost"></div></div>
        <div class="modal-err" id="neErr"></div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:8px;flex-wrap:wrap">
          <button class="btn danger" onclick="App.deleteNode()">${icon('close', 14)} 删除该分支</button>
          <div style="display:flex;gap:10px">
            <button class="btn ghost" onclick="App.openStory(${s.id})">取消</button>
            <button class="btn primary" id="neSaveBtn" onclick="App.saveNode()">保存修改</button>
          </div>
        </div>
        <div class="ne-tip">删除前该分支下若有他人续写，将无法删除（会提示先处理子分支）</div>
      </div>`;
    state.nodeEditor = createEditor('编辑这一段故事内容…', n.content_html);
    $('#neEditorHost').appendChild(state.nodeEditor);
  }
  async function saveNode() {
    const html = state.nodeEditor.getHTML();
    const text = state.nodeEditor.getText();
    if (!text) { toast('内容不能为空'); return; }
    const btn = $('#neSaveBtn');
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    try {
      await API('PATCH', '/api/nodes/' + state.editNodeId, { content_html: html });
      toast('分支已更新');
      openStory(state.editNodeStoryId);
    } catch (e) {
      toast(e.message);
      if (btn) { btn.disabled = false; btn.textContent = '保存修改'; }
    }
  }
  async function deleteNode() {
    if (!confirm('确定删除这个分支吗？删除后不可恢复。')) return;
    try {
      await API('DELETE', '/api/nodes/' + state.editNodeId);
      toast('分支已删除');
      openStory(state.editNodeStoryId);
    } catch (e) { toast(e.message); }
  }

  // ---------- 拼接阅读 ----------
  async function goRead(storyId, nodeId) {
    try {
      const d = await API('GET', `/api/stories/${storyId}/assemble${nodeId ? '?node_id=' + nodeId : ''}`);
      renderRead(d); go('read', `/story/${storyId}/read${nodeId ? '?node=' + nodeId : ''}`);
    } catch (e) { toast(e.message); }
  }
  function renderRead(d) {
    const segs = d.segments.map((s, i) => `<div class="reader-chapter">
      <div class="rc-by">${i === 0 ? '开篇' : '第 ' + i + ' 段'} · ${esc(s.author_name)}</div>
      <div class="rc-text">${s.content_html}</div>
    </div>${i < d.segments.length - 1 ? '<div class="reader-ornament"><svg viewBox="0 0 90 20" fill="none"><path d="M2 10H36" stroke-width="1.2"/><path d="M54 10H88" stroke-width="1.2"/><path d="M45 4L50 10L45 16L40 10L45 4Z" stroke-width="1.2"/><circle cx="45" cy="10" r="1.5"/></svg></div>' : ''}`).join('');
    $('#readView').innerHTML = `
      <button class="btn ghost sm" onclick="App.openStory(${d.story_id})">← 返回接龙</button>
      <h1 style="font-family:var(--serif);font-size:34px;letter-spacing:4px;text-align:center;margin:18px 0">${esc(d.title)}</h1>
      <p style="text-align:center;color:var(--ink-3);font-size:13px;margin-bottom:30px">由 ${d.segments.length} 段拼接而成</p>
      ${segs}`;
  }

  // ---------- 个人主页 ----------
  async function goProfile(uid) {
    try {
      const d = await API('GET', '/api/users/' + uid);
      renderProfile(d); go('profile', `/user/${uid}`);
    } catch (e) { toast(e.message); }
  }
  function goProfileMe() { if (state.user) goProfile(state.user.id); }
  function renderProfile(d) {
    const u = d.user;
    const stories = d.stories.map(s => `<div class="story-card" onclick="App.openStory(${s.id})">
      <div class="sc-top">${crestThumb(s)}
        <div class="sc-meta"><div class="sc-creator">${s.status === 'finished' ? '已完结' : '连载中'}</div></div></div>
      <h3>${esc(s.title)}</h3><div class="sc-intro">${esc(s.intro)}</div>
      <div class="sc-foot"><span>${icon('doc', 13)} <b>${s.node_count}</b> 段</span><span>${icon('users', 13)} <b>${s.participants}</b> 人</span><span>${icon('heart', 12)} <b>${s.like_count}</b></span></div>
    </div>`).join('') || '<p style="color:var(--ink-3)">还没有发起接龙。</p>';
    const isMe = state.user && state.user.id === u.id;
    $('#profileView').innerHTML = `
      <div class="profile-head">
        ${avatar(u.display_name, u.avatar_color, 76)}
        <div><h2>${esc(u.display_name)}</h2>
          <div class="pbio">@${esc(u.username)} ｜ ${esc(u.bio || '这个人很神秘')}</div>
          <div style="display:flex;gap:24px;margin-top:10px;font-size:13px;color:var(--ink-3)">
            <span><b style="color:var(--ink);font-family:var(--serif);font-size:18px">${d.story_count}</b> 接龙</span>
            <span><b style="color:var(--ink);font-family:var(--serif);font-size:18px">${d.segment_count}</b> 续写段</span>
            <span><b style="color:var(--ink);font-family:var(--serif);font-size:18px">${d.followers}</b> 粉丝</span>
            <span><b style="color:var(--ink);font-family:var(--serif);font-size:18px">${d.following}</b> 关注</span>
          </div>
        </div>
        <div style="margin-left:auto;display:flex;gap:10px">
          ${isMe ? '' : `<button class="btn ${d.is_following ? '' : 'primary'}" onclick="App.toggleFollow(${u.id}, this)">${d.is_following ? '✓ 已关注' : '＋ 关注'}</button>
            <button class="btn" onclick="App.openDM(${u.id})">✉ 私信</button>`}
        </div>
      </div>
      <div class="section"><div class="section-head"><span>${isMe ? '我发起的接龙' : 'TA 发起的接龙'}</span><div class="rule"></div></div>
        <div class="shelf-grid">${stories}</div></div>`;
  }

  // ---------- 私信 ----------
  async function goMessages() {
    if (!requireLogin()) return;
    try {
      const d = await API('GET', '/api/messages');
      state.conversations = d.conversations;
      renderMessages(); go('messages', '/messages');
    } catch (e) { toast(e.message); }
  }
  function renderMessages() {
    const convs = (state.conversations || []).map(c => `<div class="dm-peer ${state.activePeer === c.peer_id ? 'active' : ''}" onclick="App.openDM(${c.peer_id})">
      ${avatar(c.peer_name, c.avatar_color, 34)}
      <div style="flex:1;min-width:0"><div class="dp-name">${esc(c.peer_name)}</div><div class="dp-last">${esc(c.last_content)}</div></div>
      ${c.unread ? `<span class="dp-unread">${c.unread}</span>` : ''}
    </div>`).join('');
    $('#messagesView').innerHTML = `
      <div class="dm-layout">
        <div class="dm-list">
          <div class="dm-list-head">私信</div>
          <div id="dmPeers">${convs || '<div style="padding:20px;color:var(--ink-3);font-size:13px">暂无会话</div>'}</div>
          <div style="padding:12px 16px;border-top:1px solid var(--line)">
            <button class="btn sm" style="width:100%" onclick="App.newDM()">＋ 发起新私信</button></div>
        </div>
        <div class="dm-thread" id="dmThread"><div class="dm-empty">选择左侧会话，或发起新私信</div></div>
      </div>`;
  }
  async function openDM(uid) {
    if (!requireLogin()) return;
    if (!state.conversations) { try { const d = await API('GET', '/api/messages'); state.conversations = d.conversations; } catch (e) {} }
    state.activePeer = uid;
    const c = (state.conversations || []).find(x => x.peer_id === uid);
    try {
      if (!c) {
        const u = await API('GET', '/api/users/' + uid);
        state.conversations = [{ peer_id: uid, peer_name: u.user.display_name, avatar_color: u.user.avatar_color, last_content: '', unread: 0 }, ...(state.conversations || [])];
      }
      state.activePeerName = c ? c.peer_name : state.activePeerName;
      state.activePeerColor = c ? c.avatar_color : state.activePeerColor;
    } catch (e) {}
    if (c) c.unread = 0;
    renderMessages();
    go('messages', `/messages/${uid}`);
    loadThread(uid);
  }
  async function loadThread(uid) {
    try {
      const d = await API('GET', '/api/messages/' + uid);
      const me = state.user.id;
      const bubbles = d.messages.map(m => `<div class="bubble ${m.from_id === me ? 'me' : 'them'}">${esc(m.content)}</div>`).join('');
      const head = state.activePeerName ? `${avatar(state.activePeerName, state.activePeerColor, 30)} ${esc(state.activePeerName)}` : '会话';
      $('#dmThread').innerHTML = `
        <div class="dm-thread-head">${head}</div>
        <div class="dm-messages" id="dmMessages">${bubbles}</div>
        <div class="dm-input-row">
          <input class="input" id="dmInput" placeholder="输入消息，回车发送…" onkeydown="if(event.key==='Enter')App.sendDM()">
          <button class="btn primary" onclick="App.sendDM()">发送</button>
        </div>`;
      const box = $('#dmMessages'); if (box) box.scrollTop = box.scrollHeight;
      refreshDM();
    } catch (e) { toast(e.message); }
  }
  async function sendDM() {
    const inp = $('#dmInput'); if (!inp) return;
    const content = inp.value.trim(); if (!content) return;
    try {
      await API('POST', '/api/messages', { to_id: state.activePeer, content });
      const c = (state.conversations || []).find(x => x.peer_id === state.activePeer);
      if (c) c.last_content = content;
      inp.value = ''; await loadThread(state.activePeer);
    } catch (e) { toast(e.message); }
  }
  async function newDM() {
    const name = prompt('输入要私信的用户昵称或用户名：'); if (!name) return;
    try {
      const users = await API('GET', '/api/users?q=' + encodeURIComponent(name));
      const u = users.users[0];
      if (!u) { toast('未找到该用户'); return; }
      openDM(u.id);
    } catch (e) { toast(e.message); }
  }
  async function refreshDM() {
    if (!state.user) return;
    try {
      const d = await API('GET', '/api/messages');
      const unread = d.conversations.reduce((a, c) => a + c.unread, 0);
      const badge = $('#dmBadge');
      if (unread > 0) { badge.style.display = 'block'; badge.textContent = unread; }
      else badge.style.display = 'none';
    } catch (e) {}
  }

  function requireLogin() {
    if (!state.user) { toast('请先登录'); openAuth('login'); return false; }
    return true;
  }

  // ---------- 主题 ----------
  // 全站共用 assets/theme.js 与 localStorage['skd_theme']。
  // 此前这里自己存 sr_theme，从主站切过来主题会退回浅色（旧值由 theme.js 自动迁移）。
  function toggleTheme() {
    if (window.OPTheme) {
      state.theme = window.OPTheme.toggle();
    } else {
      state.theme = state.theme === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', state.theme);
      try { localStorage.setItem('skd_theme', state.theme); } catch (e) {}
    }
  }

  // ---------- 初始化 ----------
  async function init() {
    state.token = localStorage.getItem('sr_token') || null;
    // 主题已在 <head> 里由 assets/theme.js 同步定好（含 sr_theme 旧键迁移）
    state.theme = window.OPTheme ? window.OPTheme.get() : (localStorage.getItem('skd_theme') || 'light');
    if (!window.OPTheme) document.documentElement.setAttribute('data-theme', state.theme);
    if (state.token) {
      try { const d = await API('GET', '/api/me'); if (d.user) { state.user = d.user; } else { state.token = null; localStorage.removeItem('sr_token'); } }
      catch (e) { state.token = null; localStorage.removeItem('sr_token'); }
    }
    // 无本地 token 时也探测一次：主站已登录的用户凭 Cookie 自动同步（服务端核验）
    if (!state.user) {
      try { const d = await API('GET', '/api/me'); if (d.user) state.user = d.user; } catch (e) {}
    }
    applyAuthUI();
    if (state.user) refreshDM();
    loadStories();
    if (location.pathname !== '/') route();
    // 暴露方法供内联 onclick 使用
    Object.assign(A, {
      go, openAuth, closeModal, openCreateStory, goProfile, goProfileMe, setSort, debounceSearch,
      openStory, goWrite, goRead, toggleStoryLike, toggleNodeLike, toggleFollow, finishStory, deleteStory,
      submitComment, submitCreateStory, selectBranch, submitNode, goMessages, openDM, sendDM, newDM, toggleTheme, logout,
      openEdit, saveStory, pickCoverFile, removeCover, applyCoverUrl,
      goNodeEdit, saveNode, deleteNode,
    });
  }

  // 暴露 openAuth 等基础方法（init 前也需要）
  Object.assign(A, { go, openAuth, closeModal, toggleTheme, logout,
    openCreateStory, goProfile, goProfileMe, openStory, goWrite, goRead, goMessages, openDM, sendDM, newDM,
    toggleStoryLike, toggleNodeLike, toggleFollow, finishStory, deleteStory, submitComment, selectBranch, submitNode,
    setSort, debounceSearch, openEdit, saveStory, pickCoverFile, removeCover, applyCoverUrl });

  window.addEventListener('DOMContentLoaded', init);
  return A;
})();
