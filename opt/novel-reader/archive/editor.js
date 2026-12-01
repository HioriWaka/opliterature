/* =====================================================================
   OP 文学社 · 作品档案编辑器（站点版）
   改动直接写回主站 /api/work/<id>，与书架、阅读页共用同一份数据；
   账号沿用主站的 session cookie，权限判定与 assets/edit.js 严格对齐。
   ===================================================================== */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const OP = () => window.OP;
  const SKD = () => window.SKD;

  const PLACEHOLDER_COVER =
    'data:image/svg+xml;charset=utf-8,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800">' +
        '<rect width="600" height="800" fill="#2a2c28"/>' +
        '<text x="300" y="410" text-anchor="middle" font-family="serif" font-size="42" fill="#8d9188">新作品</text>' +
      '</svg>'
    );

  const ed = {
    workId: null,
    chapterIndex: 0,
    dirty: false,
    ready: false,
    busy: false,
    gateOpen: false,
    els: {}
  };

  /* ---------------- 工具 ---------------- */
  function charCount(text) {
    return String(text || '').replace(/\s/g, '').length;
  }

  function fmt(n) {
    if (!n) return '0';
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
    return String(n);
  }

  function markDirty(message) {
    ed.dirty = true;
    if (ed.els.dirty) ed.els.dirty.textContent = message || '有未保存的改动';
  }

  function clearDirty() {
    ed.dirty = false;
    if (ed.els.dirty) ed.els.dirty.textContent = '';
  }

  function toast(message) {
    if (OP() && OP().toast) OP().toast(message);
  }

  function currentWork() {
    const state = OP().state;
    return state.works.find((w) => w.id === ed.workId) || null;
  }

  function auth() {
    return window.AUTH || {};
  }

  /* 与主站 assets/edit.js 的 isWriter / canEditWork 保持一致 */
  function isWriter() {
    const A = auth();
    return A.role === 'initial' || (A.role === 'certified' && !!A.author);
  }

  function canEditWork(work) {
    const A = auth();
    if (A.role === 'initial') return true;
    if (A.role !== 'certified') return false;
    if (A.allWorks === true) return true;
    if (!work) return true;                       // 新建作品
    if (work.creator && work.creator === A.username) return true;
    if (A.author && work.author === A.author) return true;
    return false;
  }

  /* ---------------- 登录 / 协议 / 权限闸门 ---------------- */
  function ensureGate() {
    let gate = $('opEditorGate');
    if (gate) return gate;
    gate = document.createElement('div');
    gate.id = 'opEditorGate';
    gate.className = 'op-gate';
    gate.innerHTML =
      '<div class="op-gate__panel">' +
      '<p class="op-gate__kicker">ACCOUNT</p>' +
      '<h3 class="op-gate__title" id="opGateTitle">需要登录</h3>' +
      '<div class="op-gate__body" id="opGateBody"></div>' +
      '<div class="op-gate__form" id="opGateForm">' +
      '<label>主站账号<input id="opGateUser" type="text" autocomplete="username" placeholder="用户名"></label>' +
      '<label>密码<input id="opGatePwd" type="password" autocomplete="current-password" placeholder="密码"></label>' +
      '<p class="op-gate__err" id="opGateErr"></p>' +
      '</div>' +
      '<div class="op-gate__actions">' +
      '<button class="pill pill--solid" type="button" id="opGateLogin">登录</button>' +
      '<button class="pill" type="button" id="opGateAccept" hidden>同意并继续</button>' +
      '<button class="pill pill--ghost" type="button" id="opGateClose">返回</button>' +
      '</div>' +
      '</div>';
    document.body.appendChild(gate);
    $('opGateClose').addEventListener('click', closeGate);
    $('opGateLogin').addEventListener('click', doLogin);
    $('opGatePwd').addEventListener('keydown', (event) => { if (event.key === 'Enter') doLogin(); });
    $('opGateAccept').addEventListener('click', doAcceptAgreement);
    return gate;
  }

  function openGate(title, body, mode) {
    const gate = ensureGate();
    ed.gateOpen = true;
    gate.classList.add('is-open');
    $('opGateTitle').textContent = title;
    const bodyEl = $('opGateBody');
    bodyEl.innerHTML = body || '';
    const form = $('opGateForm');
    const login = $('opGateLogin');
    const accept = $('opGateAccept');
    form.hidden = mode !== 'login';
    login.hidden = mode !== 'login';
    accept.hidden = mode !== 'agreement';
    $('opGateErr').textContent = '';
    if (mode === 'login') window.setTimeout(() => { const u = $('opGateUser'); if (u) u.focus(); }, 60);
  }

  function closeGate(silent) {
    const gate = $('opEditorGate');
    if (gate) gate.classList.remove('is-open');
    ed.gateOpen = false;
    if (!silent && OP() && OP().getView() === 'edit') window.location.hash = '#';
  }

  async function doLogin() {
    const u = ($('opGateUser').value || '').trim();
    const p = $('opGatePwd').value || '';
    if (!u || !p) { $('opGateErr').textContent = '请输入用户名和密码'; return; }
    $('opGateErr').textContent = '登录中……';
    try {
      const r = await SKD().login(u, p);
      if (!r || !r.ok) { $('opGateErr').textContent = (r && r.error) || '登录失败'; return; }
      await SKD().me();
    } catch (err) {
      $('opGateErr').textContent = '登录失败，请稍后重试';
      return;
    }
    await startEditor();
  }

  async function doAcceptAgreement() {
    try {
      const r = await SKD().acceptAgreement();
      if (!r || r.ok !== true) { $('opGateErr').textContent = '签署失败，请稍后重试'; return; }
      await SKD().me();
    } catch (err) {
      $('opGateErr').textContent = '签署失败，请稍后重试';
      return;
    }
    await startEditor();
  }

  async function renderAgreementGate() {
    const body = $('opGateBody');
    if (body) body.innerHTML = '<div class="op-gate__loading">协议加载中……</div>';
    openGate('创作者内容责任协议', '<div class="op-gate__loading">协议加载中……</div>', 'agreement');
    try {
      const ag = await SKD().agreement();
      if (!ag || ag.ok !== true) {
        if (body) body.innerHTML = '<p>协议加载失败，请刷新重试。</p>';
        return;
      }
      const html =
        (ag.subtitle ? '<p class="op-gate__sub">' + escapeHtml(ag.subtitle) + (ag.version ? '　版本 ' + escapeHtml(String(ag.version)) : '') + '</p>' : '') +
        (ag.preamble ? '<p>' + escapeHtml(ag.preamble) + '</p>' : '') +
        (ag.sections || []).map(function (s) {
          return '<h4>' + escapeHtml(s.h || '') + '</h4>' +
            (s.p || []).map(function (p) { return '<p>' + escapeHtml(p) + '</p>'; }).join('');
        }).join('');
      const el = $('opGateBody');
      if (el) el.innerHTML = html;
    } catch (err) {
      if (body) body.innerHTML = '<p>协议加载失败，请刷新重试。</p>';
    }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ---------------- 列表 ---------------- */
  function renderWorkList() {
    const works = OP().state.works;
    const list = ed.els.workList;
    if (!list) return;
    list.innerHTML = '';
    ed.els.workCount.textContent = String(works.length);
    works.forEach((work) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'edit-work-item' + (work.id === ed.workId ? ' is-active' : '');
      item.setAttribute('role', 'listitem');
      const cover = work.coverSrc || PLACEHOLDER_COVER;
      item.innerHTML =
        '<img src="' + escapeHtml(cover) + '" alt="" loading="lazy">' +
        '<span class="edit-work-item__text">' +
        '<span class="edit-work-item__title">' + OP().escapeHtml(work.title) + '</span>' +
        '<span class="edit-work-item__sub">' + OP().escapeHtml(work.author) + ' · ' + work.chapters.length + ' 章</span>' +
        '</span>' +
        (canEditWork(work) ? '' : '<span class="edit-work-item__badge">只读</span>');
      item.addEventListener('click', () => selectWork(work.id));
      list.appendChild(item);
    });
  }

  /* ---------------- 选择作品 ---------------- */
  async function selectWork(id) {
    ed.workId = id;
    ed.chapterIndex = 0;
    renderWorkList();
    const work = currentWork();
    if (!work) return;
    ed.els.empty.hidden = true;
    ed.els.pane.hidden = false;
    ed.els.workTitle.textContent = work.title;
    ed.els.fTitle.value = work.title;
    ed.els.fAuthor.value = work.author;
    ed.els.fStatus.value = work.status;
    ed.els.fTags.value = (work.tags || []).join(' · ');
    ed.els.fDesc.value = work.desc || '';
    ed.els.fSlogan.value = work.slogan || '';
    ed.els.coverPreview.src = work.coverSrc || PLACEHOLDER_COVER;
    ed.els.saveHint.textContent = '当前：' + work.title + ' · 共 ' + work.chapters.length + ' 章';
    applyLockState(work);
    renderChapterListEditor();
    await selectChapter(0, true);
    clearDirty();
  }

  /* 没有编辑权的作品：面板只读，保存按钮禁用 */
  function applyLockState(work) {
    const editable = canEditWork(work);
    const ids = ['fTitle', 'fAuthor', 'fStatus', 'fTags', 'fDesc', 'fSlogan', 'cTitle', 'cSub', 'cBody'];
    ids.forEach((id) => {
      const el = $(id);
      if (el) el.disabled = !editable;
    });
    ['fCoverPick', 'fCoverClear', 'editAddChapter', 'cSave', 'editSaveMeta', 'editDeleteChapter', 'editDeleteWork'].forEach((id) => {
      const el = $(id);
      if (el) el.disabled = !editable;
    });
    if (!editable && ed.els.saveHint) {
      ed.els.saveHint.textContent = '《' + work.title + '》你只有只读权限（作者归属不是当前账号）';
    }
  }

  function renderChapterListEditor() {
    const work = currentWork();
    const list = ed.els.chapterListEditor;
    if (!list) return;
    list.innerHTML = '';
    if (!work) return;
    work.chapters.forEach((chapter, i) => {
      const item = document.createElement('div');
      item.className = 'edit-chapter-item' + (i === ed.chapterIndex ? ' is-active' : '');
      item.innerHTML =
        '<span class="edit-chapter-item__no">' + String(i + 1).padStart(2, '0') + '</span>' +
        '<span><span class="edit-chapter-item__title">' + OP().escapeHtml(chapter.title) + '</span>' +
        (chapter.subtitle ? '<span class="edit-chapter-item__sub">' + OP().escapeHtml(chapter.subtitle) + '</span>' : '') + '</span>' +
        '<span class="edit-chapter-item__len">' + fmt(chapter.chars) + '</span>' +
        '<span class="edit-chapter-actions"><button class="mini" type="button" data-chapter="' + i + '">编辑</button></span>';
      item.querySelector('[data-chapter]').addEventListener('click', () => selectChapter(i));
      list.appendChild(item);
    });
  }

  async function selectChapter(index, silent) {
    const work = currentWork();
    if (!work) return;
    ed.chapterIndex = index;
    renderChapterListEditor();
    ed.els.chapterEditor.hidden = false;
    const chapter = work.chapters[index];
    if (!chapter) {
      ed.els.cTitle.value = '';
      ed.els.cSub.value = '';
      ed.els.cBody.value = '';
      ed.els.cStat.textContent = '0 段 · 0 字';
      return;
    }
    ed.els.chapterEditorLabel.textContent = '编辑第 ' + (index + 1) + ' 章';
    ed.els.cTitle.value = chapter.title;
    ed.els.cSub.value = chapter.subtitle || '';
    ed.els.cBody.value = '';
    ed.els.cStat.textContent = '载入中……';
    await OP().ensureContent(work);
    const paras = (work.content && work.content[index]) || [];
    ed.els.cBody.value = paras.join('\n');
    updateChapterStat();
    if (!silent) clearDirty();
  }

  function updateChapterStat() {
    const text = ed.els.cBody.value;
    const paras = text.split('\n').map((s) => s.trim()).filter(Boolean);
    ed.els.cStat.textContent = paras.length + ' 段 · ' + charCount(text) + ' 字';
  }

  /* ---------------- 保存（统一走这里） ---------------- */
  function setHint(text, isError) {
    const el = ed.els.saveHint;
    if (!el) return;
    el.textContent = text;
    el.style.color = isError ? '#C0392B' : '';
  }

  async function commit(work, done) {
    if (ed.busy) { toast('正在同步，请稍候'); return false; }
    if (!canEditWork(work)) { toast('当前账号没有这部作品的编辑权限'); return false; }
    ed.busy = true;
    setHint('同步中……');
    let res = { ok: false };
    try {
      res = await OP().persist(work);
    } catch (err) {
      res = { ok: false, error: '网络异常' };
    }
    ed.busy = false;
    if (res && res.ok) {
      setHint('☁ 已同步到站点 ' + new Date().toTimeString().slice(0, 8));
      clearDirty();
      if (done) done();
      return true;
    }
    const msg = (res && res.error) || '同步失败';
    setHint('⚠ ' + msg, true);
    toast('⚠ ' + msg);
    return false;
  }

  async function saveMeta() {
    const work = currentWork();
    if (!work) return;
    const title = ed.els.fTitle.value.trim() || '未命名作品';
    work.title = title;
    work.author = ed.els.fAuthor.value.trim() || work.author || '佚名';
    work.status = ed.els.fStatus.value === 'finished' ? 'finished' : 'ongoing';
    const tagsRaw = ed.els.fTags.value.trim();
    work.tags = tagsRaw ? tagsRaw.split(/[·,，\/]/).map((t) => t.trim()).filter(Boolean) : [];
    work.meta = work.tags.join(' · ');
    work.desc = ed.els.fDesc.value.trim();
    work.slogan = ed.els.fSlogan.value.trim();
    work.updated = new Date().toISOString().slice(0, 10);
    await commit(work, function () {
      ed.els.workTitle.textContent = work.title;
      renderWorkList();
      OP().refreshAll();
      toast('作品信息已保存到站点');
    });
  }

  async function saveChapter() {
    const work = currentWork();
    if (!work) return;
    await OP().ensureContent(work);
    const index = ed.chapterIndex;
    if (!work.chapters[index]) return;
    const paras = ed.els.cBody.value.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!Array.isArray(work.content)) work.content = [];
    work.content[index] = paras;
    work.chapters[index].title = ed.els.cTitle.value.trim() || ('第' + (index + 1) + '章');
    work.chapters[index].subtitle = ed.els.cSub.value.trim();
    work.chapters[index].chars = paras.join('').length;
    OP().refreshChars(work);
    work.contentReady = true;
    await commit(work, function () {
      renderChapterListEditor();
      setHint('第 ' + (index + 1) + ' 章已同步 · 当前：' + work.title);
      toast('第 ' + (index + 1) + ' 章已保存到站点');
    });
  }

  async function addChapter() {
    const work = currentWork();
    if (!work || !canEditWork(work)) { toast('当前账号没有这部作品的编辑权限'); return; }
    await OP().ensureContent(work);
    if (!Array.isArray(work.content)) work.content = [];
    const index = work.chapters.length;
    work.chapters.push({ i: index + 1, title: '第' + (index + 1) + '章', subtitle: '', chars: 0, paras: null });
    work.content[index] = [];
    work.contentReady = true;
    const ok = await commit(work, function () { renderChapterListEditor(); });
    if (!ok) {
      work.chapters.pop();
      work.content.pop();
      return;
    }
    await selectChapter(index);
    ed.els.cBody.focus();
    toast('已新建一章，写完记得保存正文');
  }

  async function deleteChapter() {
    const work = currentWork();
    if (!work || !canEditWork(work)) { toast('当前账号没有这部作品的编辑权限'); return; }
    if (work.chapters.length <= 1) { toast('至少保留一章'); return; }
    const index = ed.chapterIndex;
    if (!window.confirm('确定删除第 ' + (index + 1) + ' 章？此操作不可撤销。')) return;
    await OP().ensureContent(work);
    const removedChapter = work.chapters[index];
    const removedContent = Array.isArray(work.content) ? work.content[index] : [];
    work.chapters.splice(index, 1);
    if (Array.isArray(work.content)) work.content.splice(index, 1);
    work.chapters.forEach((c, i) => { c.i = i + 1; });
    OP().refreshChars(work);
    const ok = await commit(work, function () { renderChapterListEditor(); });
    if (!ok) {
      work.chapters.splice(index, 0, removedChapter);
      if (Array.isArray(work.content)) work.content.splice(index, 0, removedContent || []);
      work.chapters.forEach((c, i) => { c.i = i + 1; });
      return;
    }
    await selectChapter(Math.min(index, work.chapters.length - 1));
    toast('章节已删除');
  }

  function newWorkId() {
    // 与主站 assets/edit.js 的 blankWork 一致：加随机后缀，避免同毫秒撞 id
    return 'user-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  async function addWork() {
    if (!isWriter()) { toast('需要认证作者身份才能新建作品'); return; }
    const works = OP().state.works;
    const id = newWorkId();
    const work = {
      id: id,
      index: works.length,
      title: '未命名作品',
      author: (auth().author) || '佚名',
      creator: auth().username || '',
      status: 'ongoing',
      tags: ['原创'],
      meta: '原创',
      desc: '',
      slogan: '',
      year: String(new Date().getFullYear()),
      updated: new Date().toISOString().slice(0, 10),
      theme: '#8a8d86',
      ratingCount: 0,
      ratingAvg: 0,
      charCount: 0,
      cover: PLACEHOLDER_COVER,
      coverImage: PLACEHOLDER_COVER,
      coverSrc: PLACEHOLDER_COVER,
      coverData: null,
      isAdded: true,
      chapters: [{ i: 1, title: '第一章', subtitle: '', chars: 0, paras: null }],
      content: [[]],
      contentReady: true
    };
    works.push(work);
    const ok = await commit(work, function () {
      ed.workId = id;
      renderWorkList();
      OP().refreshAll();
    });
    if (!ok) {
      const i = OP().workIndexById(id);
      if (i >= 0) works.splice(i, 1);
      OP().refreshAll();
      return;
    }
    await selectWork(id);
    toast('已新建作品，可在左侧找到它');
  }

  async function deleteWork() {
    const work = currentWork();
    if (!work) return;
    if (!canEditWork(work)) { toast('当前账号没有这部作品的删除权限'); return; }
    if (!window.confirm('确定删除《' + work.title + '》？删除后主站同步消失，此操作不可撤销。')) return;
    setHint('删除中……');
    const ok = await OP().removeWork(work.id);
    if (!ok) {
      setHint('⚠ 删除失败（无权限或网络异常）', true);
      toast('⚠ 删除失败');
      return;
    }
    await OP().reload(null);
    OP().refreshAll();
    ed.workId = null;
    ed.els.pane.hidden = true;
    ed.els.empty.hidden = false;
    renderWorkList();
    setHint('已从站点删除 · 剩余 ' + OP().state.works.length + ' 部作品');
    toast('作品已从站点删除');
  }

  /* ---------------- 封面 ---------------- */
  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxSide = 1000;
          const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
          const width = Math.max(1, Math.round(img.width * scale));
          const height = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', 0.82));
        };
        img.onerror = reject;
        img.src = reader.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function pickCover(file) {
    const work = currentWork();
    if (!work || !file) return;
    if (!canEditWork(work)) { toast('当前账号没有这部作品的编辑权限'); return; }
    try {
      const dataUrl = await compressImage(file);
      const previous = { data: work.coverData, src: work.coverSrc, image: work.coverImage };
      work.coverData = dataUrl;
      work.coverSrc = dataUrl;
      ed.els.coverPreview.src = dataUrl;
      const ok = await commit(work, function () { renderWorkList(); });
      if (ok) {
        // 后端已把 data URI 落成 /assets/covers/<id>.<ext>，重载后换成正式路径
        await OP().reload(work.id);
        const fresh = OP().workById(work.id);
        if (fresh) {
          ed.els.coverPreview.src = fresh.coverSrc || dataUrl;
          fresh.contentReady = false;
        }
        OP().refreshAll();
        renderWorkList();
        toast('封面已更新到站点');
      } else {
        work.coverData = previous.data;
        work.coverSrc = previous.src;
        work.coverImage = previous.image;
        ed.els.coverPreview.src = previous.src || PLACEHOLDER_COVER;
      }
    } catch (err) {
      toast('图片读取失败，请换一张');
    }
  }

  async function clearCover() {
    const work = currentWork();
    if (!work) return;
    if (!canEditWork(work)) { toast('当前账号没有这部作品的编辑权限'); return; }
    const previous = { data: work.coverData, src: work.coverSrc, image: work.coverImage };
    work.coverData = null;
    work.coverImage = '';
    work.coverSrc = PLACEHOLDER_COVER;
    ed.els.coverPreview.src = PLACEHOLDER_COVER;
    const ok = await commit(work, function () { renderWorkList(); });
    if (!ok) {
      work.coverData = previous.data;
      work.coverSrc = previous.src;
      work.coverImage = previous.image;
      ed.els.coverPreview.src = previous.src || PLACEHOLDER_COVER;
      return;
    }
    toast('已恢复为占位封面');
  }

  /* ---------------- 从站点重载 ---------------- */
  async function reloadFromSite() {
    if (ed.dirty && !window.confirm('有未保存的改动，重新载入会丢弃，继续？')) return;
    setHint('正在从站点重载……');
    const ok = await OP().reload(ed.workId);
    if (!ok) { setHint('⚠ 重载失败，请重试', true); return; }
    OP().refreshAll();
    const work = currentWork();
    renderWorkList();
    if (work) { await selectWork(work.id); }
    setHint('已载入站点最新版本');
    toast('已载入站点最新版本');
  }

  /* ---------------- 初始化 ---------------- */
  function collect() {
    ['editWorkList', 'editWorkCount', 'editMain', 'editEmpty', 'editPane', 'editWorkTitle',
      'editDeleteWork', 'fTitle', 'fAuthor', 'fStatus', 'fTags', 'fDesc', 'fSlogan',
      'fCoverPreview', 'fCoverPick', 'fCoverClear', 'fCoverFile', 'editChapterList',
      'editAddChapter', 'chapterEditor', 'chapterEditorLabel', 'editDeleteChapter',
      'cTitle', 'cSub', 'cBody', 'cStat', 'cSave', 'editSaveMeta', 'editSaveHint',
      'editNewWork', 'editReload', 'editLogin', 'editDone', 'editDirty', 'editNote']
      .forEach((id) => { ed.els[id] = $(id); });

    ed.els.workList = $('editWorkList');
    ed.els.workCount = $('editWorkCount');
    ed.els.empty = $('editEmpty');
    ed.els.pane = $('editPane');
    ed.els.workTitle = $('editWorkTitle');
    ed.els.coverPreview = $('fCoverPreview');
    ed.els.chapterListEditor = $('editChapterList');
    ed.els.chapterEditor = $('chapterEditor');
    ed.els.chapterEditorLabel = $('chapterEditorLabel');
    ed.els.saveHint = $('editSaveHint');
    ed.els.dirty = $('editDirty');
  }

  function bind() {
    $('editSaveMeta').addEventListener('click', saveMeta);
    $('cSave').addEventListener('click', saveChapter);
    $('editAddChapter').addEventListener('click', addChapter);
    $('editDeleteChapter').addEventListener('click', deleteChapter);
    $('editNewWork').addEventListener('click', addWork);
    $('editDeleteWork').addEventListener('click', deleteWork);
    $('editReload').addEventListener('click', reloadFromSite);
    if ($('editLogin')) {
      $('editLogin').addEventListener('click', async () => {
        if (auth().username) {
          await SKD().logout();
          await SKD().me();
          updateLoginButton();
          if (OP() && OP().renderAccount) OP().renderAccount();
          await refreshAuth();
          toast('已退出登录');
          return;
        }
        // 登录统一在主页账号区完成，不再弹独立的登录浮层
        if (OP() && OP().focusAccount) OP().focusAccount();
      });
    }
    $('fCoverPick').addEventListener('click', () => $('fCoverFile').click());
    $('fCoverFile').addEventListener('change', (event) => {
      const file = event.target.files && event.target.files[0];
      pickCover(file);
      event.target.value = '';
    });
    $('fCoverClear').addEventListener('click', clearCover);
    $('editDone').addEventListener('click', () => {
      const work = currentWork();
      window.location.hash = work ? '#work/' + encodeURIComponent(work.id) : '#';
    });

    $('cBody').addEventListener('input', updateChapterStat);
    ['fTitle', 'fAuthor', 'fTags', 'fDesc', 'fSlogan'].forEach((id) => {
      const el = $(id);
      if (el) el.addEventListener('input', () => markDirty('有未保存的作品信息'));
    });
    $('fStatus').addEventListener('change', () => markDirty('有未保存的作品信息'));
  }

  function updateLoginButton() {
    const btn = $('editLogin');
    if (!btn) return;
    btn.hidden = false;
    btn.textContent = auth().username ? ('登出 ' + auth().username) : '登录主站';
  }

  /* 登录状态变了（主页账号区登录 / 登出）时重新判一次权限 */
  async function refreshAuth() {
    updateLoginButton();
    if (OP() && OP().getView && OP().getView() === 'edit' && ed.ready) {
      await startEditor();
    }
  }

  /* 进入编辑器前的账号/协议/权限检查，全部通过才渲染编辑器 */
  async function startEditor() {
    const A = auth();
    updateLoginButton();
    if (!A.username) {
      // 账号与登录统一放在主页：这里不再弹浮层，直接把人送回主页账号区
      if (ed.els.empty) {
        ed.els.empty.hidden = false;
        const p = ed.els.empty.querySelector('p');
        if (p) p.textContent = '未登录：请先回主页在「账号」区登录，再回来编辑。';
      }
      if (ed.els.pane) ed.els.pane.hidden = true;
      if (OP() && OP().focusAccount) {
        OP().focusAccount();
        toast('请先在主页账号区登录');
      }
      return;
    }
    const gate = $('opEditorGate');
    if (gate) gate.classList.remove('is-open');
    ed.gateOpen = false;
    if (A.agreement_ok === false) {
      await renderAgreementGate();
      ed.els.empty.hidden = false;
      ed.els.pane.hidden = true;
      return;
    }
    if (!isWriter()) {
      openGate('没有编辑权限',
        '<p>当前账号（' + escapeHtml(A.username) + '）还不是认证作者。档案页的编辑功能与主站共用权限：<br>需要由管理员授予「认证作者」身份并关联笔名后才能编辑。</p>' +
        '<p class="op-gate__hint">可以先用主站账号登录阅读；需要写作权限请到主站申请认证。</p>', 'none');
      ed.els.empty.hidden = false;
      ed.els.pane.hidden = true;
      return;
    }
    if (ed.els.empty) ed.els.empty.querySelector('p').textContent = '从左侧选择一部作品开始编辑，或新建一部作品。';
    renderEditor();
  }

  async function renderEditor() {
    const preferred = OP().state.editFocusId;
    const works = OP().state.works;
    renderWorkList();
    if (!works.length) {
      ed.els.empty.hidden = false;
      ed.els.pane.hidden = true;
      return;
    }
    const target = (preferred && works.some((w) => w.id === preferred))
      ? preferred
      : (ed.workId && works.some((w) => w.id === ed.workId) ? ed.workId : works[0].id);
    await selectWork(target);
  }

  window.OPEditor = {
    /* 离开编辑视图时由 app.js 调用，把登录/协议浮层一并收起 */
    closeGate: function (silent) { closeGate(silent); },
    /* 主页账号区登录 / 登出后同步编辑器里的按钮与权限判定 */
    refreshAuth: refreshAuth,
    syncLoginButton: updateLoginButton,
    open: function () {
      if (!ed.ready) {
        collect();
        bind();
        ed.ready = true;
      }
      const works = OP().state.works;
      if (!works.length) return;
      startEditor();
    }
  };
})();
