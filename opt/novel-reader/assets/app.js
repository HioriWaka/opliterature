/* ===== OP文学社阅读器 · 阅读器逻辑 ===== */
(function () {
  let RAW = window.NOVEL_DATA;            // 数据文件即真理（轮询更新时重指向）
  window.NOVEL_CONTENT = window.NOVEL_CONTENT || {};  // 按需缓存：{ workId: [ [ch1 paras], [ch2 paras], ... ] }
  // 合并后的运行时作品列表（单一数据源，引用稳定）
  let WORKS = [];
  const LS = {
    theme: 'skd_theme',
    fs: 'skd_fs',
    lh: 'skd_lh',
    progress: 'skd_progress', // 每部作品单独的阅读进度（按 id 存，个人偏好不共享）
    rated: 'skd_rated',       // 本终端已评分的作品：{ [workId]: { score, epoch } }
    device: 'skd_device',     // 本终端唯一标识（用于服务端按终端去重/修改评分）
    layout: 'skd_shelf_layout', // 书架版式：'grid' | 'rail'（同一页面的两种风格）
  };

  /* 「本地 / 站点」编辑范围切换已移除：站点数据（服务端 RAW）为唯一数据源。 */
  const LS_ANN = 'skd_ann_collapsed';   // 旧版公告小窗的收起状态；现已取消收起，仅用于启动时清掉残留
  // 写权限（可进入编辑页）：初始管理员，或「已关联作者笔名的认证管理员」。
  // 未关联笔名的认证管理员不算写作者 —— 服务端 can_edit_work 同样拒绝其写入。
  function isWriter() {
    return AUTH.role === 'initial' || (AUTH.role === 'certified' && !!AUTH.author);
  }
  function canWriteSite() {
    return isWriter();
  }
  // 作者归属编辑权限：与后端 can_edit_work 严格对齐
  // - initial：全部作品
  // - 已关联笔名的认证作者：仅本人笔名下的作品
  // - 未关联笔名的认证管理员 / 普通用户 / 匿名：一律无编辑权
  function canEditWork(D) {
    if (AUTH.agreement_ok === false) return false;   // 未签署当期创作者协议：一律无编辑权
    if (AUTH.role === 'initial') return true;
    if (!AUTH.username || !D) return false;
    // 双通道归属：本部作品的创建者本人，或作品作者笔名 == 本人已认证笔名
    if (D.creator === AUTH.username) return true;
    return !!(AUTH.author && D.author === AUTH.author);
  }
  /* 书架/公告取值：一律读服务端 RAW（站点数据是唯一真源）。 */
  function activeWorks() { return RAW.works || []; }
  function activeAnn() { return (RAW && RAW.announcement) || {}; }



  /* ---------- 同步状态提示 ---------- */
  function showSyncToast(msg) {
    let t = $('syncToast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'syncToast';
      t.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:26px;z-index:600;max-width:86vw;padding:9px 16px;border-radius:10px;font-family:var(--sans,system-ui);font-size:13.5px;line-height:1.5;background:rgba(20,20,22,.92);color:#f5f3ef;box-shadow:0 6px 24px rgba(0,0,0,.28);opacity:0;transition:opacity .25s;pointer-events:none;text-align:center';
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = '1';
    clearTimeout(showSyncToast._t);
    showSyncToast._t = setTimeout(() => { t.style.opacity = '0'; }, 2800);
  }
  /* 左下角常驻的同步时间戳小字已按要求移除（2026-10-28），不再渲染任何站点数据状态。 */

  /* 重建运行时作品列表：直接读 window.NOVEL_DATA.works（= assets/novel-data.js，
     所有编辑已直接写进该文件）。这是唯一数据源，无需再合并 localStorage 覆盖层。 */
  function rebuildWorks() {
    const list = (activeWorks()).map(w => JSON.parse(JSON.stringify(w)));
    WORKS = list;
    return WORKS;
  }
  function allWorks() { return WORKS.length ? WORKS : rebuildWorks(); }

  // 预留多作品端口：当前取 current 指向的作品
  rebuildWorks();
  let D = WORKS.find(w => w.id === RAW.current) || WORKS[0];
  let curWorkId = D.id;
  const SITE = RAW.siteName || 'OP文学社阅读器';

  // 书架筛选状态（创作者 / 连载·完结）
  let filterAuthor = 'all';
  let filterStatus = 'all';
  let filterSort = 'default';   // 评分排序：default 综合 / rateDesc 高分优先 / rateAsc 低分优先

  function selectWork(id) {
    const w = allWorks().find(x => x.id === id);
    if (!w) return;
    D = w; curWorkId = id;
  }
  /* 阅读进度按作品分别存储，避免多部作品相互混淆。
     结构：localStorage['skd_progress'] = JSON.stringify({ [workId]: chapterIndex, ... }) */
  function getProgress(workId) {
    let all = {};
    try { all = JSON.parse(localStorage.getItem(LS.progress) || '{}'); } catch (e) {}
    const v = all[workId];
    return (typeof v === 'number' && v > 0) ? v : 0;
  }
  function setProgress(workId, idx) {
    let all = {};
    try { all = JSON.parse(localStorage.getItem(LS.progress) || '{}'); } catch (e) {}
    all[workId] = idx;
    localStorage.setItem(LS.progress, JSON.stringify(all));
  }
  const cnNum = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  // 中文数字（支持 11~99，超出回退阿拉伯数字）：用于「继续阅读」等章节标签
  function num2cn(n) {
    n = parseInt(n, 10);
    if (!n || n < 1) return '';
    if (n <= 10) return cnNum[n - 1];
    if (n < 20) return '十' + cnNum[n - 11];
    if (n < 100) return cnNum[Math.floor(n / 10) - 1] + '十' + (n % 10 ? cnNum[n % 10 - 1] : '');
    return '' + n;
  }
  const pad2 = n => (n < 10 ? '0' + n : '' + n);

  let curChapter = 1; // 1-based

  /* 从存储重建运行数据（源数据 + 用户作品 + 编辑覆盖），并保持 D 指向刷新后的对象 */
  function mergeEdit() {
    rebuildWorks();
    const refreshed = WORKS.find(w => w.id === curWorkId);
    if (refreshed) D = refreshed;
  }

  const $ = id => document.getElementById(id);
  /* 封面模板：{{title}} 是占位符，由 coverCrestHTML() 按作品标题/自定义封面文字替换。
     注意：不要在这里写死任何具体书名，否则非该书作品会共用那段文字。 */
  const covCrest = `<div class="cv-line"></div><div class="cv-inner">
      <svg class="cv-crest" viewBox="0 0 100 56" fill="none"><path d="M50 4L60 14V30L50 40L40 30V14L50 4Z" stroke-width="2.2"/><line x1="50" y1="40" x2="50" y2="52" stroke-width="2.2"/><circle cx="50" cy="52" r="3"/></svg>
      <div class="cv-title">{{title}}</div>
    </div><div class="cv-en">OP LITERATURE CLUB</div>`;

  /* ---------- 安全渲染小工具 ----------
     本站的作品标题 / 作者笔名 / 章节名 / 封面配置全部来自「作者自己填的表单」，
     属于不可信输入。下面三个函数是唯一的出口：
       html()      纯文本 → HTML 文本节点
       attr()      纯文本 → 属性值（含引号）
       safeUrl()   图片地址 → 只允许 data:image / https / 站内 /assets
       safeBgCss() 自定义封面 CSS → 只允许颜色与渐变，拒绝引号/分号/url()
     新代码请一律用它们，不要再往模板字符串里直接插 ${}。 */
  function html(s) { return escapeHtml(s); }
  function attr(s) { return escapeAttr(s); }
  // 用作 class 名后缀（.book-cover--<id> 的预设渐变）：只留安全字符，避免
  // 用 id 拼 class 时把引号/空格/`>` 带进标签里。
  function cssIdent(s) {
    return String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  }

  // 图片地址白名单：拒绝 javascript:、拒绝能闭合 url('...') 的字符
  function safeUrl(u) {
    const s = String(u == null ? '' : u).trim();
    if (!s) return '';
    if (/["'\\)\s]/.test(s)) return '';                 // 会破坏 url('...') 的字符
    if (/^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml);/i.test(s)) return s;
    if (/^https:\/\//i.test(s)) return s;
    if (/^\/assets\//.test(s)) return s;
    return '';
  }

  // 自定义封面底：只放行「颜色 / 渐变」这类不会执行脚本、也不会外连的写法
  function safeBgCss(css) {
    const s = String(css == null ? '' : css).trim();
    if (!s) return '';
    if (s.length > 400) return '';
    if (/[;"'<>\\]/.test(s)) return '';                  // 不能闭合属性、不能插注释
    if (/url\s*\(|expression|javascript:|@import/i.test(s)) return '';
    if (!/^[a-zA-Z0-9#%.,()\s\/-]+$/.test(s)) return '';
    return s;
  }

  // 封面色：优先用作品导入图片 cover.image，其次 cover.css，否则回退按 id 的预设渐变
  function coverStyle(w) {
    if (w.cover && w.cover.kind === 'image' && w.cover.image) {
      const u = safeUrl(w.cover.image);
      if (u) return ` style="background:center/cover no-repeat url('${u}')"`;
    }
    const css = w.cover && safeBgCss(w.cover.css);
    if (css) return ` style="background:${css}"`;
    return ''; // 无自定义 → 由 .book-cover--{id} 或默认渐变接管
  }

  // 封面文字渲染：有文字→依文字填充；显式空串('')→移除标题（仅徽标+英文名）；未设置(label 缺失)→回退书名
  // titleColor：'black' 用深色文字，'white'(默认) 用浅色文字
  function coverCrestHTML(w) {
    const label = w.cover && w.cover.label;        // 可能是 undefined / '' / 文字
    const col = (w.cover && w.cover.titleColor === 'black') ? '#141414' : '#ffffff';
    let html = covCrest;
    if (label === '') {
      // 显式「移除文字」：整块标题 div 去掉，不留空行
      html = html.replace(/<div class="cv-title">\{\{title\}\}<\/div>/, '');
    } else {
      const text = (label && String(label).trim()) ? String(label).trim() : String(w.title || '');
      // 用函数式替换：书名里若含 $& / $1 之类的字符，不会被当成替换模式解析
      html = html.replace('{{title}}', () => escapeHtml(text));
    }
    // 给封面文字统一上色（同时调整英文名，使浅/深底协调）
    return html
      .replace(/(<div class="cv-title")>([^<]*)<\/div>/,
        `$1 style="color:${col}">$2</div>`)
      .replace(/(<div class="cv-en")>([^<]*)<\/div>/,
        `$1 style="color:${col === '#141414' ? 'rgba(20,20,20,.6)' : 'rgba(255,255,255,.65)'}">$2</div>`);
  }

  /* ---------- 主题 ---------- */
  // 真正的读写与 <head> 里的初始绘制都在 assets/theme.js（window.OPTheme），
  // 这里只做转发：全站四个站（主站 / 文风鉴定 / 写作接龙 / AI 问答）共用
  // localStorage['skd_theme']，并自动迁移旧的 sr_theme / theme / aiqa-theme。
  function applyTheme(t) {
    if (window.OPTheme) {
      window.OPTheme.set(t);
    } else {
      document.documentElement.setAttribute('data-theme', t === 'dark' ? 'dark' : 'light');
      try { localStorage.setItem(LS.theme, t); } catch (e) {}
    }
    document.querySelectorAll('.theme-chip').forEach(c =>
      c.classList.toggle('active', c.dataset.theme === (t === 'dark' ? 'dark' : 'light')));
  }
  function toggleTheme() {
    if (window.OPTheme) { window.OPTheme.toggle(); applyTheme(window.OPTheme.get()); return; }
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  }

  /* ---------- 阅读偏好 ---------- */
  function applyReadingPrefs() {
    const fs = localStorage.getItem(LS.fs) || '20';
    const lh = localStorage.getItem(LS.lh) || '2.05';
    document.documentElement.style.setProperty('--fs', fs + 'px');
    document.documentElement.style.setProperty('--fs-m', (Math.max(16, fs - 2)) + 'px');
    document.documentElement.style.setProperty('--lh', lh);
    $('fsVal').textContent = fs + 'px';
    $('lhVal').textContent = lh;
    document.querySelectorAll('#fsSeg button').forEach(b => b.classList.toggle('active', b.dataset.fs === fs));
    document.querySelectorAll('#lhSeg button').forEach(b => b.classList.toggle('active', b.dataset.lh === lh));
  }

  /* ---------- 视图切换 ---------- */
  function showView(name) {
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    $('view-' + name).classList.add('active');
    try { closeRtMenu(); } catch (e) {}       // 切视图时收起「更多操作」浮窗
    try { $('settingsPop').classList.remove('open'); } catch (e) {}
    const isReader = name === 'reader';
    $('mainTopbar').style.display = isReader ? 'none' : 'flex';
    $('progressTrack').style.display = isReader ? 'block' : 'none';
    // 公告栏小窗：仅书架/详情页可见（阅读器为沉浸式全屏，隐藏）
    // 显示时清成空串而不是写死 'block'：手机上它是一条 flex 窄条（见 style.css
    // 文件末尾的 ≤760px 段），内联 display:block 会永久压掉那条媒体查询。
    const aw = $('annWidget');
    if (aw) aw.style.display = (name === 'shelf' || name === 'detail') ? '' : 'none';
    // 离开阅读视图时停止听书（tts 定义在下方，TDZ 期间调用需容错）
    if (name !== 'reader') { try { if (tts.on) stopTTS(); } catch (e) {} }
    // 切视图时收起搜索浮窗：它挂在视口上，不清掉会盖在阅读器/详情页上面
    try { if (searchState && searchState.open) closeSearch(); } catch (e) {}
    // 动态品牌名：书架 / 个人主页显示站名，详情/阅读显示当前作品（整串书名着色，不绑定任何具体书名）
    const bn = $('brandName'), bp = $('brandPort');
    if (name === 'shelf' || name === 'profile') {
      bn.innerHTML = 'OP<em>文学社</em>';
      bp.textContent = SITE;
    } else {
      bn.innerHTML = '<em>' + escapeHtml(D.title || '无题') + '</em>';
      bp.textContent = SITE;
    }
    window.scrollTo(0, 0);
    // 品牌名/顶栏行数会随视图变化（阅读视图隐藏顶栏，详情页换成长书名会再换行），
    // 量完再同步一次给公告小窗定位
    try { syncTopbarHeight(); } catch (e) {}
    // 档案轨道：从详情/阅读返回书架时容器刚显示出来，需要一次「显示后」的量测与居中，
    // 否则轨道的 scrollWidth 还是 0，选中的那部不会停在视口正中。
    if (name === 'shelf' && document.body.getAttribute('data-shelf-layout') === 'rail') {
      railState.measured = false;
      requestAnimationFrame(() => {
        measureRail();
        centerRailOn(railState.focusIndex, { instant: true });
        railState.settled = false;
      });
    }
  }

  /* ---------- 真实路径路由（域名子页） ----------
     每部作品、每一章都是一个独立的域名子页，可直接分享 / 收藏 / 被抓取：
       /work/<作品id>         作品详情页（含完整目录）
       /work/<作品id>/<章号>   直接翻开第 N 章
       /author/<笔名>         作者主页
       /me                    自己的个人主页
       /                      书架
     作品 id 可能含中文（如 imp-夏之妖-改），一律 encodeURIComponent / decodeURIComponent。
     历史 #/work/... 老链接访问时自动改写成真实路径，旧分享不会失效。 */
  function workPath(id, ch) {
    return '/work/' + encodeURIComponent(id) + (ch ? '/' + ch : '');
  }
  function currentPath() {
    return (location.pathname || '/').replace(/\/+$/, '') || '/';
  }
  function pushRoute(path) {
    if (!path) return;
    try {
      if (currentPath() + location.search !== path) history.pushState(null, '', path);
    } catch (e) { location.hash = path; }
  }
  function clearRoute() { pushRoute('/'); }
  // 浏览器标签标题跟着当前子页走：深链首屏由服务端注入，站内跳转在这里同步，
  // 这样「新标签打开 / 收藏 / 浏览器历史」里都是正确的书名与章节名。
  function setDocTitle(work, chap) {
    try {
      if (!work) { document.title = SITE + ' · 在线阅读原创长篇'; return; }
      const t = work.title || '无题';
      if (chap) {
        const c = (work.chapters || []).find(x => x.index === chap);
        const cn = (c && c.title) ? c.title : ('第' + chap + '章');
        document.title = cn + ' ·《' + t + '》 · OP文学社';
      } else {
        document.title = '《' + t + '》' + (work.author ? ' · ' + work.author : '') + ' · OP文学社';
      }
    } catch (e) {}
  }
  // 把老 hash 链接（#/work/x、#/me、#/author/x）就地换成真实路径，不留历史垃圾
  function upgradeLegacyHash() {
    const h = location.hash || '';
    if (!/^#\//.test(h)) return false;
    try {
      history.replaceState(null, '', h.slice(1) + location.search);
      return true;
    } catch (e) { return false; }
  }

  /* ---------- 书架（多作品） ---------- */
  function statusLabel(w) {
    return (w.status === 'finished') ? '已完结' : '连载中';
  }

  // 依据当前数据构建创作者下拉选项（保留已选值；作者消失则回退「全部」）
  function buildAuthorFilter() {
    const sel = $('filterAuthor');
    if (!sel) return;
    const authors = [...new Set(WORKS
      .map(w => (w.author || '').trim())
      .filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
    const cur = filterAuthor;
    sel.innerHTML = `<option value="all">全部创作者</option>` +
      authors.map(a => `<option value="${escapeAttr(a)}">${escapeHtml(a)}</option>`).join('');
    if (authors.includes(cur)) sel.value = cur;
    else { sel.value = 'all'; filterAuthor = 'all'; }
  }

  // 当前筛选 + 排序后的作品列表：网格书架与档案轨道共用同一份结果，
  // 保证两种版式看到的顺序、筛选完全一致（切换版式不会「换一批书」）。
  function shelfWorks() {
    let works = WORKS;
    if (filterAuthor !== 'all') works = works.filter(w => (w.author || '') === filterAuthor);
    if (filterStatus !== 'all') works = works.filter(w => w.status === filterStatus);
    if (filterSort === 'rateDesc' || filterSort === 'rateAsc') {
      const rated = works.filter(w => ratingAvg(w).count > 0);
      const unrated = works.filter(w => ratingAvg(w).count === 0);
      rated.sort((a, b) => {
        const d = ratingAvg(a).avg - ratingAvg(b).avg;
        return filterSort === 'rateDesc' ? -d : d;
      });
      works = rated.concat(unrated);
    } else if (filterSort === 'updatedDesc' || filterSort === 'updatedAsc') {
      works = works.slice().sort((a, b) => {
        const ta = a.lastModified || '';
        const tb = b.lastModified || '';
        if (ta === tb) return 0;
        const cmp = ta < tb ? -1 : 1;   // 字符串按字典序即时间序（格式固定）
        return filterSort === 'updatedDesc' ? -cmp : cmp;  // 最近=降序，最早=升序
      });
    }
    return works;
  }

  function renderShelf() {
    rebuildWorks();            // 每次渲染前从存储刷新，确保编辑器改动实时可见
    buildAuthorFilter();       // 重建创作者选项（保留已选）
    const works = shelfWorks();

    const cards = works.map(w => `
      <div class="book-card" data-id="${attr(w.id)}" onclick="Reader.goDetail(this.dataset.id)">
        <div class="book-cover book-cover--${cssIdent(w.id)}"${coverStyle(w)}>${coverCrestHTML(w)}</div>
        <div class="book-info">
          ${ratingHtml(w)}
          <div class="t">${html(w.title)}</div>
          <div class="a">${html(w.author)}</div>
          <span class="m">${Number(w.chapters.length) || 0} 章 · ${w.chapters.reduce((s,c)=>s+(Number(c.charCount)||0),0)} 字</span>
          <span class="status-badge ${w.status === 'finished' ? 'done' : 'ongoing'}">${html(statusLabel(w))}</span>
        </div>
      </div>`).join('');
    // 「新建作品」卡片仅在管理员模式可见
    const addCard = ADMIN
      ? `<div class="book-card add-card" onclick="Reader.goNewWork()">
           <div class="add-plus">＋</div>
           <div class="add-t">新建一部作品</div>
         </div>`
      : '';
    const grid = $('shelfGrid');
    grid.innerHTML = (works.length === 0 ? `<div class="shelf-empty">没有符合筛选条件的作品</div>` : cards) + addCard;
    const fc = $('filterCount');
    if (fc) fc.textContent = `共 ${works.length} 部`;
    // 同步状态筛选按钮高亮
    document.querySelectorAll('#filterStatus button').forEach(b =>
      b.classList.toggle('active', b.dataset.status === filterStatus));
    document.querySelectorAll('#filterSort button').forEach(b =>
      b.classList.toggle('active', b.dataset.sort === filterSort));
    // 回到书架才改回站名标题（在作品/章节页时不要覆盖服务端注入的标题）
    if (currentPath() === '/' || currentPath() === '/shelf') setDocTitle(null);
    syncAdminUI();   // 视图渲染后按当前作品重算「编辑作品」入口显隐
    // 档案轨道版式：书架重绘后同步重建轨道，保证两种版式永远是同一批作品、同一顺序
    if (document.body.getAttribute('data-shelf-layout') === 'rail') buildRail(works);
  }

  /* ---------- 版式二：档案轨道 ----------
     与上面的书架网格是同一份数据、同一个页面的两种版式，不是两个子站：
       - 状态记在 body[data-shelf-layout="grid|rail"]，localStorage['skd_shelf_layout'] 持久化
       - ?layout=rail 可直达（老 /archive/ 链接由服务端 302 到这里）
       - 滚轮 / 拖动 / 左右方向键切换作品，选中切片的中心始终吸附到轨道视口中心
     这里刻意不复用 themeFor 那套染色：主站颜色由 palette.css 统一管理，轨道只通过
     --slice-dim / --slice-live 两个滤镜变量跟随深浅主题，不给自己造第四套配色。 */
  const railState = {
    works: [], slices: [], focusIndex: 0,
    currentRail: 0, targetRail: 0, maxRail: 0,
    dragging: false, dragMoved: false, hovering: false, settled: false,
    hoverTimer: 0, titleTimer: 0, pointerId: null,
    startX: 0, startRail: 0, px: 0, py: 0,
    bound: false, raf: 0, measured: false, recenterTimers: [], boostUntil: 0
  };

  function layoutFromEnv() {
    // URL 显式指定优先（一次性，读完即从地址栏抹掉），否则读上次的选择
    let fromUrl = '';
    try {
      const q = new URLSearchParams(location.search).get('layout');
      if (q === 'rail' || q === 'grid') fromUrl = q;
    } catch (e) {}
    if (fromUrl) {
      try { localStorage.setItem(LS.layout, fromUrl); } catch (e) {}
      try {
        const u = new URL(location.href);
        u.searchParams.delete('layout');
        history.replaceState(history.state, '', u.pathname + u.search + u.hash);
      } catch (e) {}
      return fromUrl;
    }
    try { return localStorage.getItem(LS.layout) === 'rail' ? 'rail' : 'grid'; } catch (e) { return 'grid'; }
  }

  function syncLayoutUI(mode) {
    document.querySelectorAll('#layoutSeg button').forEach(b =>
      b.classList.toggle('active', b.dataset.layout === mode));
    const g = $('layoutIconGrid'), r = $('layoutIconRail');
    if (g) g.hidden = mode === 'rail';
    if (r) r.hidden = mode !== 'rail';
    const btn = $('layoutBtn');
    if (btn) {
      btn.setAttribute('aria-pressed', mode === 'rail' ? 'true' : 'false');
      btn.title = mode === 'rail' ? '切换版式：档案轨道 → 书架' : '切换版式：书架 → 档案轨道';
    }
  }

  // 作品标题拆成两行：中文标题过长时竖排太长，短句不拆，长句在中点附近断开
  function splitTitle(text) {
    const t = String(text || '').replace(/\s+/g, '');
    if (!t) return [''];
    if (t.length <= 5) return [t];
    const punct = '，。、；：！？）」』》〉】';
    let cut = Math.ceil(t.length / 2);
    if (punct.indexOf(t.charAt(cut - 1)) >= 0) cut += 1;
    else if (punct.indexOf(t.charAt(cut)) >= 0) cut -= 1;
    cut = Math.max(1, Math.min(t.length - 1, cut));
    return [t.slice(0, cut), t.slice(cut)];
  }

  function buildRail(works) {
    const rail = $('projectRail');
    if (!rail) return;
    const list = works || shelfWorks();
    railState.works = list;
    railState.slices = [];
    rail.innerHTML = list.map((w, i) => {
      const img = (w.cover && w.cover.image && safeUrl(w.cover.image)) ? w.cover.image : '';
      return `<button type="button" class="rail-slice" data-index="${i}" data-id="${attr(w.id)}"
          role="listitem" aria-label="${attr((w.title || '') + ' · ' + (w.author || ''))}" style="--i:${i}">
        <span class="rail-slice__frame"><img src="${attr(img)}" alt="" loading="lazy" draggable="false"></span>
        <span class="rail-slice__no">${pad2(i + 1)}</span>
      </button>`;
    }).join('');

    railState.slices = Array.from(rail.querySelectorAll('.rail-slice'));
    railState.slices.forEach((btn, i) => {
      btn.addEventListener('pointerenter', () => {
        if (railState.dragging) return;
        railState.hovering = true;
        clearTimeout(railState.hoverTimer);
        selectRail(i);
        showHoverCaption(i);
      });
      btn.addEventListener('pointerleave', () => {
        hideHoverCaption();
        clearTimeout(railState.hoverTimer);
        railState.hoverTimer = setTimeout(() => {
          if (railState.dragging) return;
          selectRail(nearestRailIndex(), { force: true });
        }, 140);
      });
      btn.addEventListener('click', () => {
        if (railState.dragMoved) return;       // 拖动结束的那一下不算点击
        const w = railState.works[i];
        if (w) Reader.goDetail(w.id);
      });
      btn.addEventListener('focus', () => selectRail(i, { moveRail: true }));
    });

    railState.focusIndex = Math.min(railState.focusIndex, Math.max(0, list.length - 1));
    if (list.length) selectRail(railState.focusIndex, { force: true });
    else renderRailTitle(null);
    measureRail();
    updateRailProgress();
  }

  function renderRailTitle(index) {
    const box = $('railTitle'), lines = $('railTitleLines');
    if (!box || !lines) return;
    const w = railState.works[index];
    if (!w) { lines.innerHTML = ''; $('railTitleCn').textContent = ''; return; }
    const parts = splitTitle(w.title);
    const longest = parts.reduce((m, p) => Math.max(m, p.length), 1);
    box.style.setProperty('--chars', String(longest));
    $('railTitleIndex').textContent = pad2(index + 1);
    $('railTitleYear').textContent = String(w.lastModified || '').slice(0, 4) || '2026';
    lines.innerHTML = parts.map(p => `<span class="rail-title__line"><span>${html(p)}</span></span>`).join('');
    $('railTitleCn').textContent = (w.author || '佚名') + ' · ' + statusLabel(w);
    box.classList.remove('is-switching');
    void box.offsetWidth;                       // 强制重排，让遮罩上移动画重新播放
    box.classList.add('is-switching');
    clearTimeout(railState.titleTimer);
    railState.titleTimer = setTimeout(() => box.classList.remove('is-switching'), 1300);
  }

  function selectRail(index, opts) {
    opts = opts || {};
    const total = railState.works.length;
    if (!total) return;
    const next = Math.max(0, Math.min(total - 1, index));
    if (next === railState.focusIndex && !opts.force) return;
    railState.focusIndex = next;
    railState.slices.forEach((b, i) => b.classList.toggle('is-active', i === next));
    renderRailTitle(next);
    if (opts.moveRail) {
      // 用「过渡结束时」的几何一次算准终点，而不是追当前帧的中间态
      measureBaseWidth();
      centerRailPredicted(next);
      railState.boostUntil = performance.now() + 1000;
    }
    updateRailProgress();
  }

  function sliceCenterOffset(slice) {
    const rail = $('projectRail');
    if (!slice || !rail) return 0;
    const sRect = slice.getBoundingClientRect();
    const rRect = rail.getBoundingClientRect();
    return (sRect.left - rRect.left) + sRect.width / 2;
  }

  function centerRailOn(index, opts) {
    const slice = railState.slices[index];
    const shell = $('railShell');
    if (!slice || !shell) return;
    const target = sliceCenterOffset(slice) - shell.clientWidth / 2;
    railState.targetRail = Math.max(0, Math.min(railState.maxRail, target));
    if (opts && opts.instant) railState.currentRail = railState.targetRail;
  }

  /* 切片宽度有 .8s 的 flex-basis 过渡：过渡期间量到的中心一直在动，如果按「此刻」
     的几何去追，会先冲过头再慢慢爬回来（肉眼就是「弹一下」）。所以先用一个不可见
     的探针把「过渡结束时」的宽度量出来，一次算准终点，再让惯性去追这个固定值。 */
  function probeWidth(active) {
    const rail = $('projectRail');
    if (!rail) return 0;
    const probe = document.createElement('div');
    probe.className = 'rail-slice' + (active ? ' is-active' : '');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.visibility = 'hidden';
    probe.style.pointerEvents = 'none';
    rail.appendChild(probe);
    const w = probe.getBoundingClientRect().width;
    rail.removeChild(probe);
    return w;
  }

  function measureBaseWidth() {
    const rail = $('projectRail');
    if (!rail) return;
    const cs = getComputedStyle(rail);
    railState.edge = parseFloat(cs.paddingLeft) || 0;
    railState.gap = parseFloat(cs.columnGap || cs.gap) || 0;
    railState.baseW = probeWidth(false);
    railState.activeW = probeWidth(true);
  }

  function predictedCenter(index) {
    const w = railState.baseW || 0;
    const activeW = railState.activeW || w;
    return railState.edge + index * (w + railState.gap) + activeW / 2;
  }

  function centerRailPredicted(index) {
    const shell = $('railShell');
    if (!shell) return;
    const target = predictedCenter(index) - shell.clientWidth / 2;
    railState.targetRail = Math.max(0, Math.min(railState.maxRail, target));
  }

  function nearestRailIndex() {
    const shell = $('railShell');
    if (!shell) return 0;
    const mid = railState.currentRail + shell.clientWidth / 2;
    let best = 0, bestD = Infinity;
    railState.slices.forEach((slice, i) => {
      const d = Math.abs(sliceCenterOffset(slice) - mid);
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }

  function measureRail() {
    const shell = $('railShell'), rail = $('projectRail');
    if (!shell || !rail) return;
    const w = shell.clientWidth;
    // 轨道两侧留半个视口宽的空白，让首尾作品也能滚到正中间
    rail.style.setProperty('--rail-edge', Math.round(w * 0.5) + 'px');
    railState.maxRail = Math.max(0, rail.scrollWidth - w);
    railState.targetRail = Math.max(0, Math.min(railState.maxRail, railState.targetRail));
    railState.currentRail = Math.max(0, Math.min(railState.maxRail, railState.currentRail));
  }

  function updateRailProgress() {
    const counter = $('railCounter');
    const total = railState.works.length;
    if (counter) {
      counter.textContent = total
        ? pad2(railState.focusIndex + 1) + ' / ' + pad2(total)
        : '00 / 00';
    }
  }

  function showHoverCaption(index) {
    const cap = $('hoverCaption');
    const w = railState.works[index];
    if (!cap || !w) return;
    $('hoverNumber').textContent = pad2(index + 1);
    $('hoverTitle').textContent = w.title || '';
    cap.style.left = railState.px + 'px';
    cap.style.top = railState.py + 'px';
    cap.classList.add('is-visible');
  }

  function hideHoverCaption() {
    const cap = $('hoverCaption');
    if (cap) cap.classList.remove('is-visible');
  }

  function settleRail() {
    if (railState.hovering || railState.dragging) return;
    const total = railState.works.length;
    if (!total) return;
    if (railState.maxRail <= 0) { selectRail(0, { force: true }); return; }
    const idx = nearestRailIndex();
    if (idx !== railState.focusIndex) selectRail(idx, { force: true });
    const slice = railState.slices[railState.focusIndex];
    const shell = $('railShell');
    if (slice && shell) {
      const diff = sliceCenterOffset(slice) - (railState.currentRail + shell.clientWidth / 2);
      if (Math.abs(diff) > 2) centerRailOn(railState.focusIndex);
    }
  }

  function tickRail() {
    const rail = $('projectRail');
    const shell = $('railShell');
    if (!rail || !shell) { railState.raf = requestAnimationFrame(tickRail); return; }
    if (document.body.getAttribute('data-shelf-layout') !== 'rail') {
      railState.raf = requestAnimationFrame(tickRail);
      return;
    }
    // 轨道容器在视图切换瞬间是 display:none（量到 0 宽）。真量到宽度后补量一次，
    // 否则从详情页返回书架时轨道会停在左端不居中。只补一次，避免每帧强刷。
    if (!railState.measured && shell.clientWidth > 0) {
      railState.measured = true;
      measureRail();
      measureBaseWidth();
      centerRailPredicted(railState.focusIndex);
      railState.currentRail = railState.targetRail;
    }
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const boost = railState.boostUntil && performance.now() < railState.boostUntil;
    const ease = railState.dragging ? 0.3 : (reduce ? 1 : (boost ? 0.28 : 0.1));
    let next = railState.currentRail + (railState.targetRail - railState.currentRail) * ease;
    if (Math.abs(railState.targetRail - next) < 0.05) next = railState.targetRail;
    railState.currentRail = next;
    rail.style.transform = 'translate3d(' + (-next).toFixed(2) + 'px,0,0)';

    const settled = Math.abs(railState.targetRail - railState.currentRail) < 0.6;
    if (settled && !railState.settled) {
      railState.settled = true;
      if (!railState.dragging && !railState.hovering) settleRail();
    } else if (!settled) {
      railState.settled = false;
    }

    // 磁性钉住：切片宽度有 .8s 的 flex-basis 过渡，几何在动画中一直在变，
    // 只在停顿时逐帧微调，比等 transitionend 更稳（否则会来回抖）。
    if (railState.settled && !railState.dragging && !railState.hovering) {
      const active = railState.slices[railState.focusIndex];
      if (active) {
        const diff = sliceCenterOffset(active) - (railState.currentRail + shell.clientWidth / 2);
        if (Math.abs(diff) > 0.8) {
          const adj = Math.max(-2.4, Math.min(2.4, diff));
          railState.targetRail = Math.max(0, Math.min(railState.maxRail, railState.targetRail + adj));
          railState.settled = false;
        }
      }
    }
    updateRailProgress();
    railState.raf = requestAnimationFrame(tickRail);
  }

  function bindRailEvents() {
    if (railState.bound) return;
    railState.bound = true;
    const shell = $('railShell'), rail = $('projectRail');
    if (!shell || !rail) return;
    const inRail = () => document.body.getAttribute('data-shelf-layout') === 'rail';

    shell.addEventListener('wheel', e => {
      if (!inRail() || railState.maxRail <= 0) return;
      e.preventDefault();                       // 轨道内滚轮横移，不连带滚整个页面
      railState.targetRail = Math.max(0, Math.min(railState.maxRail,
        railState.targetRail + e.deltaY * 0.85));
      railState.settled = false;
    }, { passive: false });

    shell.addEventListener('pointermove', e => {
      railState.px = Math.max(8, Math.min(window.innerWidth - 240, e.clientX));
      railState.py = Math.max(8, Math.min(window.innerHeight - 70, e.clientY));
      const cap = $('hoverCaption');
      if (cap && cap.classList.contains('is-visible')) {
        cap.style.left = railState.px + 'px';
        cap.style.top = railState.py + 'px';
      }
    });

    shell.addEventListener('pointerenter', () => {
      railState.hovering = true;
      clearTimeout(railState.hoverTimer);
    });

    shell.addEventListener('pointerdown', e => {
      if (!inRail()) return;
      if (e.button !== undefined && e.button !== 0) return;
      railState.dragging = true;
      railState.dragMoved = false;
      railState.pointerId = e.pointerId;
      railState.startX = e.clientX;
      railState.startRail = railState.targetRail;
      shell.classList.add('is-dragging');
    });

    shell.addEventListener('pointermove', e => {
      if (!railState.dragging) return;
      const dx = e.clientX - railState.startX;
      if (Math.abs(dx) > 7) railState.dragMoved = true;   // 超过阈值就算拖拽，不触发进详情
      railState.targetRail = Math.max(0, Math.min(railState.maxRail,
        railState.startRail - dx * 1.15));
      railState.settled = false;
    });

    const finishDrag = () => {
      if (!railState.dragging) return;
      railState.dragging = false;
      shell.classList.remove('is-dragging');
      setTimeout(() => { railState.dragMoved = false; }, 60);
    };
    shell.addEventListener('pointerup', finishDrag);
    shell.addEventListener('pointercancel', finishDrag);
    window.addEventListener('pointerup', finishDrag);

    shell.addEventListener('pointerleave', () => {
      railState.hovering = false;
      hideHoverCaption();
      clearTimeout(railState.hoverTimer);
      railState.hoverTimer = setTimeout(() => {
        if (!inRail() || railState.dragging) return;
        selectRail(nearestRailIndex(), { force: true });
      }, 140);
    });

    rail.addEventListener('transitionend', e => {
      if (e.propertyName !== 'flex-basis') return;
      measureRail();
      if (inRail() && !railState.dragging) {
        setTimeout(() => centerRailOn(railState.focusIndex), 40);
      }
    });

    window.addEventListener('resize', () => {
      if (!inRail()) return;
      measureRail();
      centerRailOn(railState.focusIndex, { instant: true });
    });

    // 方向键逐部切换：只在书架视图 + 轨道版式下生效，输入框里打字不受影响
    document.addEventListener('keydown', e => {
      if (!inRail() || !$('view-shelf').classList.contains('active')) return;
      if (/^(input|textarea|select)$/i.test(e.target.tagName || '')) return;
      if (e.key === 'ArrowRight') {
        selectRail(railState.focusIndex + 1, { force: true, moveRail: true });
        e.preventDefault();
      } else if (e.key === 'ArrowLeft') {
        selectRail(railState.focusIndex - 1, { force: true, moveRail: true });
        e.preventDefault();
      }
    });

    const back = $('railBack');
    if (back) back.addEventListener('click', () => setLayout('grid'));

    railState.raf = requestAnimationFrame(tickRail);
  }

  function setLayout(mode) {
    const next = mode === 'rail' ? 'rail' : 'grid';
    try { localStorage.setItem(LS.layout, next); } catch (e) {}
    document.body.setAttribute('data-shelf-layout', next);
    syncLayoutUI(next);
    railState.measured = false;
    if (next === 'rail') {
      bindRailEvents();
      renderShelf();                 // 重建轨道（renderShelf 内部会调 buildRail）
      requestAnimationFrame(() => {
        measureRail();
        measureBaseWidth();
        centerRailPredicted(railState.focusIndex);
        railState.currentRail = railState.targetRail;
        railState.settled = false;
      });
    } else {
      hideHoverCaption();
    }
  }

  function toggleLayout() {
    setLayout(document.body.getAttribute('data-shelf-layout') === 'rail' ? 'grid' : 'rail');
  }

  function applyLayout() {
    const mode = layoutFromEnv();
    document.body.setAttribute('data-shelf-layout', mode);
    syncLayoutUI(mode);
    if (mode === 'rail') {
      bindRailEvents();
      buildRail(shelfWorks());
      requestAnimationFrame(() => {
        measureRail();
        measureBaseWidth();
        centerRailPredicted(railState.focusIndex);
        railState.currentRail = railState.targetRail;
        railState.settled = false;
      });
    }
  }

  /* ---------- 顶栏搜索 ----------
     数据全部来自服务端 /api/search（searchindex.py）：它已经按「短篇集逐篇 /
     长书整章」切好索引，并把命中摘要与高亮区间算好了。

     为什么摘要不在前端算：正文进 DOM 前必须过 escapeHtml，如果前端拿原始关键词
     在「已转义的字符串」上做 replace，关键词里带 & < 时会把 <mark> 插进 &amp;
     中间，得到 &<mark>amp</mark>。所以高亮区间由服务端按纯文本下标给出，这里
     只做「按区间切片 → 逐段转义 → 拼接」，不碰字符串匹配。

     交互约定：
       - 输入防抖 220ms；不足 1 个字符直接收起浮窗（中文单字也是有效查询）
       - ↑↓ 在结果间移动，Enter 打开，Esc 关闭
       - 点结果：作品级 → 详情页；章节级 → 直接翻开该章（短篇集里就是那一篇） */
  const SEARCH_DEBOUNCE = 220;
  const searchState = {
    q: '', items: [], active: -1, seq: 0, timer: null, open: false, loading: false,
  };

  /* 窄屏（≤760px）不显示整条搜索框，只留顶栏一颗圆形放大镜：
     顶栏在 390px 下要塞下品牌名 + 账号 + 主题 + 汉堡，一条 235px 的输入框会把它们全推走。
     点开图标后，输入框出现在浮窗顶部（#spInput），键盘焦点也落在那里。
     宽窄两套输入框同步同一个查询词，转屏/改窗口大小不会丢掉已经输入的内容。 */
  const SEARCH_NARROW = '(max-width: 760px)';
  function searchNarrow() {
    return !!(window.matchMedia && window.matchMedia(SEARCH_NARROW).matches);
  }

  function searchEls() {
    return {
      input: $('searchInput'), clear: $('searchClear'), toggle: $('searchToggle'),
      spWrap: $('spSearchWrap'), spInput: $('spInput'), spClear: $('spClear'),
      panel: $('searchPanel'), list: $('searchList'), meta: $('searchMeta'),
      label: $('searchLabel'), foot: $('searchFoot'), veil: $('searchVeil'),
    };
  }

  // 当前该把光标放进去的那个输入框
  function searchTypingEl() {
    return searchNarrow() ? $('spInput') : $('searchInput');
  }

  // 两个输入框的 value / 清除按钮保持同步
  function syncSearchValue(v) {
    const { input, clear, spInput, spClear } = searchEls();
    const val = String(v == null ? '' : v);
    if (input) input.value = val;
    if (spInput) spInput.value = val;
    if (clear) clear.hidden = !val;
    if (spClear) spClear.hidden = !val;
  }

  // 把「纯文本 + 高亮区间」变成安全的 HTML：区间之外的片段照样转义
  function highlight(text, hits) {
    const s = String(text == null ? '' : text);
    const spans = Array.isArray(hits) ? hits : [];
    if (!spans.length) return html(s);
    let out = '', at = 0;
    for (let i = 0; i < spans.length; i += 1) {
      const a = Math.max(0, Math.min(s.length, Number(spans[i][0]) || 0));
      const b = Math.max(a, Math.min(s.length, Number(spans[i][1]) || 0));
      const from = Math.max(a, at);
      // 重叠段与零长度段都跳过：服务端偶尔会给出 [n, n] 这种合并后为空的区间，
      // 老写法只判 b <= at，会让 b === from 时插出一个空的 <mark></mark>
      if (b <= from) continue;
      out += html(s.slice(at, from));
      out += '<mark>' + html(s.slice(from, b)) + '</mark>';
      at = b;
    }
    out += html(s.slice(at));
    return out;
  }

  function searchItemHTML(it, i) {
    const isChapter = it.kind === 'chapter';
    const kindTxt = isChapter ? '章节' : '作品';
    /* 封面缩略图：作品与章节共用同一套 coverStyle / coverCrestHTML，三种 cover 形态都能渲染。
       已导入封面对应的作品**不叠标题**——缩略图只有 44×62，图上本来就带书名，
       再压一层 8.5px 小字只会让两行字互相糊住（实测 Flore、「夜」是夕的推 都是这样）。
       只有纯渐变封面（没有图片）才把书名铺上去，否则缩略图就是一块空颜色。 */
    const coverCfg = it.cover || {};
    const hasImg = coverCfg.kind === 'image' && !!coverCfg.image;
    const crestCfg = hasImg
      ? Object.assign({}, coverCfg, { label: '' })          // label='' → coverCrestHTML 移除标题节点
      : { title: it.part || it.title || '' };
    const cover = `<div class="sr-cover"${coverStyle({ cover: coverCfg })}>${
      coverCrestHTML(hasImg ? { cover: crestCfg, title: '' } : { cover: {}, title: crestCfg.title })}</div>`;
    const part = (isChapter && it.part)
      ? `<div class="sr-part">${highlight(it.part, it.hits)}</div>` : '';
    const snip = it.snippet ? `<div class="sr-snip">${highlight(it.snippet, it.hits)}</div>` : '';
    const author = it.author ? `<div class="sr-author">${html(it.author)}</div>` : '';
    return `<button type="button" class="sr-item${i === searchState.active ? ' is-active' : ''}"
        role="option" aria-selected="${i === searchState.active ? 'true' : 'false'}"
        data-idx="${i}" data-wid="${attr(it.workId)}" data-ci="${attr(it.chapterIndex == null ? '' : it.chapterIndex)}">
        ${cover}
        <div class="sr-body">
          <div class="sr-top">
            <span class="sr-title">${highlight(it.title, it.hits)}</span>
            <span class="sr-kind">${kindTxt}</span>
          </div>
          ${part}${snip}${author}
        </div>
      </button>`;
  }

  function renderSearchPanel() {
    const { list, meta, label, foot, panel, veil, spWrap } = searchEls();
    if (!list) return;
    const items = searchState.items;
    const q = searchState.q;
    panel.hidden = false;
    veil.hidden = false;
    searchState.open = true;
    const tg = $('searchToggle');
    if (tg) tg.setAttribute('aria-expanded', 'true');
    // 窄屏浮窗自带输入框：面板打开时它必须出现，否则焦点无处可落
    if (spWrap) spWrap.hidden = !searchNarrow();

    label.textContent = q ? '搜索' : '搜索';
    if (searchState.loading) {
      meta.textContent = '检索中…';
    } else if (!q) {
      meta.textContent = '';
    } else {
      const total = searchState.total || 0;
      meta.textContent = total ? ('共 ' + total + ' 条') : '无结果';
    }

    if (!q) {
      list.innerHTML = `<div class="sp-empty">输入书名、笔名或任意一段文字。<br>
        短篇合集里的单篇也能单独搜到 —— 例如 <b>死河</b>、<b>巧克力</b>。</div>`;
      foot.hidden = true;
      return;
    }
    if (!items.length) {
      const isFuzzy = searchState.mode === 'fuzzy';
      list.innerHTML = searchState.loading
        ? `<div class="sp-empty">正在检索…</div>`
        : `<div class="sp-empty">没有找到与 <b>${html(q)}</b> 相关的内容。<br>
            试试更短的关键词，或者只搜一个篇名。</div>`;
      foot.hidden = true;
      return;
    }
    list.innerHTML = items.map(searchItemHTML).join('');
    const more = (searchState.total || 0) > items.length;
    foot.hidden = false;
    foot.innerHTML = `<span class="sp-more">${more ? ('还有 ' + (searchState.total - items.length) + ' 条未显示')
      : '已显示全部结果'}</span>
      <span class="sp-keys"><kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 打开 · <kbd>Esc</kbd> 关闭</span>`;
  }

  function closeSearch() {
    const { panel, veil, input, toggle } = searchEls();
    if (panel) panel.hidden = true;
    if (veil) veil.hidden = true;
    searchState.open = false;
    searchState.active = -1;
    if (input) input.setAttribute('aria-expanded', 'false');
    if (toggle) toggle.setAttribute('aria-expanded', 'false');
  }

  function setSearchActive(i) {
    const items = searchState.items;
    if (!items.length) { searchState.active = -1; return; }
    const n = items.length;
    searchState.active = ((i % n) + n) % n;      // 循环
    const { list } = searchEls();
    if (!list) return;
    list.querySelectorAll('.sr-item').forEach((el, k) => {
      const on = k === searchState.active;
      el.classList.toggle('is-active', on);
      el.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on && el.scrollIntoView) {
        // 只滚列表自身，别用 nearest 把整页也带走
        const top = el.offsetTop, bot = top + el.offsetHeight;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (bot > list.scrollTop + list.clientHeight) list.scrollTop = bot - list.clientHeight;
      }
    });
  }

  // 打开某条结果：章节级直接翻到该章，作品级进详情页
  function openSearchResult(it) {
    if (!it) return;
    closeSearch();
    if (it.kind === 'chapter' && it.chapterIndex != null) {
      window.Reader.openWorkAt(it.workId, it.chapterIndex);
    } else {
      window.Reader.goDetail(it.workId);
    }
  }

  async function runSearch(q) {
    const seq = ++searchState.seq;
    searchState.q = q;
    searchState.loading = true;
    searchState.active = -1;
    if (!q) {
      searchState.items = [];
      searchState.total = 0;
      searchState.mode = 'empty';
      searchState.loading = false;
      renderSearchPanel();
      return;
    }
    renderSearchPanel();          // 先把「检索中…」显示出来，别让面板停在旧结果上
    const res = await SKD.search(q);
    if (seq !== searchState.seq) return;   // 已发出更新的查询，丢弃这次的回包
    searchState.loading = false;
    if (!res || !res.ok) {
      searchState.items = [];
      searchState.total = 0;
      const msg = (res && res.error) || '搜索暂时不可用';
      const { list, meta, foot, panel, veil } = searchEls();
      panel.hidden = false; veil.hidden = false;
      meta.textContent = '';
      list.innerHTML = `<div class="sp-empty">${html(msg)}</div>`;
      foot.hidden = true;
      return;
    }
    searchState.items = Array.isArray(res.results) ? res.results : [];
    searchState.total = Number(res.total) || 0;
    searchState.mode = res.mode || 'exact';
    if (searchState.items.length) searchState.active = 0;
    renderSearchPanel();
    if (searchState.items.length) setSearchActive(0);
  }

  function onSearchInput(e) {
    const el = (e && e.currentTarget) || searchTypingEl();
    if (!el) return;
    const q = el.value.trim();
    syncSearchValue(el.value);      // 另一个输入框跟着更新，清除叉显隐一致
    clearTimeout(searchState.timer);
    searchState.timer = setTimeout(() => { runSearch(q); }, SEARCH_DEBOUNCE);
  }

  function clearSearchInput() {
    clearTimeout(searchState.timer);
    syncSearchValue('');
    runSearch('');
    const el = searchTypingEl();
    if (el) el.focus();
  }

  /* 打开搜索：宽屏直接用顶栏输入框；窄屏展开浮窗并聚焦浮窗内的输入框。
     空查询也要展开——窄屏没有常驻输入框，不展开就没地方打字。 */
  function openSearch() {
    const el = searchTypingEl();
    renderSearchPanel();
    if (el) {
      el.focus();
      if (el.select) el.select();
      if (searchState.q && !searchState.items.length) runSearch(searchState.q);
    }
  }

  // 键盘导航：两个输入框共用一套
  function searchKeydown(e) {
    if (e.key === 'Escape') {
      closeSearch();
      if (e.currentTarget && e.currentTarget.blur) e.currentTarget.blur();
      return;
    }
    const el = e.currentTarget;
    if (!searchState.open) {
      if (e.key === 'Enter' && el && el.value.trim()) runSearch(el.value.trim());
      return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); setSearchActive(searchState.active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSearchActive(searchState.active - 1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (searchState.active >= 0) openSearchResult(searchState.items[searchState.active]);
      else if (searchState.items.length) openSearchResult(searchState.items[0]);
    }
  }

  function initSearch() {
    const { input, clear, toggle, spInput, spClear, list, veil, spWrap } = searchEls();
    if (!input) return;

    [input, spInput].forEach(el => {
      if (!el) return;
      el.setAttribute('aria-controls', 'searchPanel');
      el.addEventListener('input', onSearchInput);
      el.addEventListener('keydown', searchKeydown);
      el.addEventListener('focus', () => {
        // 已有查询词时重新展开（点回输入框不该丢掉上次结果）
        if (el.value.trim()) {
          if (!searchState.items.length) runSearch(el.value.trim());
          else renderSearchPanel();
        }
      });
      el.setAttribute('aria-expanded', 'false');
    });
    if (toggle) {
      toggle.addEventListener('click', e => {
        e.stopPropagation();
        if (searchState.open) { closeSearch(); return; }
        toggle.setAttribute('aria-expanded', 'true');
        openSearch();
      });
    }
    if (clear) clear.addEventListener('click', clearSearchInput);
    if (spClear) spClear.addEventListener('click', clearSearchInput);
    if (list) {
      list.addEventListener('click', e => {
        const el = e.target.closest ? e.target.closest('.sr-item') : null;
        if (!el) return;
        const i = parseInt(el.dataset.idx, 10);
        openSearchResult(searchState.items[i]);
      });
      // mousemove 而不是 mouseover：滚动经过时不该抢走键盘选择
      list.addEventListener('mousemove', e => {
        const el = e.target.closest ? e.target.closest('.sr-item') : null;
        if (!el) return;
        const i = parseInt(el.dataset.idx, 10);
        if (i !== searchState.active) setSearchActive(i);
      });
    }
    if (veil) veil.addEventListener('click', closeSearch);
    // Esc 关闭（焦点可能已不在输入框上）
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && searchState.open) closeSearch();
    });
    // 转屏 / 改窗口大小：输入框在「顶栏内联」与「浮窗内」之间搬家，
    // 把已输入的内容和已打开的面板状态一起带过去，不让用户重打一遍。
    if (window.matchMedia) {
      const mq = window.matchMedia(SEARCH_NARROW);
      const onNarrowChange = () => {
        if (spWrap) spWrap.hidden = !searchNarrow() || !searchState.open;
        syncSearchValue(searchState.q || '');
        if (searchState.open) {
          const el = searchTypingEl();
          if (el) el.focus();
        }
      };
      if (mq.addEventListener) mq.addEventListener('change', onNarrowChange);
      else if (mq.addListener) mq.addListener(onNarrowChange);
    }
  }


  // 站级默认标志语：仅在作品完全没有 slogan 字段时兜底，不再借用任何单本作品的书摘
  const DEFAULT_SLOGAN = '「每一个故事，都值得被读完。」';

  /* 底部标志语渲染：
     - slogan 是字符串 → 按作者设定显示；显式空串表示「本作不要底下这行」，隐藏该元素
     - slogan 字段缺失（早期数据）→ 回退站级默认语
     这样既不把某本书的语录当成全站默认，也给了作者「留白」的表达方式。 */
  function applySlogan(el, w) {
    if (!el) return;
    const has = w && typeof w.slogan === 'string';
    const s = has ? w.slogan.trim() : '';
    if (has && !s) { el.textContent = ''; el.style.display = 'none'; return; }
    el.style.display = '';
    el.textContent = s || DEFAULT_SLOGAN;
  }

  /* ---------- 详情页「继续阅读」按钮：长文本不换行、末尾淡出 ----------
     章节名 + 副标题拼起来很容易超长，旧实现会让按钮里的文字折成两行、把整行按钮撑高。
     现在：按钮宽度受 CSS 限制（桌面 / 移动端各一套上限），文字强制单行；
     只有真正溢出时才加 .is-overflow，用 mask 把末尾淡出，未溢出时不会淡化正常文字。 */
  function setContinueLabel(txt) {
    const lab = $('continueBtnLabel');
    if (lab) { lab.textContent = txt; return; }
    const btn = $('continueBtn');          // 兜底：结构被改动时退回直接设文本
    if (btn) btn.textContent = txt;
  }
  function fitContinueBtn() {
    const btn = $('continueBtn'), lab = $('continueBtnLabel');
    if (!btn || !lab) return;
    if (btn.style.display === 'none') { lab.classList.remove('is-overflow'); return; }
    lab.classList.remove('is-overflow');   // 先去掉遮罩再量真实宽度
    if (lab.scrollWidth > lab.clientWidth + 1) lab.classList.add('is-overflow');
  }

  /* 把顶栏实际高度写进 --topbar-h。
     公告小窗是 position: fixed，靠一个硬编码的 top 值避让顶栏；顶栏在窄屏会
     换行、在作品页还会因为长书名再高一档，硬编码值就会让小窗压住内容。
     这里量一次真实高度交给 CSS，比在小窗那边猜数字可靠。

     顺带量 --ann-h：手机上公告小窗是顶栏下方一条 370×34 的固定窄条，它浮在正文
     之上，会盖住 hero 那行「IMMERSIVE READER」（实测窄条 73~107、eyebrow 99~117，
     重叠 8px）。所以窄屏给 .wrap 留出这条的高度，正文从窄条下面开始排。 */
  function syncTopbarHeight() {
    const tb = $('mainTopbar');
    const h = tb ? Math.round(tb.getBoundingClientRect().height) : 0;
    if (h) document.documentElement.style.setProperty('--topbar-h', h + 'px');
    const aw = $('annWidget');
    const visible = aw && getComputedStyle(aw).display !== 'none';
    const ah = visible ? Math.round(aw.getBoundingClientRect().height) : 0;
    document.documentElement.style.setProperty('--ann-h', (visible ? ah + 10 : 0) + 'px');
  }

  function renderDetail(workId) {
    if (workId) selectWork(workId);
    $('detailCover').className = 'book-cover book-cover--' + cssIdent(D.id);
    if (D.cover && D.cover.kind === 'image' && D.cover.image) {
      const u = safeUrl(D.cover.image);
      $('detailCover').style.background = u ? `center / cover no-repeat url('${u}')` : '';
    } else if (D.cover && safeBgCss(D.cover.css)) {
      $('detailCover').style.background = safeBgCss(D.cover.css);
    } else {
      $('detailCover').style.background = '';
    }
    // 封面文字：有文字依文字；显式空串移除标题；未设置回退书名（与编辑页一致）
    $('detailCover').innerHTML = coverCrestHTML(D);
    $('detailTitle').textContent = D.title;
    // 顶部小标签：按实际章节数生成（原先是写死的 "Long Novel"，短篇集也会被标成长篇）
    const kick = $('detailKicker');
    if (kick) {
      const n = (D.chapters && D.chapters.length) || 0;
      kick.textContent = n ? (n + (n === 1 ? ' CHAPTER' : ' CHAPTERS')) : '';
    }
    // 作者名可点：进入该作者的「作者主页」（作品罗列 + 书页层叠）
    $('detailBy').innerHTML = '作者 · <a class="by-author" href="#" data-pen="' + escapeAttr(D.author)
      + '" onclick="event.preventDefault();Reader.goAuthor(this.dataset.pen)" title="查看作者主页">'
      + escapeHtml(D.author) + '</a>';
    $('detailDesc').textContent = D.desc;
    const ds = $('detailStatus');
    ds.textContent = statusLabel(D);
    ds.className = 'status-badge ' + (D.status === 'finished' ? 'done' : 'ongoing');
    const dm = $('detailModified');
    if (dm) {
      // 最后修改时间旁展示该作品最初创建者的用户名（creator 由服务端写入/守护）
      const segs = [];
      if (D.lastModified) segs.push('最后修改 · ' + D.lastModified);
      if (D.creator) segs.push('创建者 · ' + D.creator);
      dm.textContent = segs.join('　·　');
    }
    // 底部标志语：优先用本作品自定义 slogan，否则回退默认语
    applySlogan($('detailFooter'), D);
    // meta 是「分类 · 标签」这类自由文本（作者可自填），必须逐段转义
    $('detailTags').innerHTML = String(D.meta || '').split(' · ')
      .filter(t => t.trim() !== '')
      .map(t => `<span class="tag">${html(t)}</span>`).join('');
    renderRatingBlock();   // 渲染评分展示 + 管理员/开放模式下的评分控件
    $('tocCount').textContent = '共 ' + D.chapters.length + ' 章';

    const saved = getProgress(D.id);
    $('continueBtn').style.display = saved ? 'inline-block' : 'none';
    if (saved) {
      const ch = D.chapters[saved - 1];
      if (ch) {
        let txt = '继续 · ' + (ch.title || ('第' + num2cn(saved) + '章'));
        if (ch.subtitle) txt += ' · ' + ch.subtitle;
        setContinueLabel(txt);
      }
    }
    fitContinueBtn();

    // 目录项即章节子页的真实链接（/work/<id>/<n>）：可复制、可新开标签、可被搜索引擎抓取；
    // 普通左键点击仍走站内无刷新切换，修饰键/中键交给浏览器开新标签。
    $('tocList').innerHTML = D.chapters.map(c => `
      <a class="toc-item ${c.index === saved ? 'reading' : ''}" href="${attr(workPath(D.id, c.index))}" onclick="return Reader.chapterLink(event, ${Number(c.index) || 0})">
        <div class="num">${pad2(Number(c.index) || 0)}</div>
        <div class="ti-body">
          <div class="ti-t">${html(c.title)}${c.subtitle ? ' · ' + html(c.subtitle) : ''}</div>
          <div class="ti-s">${Number(c.paraCount) || 0} 段 · 约 ${estWords(c)} 字</div>
        </div>
        <div class="ti-read">${c.index === saved ? '在读 ›' : '阅读 ›'}</div>
      </a>`).join('');
    renderComments();    // 评论区（数据随 /api/data 下发，按时间排序）
    // 标签标题 = 作品子页标题。仅当真的处于 /work/ 子页路由时才覆盖：
    // init() 在首页也会调用 renderDetail 刷新「编辑」按钮显隐，此前会把
    // 标签页标题错误改成 D（默认第一部作品，如《夏之妖》·作者）。
    if (/^\/work\//.test(currentPath())) setDocTitle(D, 0);
    syncAdminUI();   // 视图渲染后按当前作品重算「编辑作品」入口显隐
  }
  function estWords(c) {
    const n = (typeof c.charCount === 'number') ? c.charCount
                : (c.paras ? c.paras.reduce((s, p) => s + p.length, 0) : 0);
    return n > 999 ? (n / 1000).toFixed(1) + 'k' : n;
  }
  /* ---------- 评论区 ---------- */
  // 评论随 /api/data 下发（服务端从独立文件注入），本机不做缓存，始终以服务端为准。
  function renderComments() {
    const el = document.getElementById('commentSection');
    if (!el) return;
    const list = ((D && D.comments) ? D.comments : []).slice();
    // 按时间排序：最新发表的排在最前
    list.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
    const me = AUTH.username;
    const isInitial = AUTH.role === 'initial';
    let html = `<div class="cmt-head"><span>评论</span><div class="rule"></div><div class="count">${list.length} 条</div></div>`;
    if (!me) {
      html += `<div class="cmt-login">登录后即可发表评论</div>`;
    } else {
      html += `<div class="cmt-form">`
        + `<textarea id="cmtInput" class="cmt-input" rows="3" maxlength="500" placeholder="写下你的想法…"></textarea>`
        + `<div class="cmt-form-actions"><span class="cmt-tip">以 ${escapeHtml(me)} 的身份发表 · 最多 500 字</span>`
        + `<button type="button" class="btn primary" onclick="Reader.submitComment()">发表评论</button></div>`
        + `</div>`;
    }
    if (!list.length) {
      html += `<div class="cmt-empty">还没有评论，来说两句吧。</div>`;
    } else {
      html += `<div class="cmt-list">` + list.map(c => {
        const canDel = (me && c.user === me) || isInitial;
        const who = (D && D.creator && c.user === D.creator) ? c.user + ' · 创建者' : c.user;
        return `<div class="cmt-item">`
          + `<div class="cmt-item-head"><span class="cmt-user">${escapeHtml(who)}</span>`
          + `<span class="cmt-ts">${escapeHtml(c.ts || '')}</span>`
          + (canDel ? `<button type="button" class="cmt-del" onclick="Reader.deleteComment('${escapeHtml(c.id || '')}')">删除</button>` : '')
          + `</div><div class="cmt-text">${escapeHtml(c.text || '')}</div></div>`;
      }).join('') + `</div>`;
    }
    el.innerHTML = html;
  }
  // 发表评论（仅已登录账号；游客不发请求）
  async function submitComment() {
    if (!AUTH.username) { flashAdmin('请先登录后再评论'); return; }
    if (!D || !D.id) return;
    const el = document.getElementById('cmtInput');
    const text = ((el && el.value) || '').trim();
    if (!text) { flashAdmin('评论内容不能为空'); return; }
    const res = await SKD.addComment(D.id, text);
    if (!res || !res.ok) {
      flashAdmin(res && res.status === 403 ? '请先登录后再评论'
        : (res && res.status === 400 ? '评论为空或超出 500 字' : '评论发表失败'));
      return;
    }
    if (el) el.value = '';
    D.comments = res.comments || [];
    renderComments();
    flashAdmin('评论已发表 ✓');
  }
  // 删除评论：本人删自己的，初始管理员可删任意一条；其余服务端 403
  async function deleteComment(cid) {
    if (!AUTH.username) { flashAdmin('请先登录'); return; }
    if (!D || !D.id || !cid) return;
    const res = await SKD.delComment(D.id, cid);
    if (!res || !res.ok) {
      flashAdmin(res && res.status === 403 ? '你没有删除这条评论的权限' : '删除失败');
      return;
    }
    D.comments = res.comments || [];
    renderComments();
    flashAdmin('评论已删除');
  }

  /* ---------- 评分展示 + 控件 ---------- */
  // 详情页评分区：展示当前平均分；管理员或开放模式下显示 1-10 评分按钮
  /* ---------- 评分展示 + 控件 ---------- */
  // 评分主体 = 已注册账号：每个账号对同一作品只能评分一次，游客（未登录）不可评分。
  // 服务端以 raters["u:<username>"] 记录，本函数据此判断「我是否已评」。
  function myRating(w) {
    const un = (window.AUTH && AUTH.username) || '';
    if (!un || !w || !w.raters) return null;
    const v = w.raters['u:' + un];
    return (v == null) ? null : Number(v);
  }
  // 详情页评分区：展示平均分；未登录提示登录，已登录显示 1-10 按钮（已评者当前分高亮，可修改）
  function renderRatingBlock() {
    const el = $('detailRating');
    if (!el) return;
    const { avg, count } = ratingAvg(D);
    const mine = myRating(D);            // 本账号对该作品的评分（未评 / 未登录为 null）
    const loggedIn = !!AUTH.username;
    let html = `<div class="dr-score">`;
    if (count === 0) {
      html += `<span class="dr-avg none">★ 暂无评分</span>`;
    } else {
      html += `<span class="dr-avg">★ ${avg.toFixed(1)}</span><span class="dr-count">${count} 人评分</span>`;
    }
    html += `</div>`;
    html += `<div class="dr-input">`;
    if (!loggedIn) {
      // 游客：不提供评分按钮，引导登录
      html += `<span class="dr-tip">登录后即可评分（每个账号限评一次）</span>`;
    } else {
      // 已登录（未评 / 已评均可提交）：已评时当前分高亮，可点其他分修改
      html += `<span class="dr-label">${mine != null ? '你已评：' : '评分：'}</span>`;
      if (mine != null) html += `<span class="dr-mine">${mine} 分</span>`;
      html += `<div class="rate-btns">`;
      for (let s = 1; s <= 10; s++) {
        const sel = (mine === s) ? ' selected' : '';
        html += `<button type="button" class="rate-btn${sel}" data-score="${s}" onclick="Reader.rateCurrent(${s})">${s}</button>`;
      }
      html += `</div>`;
      html += `<span class="dr-tip">${mine != null ? '可重新点选修改你的评分' : '每个账号限一人次，评后可修改'}</span>`;
    }
    // 仅初始管理员：在评分控件旁提供「清空评分」按钮（清空后所有账号可重新评分）
    if (AUTH.role === 'initial') {
      html += `<button type="button" class="rate-clear-btn" onclick="Reader.clearCurrentRating()">清空评分</button>`;
    }
    html += `</div>`;
    el.innerHTML = html;
  }

  // 提交/修改评分（所有访客可调用；携带本终端 deviceId，服务端按终端覆盖旧分）
  // 提交/修改评分：仅已登录账号可用，每账号只计一人次，可随时修改自己的分数。
  async function rateCurrent(score) {
    if (!AUTH.username) { flashAdmin('请先登录后再评分'); return; }
    const prev = myRating(D);   // 修改前自己的分数（null = 首评）
    if (prev === score) { flashAdmin('你已评为 ' + score + ' 分'); return; }
    const res = await SKD.rateWork(D.id, score);
    if (!res || !res.ok) {
      flashAdmin(res && res.status === 403 ? '请先登录后再评分' : '评分失败');
      return;
    }
    // 立即更新本地数据模型（下次轮询也会同步）
    D.ratingSum = res.sum != null ? res.sum : Math.round((res.avg || 0) * (res.count || 0));
    D.ratingCount = res.count || 0;
    if (res.ratingEpoch != null) D.ratingEpoch = res.ratingEpoch;
    if (!D.raters) D.raters = {};
    D.raters['u:' + AUTH.username] = score;   // 立即反映「我已评 / 改后分数」
    renderRatingBlock();
    renderShelf();   // 同步刷新书架上的评分展示
    flashAdmin(prev != null ? ('评分已改为 ' + score + ' 分 ✓') : ('已评分 ' + score + ' 分 ✓'));
  }
  // 清空当前作品的全部评分（仅管理员）
  async function clearCurrentRating() {
    if (AUTH.role !== 'initial') { flashAdmin('仅初始管理员可清空评分'); return; }
    const res = await SKD.clearRating(D.id);
    if (!res || !res.ok) {
      flashAdmin('清空失败' + (res && res.status === 403 ? '（仅初始管理员可操作）' : ''));
      return;
    }
    // 立即更新本地数据模型（下次轮询也会同步）
    D.ratingSum = 0;
    D.ratingCount = 0;
    D.raters = {};   // 清空后所有账号（含本人）可重新评分
    if (res.ratingEpoch != null) D.ratingEpoch = res.ratingEpoch;
    unmarkRated(D.id);   // 清理历史遗留的本机评分锁
    renderRatingBlock();
    renderShelf();   // 同步刷新书架上的评分展示
    flashAdmin('评分已清空 ✓（所有终端重获评分权）');
  }

  /* ---------- 创作后台：评分明细 + 修改记录 ---------- */
  // 权限与服务端一致：初始管理员看全部作品；认证作者只看本部（creator==本人 或 author==本人笔名）
  const DASH_ACTION = { create: '新建', edit: '编辑', delete: '删除', rate: '评分', 'rate-clear': '清空评分' };

  function openDashboard() {
    const m = $('dashMask');
    if (!m) return;
    m.style.display = 'flex';
    loadDashboard();
  }
  function closeDashboard(ev) {
    // 仅点击遮罩本体才关闭，点面板内部不关
    if (ev && ev.target && ev.target.id !== 'dashMask') return;
    const m = $('dashMask');
    if (m) m.style.display = 'none';
  }
  async function loadDashboard() {
    const body = $('dashBody');
    if (!body) return;
    body.innerHTML = '<div class="device-loading">加载中…</div>';
    const res = await SKD.dashboard();
    if (!res || res.ok !== true) {
      body.innerHTML = '<div class="device-loading">' +
        (res && res.status === 403 ? '无查看权限（需初始管理员或已关联作者身份）' : '加载失败，请重试') +
        '</div>';
      return;
    }
    const works = res.works || [];
    const changes = res.changes || [];
    const totalVotes = works.reduce((a, w) => a + (w.rating ? w.rating.count : 0), 0);
    const sumAll = works.reduce((a, w) => a + (w.rating ? w.rating.sum : 0), 0);
    const avgAll = totalVotes ? (sumAll / totalVotes) : 0;
    const scopeTxt = res.scope === 'all' ? '全部作品（初始管理员）' : '我关联的作品';

    let html = '<div class="dash-summary">' +
      '<span><b>' + works.length + '</b> 部作品</span>' +
      '<span><b>' + totalVotes + '</b> 条评分</span>' +
      '<span>均分 <b>' + avgAll.toFixed(1) + '</b></span>' +
      '<span class="dash-scope">' + escapeHtml(scopeTxt) + '</span>' +
      '</div>';

    // ---- 评分 ----
    html += '<div class="dash-sec"><div class="dash-sec-h">作品评分</div>';
    if (!works.length) {
      html += '<div class="dash-empty">暂无可查看的作品</div>';
    } else {
      for (const w of works) {
        const r = w.rating || {};
        const cnt = r.count || 0;
        const avg = cnt ? (r.sum / cnt) : 0;
        html += '<div class="dash-row">';
        html += '<div class="dash-row-h">' +
          '<span class="dash-wt">' + escapeHtml(w.title) + '</span>' +
          (cnt ? '<span class="dash-star">★ ' + avg.toFixed(1) + '</span><span class="dash-cnt">' + cnt + ' 人</span>'
               : '<span class="dash-none">暂无评分</span>') +
          '</div>';
        html += '<div class="dash-meta">作者 ' + escapeHtml(w.author || '—') +
          ' · 创建者 ' + escapeHtml(w.creator || '—') +
          (w.lastModified ? ' · 最后修改 ' + escapeHtml(w.lastModified) : '') + '</div>';
        if (cnt) {
          html += '<details class="dash-details"><summary>评分明细（' + cnt + '）</summary><div class="dash-raters">';
          for (const rt of (r.raters || [])) {
            html += '<span class="dash-chip ' + (rt.kind === 'user' ? 'is-user' : 'is-guest') + '">' +
              escapeHtml(rt.label) + ' <b>' + rt.score + '</b></span>';
          }
          html += '</div></details>';
        }
        html += '</div>';
      }
    }
    html += '</div>';

    // ---- 修改记录（仅初始管理员：服务端对作者侧返回空数组，这里也不再渲染标题） ----
    // 作者后台只看本部作品的评分明细；修改记录含操作人账号与全站增删改，属运维审计信息。
    if (res.scope === 'all') {
      html += '<div class="dash-sec"><div class="dash-sec-h">修改记录' +
        (changes.length ? '（近 ' + changes.length + ' 条）' : '') + '</div>';
      if (!changes.length) {
        html += '<div class="dash-empty">暂无修改记录（此后每次保存 / 评分都会记录）</div>';
      } else {
        html += '<div class="dash-log">';
        for (const c of changes) {
          const act = DASH_ACTION[c.action] || c.action || '改动';
          html += '<div class="dash-log-i">' +
            '<span class="dash-t">' + escapeHtml(c.ts || '') + '</span>' +
            '<span class="dash-u">' + escapeHtml(c.user || '') + '</span>' +
            '<span class="dash-a act-' + escapeHtml(c.action || '') + '">' + escapeHtml(act) + '</span>' +
            '<span class="dash-w">' + escapeHtml(c.title || c.work_id || '') + '</span>' +
            (c.detail ? '<span class="dash-d">' + escapeHtml(c.detail) + '</span>' : '') +
            '</div>';
        }
        html += '</div>';
      }
      html += '</div>';
    }

    html += '<div class="dash-foot">更新于 ' + escapeHtml(res.generated_at || '') + '</div>';
    body.innerHTML = html;
    const sub2 = $('dashSub');
    if (sub2) {
      sub2.textContent = res.scope === 'all'
        ? ('评分与修改记录 · ' + scopeTxt)
        : ('评分明细 · ' + scopeTxt);
    }
  }

  /* ---------- 阅读器渲染 ---------- */
  const SCENE = /^…+$|^\.{4,}$|^—+$/;
  // 按需加载某本正文并缓存：阅读端点开某作品才拉其正文，首屏不下载
  async function ensureContent(workId) {
    if (!workId || window.NOVEL_CONTENT[workId]) return;
    const ct = await SKD.getContent(workId);
    if (ct && Array.isArray(ct)) window.NOVEL_CONTENT[workId] = ct;
  }
  async function renderReader(idx) {
    stopTTS();   // 切章/重渲染后段落元素会重建：朗读必须停止，避免高亮失效
    await ensureContent(curWorkId);          // 按需加载本章所属作品正文
    const allParas = window.NOVEL_CONTENT[curWorkId];
    const c = D.chapters.find(x => x.index === idx);
    if (!c) return;
    const chapParas = (allParas && allParas[idx - 1]) ? allParas[idx - 1] : [];
    curChapter = idx;
    setProgress(curWorkId, idx);   // 按作品分别记录在读章节

    $('chNum').textContent = 'Chapter ' + pad2(idx);
    $('chTitle').textContent = c.title;
    $('chSub').textContent = c.subtitle || '';
    $('chSub').style.display = c.subtitle ? 'block' : 'none';
    $('rtBook').textContent = D.title;     // 左上角显示当前小说标题
    $('rtChapter').textContent = c.title;
    // 阅读器顶部封面：与书架/详情页同步（图片 / 渐变 css / 预设渐变），封面文字尊重「移除文字」
    const rc = $('readerCover');
    if (rc) {
      if (D.cover && D.cover.kind === 'image' && D.cover.image) {
        const u = safeUrl(D.cover.image);
        rc.style.background = u ? `center / cover no-repeat url('${u}')` : '';
      } else if (D.cover && safeBgCss(D.cover.css)) {
        rc.style.background = safeBgCss(D.cover.css);
      } else {
        rc.style.background = '';
      }
      rc.innerHTML = coverCrestHTML(D);
    }
    // 阅读器底部：显示本书设定的「下方标志语」，未设置则回退默认语
    applySlogan($('readerFooter'), D);

    let firstDone = false;
    $('readerContent').innerHTML = chapParas.map(p => {
      const t = p.trim();
      if (SCENE.test(t)) return `<p class="scene-break">◆ ◆ ◆</p>`;
      // 视角标签（如「苏钥视角」）：渲染为居中的小标签分隔，而非正文
      const pov = t.match(/^@@POV:(.+?)@@$/);
      if (pov) return `<p class="pov-break">— ${escapeHtml(pov[1])} —</p>`;
      let cls = '';
      if (!firstDone && t.length > 6) { cls = 'first-para'; firstDone = true; }
      return `<p class="${cls}">${escapeHtml(t)}</p>`;
    }).join('');

    // 上下章导航
    const prev = D.chapters.find(x => x.index === idx - 1);
    const next = D.chapters.find(x => x.index === idx + 1);
    $('btnPrev').disabled = !prev;
    $('btnNext').disabled = !next;
    $('prevTitle').textContent = prev ? prev.title : '已是首章';
    $('nextTitle').textContent = next ? next.title : '已是末章';

    buildDrawer(idx);
    updateProgress();
    setDocTitle(D, idx);   // 标签标题 = 章节子页标题
    syncAdminUI();   // 视图渲染后按当前作品重算「编辑作品」入口显隐
  }
  function escapeHtml(s) {
    // 容错：null/undefined 与对象（如 {penName,...}）也安全，避免 .replace 抛错中断渲染
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escapeAttr(s) { return escapeHtml(s).replace(/"/g, '&quot;'); }

  /* ---------- 听书（TTS 朗读） ----------
     使用浏览器原生 SpeechSynthesis，不依赖后端与网络。
     - 逐段朗读当前章节，高亮当前段并滚动跟随
     - 播放/暂停、语速循环切换、停止
     - 切章 / 离开阅读视图自动停止
     - 移动端要点（2026-10-28 修复，此前"点了没反应"）：
       1) 反馈一律走 showSyncToast（固定挂在视口底部）。旧代码用 flashAdmin，而它把提示
          塞进 #mainTopbar —— 阅读视图把顶栏 display:none，等于所有错误提示都看不见。
       2) 安卓 Chrome 的 TTS 引擎异步初始化，getVoices() 首调常为空；系统没装中文语音时
          speak() 会静默失败。这里主动挑 zh 语音 + 看门狗重试，失败时把 error code 显示出来。
       3) 安卓上 cancel() 紧跟 speak() 有竞态，会吞掉第一次朗读；watchdog 兜底重试。
       4) iOS 首次 speak 必须在用户手势内，因此 ttsEntry 保持同步调用链（不要 async/await）。 */
  const TTS_SPEEDS = [0.8, 1, 1.25, 1.5, 2];
  const TTS_LS_SPEED = 'skd_tts_speed';
  const tts = {
    on: false, paused: false, idx: 0, paras: [], speed: 1,
    keepAlive: null, voice: null, watchdog: null, retry: 0, runId: 0
  };
  (function () {
    let s = 1;
    try { s = parseFloat(localStorage.getItem(TTS_LS_SPEED)); } catch (e) {}
    tts.speed = TTS_SPEEDS.includes(s) ? s : 1;
  })();
  function ttsSupported() {
    return typeof window.speechSynthesis !== 'undefined' && typeof window.SpeechSynthesisUtterance !== 'undefined';
  }
  // 挑一个中文语音：优先本地 zh-CN，其次任意 zh，再次 null（交给引擎默认）
  function ttsPickVoice() {
    if (!ttsSupported()) return null;
    let vs = [];
    try { vs = window.speechSynthesis.getVoices() || []; } catch (e) {}
    if (!vs.length) return null;          // 引擎未就绪，watchdog 会重试
    const zh = vs.filter(v =>
      /^(zh|cmn)/i.test(v.lang || '') || /中文|普通话|国語|Chinese|Mandarin|Chinese\s*\(/i.test(v.name || ''));
    const v = zh.find(x => /zh[-_]?(cn|hans)/i.test(x.lang || '') && x.localService)
           || zh.find(x => /zh[-_]?(cn|hans)/i.test(x.lang || ''))
           || zh[0] || null;
    tts.voice = v;
    return v;
  }
  // Chrome 首调 getVoices() 为空，需等 voiceschanged；提前预热一次
  function ttsWarmVoices() {
    if (!ttsSupported()) return;
    ttsPickVoice();
    try {
      window.speechSynthesis.addEventListener('voiceschanged', () => { tts.voice = null; ttsPickVoice(); });
    } catch (e) {}
  }
  function ttsCollectParas() {
    const out = [];
    document.querySelectorAll('#readerContent p').forEach(p => {
      const t = (p.textContent || '').trim();
      if (t) out.push({ el: p, text: t });
    });
    return out;
  }
  function ttsUpdateBar() {
    const bar = $('ttsBar'), play = $('ttsPlayBtn'), info = $('ttsInfo'), sp = $('ttsSpeedBtn');
    if (bar) bar.style.display = tts.on ? 'flex' : 'none';
    if (play) play.textContent = tts.paused ? '▶' : '⏸';
    if (info) info.textContent = tts.on
      ? ('朗读中 · 第 ' + (tts.idx + 1) + '/' + tts.paras.length + ' 段' + (tts.paused ? '（已暂停）' : ''))
      : '';
    if (sp) sp.textContent = tts.speed.toFixed(1) + '×';
    const entry = $('ttsEntryBtn');
    if (entry) entry.classList.toggle('active', tts.on);
    const mi = $('rtMenuTts');
    if (mi) {
      mi.classList.toggle('active', tts.on);
      const lb = mi.querySelector('.rt-menu-label');
      if (lb) lb.textContent = tts.on ? (tts.paused ? '继续朗读' : '暂停朗读') : '听书 · 朗读本章';
    }
  }
  function ttsHighlight(i) {
    tts.paras.forEach((p, j) => p.el.classList.toggle('tts-active', j === i));
    const cur = tts.paras[i];
    // 部分旧版 WebView 没有 scrollIntoView(options)，缺了也不能影响朗读本身
    if (cur && cur.el && typeof cur.el.scrollIntoView === 'function') {
      try { cur.el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
    }
  }
  // 看门狗：speak 之后 1.2s 仍无声音且不在排队 → 重试两次，再不行就把原因告诉用户
  function ttsWatchdog(i) {
    clearTimeout(tts.watchdog);
    const run = tts.runId;
    tts.watchdog = setTimeout(() => {
      if (run !== tts.runId || !tts.on || tts.paused) return;
      if (document.hidden) return;                 // 后台被冻结，不算失败
      const ss = window.speechSynthesis;
      if (ss.speaking || ss.pending) return;       // 正常在念
      if (tts.retry < 2) { tts.retry++; ttsSpeak(i); return; }
      stopTTS();
      showSyncToast('朗读没有出声：系统可能缺少中文语音引擎。安卓可在「设置 · 语言与输入 · 文字转语音」里安装中文语音包；iOS 请检查侧边静音键与媒体音量。');
    }, 1200);
  }
  function ttsSpeak(i) {
    if (!tts.on || i >= tts.paras.length) { if (tts.on) stopTTS(); return; }
    tts.idx = i;
    ttsHighlight(i);
    ttsUpdateBar();
    const run = ++tts.runId;
    const u = new SpeechSynthesisUtterance(tts.paras[i].text);
    u.lang = 'zh-CN';
    u.rate = tts.speed;
    u.pitch = 1;
    u.volume = 1;
    const v = tts.voice || ttsPickVoice();
    if (v) { u.voice = v; if (v.lang) u.lang = v.lang; }
    u.onstart = () => { tts.retry = 0; };
    u.onend = () => { if (run === tts.runId && tts.on && !tts.paused) ttsSpeak(i + 1); };
    u.onerror = (ev) => {
      if (run !== tts.runId || !tts.on) return;
      const code = (ev && ev.error) || 'unknown';
      if (code === 'interrupted' || code === 'canceled') return;   // 正常取消，不算失败
      if (tts.retry < 2 && /not-allowed|synthesis-failed|audio-busy|network/.test(code)) {
        tts.retry++;
        setTimeout(() => { if (run === tts.runId && tts.on && !tts.paused) ttsSpeak(i); }, 240);
        return;
      }
      stopTTS();
      showSyncToast(code === 'not-allowed'
        ? '浏览器拦住了语音播放：请先在页面上轻点一下，再点「听书」'
        : '朗读失败（' + code + '）：请在系统里安装中文语音包后重试');
    };
    try {
      window.speechSynthesis.speak(u);
    } catch (e) {
      stopTTS();
      showSyncToast('朗读未能启动：' + ((e && e.message) || '浏览器拒绝了语音请求'));
      return;
    }
    ttsWatchdog(i);
  }
  // Chrome 切后台播放超 15 秒会静默暂停：定时 resume 保活
  function ttsStartKeepAlive() {
    if (tts.keepAlive) clearInterval(tts.keepAlive);
    tts.keepAlive = setInterval(() => {
      if (tts.on && !tts.paused && !document.hidden && window.speechSynthesis.speaking) {
        try { window.speechSynthesis.pause(); window.speechSynthesis.resume(); } catch (e) {}
      }
    }, 10000);
  }
  function startTTS() {
    if (!ttsSupported()) {
      showSyncToast('当前浏览器不支持语音朗读，建议用 Chrome 或 Safari 打开');
      return;
    }
    tts.paras = ttsCollectParas();
    if (!tts.paras.length) {
      showSyncToast('本章还没有可朗读的正文');
      return;
    }
    try { window.speechSynthesis.cancel(); } catch (e) {}
    tts.on = true; tts.paused = false; tts.retry = 0;
    ttsStartKeepAlive();
    ttsSpeak(0);
    ttsUpdateBar();
    showSyncToast('开始朗读 · 本章共 ' + tts.paras.length + ' 段');
  }
  function stopTTS() {
    tts.on = false; tts.paused = false;
    tts.runId++;                       // 让所有在途回调 / 看门狗失效
    clearTimeout(tts.watchdog);
    if (tts.keepAlive) { clearInterval(tts.keepAlive); tts.keepAlive = null; }
    try { window.speechSynthesis.cancel(); } catch (e) {}
    tts.paras.forEach(p => p.el.classList.remove('tts-active'));
    ttsUpdateBar();
  }
  // 注意：保持同步（不加 async/await），iOS 要求 speak 落在用户手势内
  function ttsEntry() {
    if (tts.on) { ttsToggle(); return; }   // 已在朗读 → 变为播放/暂停
    startTTS();
  }
  function ttsToggle() {
    if (!tts.on) { startTTS(); return; }
    const ss = window.speechSynthesis;
    if (tts.paused) {
      tts.paused = false;
      try { ss.resume(); } catch (e) {}
      ttsUpdateBar();
      // 安卓上 resume() 常常无效：300ms 后仍没声音就重读当前段
      const run = tts.runId;
      setTimeout(() => {
        if (run !== tts.runId || !tts.on || tts.paused) return;
        if (!ss.speaking && !ss.pending) { tts.retry = 0; ttsSpeak(tts.idx); }
      }, 320);
    } else {
      tts.paused = true;
      try { ss.pause(); } catch (e) {}
      ttsUpdateBar();
    }
  }
  function ttsSpeed() {
    const next = TTS_SPEEDS[(TTS_SPEEDS.indexOf(tts.speed) + 1) % TTS_SPEEDS.length];
    tts.speed = next;
    try { localStorage.setItem(TTS_LS_SPEED, String(next)); } catch (e) {}
    tts.retry = 0;
    if (tts.on && !tts.paused) ttsSpeak(tts.idx);   // 以新语速重读当前段
    ttsUpdateBar();
  }
  // 从后台切回前台：安卓会静默掐断朗读，这里续上
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !tts.on || tts.paused) return;
    const ss = window.speechSynthesis;
    if (!ss.speaking && !ss.pending) { tts.retry = 0; ttsSpeak(tts.idx); }
  });
  ttsWarmVoices();

  /* ---------- 评分 ---------- */
  // 注：曾有 RATING_OPEN「评分开放开关」，但服务端 /api/rate 早已强制登录，
  // 这个开关打开也不会放开任何权限，前端读完也没人用。已随 /api/rating-config 一并移除。
  // 评分聚合：ratingSum/ratingCount 累加，最终得分为平均值
  function ratingAvg(w) {
    const sum = Number(w.ratingSum) || 0;
    const cnt = Number(w.ratingCount) || 0;
    return { avg: cnt > 0 ? sum / cnt : 0, count: cnt };
  }
  // 书架卡片：封面下方的评分行
  function ratingHtml(w) {
    const { avg, count } = ratingAvg(w);
    if (count === 0) return `<div class="book-rating none">★ 暂无评分</div>`;
    return `<div class="book-rating">★ ${avg.toFixed(1)} <span class="rc">· ${count} 人评分</span></div>`;
  }
  // 本终端已评分记录（每终端对某作品限评一次，存于 localStorage）。
  // 结构：{ [workId]: { score, epoch } }，epoch 为该终端评分时服务端 ratingEpoch 值。
  // 服务端 ratingEpoch 在「清空评分」时 +1；轮询发现服务端 epoch 高于本机记录，即释放该锁（所有终端重获权限）。
  function getRatedMap() {
    let m = {};
    try { m = JSON.parse(localStorage.getItem(LS.rated) || '{}'); } catch (e) { m = {}; }
    // 兼容旧格式：{ [workId]: score(数字) } -> { [workId]: { score, epoch:0 } }
    let migrated = false;
    for (const k of Object.keys(m)) {
      if (typeof m[k] === 'number') { m[k] = { score: m[k], epoch: 0 }; migrated = true; }
    }
    if (migrated) localStorage.setItem(LS.rated, JSON.stringify(m));
    return m;
  }
  function hasRated(workId) { return Object.prototype.hasOwnProperty.call(getRatedMap(), workId); }
  // 本终端唯一设备标识：首次访问生成并持久化，用于服务端区分各终端的评分（支持修改而不重复计数）
  function getDeviceId() {
    let id = '';
    try { id = localStorage.getItem(LS.device) || ''; } catch (e) {}
    if (!id) {
      try {
        id = (window.crypto && crypto.randomUUID)
          ? crypto.randomUUID()
          : ('d' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
      } catch (e) {
        id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      }
      try { localStorage.setItem(LS.device, id); } catch (e) {}
    }
    return id;
  }
  function markRated(workId, score, epoch) {
    const m = getRatedMap();
    let ep = (typeof epoch === 'number') ? epoch : 0;
    if (typeof epoch !== 'number') {
      const w = (RAW.works || []).find(x => x.id === workId);
      ep = w ? (Number(w.ratingEpoch) || 0) : 0;
    }
    m[workId] = { score, epoch: ep };
    localStorage.setItem(LS.rated, JSON.stringify(m));
  }
  function unmarkRated(workId) {
    const m = getRatedMap();
    if (Object.prototype.hasOwnProperty.call(m, workId)) {
      delete m[workId];
      localStorage.setItem(LS.rated, JSON.stringify(m));
    }
  }
  // 轮询/初始化时比对服务端 ratingEpoch：高于本机记录则释放该作品的评分锁（清空后所有终端重获权限）
  function syncRatedLocks() {
    const m = getRatedMap();
    let changed = false;
    (RAW.works || []).forEach(w => {
      const id = w.id, sev = Number(w.ratingEpoch) || 0;
      if (m[id] && sev > (m[id].epoch || 0)) { delete m[id]; changed = true; }
    });
    if (changed) localStorage.setItem(LS.rated, JSON.stringify(m));
    return changed;
  }

  /* ---------- 侧边目录 ---------- */
  function buildDrawer(active) {
    $('drawerSub').textContent = D.title + ' · 共 ' + D.chapters.length + ' 章';
    $('drawerList').innerHTML = D.chapters.map(c => `
      <div class="drawer-item ${c.index === active ? 'active' : ''}" onclick="Reader.openChapter(${Number(c.index) || 0}, true)">
        <div class="di-num">${pad2(Number(c.index) || 0)}</div>
        <div>
          <div class="di-t">${html(c.title)}</div>
          <div class="di-s">${html(c.subtitle)}</div>
        </div>
      </div>`).join('');
  }
  function openDrawer() { $('drawer').classList.add('open'); $('drawerMask').classList.add('open'); }
  function closeDrawer() { $('drawer').classList.remove('open'); $('drawerMask').classList.remove('open'); }

  /* ---------- 进度条 ---------- */
  function updateProgress() {
    const shell = document.querySelector('.reader-shell');
    const h = document.documentElement.scrollHeight - window.innerHeight;
    const pct = h > 0 ? (window.scrollY / h) * 100 : 0;
    $('progressBar').style.width = Math.min(100, Math.max(0, pct)) + '%';
  }

  /* ---------- 设置面板 ---------- */
  function toggleSettings(e) {
    if (e) e.stopPropagation();
    closeRtMenu();
    $('settingsPop').classList.toggle('open');
  }

  /* ---------- 移动端「更多操作」浮窗 ----------
     窄屏（≤760px）时阅读器顶栏右侧的四个圆钮收进一个「⋯」按钮，点击弹出浮窗。
     桌面端该按钮由 CSS 隐藏，浮窗永不出现，行为与改动前完全一致。 */
  function rtMenuOpen() {
    const m = $('rtMenu'), b = $('rtMoreBtn');
    return !!(m && m.classList.contains('open') && b);
  }
  function closeRtMenu() {
    const m = $('rtMenu'), b = $('rtMoreBtn');
    if (m) m.classList.remove('open');
    if (b) b.setAttribute('aria-expanded', 'false');
  }
  function toggleRtMenu(e) {
    if (e) { e.stopPropagation(); }
    const m = $('rtMenu'), b = $('rtMoreBtn');
    if (!m || !b) return;
    const willOpen = !m.classList.contains('open');
    m.classList.toggle('open', willOpen);
    b.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    // 每次展开都重新对齐一次：顶栏高度 / 视口旋转后位置会变
    if (willOpen) syncRtMenu();
  }
  // 浮窗里的「编辑本章」跟随写权限显隐（与顶栏那个圆钮同条件）
  function syncRtMenu() {
    const src = $('editEntryBtn'), dst = $('rtMenuEdit');
    if (src && dst) {
      const show = src.style.display !== 'none';
      dst.style.display = show ? 'flex' : 'none';
    }
    ttsUpdateBar();
  }
  // 点空白处 / 滚动 / 切视图都收起浮窗
  document.addEventListener('click', (ev) => {
    if (!rtMenuOpen()) return;
    const m = $('rtMenu');
    if (m && !m.contains(ev.target)) closeRtMenu();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { closeRtMenu(); $('settingsPop').classList.remove('open'); }
  });

  /* ---------- 账号 / 登录态 ---------- */
  let ADMIN = false;            // 当前会话是否具备写权限（由 AUTH.role 派生）
  let AUTH_IDENTITIES = [];     // 服务端已关联作者身份（笔名）列表，由 /api/data 注入

  function syncAdminUI() {
    const btn = $('adminBtn'), txt = $('adminBtnText');
    if (!btn) return;
    btn.classList.remove('on', 'admin-initial', 'admin-certified', 'admin-regular');
    if (AUTH.username) {
      btn.classList.add('on');
      if (AUTH.role === 'initial') {
        btn.classList.add('admin-initial');
        txt.textContent = '初始管理员';
      } else if (AUTH.role === 'certified') {
        btn.classList.add('admin-certified');
        txt.textContent = '认证管理员';
      } else {
        btn.classList.add('admin-regular');
        txt.textContent = AUTH.username;
      }
    } else {
      txt.textContent = '登录';
    }
    // 「账号管理」入口：所有已登录用户可见
    const dmBtn = $('accountMgrBtn');
    if (dmBtn) dmBtn.style.display = AUTH.username ? 'inline-flex' : 'none';
    // 编辑功能入口：按「写权限 + 作者归属」双重显隐
    // 注意：#editEntryBtn 是阅读器里的圆形 .icon-btn（其居中依赖 CSS 的 display:grid; place-items:center），
    // 若显示时强行改成 inline-flex 会破坏内部 SVG 居中导致图标偏移；因此这里对它清空内联 display，
    // 交还给 CSS（.icon-btn 的 grid 居中）。#editEntryBtn2 是详情页的文字按钮 .btn.ghost，用 inline-flex 即可。
    // 「编辑作品」入口：仅当对本部作品确有编辑权限时出现（初始管理员 / 本部创建者）
    const canEdit = !!D && canEditWork(D);
    const iconBtn = $('editEntryBtn');
    if (iconBtn) iconBtn.style.display = canEdit ? '' : 'none';
    const rtMenuEdit = $('rtMenuEdit');
    if (rtMenuEdit) rtMenuEdit.style.display = canEdit ? 'flex' : 'none';
    const textBtn = $('editEntryBtn2');
    if (textBtn) textBtn.style.display = canEdit ? 'inline-flex' : 'none';
    // 「后台」入口：与编辑权同条件（初始管理员 / 本部作品关联作者）
    const dashBtn = $('dashBtn');
    if (dashBtn) dashBtn.style.display = canEdit ? 'inline-flex' : 'none';
    // 公告浮窗「编辑」按钮按管理员态显隐
    const annEditBtn = $('annEditBtn');
    if (annEditBtn) annEditBtn.style.display = ADMIN ? 'inline-flex' : 'none';
  }

  // ===== 创作者协议：拥有编辑权限但未签署时，强制阅读并同意 =====
  function agreementRequired() {
    return !!AUTH.username && AUTH.agreement_ok === false &&
      (AUTH.role === 'initial' || (AUTH.role === 'certified' && !!AUTH.author));
  }
  async function fillAgreement(body, titleEl, subEl) {
    if (!body) return false;
    body.innerHTML = '<div class="device-loading">协议加载中…</div>';
    const ag = await SKD.agreement();
    if (!ag || ag.ok !== true) {
      body.innerHTML = '<div class="device-loading">协议加载失败，请刷新重试</div>';
      return false;
    }
    if (titleEl) titleEl.textContent = ag.title || '创作者内容责任协议';
    if (subEl) {
      subEl.textContent = [ag.subtitle || '', ag.version ? ('版本 ' + ag.version) : '',
        ag.updated_at ? ('生效 ' + ag.updated_at) : ''].filter(Boolean).join('　');
    }
    body.innerHTML =
      (ag.preamble ? '<p class="ag-pre">' + escapeHtml(ag.preamble) + '</p>' : '') +
      (ag.sections || []).map(function (s) {
        return '<h4>' + escapeHtml(s.h || '') + '</h4>' +
          (s.p || []).map(function (p) { return '<p>' + escapeHtml(p) + '</p>'; }).join('');
      }).join('');
    const btn = $('agreementAccept');
    if (btn) btn.style.display = ag.accepted ? 'none' : 'inline-flex';
    return true;
  }
  async function openAgreement() {
    const mask = $('agreementMask');
    if (!mask) return;
    const err = $('agreementErr'); if (err) err.textContent = '';
    mask.style.display = 'flex';
    await fillAgreement($('agreementBody'), $('agreementTitle'), $('agreementSub'));
  }
  function closeAgreement() {
    const mask = $('agreementMask');
    if (mask) mask.style.display = 'none';
  }
  async function acceptAgreement() {
    const err = $('agreementErr');
    if (err) err.textContent = '';
    const r = await SKD.acceptAgreement();
    if (!r || r.ok !== true) { if (err) err.textContent = '签署失败，请刷新重试'; return; }
    await SKD.me();
    ADMIN = canWriteSite();
    closeAgreement();
    syncAdminUI();
    renderShelf();
    if (D) renderDetail(D.id);
    flashAdmin('已签署创作者协议 ✓');
  }
  function setAuthMode(mode) {
    document.querySelectorAll('.auth-mode-seg button').forEach(b => b.classList.toggle('active', b.dataset.auth === mode));
  }
  function openAuth() {
    $('authErr').textContent = '';
    $('authUser').value = '';
    $('authPwd').value = '';
    $('authMask').style.display = 'flex';
    setTimeout(() => $('authUser').focus(), 50);
  }
  function closeAuth() {
    $('authMask').style.display = 'none';
  }
  async function submitAuth() {
    const activeBtn = document.querySelector('.auth-mode-seg button.active');
    const mode = activeBtn ? activeBtn.dataset.auth : 'login';
    const username = ($('authUser').value || '').trim();
    const password = $('authPwd').value || '';
    if (!username || !password) { $('authErr').textContent = '请输入用户名和密码'; return; }
    let res;
    if (mode === 'register') {
      res = await SKD.register(username, password);
      if (res && res.ok) {
        res = await SKD.login(username, password);   // 注册成功自动登录
      } else {
        $('authErr').textContent = (res && res.error) || '注册失败';
        return;
      }
    } else {
      res = await SKD.login(username, password);
    }
    if (!res || !res.ok) { $('authErr').textContent = (res && res.error) || '登录失败'; return; }
    await SKD.me();
    ADMIN = canWriteSite();
    closeAuth();
    syncAdminUI();
    renderShelf();          // 刷新书架以显示「新建」入口
    if (D) renderDetail(D.id); // 刷新详情以显示编辑按钮
    if (agreementRequired()) openAgreement();   // 未签署创作者协议：登录后立即弹出
    const roleTxt = AUTH.role === 'initial' ? '初始管理员'
      : AUTH.role === 'certified' ? '认证管理员' : '已登录';
    flashAdmin(roleTxt + ' ✓');
  }
  function toggleAuth() {
    if (AUTH.username) openAccountMgr();
    else openAuth();
  }
  function flashAdmin(msg) {
    let h = $('adminHint');
    if (!h) {
      h = document.createElement('div');
      h.id = 'adminHint';
      h.className = 'save-hint show';
      $('mainTopbar').appendChild(h);
    }
    h.textContent = msg;
    h.classList.add('show');
    clearTimeout(flashAdmin._t);
    flashAdmin._t = setTimeout(() => h.classList.remove('show'), 1800);
  }

  /* ---------- 账号管理（仅初始管理员） ---------- */
  const ROLE_LABEL = { initial: '初始管理员', certified: '认证管理员', regular: '普通用户' };
  function openAccountMgr() {
    $('accountMgrMask').style.display = 'flex';
    $('acctInfo').innerHTML = '当前登录：<b>' + escapeHtml(AUTH.username) + '</b>'
      + (AUTH.uid ? ' · UID <b>' + escapeHtml(AUTH.uid) + '</b>' : '')
      + ' · 角色：' + (ROLE_LABEL[AUTH.role] || AUTH.role)
      + (AUTH.author ? ' · 笔名：' + escapeHtml(AUTH.author) : '');
    const wrap = $('acctListWrap');
    const applyWrap = $('authorApplyWrap');
    if (AUTH.role === 'initial') {
      if (wrap) wrap.style.display = 'block';
      if (applyWrap) applyWrap.style.display = 'none';
      // 每次打开都从干净状态开始：上一次的检索词不该带进来
      const q = $('acctSearch');
      if (q) q.value = '';
      renderAccountList();
    } else if (AUTH.role === 'certified') {
      if (wrap) wrap.style.display = 'none';
      if (applyWrap) { applyWrap.style.display = 'block'; renderAuthorApply(); }
    } else {
      if (wrap) wrap.style.display = 'none';
      if (applyWrap) applyWrap.style.display = 'none';
    }
  }
  function closeAccountMgr() {
    $('accountMgrMask').style.display = 'none';
  }
  // 账号列表检索（仅初始管理员）：按 UID 或用户名。服务端做包含匹配，这里只负责防抖。
  var acctSearchTimer = null;
  var acctSearchSeq = 0;
  function onAcctSearchInput() {
    var el = $('acctSearch');
    if (!el) return;
    if (acctSearchTimer) clearTimeout(acctSearchTimer);
    acctSearchTimer = setTimeout(function () {
      acctSearchTimer = null;
      renderAccountList(el.value);
    }, 220);
  }
  function clearAcctSearch() {
    var el = $('acctSearch');
    if (!el) return;
    el.value = '';
    if (acctSearchTimer) { clearTimeout(acctSearchTimer); acctSearchTimer = null; }
    renderAccountList();
    try { el.focus(); } catch (e) {}
  }
  async function renderAccountList(query) {
    const box = $('acctList');
    if (!box) return;
    const q = (typeof query === 'string' ? query : ($('acctSearch') ? $('acctSearch').value : '')).trim();
    const clearBtn = $('acctSearchClear');
    if (clearBtn) clearBtn.hidden = !q;
    const seq = ++acctSearchSeq;
    box.innerHTML = '<div class="device-loading">加载中…</div>';
    try {
      const d = await SKD.adminAccounts(q);
      if (seq !== acctSearchSeq) return;       // 丢弃过期回包（边打字边发）
      if (!d || d.ok !== true) { box.innerHTML = '<div class="device-loading">无权访问</div>'; return; }
      const rows = d.accounts || [];
      if (!rows.length) {
        box.innerHTML = '<div class="device-loading">' + (q ? '没有匹配的账号' : '暂无账号') + '</div>';
        return;
      }
      box.innerHTML = rows.map(r => {
        const role = r.role || 'regular';
        const badgeClass = role === 'initial' ? 'init' : role === 'certified' ? 'cert' : 'normal';
        // 角色操作（授权 / 撤销）
        let actionBtn = '';
        if (role !== 'initial') {
          if (role === 'certified') {
            actionBtn += '<button class="dev-act revoke" onclick="Reader.openRoleConfirm(\'' + escapeHtml(r.username) + '\',\'revoke\')">撤销</button>';
            // 「全部作品编辑权」：此前后端只存不判，这个按钮实际是假的；现已真正生效
            actionBtn += '<button class="dev-act ' + (r.allWorks ? 'revoke' : 'grant') + '" onclick="Reader.openRoleConfirm(\'' + escapeHtml(r.username) + '\',\'' + (r.allWorks ? 'revoke_all' : 'grant_all') + '\')">' + (r.allWorks ? '收回全部作品权' : '授权全部作品') + '</button>';
          } else {
            actionBtn += '<button class="dev-act grant" onclick="Reader.openRoleConfirm(\'' + escapeHtml(r.username) + '\',\'grant\')">授权</button>';
          }
        }
        // 笔名改为认证管理员自助设置后，初始管理员这边不再有「认证笔名 / 驳回」这一步。
        const authorMeta = r.author
          ? '笔名：' + escapeHtml(r.author)
          : '未关联作者';
        // 创作者协议签署状态（仅对有编辑权限的角色展示）
        const agVer = (r.agreement && r.agreement.version) ? String(r.agreement.version) : '';
        const agreeMeta = (role === 'initial' || role === 'certified')
          ? (r.agreement_ok
              ? ' · 协议已签 ' + escapeHtml(agVer || '-')
              : ' · <span style="color:#C0392B">协议未签署</span>')
          : '';
        return '<div class="device-row">' +
          '<div class="dev-main"><div class="dev-id">' + escapeHtml(r.username) + ' <span class="dev-badge ' + badgeClass + '">' + (ROLE_LABEL[role] || role) + '</span></div>' +
          '<div class="dev-meta">' + (r.uid ? 'UID ' + escapeHtml(r.uid) + ' · ' : '') + '注册 ' + escapeHtml(r.created_at || '-') + ' · ' + authorMeta + agreeMeta + '</div></div>' +
          '<div class="dev-act-wrap">' + actionBtn + '</div>' +
          '</div>';
      }).join('');
    } catch (e) {
      box.innerHTML = '<div class="device-loading">加载失败</div>';
    }
  }
  async function setAccountRole(target, action) {
    try {
      const res = await SKD.setAccountRole(target, action);
      if (res && res.ok === true) {
        await SKD.me();          // 权限可能改到自己身上，先刷新会话快照
        syncAdminUI();           // 若操作的是本账号，按钮文案即时更新
        renderAccountList();     // 刷新列表
      } else {
        alert('操作失败：' + ((res && res.error) || '未知错误'));
      }
    } catch (e) {
      alert('网络错误，请重试');
    }
  }
  // 认证管理员：设置 / 修改自己的作者笔名（立即生效，不再经初始管理员审批）
  async function saveAuthorName() {
    const input = $('authorPenName');
    const status = $('authorApplyStatus');
    const pen = (input && input.value || '').trim();
    if (!pen) { if (status) status.textContent = '请输入笔名'; return; }
    if (status) status.textContent = '保存中…';
    const res = await SKD.setAuthorName(pen);
    if (res && res.ok) {
      if (input) input.value = '';
      await SKD.me();                 // 刷新本地 AUTH.author
      // 笔名是写权限的一部分（isWriter 要求 certified && author），所以必须重算 ADMIN，
      // 否则书架上的「新建作品」卡片要等下一次刷新才出现。
      ADMIN = canWriteSite();
      await refreshWorks();           // 改名会连带改挂作品，目录需要重拉
      renderAuthorApply();
      syncAdminUI();
      if (status) {
        status.textContent = (res.renamed
          ? '已改名为「' + res.author + '」，' + res.renamed + ' 部作品已一并改挂 ✓'
          : '已保存笔名「' + res.author + '」 ✓');
      }
    } else if (status) {
      status.textContent = '保存失败：' + ((res && res.error) || '未知错误');
    }
  }
  // 笔名改名会让一批作品的 author 字段变化，目录必须重拉一次；
  // 否则书架筛选、作者主页、编辑权限判定都还指着旧笔名。
  async function refreshWorks() {
    const d = await SKD.getData();
    if (!d) return;
    window.NOVEL_DATA = d;
    RAW = d;
    AUTH_IDENTITIES = d.authorIdentities || [];
    const keepId = D && D.id;
    rebuildWorks();
    if (keepId) { const nd = WORKS.find(w => w.id === keepId); if (nd) D = nd; }
    if (currentPath() === '/' || /^\/shelf/.test(currentPath())) renderShelf();
    if (D && D.id && $('view-detail').classList.contains('active')) renderDetail(D.id);
  }
  /* ---------- 账号管理操作确认窗 ----------
     初始管理员执行「授权 / 撤销认证管理员」「授予 / 收回全部作品权」前，先弹出
     独立确认窗口，避免误触。confirmRoleAction 统一派发到实际处理函数。
     笔名已改为认证管理员自助设置，这里不再有「认证 / 驳回笔名」的分支。 */
  let pendingRoleOp = null;   // { target, action }
  /* 确认框挂在账号管理之上（CSS z-index:210），所以它自己的关闭行为必须完整：
     点遮罩空白、按 Esc 都要能退回去，否则用户会被困在一层既看不见列表、
     又关不掉的浮层里。 */
  function roleConfirmOpen() {
    const m = $('roleConfirmMask');
    return !!m && m.style.display !== 'none';
  }
  function onRoleConfirmMaskClick(e) {
    // 只有点在遮罩本身（不是 .modal 内）才关闭；.modal 上已 stopPropagation
    if (e && e.target !== e.currentTarget) return;
    closeRoleConfirm();
  }
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && roleConfirmOpen()) { e.preventDefault(); closeRoleConfirm(); }
  });
  function openRoleConfirm(target, action) {
    pendingRoleOp = { target, action, kind: 'role' };
    const grant = action === 'grant';
    const grantAll = action === 'grant_all';
    const revokeAll = action === 'revoke_all';
    const isAllWorks = grantAll || revokeAll;
    $('roleConfirmTitle').textContent = grant ? '授予认证管理员'
      : revokeAll ? '收回全部作品编辑权'
      : grantAll ? '授予全部作品编辑权' : '撤销认证管理员';
    $('roleConfirmMsg').innerHTML = '确认将用户「<b>' + escapeHtml(target) + '</b>」'
      + (grant ? '授予「认证管理员」权限吗？' : '的「认证管理员」权限撤销吗？')
      + '<br><span style="font-size:12px;color:var(--ink-3)">'
      + (grant ? '授权后该用户可自行设置笔名，并编辑本人笔名下的作品。'
               : revokeAll ? '收回后该用户只能编辑本人创建或本人笔名下的作品。'
               : grantAll ? '授权后该用户可编辑、删除站点内任意作者的作品，请谨慎操作。'
               : '撤销后该用户降为普通用户，仅能在本机编辑。')
      + '</span>';
    const ok = $('roleConfirmOk');
    if (ok) ok.textContent = grant ? '确认授权' : isAllWorks ? (grantAll ? '确认授权' : '确认收回') : '确认撤销';
    $('roleConfirmMask').style.display = 'flex';
    // 键盘用户直接落在确认键上，回车即可；焦点也不会落到背后的账号列表里
    if (ok) { try { ok.focus(); } catch (err) {} }
  }
  function closeRoleConfirm() {
    pendingRoleOp = null;
    $('roleConfirmMask').style.display = 'none';
  }
  async function confirmRoleAction() {
    const op = pendingRoleOp;
    closeRoleConfirm();
    if (!op) return;
    await setAccountRole(op.target, op.action);
  }
  // 渲染认证管理员的「作者笔名」面板：笔名可随时自行修改，改完立即生效
  function renderAuthorApply() {
    const status = $('authorApplyStatus');
    const input = $('authorPenName');
    const submit = $('authorApplySubmit');
    if (!status) return;
    if (AUTH.author) {
      status.innerHTML = '当前笔名：<b>' + escapeHtml(AUTH.author) + '</b>'
        + '（你新建的作品将归属此笔名展示）<br>'
        + '<span style="font-size:12.5px;color:var(--ink-3)">改动会立即生效，此笔名下已发布的作品会一并改挂到新笔名。</span>';
      if (input) { input.style.display = 'block'; input.placeholder = '输入新笔名以修改'; }
      if (submit) { submit.style.display = 'inline-flex'; submit.textContent = '修改笔名'; }
    } else {
      status.textContent = '设置一个笔名后，你就可以新建作品；笔名会显示在作品与作者主页上，之后可随时修改。';
      if (input) { input.style.display = 'block'; input.placeholder = '填写作品笔名（1-32字）'; }
      if (submit) { submit.style.display = 'inline-flex'; submit.textContent = '保存笔名'; }
    }
  }
  async function logout() {
    await SKD.logout();
    AUTH.username = null; AUTH.role = null; ADMIN = false;
    $('accountMgrMask').style.display = 'none';
    PF_PEN = null; PF_EXPAND = false; PF_REMOTE_FEATURED = null;
    pfClearHash();
    syncAdminUI();
    renderShelf();
    showView('shelf');        // 个人主页依赖登录态：退出后回到书架
    if (D) renderDetail(D.id);
    flashAdmin('已退出登录');
  }

  /* ---------- 个人主页（用户主页 / 作者主页） ----------
     版式参考写作接龙站的个人主页：头像 + 昵称 + 「@用户名 ｜ 简介」 + 四项数据 + 作品。
     入口：顶栏「账号管理」→ 自己的个人主页；作品详情页「作者 · 笔名」→ 该作者的作者主页。
     认证作者多一个「作者主页」标签：作品罗列优先展示 3 部（作者可在弹窗里自选并排序），
     其余作品以「书页层叠 + 虚掩遮挡」的方式收在下方，点一下展开。 */
  const PF_AVATAR_COLORS = ['#5B7A99', '#B08A4A', '#7FA6CC', '#C9A45E', '#8a6fc0',
    '#2f9e8f', '#d05a5a', '#e07b39', '#3C556E', '#a85d8e'];
  const PF_FEATURED_MAX = 3;
  let PF_PEN = null;               // null = 自己的个人主页；否则 = 某笔名的公开作者主页
  let PF_TAB = 'user';             // 'user' | 'author'
  let PF_EXPAND = false;           // 作品罗列是否已展开全部
  let PF_REMOTE_FEATURED = null;   // 他人作者主页：服务端保存的作品罗列顺序
  let PF_PICK = [];                // 「编辑作品罗列」弹窗里的临时选择（有序）

  function pfColor(name) {
    const s = String(name || '');
    let h = 7;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 100000;
    return PF_AVATAR_COLORS[h % PF_AVATAR_COLORS.length];
  }
  function pfAvatar(name, size) {
    const ch = String(name || '?').trim().slice(0, 1) || '?';
    return '<div class="pf-avatar" style="width:' + size + 'px;height:' + size + 'px;'
      + 'background:' + pfColor(name) + ';font-size:' + Math.round(size * 0.42) + 'px">'
      + escapeHtml(ch) + '</div>';
  }
  function pfMyPen() { return AUTH.author || ''; }
  function pfIsSelf() { return !PF_PEN; }
  function pfRoleLabel(role) { return ROLE_LABEL[role] || '普通用户'; }
  function pfRoleBadgeClass(role) {
    return role === 'initial' ? 'init' : (role === 'certified' ? 'cert' : 'normal');
  }

  /* 该主页展示的作品：已认证笔名下的作品 + 本人创建的作品（去重），与服务端规则一致。 */
  function pfWorkList() {
    const self = pfIsSelf();
    const pen = self ? pfMyPen() : (PF_PEN || '');
    const user = self ? (AUTH.username || '') : '';
    const out = [], seen = {};
    (activeWorks() || []).forEach(w => {
      if (!w || !w.id || seen[w.id]) return;
      if ((pen && w.author === pen) || (user && w.creator === user)) {
        seen[w.id] = 1;
        out.push(w);
      }
    });
    return out;
  }
  /* 作品默认排序：最近修改的在前（作者自选的罗列顺序在 pfSplit 里优先） */
  function pfSortedWorks() {
    return pfWorkList().slice().sort((a, b) =>
      String(b.lastModified || '').localeCompare(String(a.lastModified || '')));
  }
  function pfWan(n) {
    n = Number(n) || 0;
    return n >= 10000 ? (n / 10000).toFixed(1) + ' 万' : String(n);
  }
  function pfStats(list) {
    let chapters = 0, chars = 0, sum = 0, votes = 0;
    (list || []).forEach(w => {
      const chs = w.chapters || [];
      chapters += chs.length;
      chars += chs.reduce((s, c) => s + (Number(c.charCount) || 0), 0);
      const r = ratingAvg(w);
      sum += r.avg * r.count; votes += r.count;
    });
    return { works: (list || []).length, chapters: chapters, chars: chars,
             avg: votes ? sum / votes : 0, votes: votes };
  }
  function pfFeaturedIds() {
    if (pfIsSelf()) {
      const f = (AUTH.profile && AUTH.profile.featured) || [];
      return Array.isArray(f) ? f.slice() : [];
    }
    return (PF_REMOTE_FEATURED || []).slice();
  }
  /* 把作品切成「优先展示的 3 部」+「其余（虚掩遮挡）」两段 */
  function pfSplit(list) {
    const byId = {};
    (list || []).forEach(w => { byId[w.id] = w; });
    const picked = [];
    pfFeaturedIds().forEach(id => {
      const w = byId[id];
      if (w && picked.indexOf(w) === -1) picked.push(w);
    });
    let top = picked.slice(0, PF_FEATURED_MAX);
    const used = {};
    top.forEach(w => { used[w.id] = 1; });
    // 作者还没挑过（或挑的作品已不存在）→ 默认取最近修改的 3 部
    if (!top.length) {
      for (let i = 0; i < list.length && top.length < PF_FEATURED_MAX; i++) {
        if (!used[list[i].id]) { top.push(list[i]); used[list[i].id] = 1; }
      }
    }
    return { top: top, rest: (list || []).filter(w => !used[w.id]) };
  }
  /* 作品缩略封面：沿用书封的封面图规则，但只画徽标（小尺寸下书名会挤成一团）。
     封面图加载失败时回退到主题色渐变，避免露出一块空白。 */
  const PF_COVER_FALLBACK = 'linear-gradient(155deg, var(--accent-soft) 0%, var(--accent) 100%)';
  function pfCoverStyle(w) {
    const c = (w && w.cover) || {};
    if (c.kind === 'image' && c.image) {
      const u = safeUrl(c.image);
      if (u) {
        return ' style="background:url(\'' + u + '\') center/cover no-repeat, '
          + PF_COVER_FALLBACK + '"';
      }
    }
    const css = safeBgCss(c.css);
    if (css) return ' style="background:' + PF_COVER_FALLBACK + ',' + css + '"';
    return ' style="background:' + PF_COVER_FALLBACK + '"';
  }
  function pfCoverHtml(w) {
    return '<div class="book-cover pf-cover book-cover--' + cssIdent(w.id) + '"' + pfCoverStyle(w) + '>'
      + '<svg class="pf-cover-crest" viewBox="0 0 100 56" fill="none">'
      + '<path d="M50 4L60 14V30L50 40L40 30V14L50 4Z" stroke-width="2.2"/>'
      + '<line x1="50" y1="40" x2="50" y2="52" stroke-width="2.2"/>'
      + '<circle cx="50" cy="52" r="3"/>'
      + '</svg></div>';
  }

  /* ---------- 渲染：头部 + 标签 + 两个面板 ---------- */
  function pfRender() {
    const list = pfSortedWorks();
    const st = pfStats(list);
    const self = pfIsSelf();
    const pen = self ? pfMyPen() : (PF_PEN || '');
    const name = self ? (AUTH.username || '') : pen;
    const hasWorks = list.length > 0;

    // —— 头部：头像 / 名字 / @用户名 ｜ 简介 / 四项统计 / 操作 ——
    const bits = ['@' + name];
    if (self && AUTH.uid) bits.push('UID ' + AUTH.uid);
    if (pen) bits.push('笔名 ' + pen);
    else if (self && AUTH.role === 'certified') bits.push('尚未关联笔名');
    else if (!self) bits.push('作者');
    const badge = self
      ? '<span class="dev-badge ' + pfRoleBadgeClass(AUTH.role) + '">' + pfRoleLabel(AUTH.role) + '</span>'
      : '<span class="dev-badge cert">作者</span>';
    const acts = self
      ? ('<div class="pf-head-acts">'
        + '<button type="button" class="btn sm" onclick="Reader.openAccountMgr()">账号管理</button>'
        + (hasWorks ? '<button type="button" class="btn primary sm" onclick="Reader.pfTab(\'author\')">查看作者主页</button>' : '')
        + '<button type="button" class="btn ghost sm" onclick="Reader.logout()">退出登录</button>'
        + '</div>')
      : '';
    $('pfHead').innerHTML =
      '<div class="pf-head-card">'
      + pfAvatar(name, 82)
      + '<div class="pf-head-main">'
      +   '<h2>' + escapeHtml(name || '未登录') + ' ' + (self ? badge : '') + '</h2>'
      +   '<div class="pf-bio">' + escapeHtml(bits.join(' ｜ ')) + '</div>'
      +   '<div class="pf-stats">'
      +     '<span class="pf-stat"><b>' + st.works + '</b><i>作品</i></span>'
      +     '<span class="pf-stat"><b>' + st.chapters + '</b><i>章节</i></span>'
      +     '<span class="pf-stat"><b>' + pfWan(st.chars) + '</b><i>字数</i></span>'
      +     '<span class="pf-stat"><b>' + (st.votes ? st.avg.toFixed(1) : '—') + '</b><i>平均评分</i></span>'
      +   '</div>'
      + '</div>'
      + acts
      + '</div>';

    // —— 标签：自己的主页两个标签都可看；他人只有作者主页 ——
    const tabs = $('pfTabs');
    const showTabs = self && hasWorks;
    if (tabs) tabs.style.display = showTabs ? 'flex' : 'none';
    if (!self) PF_TAB = 'author';
    else if (!hasWorks) PF_TAB = 'user';

    pfRenderUserPane();
    pfRenderAuthorPane();
    pfTab(PF_TAB);
    const ft = $('pfFooter');
    if (ft) ft.textContent = (self ? '我的个人主页' : '作者主页') + ' · OP文学社';
  }

  /* 用户主页面板：账号信息 + 账号操作（账号管理弹窗的原入口仍在这里） */
  function pfRenderUserPane() {
    const box = $('pfPaneUser');
    if (!box) return;
    if (!pfIsSelf()) { box.innerHTML = ''; return; }
    const list = pfSortedWorks();
    const pen = pfMyPen();
    const agOk = AUTH.agreement_ok !== false;
    const agVer = (AUTH.agreement && AUTH.agreement.version) || '';
    // 笔名已改为自助设置：不再有「申请 / 待认证」这条中间状态
    const authorTxt = pen
      ? '笔名 <b>' + escapeHtml(pen) + '</b>'
      : (AUTH.role === 'certified' ? '尚未设置笔名（在「账号管理」里填写即可）' : '未关联作者身份');
    box.innerHTML =
      '<div class="pf-card">'
      + '<div class="pf-card-h">账号信息</div>'
      + '<div class="pf-kv"><span>用户名</span><b>' + escapeHtml(AUTH.username || '') + '</b></div>'
      + '<div class="pf-kv"><span>UID</span><b class="pf-uid">' + escapeHtml(AUTH.uid || '—') + '</b></div>'
      + '<div class="pf-kv"><span>角色</span><b>' + pfRoleLabel(AUTH.role) + '</b></div>'
      + '<div class="pf-kv"><span>作者身份</span><b>' + authorTxt + '</b></div>'
      + '<div class="pf-kv"><span>注册时间</span><b>' + escapeHtml(AUTH.created_at || '—') + '</b></div>'
      + '<div class="pf-kv"><span>创作者协议</span><b>' + (agOk
          ? '已签署' + (agVer ? ' · 版本 ' + escapeHtml(agVer) : '')
          : '<span class="pf-warn">尚未签署</span>') + '</b></div>'
      + '<div class="pf-kv"><span>可展示作品</span><b>' + list.length + ' 部'
      + (pen ? '（笔名 ' + escapeHtml(pen) + '）' : '') + '</b></div>'
      + '</div>'
      + '<div class="pf-card">'
      + '<div class="pf-card-h">账号操作</div>'
      + '<div class="pf-acts">'
      +   '<button type="button" class="btn" onclick="Reader.openAccountMgr()">账号管理</button>'
      +   (list.length ? '<button type="button" class="btn" onclick="Reader.pfTab(\'author\')">查看作者主页</button>' : '')
      +   (AUTH.role === 'initial' || AUTH.author ? '<button type="button" class="btn" onclick="Reader.openDashboard()">创作后台</button>' : '')
      +   '<button type="button" class="btn ghost" onclick="Reader.logout()">退出登录</button>'
      + '</div>'
      + '<div class="pf-tip">「账号管理」里可以查看全部账号、授权认证管理员、提交 / 审批笔名；这里是你对外展示的个人主页。</div>'
      + '</div>';
  }

  /* 作者主页面板：笔名 + 作品罗列（3 部铺开，其余书页层叠虚掩） */
  function pfRenderAuthorPane() {
    const box = $('pfPaneAuthor');
    if (!box) return;
    const self = pfIsSelf();
    const pen = self ? pfMyPen() : (PF_PEN || '');
    const list = pfSortedWorks();
    if (!list.length) {
      box.innerHTML = '<div class="pf-card pf-card--empty">'
        + '<div class="pf-card-h">作品罗列</div>'
        + '<div class="pf-empty">'
        + (self
            ? (pen || AUTH.role !== 'certified'
                ? '还没有可展示的作品。'
                : '还没有可展示的作品；先在「账号管理」里设置一个笔名，再把作品归属到它。')
            : '这位作者还没有可展示的作品。')
        + '</div></div>';
      return;
    }
    const sp = pfSplit(list);
    const ranks = ['01', '02', '03'];
    const sheets = sp.top.map((w, i) => {
      const r = ratingAvg(w);
      const chs = w.chapters || [];
      const chars = chs.reduce((s, c) => s + (Number(c.charCount) || 0), 0);
      return '<article class="pf-sheet pf-sheet--' + i + '" data-wid="' + escapeAttr(w.id) + '"'
        + ' onclick="Reader.goDetail(this.dataset.wid)">'
        + '<div class="pf-sheet-no">' + ranks[i] + '</div>'
        + pfCoverHtml(w)
        + '<div class="pf-sheet-body">'
        +   '<div class="pf-sheet-top">'
        +     '<span class="status-badge ' + (w.status === 'finished' ? 'done' : 'ongoing') + '">' + statusLabel(w) + '</span>'
        +     '<span class="pf-sheet-rate">' + (r.count ? '★ ' + r.avg.toFixed(1) : '★ 暂无评分') + '</span>'
        +   '</div>'
        +   '<h4>' + escapeHtml(w.title) + '</h4>'
        +   (w.meta ? '<div class="pf-sheet-meta">' + escapeHtml(w.meta) + '</div>' : '')
        +   '<p class="pf-sheet-desc">' + escapeHtml(w.desc || '（暂无简介）') + '</p>'
        +   '<div class="pf-sheet-foot"><span>' + chs.length + ' 章 · ' + pfWan(chars) + ' 字</span>'
        +     '<span>' + escapeHtml(w.lastModified || '') + '</span></div>'
        + '</div></article>';
    }).join('');

    let veil = '';
    if (sp.rest.length) {
      const rows = sp.rest.map((w, i) => {
        const no = (i + sp.top.length + 1 < 10 ? '0' : '') + (i + sp.top.length + 1);
        return '<div class="pf-veil-row" data-wid="' + escapeAttr(w.id) + '" onclick="Reader.goDetail(this.dataset.wid)">'
          + '<span class="pf-veil-idx">' + no + '</span>'
          + '<span class="pf-veil-t">' + escapeHtml(w.title) + '</span>'
          + '<span class="pf-veil-m">' + escapeHtml(w.meta || '') + '</span>'
          + '<span class="pf-veil-s">' + statusLabel(w) + '</span>'
          + '</div>';
      }).join('');
      veil = '<div class="pf-veil' + (PF_EXPAND ? ' open' : '') + '">'
        + '<div class="pf-veil-cap">书页层叠 · 其余 ' + sp.rest.length + ' 部</div>'
        + '<div class="pf-veil-list">' + rows + '</div>'
        + (PF_EXPAND
            ? '<button type="button" class="pf-veil-btn open" onclick="Reader.pfExpand()">收起</button>'
            : '<div class="pf-veil-mask"></div>'
              + '<button type="button" class="pf-veil-btn" onclick="Reader.pfExpand()">展开全部 ' + sp.rest.length + ' 部作品</button>')
        + '</div>';
    }

    box.innerHTML =
      '<div class="pf-author-h">'
      + '<div class="pf-pen">'
      +   '<span class="pf-pen-cap">笔名</span>'
      +   '<h3>' + escapeHtml(pen || (AUTH.username || '')) + '</h3>'
      +   '<span class="pf-pen-note">' + (pen ? '共 ' + list.length + ' 部作品'
            : '未设置笔名 · 以下为本人创建的作品，设置笔名后将按笔名对外展示') + '</span>'
      + '</div>'
      + '<div class="pf-author-acts">'
      +   (self && list.length ? '<button type="button" class="btn sm" onclick="Reader.openPfPick()">编辑作品罗列</button>' : '')
      +   (self ? '<button type="button" class="btn ghost sm" onclick="Reader.pfTab(\'user\')">用户主页</button>' : '')
      + '</div>'
      + '</div>'
      + '<div class="pf-deck-wrap">'
      +   '<div class="pf-deck">' + sheets + '</div>'
      +   veil
      + '</div>';
  }

  function pfTab(name) {
    PF_TAB = (name === 'author') ? 'author' : 'user';
    document.querySelectorAll('.pf-tab').forEach(b =>
      b.classList.toggle('active', b.dataset.pftab === PF_TAB));
    const u = $('pfPaneUser'), a = $('pfPaneAuthor');
    if (u) u.style.display = PF_TAB === 'user' ? 'block' : 'none';
    if (a) a.style.display = PF_TAB === 'author' ? 'block' : 'none';
  }
  function pfExpand() { PF_EXPAND = !PF_EXPAND; pfRenderAuthorPane(); }

  /* ---------- 进入个人主页 / 作者主页 ---------- */
  // 个人主页同样是域名子页：/me（自己）、/author/<笔名>（公开作者页）
  function pfPushHash(p) { pushRoute(p); }
  function pfClearHash() { clearRoute(); }
  function openProfile(opts) {
    opts = opts || {};
    if (!AUTH.username) { openAuth(); return; }
    PF_PEN = null;
    PF_EXPAND = false;
    PF_REMOTE_FEATURED = null;
    PF_TAB = opts.tab === 'author' ? 'author' : 'user';
    pfRender();
    showView('profile');
    pfPushHash('/me');
    try { document.title = '我的个人主页 · OP文学社'; } catch (e) {}
  }
  async function openAuthor(pen) {
    pen = String(pen || '').trim();
    if (!pen) return;
    if (AUTH.username && pen === pfMyPen()) { openProfile({ tab: 'author' }); return; }
    PF_PEN = pen;
    PF_TAB = 'author';
    PF_EXPAND = false;
    PF_REMOTE_FEATURED = null;
    pfRender();                     // 先用本地目录渲染，再补服务端保存的罗列顺序
    showView('profile');
    pfPushHash('/author/' + encodeURIComponent(pen));
    try { document.title = pen + ' 的作品 · OP文学社'; } catch (e) {}
    const r = await SKD.authorProfile(pen);
    if (r && r.ok && PF_PEN === pen) {
      PF_REMOTE_FEATURED = Array.isArray(r.featured) ? r.featured : [];
      pfRender();
    }
  }
  /* ---------- 路由解析：把地址栏还原成对应视图 ----------
     这些都是真实的域名子页（服务端同样支持直出，刷新不 404）：
       /work/<作品id>           作品详情页（完整目录）
       /work/<作品id>/<章号>     直接翻开第 N 章
       /author/<笔名>           作者主页
       /me                      自己的个人主页
       /（或 /shelf）            书架
     作品 id 可能含中文（如 imp-夏之妖-改），先取原始段再 decodeURIComponent。
     老 hash 形式（#/work/...）由 upgradeLegacyHash 就地改写成真实路径，旧分享不失效。 */
  function pfRoute() {
    upgradeLegacyHash();
    const p = currentPath();

    // 作品子页：/work/<id>[/<章号>]
    let m = /^\/work\/([^\/]+?)(?:\/(\d+))?$/.exec(p);
    if (m) {
      let wid = m[1];
      try { wid = decodeURIComponent(wid); } catch (e) {}
      const w = (RAW.works || []).find(x => String(x.id) === wid);
      if (w) {
        const n = m[2] ? parseInt(m[2], 10) : 0;
        renderDetail(w.id);
        showView('detail');
        if (n && (w.chapters || []).some(c => c.index === n)) {
          renderReader(n).then(() => showView('reader'));
        }
        return true;
      }
      // 作品已不存在（被删/改 id）：静默回书架并把地址还原，别让用户卡在死链上
      clearRoute();
      renderShelf(); showView('shelf');
      return true;
    }

    // 作者主页：/author/<笔名>
    m = /^\/author\/(.+)$/.exec(p);
    if (m) {
      let pen = m[1];
      try { pen = decodeURIComponent(pen); } catch (e) {}
      if (PF_PEN !== pen) openAuthor(pen);
      return true;
    }

    // 自己的个人主页：/me
    if (p === '/me') {
      if (!AUTH.username) { openAuth(); clearRoute(); return true; }
      openProfile();
      return true;
    }

    // 书架
    if (p === '/' || p === '/shelf') {
      if (!$('view-shelf').classList.contains('active')) { renderShelf(); showView('shelf'); }
      return true;
    }
    return false;
  }

  /* ---------- 编辑作品罗列（作者自选最多 3 部 + 排序） ---------- */
  function openPfPick() {
    if (!pfIsSelf()) return;
    const list = pfSortedWorks();
    if (!list.length) { flashAdmin('还没有可展示的作品'); return; }
    PF_PICK = pfSplit(list).top.map(w => w.id);
    $('pfPickMask').style.display = 'flex';
    pfRenderPick();
  }
  function closePfPick(e) {
    if (e && e.target !== e.currentTarget) return;
    $('pfPickMask').style.display = 'none';
  }
  function pfRenderPick() {
    const list = pfSortedWorks();
    const byId = {};
    list.forEach(w => { byId[w.id] = w; });
    const sel = PF_PICK.map((id, i) => {
      const w = byId[id];
      if (!w) return '';
      return '<div class="pf-pick-chip">'
        + '<span class="pf-pick-no">' + (i + 1) + '</span>'
        + '<span class="pf-pick-t">' + escapeHtml(w.title) + '</span>'
        + '<button type="button" class="pf-pick-mini" data-i="' + i + '" data-d="-1" onclick="Reader.pfPickMove(this.dataset.i,this.dataset.d)" title="上移">↑</button>'
        + '<button type="button" class="pf-pick-mini" data-i="' + i + '" data-d="1" onclick="Reader.pfPickMove(this.dataset.i,this.dataset.d)" title="下移">↓</button>'
        + '<button type="button" class="pf-pick-mini del" data-wid="' + escapeAttr(w.id) + '" onclick="Reader.pfPickToggle(this.dataset.wid)" title="移出">×</button>'
        + '</div>';
    }).join('');
    const selBox = $('pfPickSel');
    if (selBox) {
      selBox.innerHTML = '<div class="pf-pick-cap">已选 ' + PF_PICK.length + ' / ' + PF_FEATURED_MAX
        + ' 部 · 顺序即展示顺序</div>'
        + (sel || '<div class="pf-pick-empty">还没选作品，在下面挑 ' + PF_FEATURED_MAX + ' 部吧</div>');
    }
    const listBox = $('pfPickList');
    if (listBox) {
      listBox.innerHTML = list.map(w => {
        const on = PF_PICK.indexOf(w.id) !== -1;
        return '<div class="pf-pick-row' + (on ? ' on' : '') + '"'
          + ' data-wid="' + escapeAttr(w.id) + '" onclick="Reader.pfPickToggle(this.dataset.wid)">'
          + '<span class="pf-pick-box">' + (on ? '✓' : '') + '</span>'
          + '<span class="pf-pick-info"><b>' + escapeHtml(w.title) + '</b>'
          + '<i>' + escapeHtml(w.meta || '') + ' · ' + (w.chapters || []).length + ' 章</i></span>'
          + '<span class="pf-pick-badge">' + statusLabel(w) + '</span>'
          + '</div>';
      }).join('');
    }
    const btn = $('pfPickSaveBtn');
    if (btn) btn.textContent = PF_PICK.length ? '保存（' + PF_PICK.length + ' 部）' : '保存';
  }
  function pfPickToggle(id) {
    const i = PF_PICK.indexOf(id);
    if (i === -1) {
      if (PF_PICK.length >= PF_FEATURED_MAX) { flashAdmin('最多选 ' + PF_FEATURED_MAX + ' 部'); return; }
      PF_PICK.push(id);
    } else {
      PF_PICK.splice(i, 1);
    }
    pfRenderPick();
  }
  function pfPickMove(i, d) {
    i = parseInt(i, 10); d = parseInt(d, 10);
    const j = i + d;
    if (isNaN(i) || isNaN(j) || i < 0 || j < 0 || i >= PF_PICK.length || j >= PF_PICK.length) return;
    const t = PF_PICK[i]; PF_PICK[i] = PF_PICK[j]; PF_PICK[j] = t;
    pfRenderPick();
  }
  async function savePfPick() {
    const btn = $('pfPickSaveBtn');
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    const r = await SKD.profileFeatured(PF_PICK);
    if (btn) btn.disabled = false;
    if (r && r.ok) {
      AUTH.profile = AUTH.profile || { featured: [] };
      AUTH.profile.featured = Array.isArray(r.featured) ? r.featured : PF_PICK.slice();
      $('pfPickMask').style.display = 'none';
      PF_EXPAND = false;
      pfRender();
      flashAdmin('作品罗列已保存 ✓');
    } else {
      if (btn) btn.textContent = '保存';
      flashAdmin('保存失败：' + ((r && r.error) || '请稍后重试'));
    }
  }

  /* ---------- 站点公告（右侧小窗 + 浮窗，编辑仅管理员） ---------- */
  // 富文本公告：选中内容后单独设置字号/颜色，存为 class 化 <span> 标签（安全可白名单化）。
  // 字号：f-s/f-m/f-l/f-xl；颜色：c-ink（正文）/c-muted（弱化）/c-red（强调）。
  // 颜色一律走语义 class，由 CSS 变量随主题反转——绝不写入绝对色值，否则切到暗色主题会看不清。
  // 旧数据里的 c-black / c-white 仍被白名单放行（CSS 已把它们映射到 var(--ink)）。
  // 公告图片 src 白名单：内嵌 data URI（保存时服务端解码为静态文件）、
  // 同域 /assets/ 路径（已归一化的图）、https 外链。其余（javascript: 等）一律拒绝。
  function isValidAnnImgSrc(src) {
    return /^data:image\//i.test(src) || /^https:\/\//i.test(src) || /^\/assets\//i.test(src);
  }
  // 公告 HTML 净化：放行白名单标签（加粗/斜体/下划线/删除线/列表/引用/段落）、
  // <span class="f-*/c-*">、<br> 与白名单图片；其余标签脱壳保留文字，杜绝 XSS。
  // 语义标签统一归一化（b→strong、i→em、strike/del→s、p→div），避免同一含义多种写法。
  const ANN_TAG_MAP = {
    strong: 'strong', b: 'strong',
    em: 'em', i: 'em',
    u: 'u',
    s: 's', strike: 's', del: 's',
    ul: 'ul', ol: 'ol', li: 'li',
    blockquote: 'blockquote',
    div: 'div', p: 'div',
  };
  function sanitizeAnnHtml(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html || '';
    const walk = (node) => {
      Array.from(node.childNodes).forEach(child => {
        if (child.nodeType !== 1) return;
        const tag = child.tagName.toLowerCase();
        if (tag === 'img') {
          const src = child.getAttribute('src') || '';
          if (isValidAnnImgSrc(src)) {
            const img = document.createElement('img');
            img.setAttribute('src', src);
            child.parentNode.replaceChild(img, child);
          } else {
            child.remove();   // 非法图片（javascript: 等）直接丢弃
          }
        } else if (tag === 'span') {
          const cls = (child.getAttribute('class') || '').split(/\s+/).filter(c =>
            /^f-(s|m|l|xl)$/.test(c) || /^c-(ink|muted|red|black|white)$/.test(c));
          if (cls.length) child.setAttribute('class', cls.join(' '));
          else child.removeAttribute('class');
          Array.from(child.attributes).forEach(a => { if (a.name !== 'class') child.removeAttribute(a.name); });
          walk(child);
        } else if (tag === 'br') {
          Array.from(child.attributes).forEach(a => child.removeAttribute(a.name));
        } else if (tag === 'script' || tag === 'style') {
          child.remove();   // 整段丢弃，含内部文字（防 XSS 注入）
        } else if (ANN_TAG_MAP[tag]) {
          // 换成归一化后的标签，属性一律丢弃（不保留 style/on* 等）
          const el = document.createElement(ANN_TAG_MAP[tag]);
          child.parentNode.replaceChild(el, child);
          while (child.firstChild) el.appendChild(child.firstChild);
          walk(el);
        } else {
          walk(child);  // 先净化其子孙
          const parent = child.parentNode;   // 再脱去非法标签，保留内部已净化的内容
          while (child.firstChild) parent.insertBefore(child.firstChild, child);
          parent.removeChild(child);
        }
      });
    };
    walk(tpl.content);
    return tpl.innerHTML;
  }
  // 渲染用 HTML：已是 HTML → 净化；旧版纯文本（含 \n）→ 转义 + 换行。
  function annHtml(raw) {
    if (!raw) return '';
    if (/<[a-z]/.test(raw)) return sanitizeAnnHtml(raw);
    return escapeHtml(raw).replace(/\n/g, '<br>');
  }
  // 公告数据取自 RAW.announcement（与作品目录同源，由 GET /api/data 下发）
  function getAnnounce() {
    const a = activeAnn();
    return {
      title: typeof a.title === 'string' ? a.title : '',
      content: typeof a.content === 'string' ? a.content : '',
      updatedAt: typeof a.updatedAt === 'string' ? a.updatedAt : '',
    };
  }
  function renderAnnouncement() {
    const a = getAnnounce();
    const titleEl = $('annTitle');
    const view = $('annView');
    const updated = $('annUpdated');
    const wTitle = $('annWidgetTitle');
    const wPrev = $('annWidgetPreview');
    if (titleEl) titleEl.textContent = a.title ? a.title : '站点公告';
    // 浮窗正文：净化后的 HTML 直接渲染（含选中段的字号/颜色 span）
    if (view) {
      const html = annHtml(a.content);
      if (!a.content && !a.title) {
        view.innerHTML = `<div class="ann-empty">暂无公告。${ADMIN ? '点击右上角「编辑」发布第一条公告。' : ''}</div>`;
      } else if (html) {
        view.innerHTML = `<div class="ann-content">${html}</div>`;
      } else {
        view.innerHTML = `<div class="ann-empty">（内容为空）</div>`;
      }
    }
    // 底部更新时间
    if (updated) updated.textContent = a.updatedAt ? '更新于 ' + a.updatedAt : '';
    // 右侧小窗预览：渲染净化 HTML（颜色可见），由 CSS 行截断
    if (wTitle) wTitle.textContent = a.title ? a.title : '站点公告';
    if (wPrev) {
      const hasC = (a.content || '').trim().length > 0;
      // 小窗预览为文字摘要，去掉图片标签避免布局异常
      wPrev.innerHTML = hasC ? stripAnnImgs(annHtml(a.content)) : (a.title ? '点击查看详情 ›' : '暂无公告，点击查看');
    }
    // 编辑按钮按管理员态显隐（非管理员不展示编辑入口）
    const editBtn = $('annEditBtn');
    if (editBtn) editBtn.style.display = ADMIN ? 'inline-flex' : 'none';
  }
  /* ---------- 公告小窗 ----------
     以前这里有一套「收起 / 展开」：收起态缩成右侧一条 44px 宽的图标竖条，状态记在
     localStorage，点主体先展开、再点才打开浮窗。移动端那条竖条连标题都放不下，
     等于用两次点击换来更少的信息，所以整段取消：小窗只保留「摘要 + 点击查看」，
     点一下就进公告浮窗。读旧版本存下的 skd_ann_collapsed 只为清掉它，不再生效。 */
  function onAnnWidgetClick(e) {
    if (e) e.stopPropagation();
    openAnnouncement();
  }
  function openAnnouncement() {
    $('annMask').style.display = 'flex';
    cancelAnnEdit();        // 打开时强制回到查看态
    renderAnnouncement();
  }
  function closeAnnouncement(e) {
    if (e && e.target !== e.currentTarget) return;  // 仅点击遮罩本身才关闭
    $('annMask').style.display = 'none';
    cancelAnnEdit();
  }
  // 把当前选区（须在内容编辑框内）包成 <span class="..."> 并应用所选样式
  function wrapAnnSelection(classes) {
    const ed = $('annContentInput');
    if (!ed) return false;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) { flash('请先选中要设置的文字'); return false; }
    const range = sel.getRangeAt(0);
    if (!ed.contains(range.commonAncestorContainer)) { flash('请选中公告内容内的文字'); return false; }
    const span = document.createElement('span');
    span.className = classes.join(' ');
    span.appendChild(range.extractContents());
    range.insertNode(span);
    sel.removeAllRanges();
    return true;
  }
  // 选中文字后设置字号/颜色（class 化，安全可净化）
  function setAnnSelectionFormat(kind, val) {
    if (!ADMIN) { flashAdmin('请先开启管理员模式'); return; }
    const cls = kind === 'fs' ? ('f-' + val) : ('c-' + val);
    wrapAnnSelection([cls]);
  }
  // 富文本命令（加粗 / 斜体 / 下划线 / 删除线 / 列表 / 引用 …）
  // 用 execCommand：全平台可用、无需引入第三方编辑器，产物是标准标签，会被净化白名单收口。
  function annCmd(cmd, val) {
    if (!ADMIN) { flashAdmin('请先开启管理员模式'); return; }
    const ed = $('annContentInput');
    if (!ed) return;
    ed.focus();
    const sel = window.getSelection();
    const inside = sel && sel.rangeCount > 0 && !sel.isCollapsed &&
      ed.contains(sel.getRangeAt(0).commonAncestorContainer);
    // 列表 / 引用对「折叠光标」也有效，其余命令需要先有选区
    if (!inside) {
      const anchor = document.createRange();
      anchor.selectNodeContents(ed);
      anchor.collapse(false);            // 光标落到末尾，避免命令作用到页面别处
      if (sel) { sel.removeAllRanges(); sel.addRange(anchor); }
    }
    try {
      document.execCommand(cmd, false, val || null);
    } catch (e) {
      flash('当前浏览器不支持该格式');
      return;
    }
  }
  // 粘贴：带格式内容先净化再插入，避免整段样式（字体/字号/颜色/外链样式）污染公告
  function onAnnPaste(e) {
    if (!ADMIN) return;
    const dt = e.clipboardData;
    if (!dt) return;
    const html = dt.getData('text/html');
    if (!html) return;                   // 纯文本：交给浏览器默认行为（会自动换行）
    e.preventDefault();
    document.execCommand('insertHTML', false, sanitizeAnnHtml(html));
  }
  // 清除选中文字的全部格式（span 字号/颜色 + 加粗/斜体/下划线/删除线）
  function clearAnnSelectionFormat() {
    if (!ADMIN) { flashAdmin('请先开启管理员模式'); return; }
    const ed = $('annContentInput');
    if (!ed) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) { flash('请先选中要清除格式的文字'); return; }
    const range = sel.getRangeAt(0);
    if (!ed.contains(range.commonAncestorContainer)) return;
    const frag = range.extractContents();
    const spans = [];
    (function collect(n) {
      if (n.nodeType === 1 && n.tagName === 'SPAN') spans.push(n);
      else if (n.nodeType === 1) Array.from(n.childNodes).forEach(collect);
    })(frag);
    spans.forEach(s => {
      const p = s.parentNode;
      while (s.firstChild) p.insertBefore(s.firstChild, s);
      p.removeChild(s);
    });
    range.insertNode(frag);
    sel.removeAllRanges();
    // 再清一次语义标签格式（b/i/u/s 等），需要重新定位选区
    const r2 = document.createRange();
    r2.selectNodeContents(ed.contains(frag) ? frag : ed);
    sel.addRange(r2);
    try { document.execCommand('removeFormat', false, null); } catch (e) {}
    sel.removeAllRanges();
  }
  // 去掉 HTML 中的 <img> 标签（小窗文字预览用）
  function stripAnnImgs(html) {
    return (html || '').replace(/<img\b[^>]*>/gi, '');
  }
  // 在公告编辑框内插入图片（src 经白名单校验），优先插入到当前选区，否则追加到末尾
  function insertAnnImage(src) {
    if (!ADMIN) { flashAdmin('请先开启管理员模式'); return; }
    if (!isValidAnnImgSrc(src)) { flash('不支持的图片来源'); return; }
    const ed = $('annContentInput');
    if (!ed) return;
    const img = document.createElement('img');
    img.setAttribute('src', src);
    const sel = window.getSelection();
    if (sel && sel.rangeCount && !sel.isCollapsed &&
        ed.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      range.insertNode(img);
      img.after(document.createTextNode('​'));  // 图后零宽空格便于继续输入
      sel.removeAllRanges();
    } else {
      ed.appendChild(img);
      ed.appendChild(document.createTextNode('​'));
    }
  }
  // 切换图片面板显隐
  function toggleAnnImgPanel() {
    if (!ADMIN) { flashAdmin('请先开启管理员模式'); return; }
    const p = $('annImgPanel');
    if (p) p.style.display = p.style.display === 'none' ? 'flex' : 'none';
  }
  // 从 https 链接插入图片
  function insertAnnImageFromUrl() {
    const inp = $('annImgUrl');
    const url = (inp && inp.value || '').trim();
    if (!/^https:\/\//i.test(url)) { flash('仅支持 https 图片链接'); return; }
    insertAnnImage(url);
    if (inp) inp.value = '';
    const p = $('annImgPanel'); if (p) p.style.display = 'none';
  }
  // 本地选图 → 读为 data URI → 插入（保存时服务端会解码为静态文件）
  function onAnnImgFile(e) {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    if (!/^image\//.test(f.type)) { flash('请选择图片文件'); return; }
    const r = new FileReader();
    r.onload = () => {
      insertAnnImage(r.result);
      const p = $('annImgPanel'); if (p) p.style.display = 'none';
      const fi = $('annImgFile'); if (fi) fi.value = '';
    };
    r.readAsDataURL(f);
  }
  function toggleAnnEdit() {
    if (!ADMIN) { flashAdmin('请先开启管理员模式'); return; }
    const edit = $('annEdit'), view = $('annView'), btn = $('annEditBtn');
    if (!edit || !view) return;
    if (edit.style.display !== 'none') { cancelAnnEdit(); return; }  // 已在编辑态 → 收起
    const a = getAnnounce();
    $('annTitleInput').value = a.title || '';
    $('annContentInput').innerHTML = annHtml(a.content);  // 载入为可编辑 HTML
    edit.style.display = 'block';
    view.style.display = 'none';
    btn.textContent = '收起';
    setTimeout(() => $('annContentInput').focus(), 50);
  }
  function cancelAnnEdit() {
    const edit = $('annEdit'), view = $('annView'), btn = $('annEditBtn');
    if (edit) edit.style.display = 'none';
    if (view) view.style.display = 'block';
    if (btn) { btn.textContent = '编辑'; btn.style.display = ADMIN ? 'inline-flex' : 'none'; }
  }
  async function saveAnnouncement() {
    if (!ADMIN) { flashAdmin('请先开启管理员模式'); return; }
    const title = $('annTitleInput').value.trim();
    const content = sanitizeAnnHtml($('annContentInput').innerHTML);  // 净化后再存储
    const saveBtn = $('annSaveBtn');
    const oldText = saveBtn.textContent;
    saveBtn.disabled = true; saveBtn.textContent = '保存中…';
    let res;
    try {
      res = await fetch('/api/announcement', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ announcement: { title, content } })
      });
    } catch (err) {
      saveBtn.disabled = false; saveBtn.textContent = oldText;
      flashAdmin('保存失败（网络错误）');
      return;
    }
    saveBtn.disabled = false; saveBtn.textContent = oldText;
    if (!res.ok) {
      flashAdmin('保存失败' + (res.status === 403 ? '（无权限）' : ''));
      return;
    }
    const d = await res.json().catch(() => null);
    if (!d || !d.ok) { flashAdmin('保存失败'); return; }
    // 更新本地数据模型并立即重绘（下次轮询也会同步给其他终端）
    if (!RAW.announcement) RAW.announcement = {};
    RAW.announcement = d.announcement;
    cancelAnnEdit();
    renderAnnouncement();
    flashAdmin('公告已更新 ✓');
  }

  /* ---------- 公开 API ---------- */
  window.Reader = {
    goShelf() { pfClearHash(); PF_PEN = null; renderShelf(); showView('shelf'); },
    // 书架两种版式：'grid' 网格书架 / 'rail' 档案轨道。设置面板与顶栏按钮都走这里。
    setLayout(mode) { setLayout(mode); },
    toggleLayout() { toggleLayout(); },
    getLayout() { return document.body.getAttribute('data-shelf-layout') || 'grid'; },
    goNewWork() {
      if (!ADMIN) {
        flashAdmin(AUTH.username && AUTH.role === 'certified' && !AUTH.author
          ? '你的账号尚未设置笔名，先在「账号管理」里填一个笔名才能新建作品'
          : '请先以管理员身份登录');
        return;
      }
      location.href = '/edit.html?work=new';
    },
    // workId 可省略（阅读器「返回」按钮）：省略时回到当前作品，避免 hash 出现 undefined
    goDetail(workId) {
      const id = workId || curWorkId;
      renderDetail(id); showView('detail'); pushRoute(workPath(id));
    },
    // 目录项（<a href="/work/<id>/<n>">）的点击处理：
    // 普通左键 → 站内无刷新切换章节；修饰键 / 中键 → 放行浏览器默认，开新标签访问该章节子页
    chapterLink(ev, idx) {
      if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey
                 || (typeof ev.button === 'number' && ev.button !== 0))) return true;
      if (ev) ev.preventDefault();
      window.Reader.openChapter(idx);
      return false;
    },
    async openChapter(idx, fromDrawer) {
      if (fromDrawer) closeDrawer();
      await renderReader(idx);
      showView('reader');
      pushRoute(workPath(curWorkId, idx));
    },
    // 外链直达：某部作品的某一章（OP娘荐书卡片升级为「跳到第 N 章」时使用）
    async openWorkAt(workId, idx) {
      renderDetail(workId); showView('detail');
      const n = parseInt(idx, 10) || 1;
      if (D.chapters.some(c => c.index === n)) {
        await renderReader(n); showView('reader'); pushRoute(workPath(D.id, n));
      } else {
        pushRoute(workPath(D.id));
      }
    },
    async startReading() { await renderReader(1); showView('reader'); pushRoute(workPath(curWorkId, 1)); },
    async continueReading() {
      const saved = getProgress(curWorkId) || 1;  // 取当前作品的在读章节
      await renderReader(saved); showView('reader'); pushRoute(workPath(curWorkId, saved));
    },
    async prevChapter() { if (curChapter > 1) { await renderReader(curChapter - 1); window.scrollTo(0, 0); pushRoute(workPath(curWorkId, curChapter)); } },
    async nextChapter() { const n = curChapter + 1; if (D.chapters.find(x => x.index === n)) { await renderReader(n); window.scrollTo(0, 0); pushRoute(workPath(curWorkId, curChapter)); } },
    openDrawer, closeDrawer, toggleSettings, toggleTheme,
    // 听书（TTS）
    ttsEntry, ttsToggle, ttsSpeed, ttsStop: stopTTS,
    toggleRtMenu, closeRtMenu,
    rateCurrent, clearCurrentRating,
    renderComments, submitComment, deleteComment,
    openAnnouncement, closeAnnouncement, toggleAnnEdit, cancelAnnEdit, saveAnnouncement,
    onAnnWidgetClick,
    setAnnSelectionFormat, clearAnnSelectionFormat,
    annCmd, onAnnPaste, sanitizeAnnHtml,
    toggleAnnImgPanel, insertAnnImageFromUrl, onAnnImgFile,
    setTheme(t) { applyTheme(t); },
    editCurrent() {
      if (!ADMIN) {
        flashAdmin(AUTH.username && AUTH.role === 'certified' && !AUTH.author
          ? '你的账号尚未设置笔名，先在「账号管理」里填一个笔名才能编辑作品'
          : '请先以管理员身份登录');
        return;
      }
      if (D && !canEditWork(D)) { flashAdmin('你没有这部作品的编辑权限（仅初始管理员或本部作品的创建者账号可编辑）'); return; }
      // 先合并当前编辑保存的数据，确保打开的是最新版
      mergeEdit();
      // 跳转编辑页：query 在前、hash 在后，否则 URLSearchParams 读不到 work
      location.href = '/edit.html?work=' + encodeURIComponent(curWorkId) + '#ch' + curChapter;
    },
    toggleAuth, openAuth, closeAuth, submitAuth, setAuthMode, logout,
    openAgreement, closeAgreement, acceptAgreement,
    openAccountMgr, closeAccountMgr, setAccountRole,
    onAcctSearchInput, clearAcctSearch,
    openRoleConfirm, closeRoleConfirm, confirmRoleAction, onRoleConfirmMaskClick,
    saveAuthorName,
    // 个人主页 / 作者主页
    openProfile, goAuthor: openAuthor, pfTab, pfExpand,
    openPfPick, closePfPick, pfPickToggle, pfPickMove, savePfPick,
    openDashboard, closeDashboard, loadDashboard,
    // 顶栏搜索：宽屏用顶栏输入框，窄屏展开浮窗并聚焦浮窗内的输入框
    openSearch,
    closeSearch,
    runSearch(q) {
      syncSearchValue(q == null ? (searchState.q || '') : q);
      return runSearch(searchState.q && q == null ? searchState.q : String(q == null ? '' : q).trim());
    }
  };

  /* 兼容旧数据：早期 skd_progress 存的是全局数字（非按作品），
     首次加载时把它迁移成 { [currentWorkId]: 旧值 } 结构，避免覆盖其他作品。 */
  function migrateProgress() {
    const raw = localStorage.getItem(LS.progress);
    if (!raw) return;
    let val;
    try { val = JSON.parse(raw); } catch (e) { return; }
    if (typeof val === 'number') {           // 旧格式：纯数字
      const migrated = {};
      migrated[curWorkId] = val;
      localStorage.setItem(LS.progress, JSON.stringify(migrated));
    }
    // 已是对象则不动
  }

  /* ---------- 初始化 ---------- */
  // 记录上次服务端状态指纹，仅在状态变化时重建渲染（避免无谓刷新）
  // 拆成两个：目录指纹（作品增删改）+ 评论指纹。只有评论变了就不必重拉整份目录。
  let _lastVersion = '';
  let _lastCommentsVersion = '';
  // 最近一次真正发请求的时间：切标签页/点窗口都会触发轮询，这里做最小间隔节流
  let _lastPollAt = 0;
  const POLL_MIN_GAP = 15000;

  // 近实时同步：轮询 / 切回标签页时调用。
  // 比对数据文件版本号，变化才拉取完整数据并重绘（不打断阅读）。
  // 因数据文件 = 唯一真源，人人下载同一份 → 天然一套数据。
  async function pollData(force) {
    const now = Date.now();
    if (!force && now - _lastPollAt < POLL_MIN_GAP) return;   // 节流：15 秒内不重复问
    _lastPollAt = now;
    const vv = await SKD.getDataVersion();
    if (!vv) return;
    const v = vv.version;
    const cv = vv.commentsVersion || '';
    if (!force && v === _lastVersion) {
      // 目录没变，但评论变了 → 只取评论表就地刷新，不重拉整份目录
      if (cv && cv !== _lastCommentsVersion) {
        const cRes = await SKD.getComments();
        if (cRes && cRes.comments) {
          _lastCommentsVersion = cv;
          if (window.NOVEL_DATA) window.NOVEL_DATA.comments = cRes.comments;
          if (RAW) RAW.comments = cRes.comments;
          for (const w of WORKS) {
            const cs = cRes.comments[w.id] || [];
            w.comments = cs;
          }
          if (D && D.id) D.comments = cRes.comments[D.id] || [];
          if (D && D.id && $('view-detail').classList.contains('active')) renderComments();
          renderRatingBlock();
        }
      }
      return;
    }
    const first = !_lastVersion;                // 首轮不弹提示（那只是初始化）
    const d = await SKD.getData();
    if (!d) return;
    const keepId = D && D.id;                   // 记住当前正在看的作品，刷新后不跳走
    window.NOVEL_DATA = d;   // 覆盖脚本加载时的值
    RAW = d;
    AUTH_IDENTITIES = d.authorIdentities || [];
    _lastVersion = v;
    _lastCommentsVersion = d.commentsVersion || cv;
    renderAnnouncement();   // 公告可能随目录一起更新，重绘小窗与浮窗
    window.NOVEL_CONTENT = {};   // 清空正文缓存，下次阅读按需拉取最新
    const locksChanged = syncRatedLocks();   // 比对服务端 epoch，释放已被清空作品的本地锁
    rebuildWorks();          // 先刷新数据模型（三个视图共用）
    if (keepId) { const nd = WORKS.find(w => w.id === keepId); if (nd) D = nd; }
    // 按当前所在视图就地刷新：其他终端的改动不再需要手动刷新页面
    const cur = ['shelf', 'detail', 'reader'].find(n => $('view-' + n) && $('view-' + n).classList.contains('active')) || 'shelf';
    if (cur === 'shelf') {
      renderShelf();                       // 书架：立即重绘
    } else if (cur === 'detail') {
      if (D && D.id) renderDetail(D.id);   // 详情/目录：重绘以反映他人改动
      if (locksChanged) renderRatingBlock();
    } else {
      // 阅读态：不打断阅读，但把本节正文就地换成最新（保留滚动位置）
      if (D && D.id) {
        const y = window.scrollY;
        const chs = D.chapters || [];
        const idx = chs.some(c => c.index === curChapter) ? curChapter
                  : (chs[0] ? chs[0].index : 1);   // 当前章被其他终端删掉时回退到首章
        await renderReader(idx);
        window.scrollTo(0, y);
      }
      if (locksChanged) renderRatingBlock();
    }
    if (!first) showSyncToast('已同步其他终端的改动 ✓');
  }

  async function init() {
    // 作品子页（/work/<id>[/<n>]）先用随 HTML 一起下发的静态目录直出，
    // 不必等 /api/data 往返，深链打开就是内容而不是空书架。
    const deepWork = /^\/work\//.test(currentPath());
    if (deepWork) { try { pfRoute(); } catch (e) {} }
    const v0 = await SKD.getDataVersion();   // 记初始版本，避免首轮误拉
    _lastVersion = (v0 && v0.version) || '';
    _lastCommentsVersion = (v0 && v0.commentsVersion) || '';
    // 启动即拉取服务端数据（含 authorIdentities 等运行时注入字段），覆盖静态快照
    const d0 = await SKD.getData();
    if (d0) {
      window.NOVEL_DATA = d0;
      RAW = d0;
      AUTH_IDENTITIES = d0.authorIdentities || [];
    }
    // 主题已在 <head> 里由 assets/theme.js 同步定好（避免先浅后深的闪烁），
    // 这里只把 .theme-chip 的高亮与当前值对齐。
    applyTheme(window.OPTheme ? window.OPTheme.get() : (localStorage.getItem(LS.theme) || 'light'));
    applyReadingPrefs();
    migrateProgress();                        // 旧进度数据迁移（必须在读取进度前）
    // 读取服务端会话中的登录态（账号角色），并据此派生本地写权限标志
    await SKD.me();
    ADMIN = canWriteSite();
    // 深链（/work/<id>，如从 OP娘 问答页的书名链接进入）在上方 pfRoute() 时就已渲染详情页，
    // 那时 session 还没换成登录态，评论区与评分区按「游客」渲染后会一直停留（2468 行对
    // deepWork 有意跳过 renderDetail，避免重置滚动位置）。这里拿到 AUTH 后补一次重渲染：
    // 只重建这两个依赖登录态的区块，不碰正文、不动滚动位置。
    if (deepWork && D) {
      try { renderComments(); renderRatingBlock(); } catch (e) {}
    }
    syncRatedLocks();   // 初始化即比对服务端 epoch，释放已被清空作品的本地锁
    renderShelf();
    // 深链已在开头渲染过对应视图，这里不要抢回书架（否则会闪一下再跳回去）
    if (!deepWork) showView('shelf');   // 初始化品牌名（书架态显示「OP文学社」），避免首屏闪现旧标题
    applyLayout();                       // 恢复上次的版式（网格 / 档案轨道），并处理 ?layout=rail
    syncAdminUI();
    // 若编辑器有保存过修改，则合并到运行数据
    mergeEdit();
    if (D && !deepWork) renderDetail(D.id); // 刷新详情页使编辑按钮按模式显隐
    renderAnnouncement();      // 渲染公告小窗 + 浮窗（按管理员态显隐编辑按钮）
    // 旧版本把「公告小窗是否收起」存在本机，现已取消收起态，顺手把残留键清掉
    try { localStorage.removeItem(LS_ANN); } catch (e) {}

    // 字号/行距事件
    document.querySelectorAll('#fsSeg button').forEach(b => b.addEventListener('click', () => {
      localStorage.setItem(LS.fs, b.dataset.fs); applyReadingPrefs();
    }));
    document.querySelectorAll('#lhSeg button').forEach(b => b.addEventListener('click', () => {
      localStorage.setItem(LS.lh, b.dataset.lh); applyReadingPrefs();
    }));
    // 公告富文本编辑：让内容框回车产生 <br> 而非 <div>（便于白名单净化）
    try { document.execCommand('defaultParagraphSeparator', false, 'br'); } catch (e) {}
    // 公告粘贴：带格式内容先净化再插入（字体/字号/颜色等内联样式不会污染公告）
    const annEd = $('annContentInput');
    if (annEd) annEd.addEventListener('paste', onAnnPaste);
    // 「继续阅读」按钮：窗口尺寸变化后重新判定是否溢出（是否显示末尾淡出）
    window.addEventListener('resize', () => { try { fitContinueBtn(); } catch (e) {} });
    // 顶栏高度变化（换行、长书名、账号按钮出现）时重算公告小窗的避让位置
    window.addEventListener('resize', () => { try { syncTopbarHeight(); } catch (e) {} });
    if (window.ResizeObserver) {
      try {
        new ResizeObserver(() => { try { syncTopbarHeight(); } catch (e) {} })
          .observe($('mainTopbar'));
      } catch (e) {}
    }
    try { syncTopbarHeight(); } catch (e) {}
    // 公告图片：本地选图 → data URI 插入（保存时服务端解码为静态文件）
    const annImgFile = document.getElementById('annImgFile');
    if (annImgFile) annImgFile.addEventListener('change', onAnnImgFile);

    // 书架筛选：创作者下拉
    const fAuthor = $('filterAuthor');
    if (fAuthor) fAuthor.addEventListener('change', e => { filterAuthor = e.target.value; renderShelf(); });
    // 书架筛选：连载/完结 分段按钮
    document.querySelectorAll('#filterStatus button').forEach(b => b.addEventListener('click', () => {
      filterStatus = b.dataset.status; renderShelf();
    }));
    // 书架排序：评分 高→低 / 低→高
    document.querySelectorAll('#filterSort button').forEach(b => b.addEventListener('click', () => {
      filterSort = b.dataset.sort; renderShelf();
    }));
    // 重置筛选与排序
    const fReset = $('filterReset');
    if (fReset) fReset.addEventListener('click', () => {
      filterAuthor = 'all'; filterStatus = 'all'; filterSort = 'default'; renderShelf();
    });

    initSearch();   // 顶栏搜索：输入防抖 / 键盘导航 / 结果浮窗

    // 滚动进度
    window.addEventListener('scroll', () => {
      if ($('view-reader').classList.contains('active')) updateProgress();
    }, { passive: true });

    // 点击空白关闭设置面板
    document.addEventListener('click', e => {
      const pop = $('settingsPop');
      if (pop.classList.contains('open') && !pop.contains(e.target)) pop.classList.remove('open');
    });

    // 键盘翻章
    document.addEventListener('keydown', e => {
      if (!$('view-reader').classList.contains('active')) return;
      if (e.key === 'ArrowLeft') Reader.prevChapter();
      if (e.key === 'ArrowRight') Reader.nextChapter();
      if (e.key === 'Escape') { closeDrawer(); $('settingsPop').classList.remove('open'); }
    });

    // 近实时同步：每 20s 轮询一次；切回标签页立即拉取，使其他终端的修改即时可见。
    // 页面在后台时不轮询（浏览器本来就会节流，但这里显式跳过以免回到前台时堆积一批请求）；
    // 真正的节流在 pollData 内部（POLL_MIN_GAP），三个触发源加起来也不会打爆版本号接口。
    setInterval(() => { if (!document.hidden) pollData(); }, 20000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) pollData(); });
    // 阅读/浏览时滚动到底也不触发，靠上面的定时轮询即可；此处再加窗口 focus 兜底
    window.addEventListener('focus', () => { if (!document.hidden) pollData(); });

    // 地址栏 ↔ 视图：前进/后退（popstate）与老 hash 链接（hashchange）都重新定位
    window.addEventListener('popstate', () => { pfRoute(); });
    window.addEventListener('hashchange', () => { pfRoute(); });
    // 作品子页开头已渲染过；这里只处理 /me、/author/<笔名>、书架，
    // 避免在用户已开始阅读时把章节重新渲染、把滚动位置拉回顶部
    if (!deepWork) pfRoute();
  }
  document.addEventListener('DOMContentLoaded', init);
})();
