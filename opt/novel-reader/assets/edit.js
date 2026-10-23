/* ===== 文章编辑逻辑 ===== */
(function () {
  const SRC = window.NOVEL_DATA;
  let RAW = window.NOVEL_DATA;            // 数据文件即真理（轮询更新时重指向）
  const LS_THEME = 'skd_theme';
  const LS_PROGRESS = 'skd_progress';
  // 预设封面配色（与 style.css 中 .book-cover--{id} 同等调性，可自由扩展）
  const COVERS = [
    { id: 'g-blue',   css: 'linear-gradient(155deg,#DCE4EC 0%,#C4D0DC 45%,#AAB9C8 100%)' },   // 雪原冷蓝
    { id: 'g-purple', css: 'linear-gradient(155deg,#DED4EC 0%,#C9BBE0 45%,#AD9CCB 100%)' },   // 夜紫
    { id: 'g-rose',   css: 'linear-gradient(155deg,#F0DDEC 0%,#E2C3D8 45%,#CDA6C2 100%)' },   // 蔷薇
    { id: 'g-green',  css: 'linear-gradient(155deg,#D6E8DC 0%,#BBD6C6 45%,#9CC0AC 100%)' },   // 苔绿
    { id: 'g-amber',  css: 'linear-gradient(155deg,#F2E6CF 0%,#E4CFA6 45%,#CFA877 100%)' },   // 琥珀
    { id: 'g-slate',  css: 'linear-gradient(155deg,#CFD6DD 0%,#B3BCC6 45%,#94A0AD 100%)' },   // 石墨
    { id: 'g-night',  css: 'linear-gradient(155deg,#26333F 0%,#1B2731 55%,#12191F 100%)' },   // 暗夜
    { id: 'g-crimson',css: 'linear-gradient(155deg,#EBD0D0 0%,#D9A9A9 45%,#BF8080 100%)' }    // 绯红
  ];
  let data = null;
  // 预定（pending）值：点选后不写入 data、不上传服务器，
  // 仅在「保存作品信息」时一并落盘。null = 无预定改动。
  let pendingStatus = null;
  let pendingTitleColor = null;      // 当前编辑的作品对象（含 chapters）
  let curWorkId = RAW.current;
  let cur = 1;
  let isNewWork = false;  // 是否为本次新建的临时作品
  let AUTH_IDENTITIES = [];     // 服务端已关联作者身份（笔名）列表，由 /api/data 注入

  const $ = id => document.getElementById(id);

  /* ---------- 本地/站点 编辑范围切换（多级管理员权限） ----------
     - 普通管理员（000000 进入、非认证/初始）：永远「本地」，站点按钮置灰。
     - 认证/初始管理员：可切「本地」(本机沙盒) 与「站点」(真正写后端)。
     - 分级判定读服务端 RAW（initialAdmins/certifiedAdmins）。 */
  const LS_MODE = 'skd_edit_mode';
  const LS_LOCAL = 'skd_local_data';
  function getDeviceId() {
    let id = localStorage.getItem('skd_device') || '';
    if (!id) {
      try { id = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('d' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)); } catch (e) { id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
      try { localStorage.setItem('skd_device', id); } catch (e) {}
    }
    return id;
  }
  // 写权限：初始管理员，或「已关联作者笔名的认证管理员」。
  // 未关联笔名的认证管理员不得进入编辑页（服务端同样拒绝写入）。
  function isWriter() {
    return AUTH.role === 'initial' || (AUTH.role === 'certified' && !!AUTH.author);
  }
  function canWriteSite() {
    return isWriter();
  }
  // 作者归属编辑权限（与后端 can_edit_work 对齐）
  // - initial：全部作品；- 认证作者：仅本人笔名作品；- 其余：无编辑权
  function canEditWork(D) {
    if (AUTH.role === 'initial') return true;
    if (!AUTH.username || !D) return false;
    // 双通道归属：本部作品的创建者本人，或作品作者笔名 == 本人已认证笔名
    if (D.creator === AUTH.username) return true;
    return !!(AUTH.author && D.author === AUTH.author);
  }
  /* 编辑范围：默认「站点」（数据唯一真源），仅显式点过「本机」才进沙盒。
     历史回归：账号体系重写时默认值被反转成 local，导致编辑只落本机、
     其他终端完全看不到，而提示还写着「已同步到云端」。 */
  function getEditMode() {
    if (!canWriteSite()) return 'site';          // 无写权限：只读站点数据
    return localStorage.getItem(LS_MODE) === 'local' ? 'local' : 'site';
  }
  function inLocalSandbox() { return canWriteSite() && localStorage.getItem(LS_MODE) === 'local'; }
  function _loadLocal() { try { return JSON.parse(localStorage.getItem(LS_LOCAL)); } catch (e) { return null; } }
  function ensureLocal() {
    let l = _loadLocal();
    if (!l || !Array.isArray(l.works)) { l = JSON.parse(JSON.stringify(RAW || { works: [], announcement: {} })); localStorage.setItem(LS_LOCAL, JSON.stringify(l)); }
    return l;
  }
  function saveLocal(obj) { try { localStorage.setItem(LS_LOCAL, JSON.stringify(obj)); } catch (e) {} }
  function renderModeSwitch() {
    const sw = document.getElementById('modeSwitch');
    if (sw) {
      const adm = isWriter();
      sw.style.display = adm ? 'flex' : 'none';
      if (adm) {
        const m = getEditMode();
        const lb = document.getElementById('modeLocal'), sb = document.getElementById('modeSite');
        if (lb) lb.classList.toggle('active', m === 'local');
        if (sb) {
          const p = canWriteSite();
          sb.classList.toggle('active', m === 'site');
          sb.disabled = !p;
          sb.title = p ? '更改将写入站点（服务器）数据' : '仅认证/初始管理员可更改站点数据';
        }
      }
    }
    renderSandboxBar();
  }
  async function setEditMode(m) {
    localStorage.setItem(LS_MODE, m);
    if (m === 'site') { await syncFromServer(); }
    else { RAW = ensureLocal(); window.NOVEL_DATA = RAW; }
    if (typeof renderHeader === 'function') renderHeader();
    renderModeSwitch();
    if (m === 'local') toast('已切换到本机沙盒：改动只存本机，其他终端看不到');
  }

  /* ---------- 本机沙盒警示条（编辑页） ----------
     沙盒下的保存不写服务器，其他终端完全看不到。挂醒目横幅 + 一键退出/上传。 */
  const SANDBOX_BTN_CSS = 'cursor:pointer;border:1px solid rgba(255,255,255,.8);background:rgba(255,255,255,.12);color:#fff;border-radius:6px;padding:3px 10px;font-size:12.5px;font-family:inherit;white-space:nowrap';
  function renderSandboxBar() {
    let bar = document.getElementById('sandboxBar');
    if (!inLocalSandbox()) { if (bar) { bar.remove(); document.body.style.paddingTop = ''; } return; }
    if (bar) return;
    bar = document.createElement('div');
    bar.id = 'sandboxBar';
    bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:500;display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:center;padding:8px 14px;font-family:var(--sans,system-ui);font-size:13px;line-height:1.5;background:#8a5a00;color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.22)';
    bar.innerHTML =
      '<b>本机沙盒</b>' +
      '<span style="opacity:.94">保存只落本机，<b>不写服务器、其他终端看不到</b></span>' +
      '<button type="button" id="sandboxExitBtn" style="' + SANDBOX_BTN_CSS + '">退出沙盒，改存站点</button>' +
      '<button type="button" id="sandboxUpBtn" style="' + SANDBOX_BTN_CSS + '">把当前作品上传到站点</button>';
    document.body.appendChild(bar);
    document.body.style.paddingTop = '46px';
    document.getElementById('sandboxExitBtn').onclick = () => { setEditMode('site'); };
    document.getElementById('sandboxUpBtn').onclick = uploadCurrentToSite;
  }
  // 把当前沙盒里的作品写回站点，随后切到站点范围
  async function uploadCurrentToSite() {
    if (!data) return;
    if (!canEditWork(data)) { toast('⚠ 你对这部作品没有编辑权限，无法上传到站点'); return; }
    const ok = await saveWorkToServer(data);
    if (ok) { localStorage.setItem(LS_MODE, 'site'); renderModeSwitch(); toast('☁ 已上传到站点，其他终端可见'); }
  }

  /* ---------- 其他终端改动检测 ----------
     编辑页原本完全不轮询：另一终端改了同一部作品时，本页会一直显示旧内容，
     再一保存就把对方的改动覆盖掉。这里轮询站点版本号，变化即提示并可一键载入最新。 */
  let _watchVer = '';
  let _watchTimer = null;
  async function watchRemote() {
    let v = '';
    try { v = await SKD.getDataVersion(); } catch (e) { return; }
    if (!v) return;
    if (!_watchVer) { _watchVer = v; return; }   // 首次记基线
    if (v === _watchVer) return;                 // 无变化
    _watchVer = v;
    showRemoteBar();
  }
  function showRemoteBar() {
    let b = document.getElementById('remoteBar');
    if (!b) {
      b = document.createElement('div');
      b.id = 'remoteBar';
      b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:18px;z-index:520;display:flex;gap:10px;align-items:center;max-width:92vw;padding:9px 14px;border-radius:10px;background:rgba(20,20,22,.94);color:#f5f3ef;font-family:var(--sans,system-ui);font-size:13px;line-height:1.5;box-shadow:0 6px 24px rgba(0,0,0,.3)';
      b.innerHTML = '<span id="remoteBarTxt"></span>' +
        '<button type="button" id="remoteReloadBtn" style="' + SANDBOX_BTN_CSS + '">载入最新</button>' +
        '<button type="button" id="remoteCloseBtn" style="' + SANDBOX_BTN_CSS + '">忽略</button>';
      document.body.appendChild(b);
      document.getElementById('remoteReloadBtn').onclick = reloadFromServer;
      document.getElementById('remoteCloseBtn').onclick = () => { b.remove(); };
    }
    const t = document.getElementById('remoteBarTxt');
    if (t) t.textContent = '站点数据已更新（可能有其他终端在编辑）';
  }
  async function reloadFromServer() {
    const b = document.getElementById('remoteBar'); if (b) b.remove();
    try {
      await syncFromServer();
      if (inLocalSandbox()) { RAW = ensureLocal(); window.NOVEL_DATA = RAW; }
      await load();
      renderHeader(); renderModeSwitch();
      if (data && data.chapters && data.chapters.length) {
        loadChapter(data.chapters.some(c => c.index === cur) ? cur : data.chapters[0].index);
      }
      toast('已载入站点最新版本');
    } catch (e) { toast('载入失败，请重试'); }
  }

  // 按需拉取某本正文（章节 paras 数组），编辑端打开作品时填充
  async function ensureContent(workId) {
    try {
      const r = await SKD.getContent(workId);
      return (r && Array.isArray(r)) ? r : null;
    } catch (e) { return null; }
  }

  function getUserWorks() {
    return (RAW.works || []).filter(w => w.id && w.id.indexOf('user-') === 0);
  }

  // 从服务端拉取最新数据文件并覆盖到内存（打开编辑器时先同步一次，确保拿的是最新一份）
  async function syncFromServer() {
    const d = await SKD.getData();
    if (d && Array.isArray(d.works)) { window.NOVEL_DATA = d; RAW = d; AUTH_IDENTITIES = d.authorIdentities || []; }
  }

  // 把当前作品推送到服务端（增量更新该本，后端只重写这一本，天然不覆盖其他作品）。
  // 不再静默吞错：失败重试 3 次，并把结果写进 #saveHint 提示用户。
  async function saveWorkToServer(work) {
    let ok = false, ver = null;
    for (let i = 0; i < 3 && !ok; i++) {
      try { const r = await SKD.saveWork(work); ok = !!r; ver = (r && r.version) || ver; } catch (e) { ok = false; }
    }
    // 自己写入导致的版本变化要立刻对齐基线，否则会被误报成「其他终端改动」
    if (ok && ver) _watchVer = ver;
    const hint = document.getElementById('saveHint');
    if (hint) {
      hint.textContent = ok ? '☁ 已同步到站点 ' + new Date().toTimeString().slice(0, 8) : '⚠ 同步失败';
      hint.style.color = ok ? 'var(--accent)' : '#C0392B';
    }
    if (!ok) toast('⚠ 同步到站点失败，请检查网络后重试点保存');
    return ok;
  }

  // 打字防抖自动存盘+推云端（用户期望"打字即同步"）
  let _autoSaveT = null;
  function scheduleAutoSave() {
    if (_autoSaveT) clearTimeout(_autoSaveT);
    _autoSaveT = setTimeout(() => { persist(); }, 1000);
  }

  function getWorkFromRaw(id) {
    if (id === 'new') return null;
    return (RAW.works || []).find(w => w.id === id) || (RAW.works || [])[0];
  }
  // 判断当前作品是否在数据文件中（源数据或已保存的自建作品）
  function isSourceWork(id) {
    return (RAW.works || []).some(w => w.id === id);
  }

  function blankWork() {
    const id = 'user-' + Date.now().toString(36);
    return {
      id,
      title: '未命名作品',
      author: '佚名',
      meta: '原创',
      desc: '（还没有简介，点开「作品信息」添加一句吧）',
      cover: { kind: 'gradient', label: '未命名', titleColor: 'white' },
      chapters: [{
        index: 1, title: '第一章', subtitle: '',
        paras: ['（在这里写下你的第一段故事……）']
      }]
    };
  }

  async function load() {
    // 新建模式：直接拿到空白模板，无需读存储
    if (curWorkId === 'new') {
      isNewWork = true;
      data = blankWork();
      return;
    }
    // 数据文件即真理：取目录中的该作品（深拷贝），再按需拉正文填入
    const base = JSON.parse(JSON.stringify(getWorkFromRaw(curWorkId)));
    const ct = await ensureContent(curWorkId);
    if (ct && Array.isArray(ct)) {
      base.chapters.forEach((c, i) => { if (ct[i]) c.paras = ct[i]; });
    }
    data = base;
    resetPending();   // 载入数据时清空未保存的预定值
  }


  function isUserWork(id) {
    return isNewWork || (id && id.indexOf('user-') === 0) || (RAW.works || []).some(w => w.id === id);
  }

  function persist() {
    // 只保存当前编辑的作品（增量更新该本，不动其他作品 → 天然不互相覆盖）。
    RAW.works = (RAW.works || []).map(w => w.id === curWorkId ? JSON.parse(JSON.stringify(data)) : w);
    if (!RAW.works.some(w => w.id === curWorkId)) RAW.works.push(JSON.parse(JSON.stringify(data)));
    window.NOVEL_DATA = RAW;
    if (inLocalSandbox()) {
      saveLocal(RAW);
      const hint = document.getElementById('saveHint');
      if (hint) { hint.textContent = '⚠ 已存本机沙盒（其他终端看不到）'; hint.style.color = '#8a5a00'; }
    } else {
      saveWorkToServer(data);   // 增量更新该本，使其他终端可见
    }
  }

  function renderHeader() {
    // 品牌名始终跟随当前编辑中的 data（含未保存/已改标题）
    const brand = $('editBrandName');
    if (brand) brand.innerHTML = (data.title || '少女骑士病').replace(/骑士/, '<em>骑士</em>');
    // 元信息表单初值
    $('mTitle').value = data.title || '';
    $('mAuthor').value = data.author || '';
    $('mMeta').value = data.meta || '';
    $('mCover').value = (data.cover && data.cover.label) || '';
    $('mDesc').value = data.desc || '';
    $('mSlogan').value = (data.slogan || '').trim();
    // 封面色板 + 预览
    renderCoverSwatches();
    syncCoverPreview();
    // 封面文字颜色：高亮当前选中的色段 + 应用预览
    syncTitleColorSeg();
    syncCoverPreview();   // 确保颜色与文字一起生效
    // 作品状态高亮
    const st = pendingStatus || data.status || 'ongoing';
    document.querySelectorAll('#statusSeg button').forEach(b =>
      b.classList.toggle('active', b.dataset.status === st));
    // 侧栏作品信息预览
    renderMetaPreview();
  }

  // 侧栏「编辑作品信息」按钮下方的简要预览
  function renderMetaPreview() {
    const el = $('metaPreview');
    if (!el) return;
    const slog = (data.slogan || '').trim()
      ? '“' + data.slogan.trim() + '”' : '（未设置底部标志语）';
    el.innerHTML =
      `<div class="mp-row"><span>书名</span><b>${esc(data.title || '未命名作品')}</b></div>` +
      `<div class="mp-row"><span>作者</span><b>${esc(data.author || '佚名')}</b></div>` +
      `<div class="mp-row"><span>状态</span><b>${(pendingStatus || data.status) === 'finished' ? '已完结' : '连载中'}${pendingStatus ? ' <span class="mp-pend">待保存</span>' : ''}</b></div>` +
      `<div class="mp-slogan">${esc(slog)}</div>`;
  }

  function setStatus(s) {
    // 只登记预定值（与已保存值相同 = 取消预定）；不写 data、不 persist
    pendingStatus = (s === savedStatus()) ? null : s;
    const cur = pendingStatus || savedStatus();
    document.querySelectorAll('#statusSeg button').forEach(b =>
      b.classList.toggle('active', b.dataset.status === cur));
    renderPendingMarks();
    renderMetaPreview();
    const label = s === 'finished' ? '已完结' : '连载中';
    const msg = pendingStatus
      ? ('已预定状态：' + label + '（点「保存作品信息」后生效）')
      : ('状态已还原为已保存值：' + label);
    toast(msg);              // 全局 toast（必见）
    statusFlash(msg);        // 左侧面板内联提示（即时就近反馈）
  }

  // 状态切换的局部反馈：显示在左侧面板状态按钮下方，无需去看右侧编辑区
  function statusFlash(msg) {
    const h = $('statusHint');
    if (!h) return;
    h.textContent = msg;
    h.classList.add('show');
    clearTimeout(statusFlash._t);
    statusFlash._t = setTimeout(() => h.classList.remove('show'), 1800);
  }

  // 全局 toast：固定页面底部居中，任何操作都可见；安全降级到 #saveHint
  function toast(msg) {
    const t = $('toast');
    if (t) {
      t.textContent = msg;
      t.classList.add('show');
      clearTimeout(toast._t);
      toast._t = setTimeout(() => t.classList.remove('show'), 2000);
      return;
    }
    flash(msg); // 兜底
  }

  /* ---------- 封面设置 ---------- */
  function coverId() {
    return (data.cover && data.cover.id) || 'g-blue';
  }
  function coverCss(id) {
    const c = COVERS.find(x => x.id === id) || COVERS[0];
    return c.css;
  }
  function renderCoverSwatches() {
    const curId = coverId();
    const usingImg = !!(data.cover && data.cover.kind === 'image');
    $('coverSwatches').innerHTML = COVERS.map(c => `
      <div class="sw ${!usingImg && c.id === curId ? 'active' : ''}" style="background:${c.css}" title="${c.id}"
           onclick="Editor.pickCover('${c.id}')"></div>`).join('');
  }
  function pickCover(id) {
    data.cover = data.cover || {};
    data.cover.kind = 'gradient';
    data.cover.id = id;
    data.cover.css = coverCss(id);
    delete data.cover.image;   // 选纯色即放弃导入图片
    // 不强制回填书名：封面文字以「封面文字」输入框为准——空则空、有则依文字
    renderCoverSwatches();
    syncCoverPreview();
    persist();   // 立即落盘，避免切章/切作品时丢失
    flash('封面配色已选 ✓');
  }
  // ===== 预定（pending）机制：状态 / 文字颜色 点选后不立即生效 =====
  function savedStatus() { return (data && data.status) ? data.status : 'ongoing'; }
  function savedTitleColor() { return (data && data.cover && data.cover.titleColor) || 'white'; }
  function hasPending() { return pendingStatus !== null || pendingTitleColor !== null; }
  function resetPending() { pendingStatus = null; pendingTitleColor = null; renderPendingMarks(); }
  // 切换两处「待保存」徽标的显隐
  function renderPendingMarks() {
    [['statusPendTag', pendingStatus !== null],
     ['titleColorPendTag', pendingTitleColor !== null]].forEach(function (pair) {
      const el = document.getElementById(pair[0]);
      if (el) el.classList.toggle('show', !!pair[1]);
    });
  }
  // 取消：丢弃未保存的预定值，UI 回到已保存状态
  function discardPending() {
    if (!hasPending()) return;
    resetPending();
    syncTitleColorSeg();
    syncCoverPreview();
    renderHeader();
    renderMetaPreview();
  }

  // 封面文字颜色：白 / 黑 两段式切换
  function titleColor() {
    if (pendingTitleColor) return pendingTitleColor;   // 预定值优先（预览所见即所得）
    return (data.cover && data.cover.titleColor) || 'white';
  }
  function syncTitleColorSeg() {
    const cur = titleColor();
    document.querySelectorAll('#titleColorSeg button').forEach(b =>
      b.classList.toggle('active', b.dataset.color === cur));
  }
  function setTitleColor(c) {
    if (c !== 'black' && c !== 'white') c = 'white';
    // 只登记预定值（与已保存值相同 = 取消预定）；不写 data、不 persist
    pendingTitleColor = (c === savedTitleColor()) ? null : c;
    const cn = (c === 'black') ? '黑' : '白';
    syncTitleColorSeg();
    syncCoverPreview();    // 预览跟随预定值，便于先确认效果
    renderPendingMarks();
    renderMetaPreview();
    if (pendingTitleColor) {
      toast('已预定封面文字颜色：' + cn + '（点「保存作品信息」后生效）');
      flash('封面文字颜色：' + cn + ' ● 待保存');
    } else {
      toast('封面文字颜色已还原为已保存值：' + cn);
      flash('封面文字颜色：' + cn + ' ✓');
    }
  }
  // 导入本地图片作为封面：读取为 DataURL 存于 data.cover.image
  function importCoverImage(file) {
    if (!file) return;
    if (!/^image\//.test(file.type)) { flash('请选择图片文件'); return; }
    const reader = new FileReader();
    reader.onload = e => {
      const url = e.target.result;
      data.cover = data.cover || {};
      data.cover.kind = 'image';
      data.cover.image = url;
      // 封面文字以输入框为准，不强制回填书名
      renderCoverSwatches();
      syncCoverPreview();
      persist();
      flash('已导入本地封面图片 ✓');
    };
    reader.onerror = () => flash('图片读取失败，请重试');
    reader.readAsDataURL(file);
  }
  function clearCoverImage() {
    if (data.cover) { delete data.cover.image; if (data.cover.kind === 'image') data.cover.kind = 'gradient'; }
    syncCoverPreview();
    persist();
    flash('已移除封面图片 ✓');
  }
  function clearCoverText() {
    const el = $('mCover');
    if (el) el.value = '';
    if (data.cover) data.cover.label = '';
    // 仅隐藏封面中央标题（文字已空），不回退书名——与「有文字依文字填充」一致
    const titleEl = $('cpTitle');
    if (titleEl) { titleEl.textContent = ''; titleEl.style.display = 'none'; }
    persist();
    flash('已移除封面文字 ✓');
  }
  function usingCoverImage() {
    return !!(data.cover && data.cover.kind === 'image' && data.cover.image);
  }
  function syncCoverPreview() {
    const cp = $('coverPreview');
    if (!cp) return;
    if (usingCoverImage()) {
      cp.style.background = `center / cover no-repeat url("${data.cover.image}")`;
    } else {
      cp.style.background = coverCss(coverId());
    }
    // 封面文字：仅当输入框为空（已移除/未填）时不显示标题；有文字则依文字填充
    const label = $('mCover').value.trim();
    const col = titleColor() === 'black' ? '#141414' : '#ffffff';
    if (label) {
      $('cpTitle').textContent = label;
      $('cpTitle').style.display = 'block';
      $('cpTitle').style.color = col;
    } else {
      $('cpTitle').textContent = '';
      $('cpTitle').style.display = 'none';
    }
    // 下方英文名也跟随颜色（暗底浅、亮底深，保持协调）
    $('cpEn').textContent = 'OP LITERATURE CLUB';
    $('cpEn').style.color = titleColor() === 'black' ? 'rgba(20,20,20,.6)' : 'rgba(255,255,255,.65)';
    // 「移除图片」按钮仅在已导入图片时显示
    const clr = $('coverImgClear');
    if (clr) clr.style.display = usingCoverImage() ? 'inline-block' : 'none';
  }

  function openMetaModal() {
    const mask = $('metaMask');
    if (mask) mask.style.display = 'flex';
  }
  function closeMetaModal() {
    discardPending();   // 关闭/取消 = 放弃未保存的预定值
    const mask = $('metaMask');
    if (mask) mask.style.display = 'none';
  }
  function toggleDanger() {
    const b = $('dangerBody');
    const open = b.style.display === 'none';
    b.style.display = open ? 'block' : 'none';
    $('dangerBody').parentElement.classList.toggle('open', open);
  }

  function saveMeta() {
    data.title = $('mTitle').value.trim() || '未命名作品';
    data.author = $('mAuthor').value.trim() || '佚名';
    data.meta = $('mMeta').value.trim() || '原创';
    data.desc = $('mDesc').value.trim() || '';
    data.slogan = $('mSlogan').value.trim();   // 底部标志语（可为空，留空则用默认语）
    if (!data.status) data.status = 'ongoing';
    // 此刻才真正应用「预定」的状态（此前只登记、不落盘）
    if (pendingStatus !== null) data.status = pendingStatus;
    const cv = $('mCover').value.trim();
    data.cover = data.cover || { id: 'g-blue' };
    // 封面文字：有文字→依文字填充；为空→移除（显式存空串，不回退书名）
    data.cover.label = cv;
    // 封面文字颜色（白/黑）：此刻才应用预定值；无预定则保持已保存值
    if (pendingTitleColor !== null) data.cover.titleColor = pendingTitleColor;
    else data.cover.titleColor = titleColor();
    // 同步预览框标题显隐：有文字显示、空则隐藏
    const titleEl = $('cpTitle');
    if (titleEl) {
      titleEl.textContent = cv;
      titleEl.style.display = cv ? 'block' : 'none';
    }
    // 若当前用导入图片作封面，保留 image/kind；否则确保纯色封面数据完整
    if (data.cover.kind === 'image' && data.cover.image) {
      // 保持 image 封面，无需 css
    } else {
      data.cover.kind = 'gradient';
      if (!data.cover.css) data.cover.css = coverCss(data.cover.id || 'g-blue');
    }
    persist();
    resetPending();      // 预定已落盘，清除「待保存」徽标
    renderHeader();
    closeMetaModal();
    flash('作品信息已保存 ✓');
  }

  /* ---------- 删除作品 ---------- */
  // 两阶段确认：首次点"删除"→ 进入二次确认态；再次点才真删。
  // 不用原生 confirm()：在部分预览/iframe 沙箱环境里 confirm 会被拦截，导致完全无反馈。
  let delArmed = false;
  function deleteWork() {
    const name = data.title || '此命名作品';
    if (!delArmed) {
      delArmed = true;
      $('delName').textContent = name;
      $('delConfirm').style.display = 'block';
      const btn = $('delBtn');
      btn.textContent = '确认删除「' + (name.length > 10 ? name.slice(0, 10) + '…' : name) + '」';
      btn.classList.add('armed');
      flash('请再次点击以确认删除');
      return;
    }
    // 二次确认：执行删除
    delArmed = false;

    // 数据文件即真理：从目录移除该作品并删除其正文文件（增量，不动其他作品）
    RAW.works = (RAW.works || []).filter(w => w.id !== curWorkId);
    window.NOVEL_DATA = RAW;
    if (inLocalSandbox()) {
      saveLocal(RAW);
    } else {
      SKD.deleteWork(curWorkId);   // 增量删除该本
    }

    flash('已删除「' + name + '」✓ 即将返回书架');
    const btn = $('delBtn');
    if (btn) { btn.disabled = true; btn.textContent = '已删除 ✓'; }
    setTimeout(() => { location.href = 'index.html'; }, 1200);
  }

  // ===== 移动端：侧栏折叠为抽屉，编辑区占满屏幕 =====
  function isNarrow() {
    return window.matchMedia && window.matchMedia('(max-width: 760px)').matches;
  }
  function toggleSide() {
    const side = $('editSide') || document.querySelector('.edit-side');
    if (!side) return;
    const open = side.classList.toggle('open');
    const btn = $('sideToggleBtn');
    if (btn) btn.textContent = open ? '收起 ▴' : '章节 · 信息 ▾';
  }
  // 窄屏下选中章节 / 进入编辑后自动收起，避免抽屉挡住正文
  function collapseSide() {
    if (!isNarrow()) return;
    const side = $('editSide') || document.querySelector('.edit-side');
    if (side && side.classList.contains('open')) toggleSide();
  }
  // 初始化折叠按钮文案（每次启动编辑器时）
  function initSideToggle() {
    const side = $('editSide') || document.querySelector('.edit-side');
    const btn = $('sideToggleBtn');
    if (!side || !btn) return;
    btn.textContent = side.classList.contains('open') ? '收起 ▴' : '章节 · 信息 ▾';
  }

  function renderList() {
    $('editChList').innerHTML = data.chapters.map(c => `
      <div class="edit-ch-item ${c.index === cur ? 'active' : ''}" onclick="Editor.select(${c.index})">
        <div class="eci-t">${esc(c.title || '（未命名章节）')}</div>
        <div class="eci-s">${esc(c.subtitle || '（无副标题）')}</div>
        <div class="eci-n">${c.paras.length} 段 · ${c.paras.reduce((s,p)=>s+p.length,0)} 字</div>
      </div>`).join('');
  }

  function loadChapter(idx) {
    const c = data.chapters.find(x => x.index === idx);
    if (!c) return;
    cur = idx;
    $('editTitle').value = c.title;
    $('editSub').value = c.subtitle || '';
    $('editArea').value = c.paras.join('\n');
    updateStat();
    renderList();
  }

  function updateStat() {
    const txt = $('editArea').value;
    const lines = txt.split('\n').map(s => s.trim()).filter(Boolean);
    const chars = lines.join('').length;
    $('editStat').textContent = lines.length + ' 段 · ' + chars + ' 字';
  }

  function save() {
    const c = data.chapters.find(x => x.index === cur);
    if (c) {
      c.title = $('editTitle').value.trim() || c.title;
      c.subtitle = $('editSub').value.trim();
      c.paras = $('editArea').value.split('\n').map(s => s.trim()).filter(Boolean);
    }
    persist();   // 按当前范围落盘：站点模式写服务器，沙盒模式只写本机
    // 同步阅读进度：按作品分别存储（与阅读器共享同一份 skd_progress[workId]）
    let progAll = {};
    try { progAll = JSON.parse(localStorage.getItem(LS_PROGRESS) || '{}'); } catch (e) {}
    progAll[curWorkId] = (c ? c.index : (data.chapters[0] && data.chapters[0].index) || 1);
    localStorage.setItem(LS_PROGRESS, JSON.stringify(progAll));
    renderList();
    renderHeader();
    updateStat();
    // 如实反馈：沙盒模式绝不能再显示「已同步到云端」（这是历史上多端不一致的元凶）
    flash(inLocalSandbox()
      ? '⚠ 已存本机沙盒（其他终端看不到）'
      : '☁ 已同步到站点 ' + new Date().toTimeString().slice(0, 8));
  }

  function newWork() {
    // 保存当前再跳转
    const c = data.chapters.find(x => x.index === cur);
    if (c && !isNewWork) {
      c.title = $('editTitle').value.trim() || c.title;
      c.subtitle = $('editSub').value.trim();
      c.paras = $('editArea').value.split('\n').map(s => s.trim()).filter(Boolean);
      persist();
    }
    location.href = 'edit.html?work=new';
  }

  function addChapter() {
    // 在当前所处章节（cur）之后插入新章节，而非追加到末尾；不预设"第X章"标题（留空由用户自填）
    const pos = data.chapters.findIndex(x => x.index === cur);
    const insertAt = pos >= 0 ? pos + 1 : data.chapters.length;
    const nc = { index: 0, title: '', subtitle: '', paras: ['（新章节正文，逐段换行填写）'] };
    data.chapters.splice(insertAt, 0, nc);
    // 重新顺序编号（index 与数组顺序保持一致）
    data.chapters.forEach((c, i) => { c.index = i + 1; });
    persist();
    // 打开刚新建的章节（置于当前章之后）
    cur = nc.index;
    loadChapter(cur);
    flash('已新增章节 ✓（位于当前章节之后）');
  }

  function delChapter() {
    if (data.chapters.length <= 1) { flash('至少保留一章'); return; }
    // 用页面内自定义弹窗替代原生 confirm（原生 confirm 在预览沙箱里常被拦截而"点了没反应"）
    const t = (data.chapters.find(x => x.index === cur) || {}).title || '本章';
    const mask = $('delChMask');
    const txt = $('delChText');
    if (mask && txt) {
      txt.textContent = '确定删除「' + t + '」？此操作不可撤销。';
      mask.style.display = 'flex';
      return;
    }
    // 兜底：无弹窗元素时直接执行（极少情况）
    doDelChapter();
  }

  // 真正执行删除（自定义弹窗"确认"后调用）
  function doDelChapter() {
    const deletedTitle = (data.chapters.find(x => x.index === cur) || {}).title || '本章';
    const nextIdx = cur >= data.chapters.length ? data.chapters[cur - 2].index : data.chapters.find(x => x.index === cur + 1).index;
    data.chapters = data.chapters.filter(x => x.index !== cur);
    // 重新编号
    data.chapters.forEach((c, i) => c.index = i + 1);
    persist();
    loadChapter(nextIdx);
    renderList();              // 确保左侧章节列表立即刷新（删掉的消失、编号更新）
    const d = $('editDelHint');
    if (d) {
      d.textContent = '已删除「' + deletedTitle + '」并跳转上一章';
      d.classList.add('show');
      clearTimeout(doDelChapter._t);
      doDelChapter._t = setTimeout(() => d.classList.remove('show'), 2600);
    }
    flash('已删除「' + deletedTitle + '」✓');
  }

  // 删除本章弹窗：确认 / 取消
  function bindDelChModal() {
    const mask = $('delChMask');
    if (!mask) return;
    $('delChCancel').onclick = () => { mask.style.display = 'none'; };
    $('delChOk').onclick = () => { mask.style.display = 'none'; doDelChapter(); };
    mask.addEventListener('click', e => { if (e.target === mask) mask.style.display = 'none'; });
  }

  function flash(msg) {
    // 主反馈：全局 toast（必见）
    toast(msg);
    // 次反馈：右侧编辑区原有提示（保留就近可见性）
    const h = $('saveHint');
    if (h) {
      h.textContent = msg; h.classList.add('show');
      clearTimeout(flash._t);
      flash._t = setTimeout(() => h.classList.remove('show'), 1800);
    }
  }
  function esc(s) {
    return (s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }

  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem(LS_THEME, t);
  }
  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  }

  window.Editor = {
    select(idx) { loadChapter(idx); collapseSide(); },   // 移动端选完章节自动收起抽屉
    save, addChapter, delChapter, toggleTheme,
    openMetaModal, closeMetaModal, toggleDanger, saveMeta, pickCover, setStatus, newWork, deleteWork,
    toggleSide,
    acceptAgreement, closeAgreement,
    importCoverImage, clearCoverImage, clearCoverText, setTitleColor,
    setEditMode, renderModeSwitch,
    loginFromLock,
    backToReader() { location.href = 'index.html'; }
  };

  async function init() {
    document.documentElement.setAttribute('data-theme', localStorage.getItem(LS_THEME) || 'light');
    // 编辑页依据服务端会话中的账号角色判定是否可写（防止绕过主页直接编辑）
    await SKD.me();
    if (!isWriter()) { showEditLock(AUTH.username ? 'no-identity' : 'login'); return; }
    if (AUTH.agreement_ok === false) { showAgreementGate(); return; }   // 未签署创作者协议：先签后编辑
    startEditor();
  }

  // 未登录 / 非管理员：弹出登录浮窗（不破坏底层编辑 DOM，登录成功后续启编辑器）
  function showEditLock(reason) {
    // 已登录的认证管理员但未关联作者笔名：提示去申请认证，而不是要求再登录一次
    if (reason === 'no-identity' && $('noIdentityMask')) {
      $('noIdentityMask').style.display = 'flex';
      return;
    }
    const mask = $('editLockMask');
    if (mask) mask.style.display = 'flex';
  }
  // 未签署创作者协议：弹出协议浮窗，同意后才启动编辑器（未签署不得编辑）
  async function showAgreementGate() {
    const mask = $('agreementMask');
    if (!mask) { startEditor(); return; }
    mask.style.display = 'flex';
    await fillAgreement($('agreementBody'), $('agreementTitle'), $('agreementSub'));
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
      (ag.preamble ? '<p class="ag-pre">' + esc(ag.preamble) + '</p>' : '') +
      (ag.sections || []).map(function (s) {
        return '<h4>' + esc(s.h || '') + '</h4>' +
          (s.p || []).map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('');
      }).join('');
    const btn = $('agreementAccept');
    if (btn) btn.style.display = ag.accepted ? 'none' : 'inline-flex';
    return true;
  }
  async function acceptAgreement() {
    const err = $('agreementErr');
    if (err) err.textContent = '';
    const r = await SKD.acceptAgreement();
    if (!r || r.ok !== true) { if (err) err.textContent = '签署失败，请刷新重试'; return; }
    await SKD.me();
    const mask = $('agreementMask');
    if (mask) mask.style.display = 'none';
    startEditor();          // 签署完成 → 进入编辑器
  }
  function closeAgreement() {
    const mask = $('agreementMask');
    if (mask) mask.style.display = 'none';
    location.href = 'index.html';   // 未签署不能编辑：退回书架
  }
  // 无作者归属编辑权限：弹窗提示（不破坏底层编辑 DOM）
  function showWorkLock() {
    const mask = $('workLockMask');
    if (mask) mask.style.display = 'flex';
  }
  async function loginFromLock() {
    const u = ($('editLockUser').value || '').trim();
    const p = $('editLockPwd').value || '';
    if (!u || !p) { $('editLockErr').textContent = '请输入用户名和密码'; return; }
    const r = await SKD.login(u, p);
    if (!r || !r.ok) { $('editLockErr').textContent = (r && r.error) || '登录失败'; return; }
    await SKD.me();
    if (!isWriter()) {
      const e = $('editLockErr'); if (e) e.textContent = '';
      showEditLock(AUTH.username ? 'no-identity' : 'login');
      return;
    }
    const mask = $('editLockMask');
    if (mask) mask.style.display = 'none';
    startEditor();
  }

  // 真正启动编辑器（已确认具备写权限）
  async function startEditor() {
    // 从阅读器带来的 ?work= 指定作品
    const q = new URLSearchParams(location.search).get('work');
    if (q) curWorkId = q;
    // 首次使用（从未选过范围）→ 显式落盘「站点」，与默认值一致，避免误入沙盒
    if (!localStorage.getItem(LS_MODE)) localStorage.setItem(LS_MODE, 'site');
    await syncFromServer();   // 先同步最新数据目录，再载入编辑
    if (inLocalSandbox()) { RAW = ensureLocal(); window.NOVEL_DATA = RAW; } // 仅显式沙盒才载入本机快照
    // 作者归属校验：已有作品且当前账号无权编辑时，弹出无权限浮窗（新建作品始终允许）
    if (curWorkId !== 'new') {
      const target = getWorkFromRaw(curWorkId);
      if (target && !canEditWork(target)) { showWorkLock(); return; }
    }
    await load();           // 载入当前作品（按需拉正文填入）
    renderHeader();
    initSideToggle();     // 同步侧栏折叠按钮文案（窄屏默认收起）
    renderModeSwitch();     // 初始化编辑范围切换按钮
    bindDelChModal();         // 绑定删除本章弹窗（替代原生 confirm）
    // 支持从阅读器带 #chN 跳转过来
    let start = data.chapters[0].index;
    if (location.hash.startsWith('#ch')) {
      const n = parseInt(location.hash.slice(3), 10);
      if (data.chapters.find(x => x.index === n)) start = n;
    }
    loadChapter(start);
    // 其他终端改动检测：记基线并每 10s 轮询一次
    _watchVer = await SKD.getDataVersion() || '';
    if (_watchTimer) clearInterval(_watchTimer);
    _watchTimer = setInterval(watchRemote, 10000);
    $('editArea').addEventListener('input', () => { updateStat(); scheduleAutoSave(); });
    // 封面文字输入时实时预览
    const mc = $('mCover');
    if (mc) mc.addEventListener('input', syncCoverPreview);
    // 导入本地封面图片
    const cf = $('coverFile');
    if (cf) cf.addEventListener('change', e => {
      const f = e.target.files && e.target.files[0];
      importCoverImage(f);
      e.target.value = '';   // 允许重复选同一文件
    });
    bindMetaModal();          // 绑定作品信息弹窗（遮罩/ESC 关闭）
    // 轻量轮询：让"选择作品"列表能反映其他终端新建/修改的作品（不触碰内存 data，避免丢失未保存改动）
    setInterval(pollServer, 20000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) pollServer(); });
  }

  // 编辑端近实时：从服务端拉最新数据（检测其他终端改动，不覆盖正在编辑的 data）
  async function pollServer() {
    await syncFromServer();
  }

  // 作品信息弹窗：点击遮罩或按 ESC 关闭
  function bindMetaModal() {
    const mask = $('metaMask');
    if (!mask) return;
    mask.addEventListener('click', e => { if (e.target === mask) closeMetaModal(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && mask.style.display !== 'none') closeMetaModal(); });
    window.addEventListener('beforeunload', e => {
      if (!hasPending()) return;
      e.preventDefault(); e.returnValue = '';
    });
  }
  document.addEventListener('DOMContentLoaded', init);
})();
