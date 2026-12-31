/* =====================================================================
   OP 文学社 · 本地编辑器
   所有改动只写入 localStorage；可导出 JSON 带走。
   ===================================================================== */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const OP = () => window.OP;

  const ed = {
    workId: null,
    chapterIndex: 0,
    dirty: false,
    ready: false,
    workGeneration: 0,
    chapterGeneration: 0,
    syncing: false,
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
    if (ed.els.dirty) ed.els.dirty.textContent = '已同步到站点';
  }

  function toast(message) {
    if (OP() && OP().toast) OP().toast(message);
  }

  function currentWork() {
    const state = OP().state;
    return state.works.find((w) => w.id === ed.workId) || null;
  }

  /* ---------------- 权限 ---------------- */
  function auth() {
    return window.OPAuth || null;
  }

  function editableWorks() {
    const api = auth();
    if (!api) return OP().state.works.slice();
    return OP().state.works.filter((work) => api.canEditWork(work));
  }

  function guard(work) {
    const api = auth();
    if (!api) return true;
    if (!api.isWriter()) { toast('你还没有编辑权限'); return false; }
    if (!work) { toast('请先选择一部作品'); return false; }
    if (!api.canEditWork(work)) { toast('你没有这部作品的编辑权限'); return false; }
    return true;
  }

  function logChange(work, action, detail, fields) {
    const api = auth();
    if (!api || !work) return;
    api.appendChange(work.id, work.title, action, detail, fields);
  }

  /* ---------------- 列表 ---------------- */
  function renderWorkList() {
    const works = editableWorks();
    const list = ed.els.workList;
    list.innerHTML = '';
    ed.els.workCount.textContent = String(works.length);
    if (!works.length) {
      list.innerHTML = '<p class="edit-list-empty">当前账号还没有可编辑的作品。</p>';
      ed.els.pane.hidden = true;
      ed.els.empty.hidden = false;
      return;
    }
    works.forEach((work) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'edit-work-item' + (work.id === ed.workId ? ' is-active' : '');
      item.setAttribute('role', 'listitem');
      item.innerHTML =
        '<span class="edit-work-item__cover">' + OP().coverHtml(work) + '</span>' +
        '<span class="edit-work-item__text">' +
        '<span class="edit-work-item__title">' + OP().escapeHtml(work.title) + '</span>' +
        '<span class="edit-work-item__sub">' + OP().escapeHtml(work.author) + ' · ' + work.chapters.length + ' 章</span>' +
        '</span>' +
        (work.isAdded ? '<span class="edit-work-item__badge">新</span>' : '');
      item.addEventListener('click', () => selectWork(work.id));
      list.appendChild(item);
    });
  }

  function renderCoverPreview(work) {
    const box = document.querySelector('.edit-cover-preview');
    if (!box) return;
    box.innerHTML = OP().coverHtml(work);
    const img = box.querySelector('img');
    if (img) img.id = 'fCoverPreview';
    ed.els.coverPreview = img;
  }

  /* ---------------- 选择作品 ---------------- */
  async function selectWork(id) {
    const generation = ++ed.workGeneration;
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
    renderCoverPreview(work);
    ed.els.saveHint.textContent = '当前：' + work.title + ' · 共 ' + work.chapters.length + ' 章';
    renderChapterListEditor();
    await selectChapter(0, true);
    if (generation !== ed.workGeneration || ed.workId !== id) return;
    clearDirty();
  }

  function renderChapterListEditor() {
    const work = currentWork();
    const list = ed.els.chapterListEditor;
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
    const workId = work.id;
    const generation = ++ed.chapterGeneration;
    ed.chapterIndex = index;
    renderChapterListEditor();
    if (!silent) ed.els.chapterEditor.hidden = false;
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
    if (ed.els.cSave) ed.els.cSave.disabled = true;
    try {
      await OP().ensureContent(work);
    } catch (err) {
      if (generation !== ed.chapterGeneration || ed.workId !== workId) return;
      ed.els.cStat.textContent = '正文读取失败，请重试';
      toast('正文读取失败，未允许保存，避免覆盖其他章节');
      return;
    }
    if (generation !== ed.chapterGeneration || ed.workId !== workId || ed.chapterIndex !== index) return;
    const paras = (work.content && work.content[index]) || [];
    ed.els.cBody.value = paras.join('\n');
    updateChapterStat();
    if (ed.els.cSave) ed.els.cSave.disabled = false;
    if (!silent) clearDirty();
  }

  function updateChapterStat() {
    const text = ed.els.cBody.value;
    const paras = text.split('\n').map((s) => s.trim()).filter(Boolean);
    ed.els.cStat.textContent = paras.length + ' 段 · ' + charCount(text) + ' 字';
  }

  /* ---------------- 保存 ---------------- */
  // 统一走主站 API：成功返回 true，失败弹提示并返回 false
  async function sync(work, requireContent) {
    if (!work) return false;
    if (ed.syncing) { toast('正在保存，请稍候'); return false; }
    const hint = ed.els.saveHint;
    if (hint) hint.textContent = '正在同步到站点……';
    ed.syncing = true;
    let result = false;
    try {
      result = await OP().persist(work, { allowEmptyContent: requireContent === true });
    } catch (err) {
      result = false;
    } finally {
      ed.syncing = false;
    }
    if (!result || result.ok !== true || (requireContent && result.contentSaved === false)) {
      if (hint) hint.textContent = '同步失败，改动仍在本地，请稍后再试';
      toast('同步失败：请检查网络或登录状态');
      return false;
    }
    return true;
  }

  async function saveMeta() {
    const work = currentWork();
    if (!guard(work)) return;
    const before = {
      title: work.title, author: work.author, status: work.status,
      tags: (work.tags || []).join(' · '), desc: work.desc || '', slogan: work.slogan || ''
    };
    const title = ed.els.fTitle.value.trim() || '未命名作品';
    work.title = title;
    work.author = ed.els.fAuthor.value.trim() || '佚名';
    work.status = ed.els.fStatus.value === 'finished' ? 'finished' : 'ongoing';
    const tagsRaw = ed.els.fTags.value.trim();
    work.tags = tagsRaw ? tagsRaw.split(/[·,，\/]/).map((t) => t.trim()).filter(Boolean) : [];
    work.meta = work.tags.join(' · ');
    work.desc = ed.els.fDesc.value.trim();
    work.slogan = ed.els.fSlogan.value.trim();
    work.updated = new Date().toISOString().slice(0, 10);
    const after = {
      title: work.title, author: work.author, status: work.status,
      tags: (work.tags || []).join(' · '), desc: work.desc || '', slogan: work.slogan || ''
    };
    const changed = Object.keys(after).filter((key) => before[key] !== after[key]);
    if (!await sync(work, false)) return;
    OP().refreshAll();
    ed.els.workTitle.textContent = work.title;
    ed.els.saveHint.textContent = '当前：' + work.title + ' · 共 ' + work.chapters.length + ' 章';
    logChange(work, 'update', changed.length ? '修改作品信息：' + changed.join('、') : '保存作品信息', changed);
    clearDirty();
    toast(changed.length ? '作品信息已同步到站点' : '作品信息已保存');
  }

  async function saveChapter() {
    const work = currentWork();
    if (!guard(work)) return;
    try { await OP().ensureContent(work); }
    catch (err) { toast('正文尚未读取成功，不能保存'); return; }
    const index = ed.chapterIndex;
    if (!work.chapters[index]) return;
    const paras = ed.els.cBody.value.split('\n').map((s) => s.trim()).filter(Boolean);
    work.content[index] = paras;
    work.chapters[index].title = ed.els.cTitle.value.trim() || ('第' + (index + 1) + '章');
    work.chapters[index].subtitle = ed.els.cSub.value.trim();
    work.chapters[index].chars = paras.join('').length;
    OP().refreshChars(work);
    work.contentReady = true;
    if (!await sync(work, true)) return;
    OP().refreshAll();
    renderChapterListEditor();
    ed.els.saveHint.textContent = '当前：' + work.title + ' · 共 ' + work.chapters.length + ' 章';
    logChange(work, 'chapter', '保存第 ' + (index + 1) + ' 章 · ' + work.chapters[index].chars + ' 字', ['chapter']);
    clearDirty();
    toast('第 ' + (index + 1) + ' 章已同步到站点');
  }

  async function addChapter() {
    const work = currentWork();
    if (!guard(work)) return;
    try { await OP().ensureContent(work); }
    catch (err) { toast('正文读取失败，未新增章节'); return; }
    const index = work.chapters.length;
    work.chapters.push({ i: index + 1, title: '第' + (index + 1) + '章', subtitle: '', chars: 0, paras: null });
    work.content[index] = [''];
    work.contentReady = true;
    if (!await sync(work, true)) return;
    OP().refreshAll();
    renderChapterListEditor();
    await selectChapter(index);
    ed.els.cBody.focus();
    logChange(work, 'chapter', '新增第 ' + (index + 1) + ' 章', ['chapter']);
    toast('已新建一章，记得保存正文');
  }

  async function deleteChapter() {
    const work = currentWork();
    if (!guard(work)) return;
    if (work.chapters.length <= 1) { toast('至少保留一章'); return; }
    const index = ed.chapterIndex;
    if (!window.confirm('确定删除第 ' + (index + 1) + ' 章？此操作不可撤销。')) return;
    try { await OP().ensureContent(work); }
    catch (err) { toast('正文读取失败，未删除章节'); return; }
    work.chapters.splice(index, 1);
    work.content.splice(index, 1);
    work.chapters.forEach((c, i) => { c.i = i + 1; });
    OP().refreshChars(work);
    if (!await sync(work, true)) return;
    OP().refreshAll();
    renderChapterListEditor();
    await selectChapter(Math.min(index, work.chapters.length - 1));
    logChange(work, 'chapter', '删除第 ' + (index + 1) + ' 章', ['chapter']);
    toast('章节已删除');
  }

  async function addWork() {
    const api = auth();
    if (!api || !api.isWriter()) { toast('你还没有编辑权限'); return; }
    if (api.agreementRequired()) { toast('请先签署创作者协议'); return; }
    const auth0 = api.auth;
    const works = OP().state.works;
    const id = 'user-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const work = {
      id: id,
      index: works.length,
      title: '新作品',
      author: auth0.author || auth0.username || '佚名',
      creator: auth0.username || '',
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
      cover: '',
      coverSrc: '',
      coverData: null,
      isAdded: true,
      chapters: [{ i: 1, title: '第一章', subtitle: '', chars: 0, paras: null }],
      content: [['']],
      contentReady: true,
      contentDirty: true
    };
    works.push(work);
    if (!await sync(work)) { works.pop(); return; }
    OP().refreshAll();
    selectWork(id);
    logChange(work, 'create', '新建作品', ['create']);
    toast('已新建作品并同步到站点，可在左侧找到它');
  }

  async function deleteWork() {
    const work = currentWork();
    if (!guard(work)) return;
    if (!window.confirm('确定删除《' + work.title + '》？此操作不可撤销。')) return;
    const works = OP().state.works;
    const index = OP().workIndexById(work.id);
    if (index < 0) return;
    ed.els.saveHint.textContent = '正在删除……';
    const ok = await OP().deleteWork(work);
    if (!ok) { ed.els.saveHint.textContent = '删除失败，请稍后再试'; toast('删除失败'); return; }
    logChange(work, 'delete', '删除作品《' + work.title + '》', ['delete']);
    works.splice(index, 1);
    OP().refreshAll();
    ed.workId = null;
    ed.els.pane.hidden = true;
    ed.els.empty.hidden = false;
    renderWorkList();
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
    if (!guard(work) || !file) return;
    try {
      const dataUrl = await compressImage(file);
      work.coverData = dataUrl;
      work.coverSrc = dataUrl;
      renderCoverPreview(work);
      if (!await sync(work)) return;
      OP().refreshAll();
      renderWorkList();
      markDirty('封面已更新并同步');
      logChange(work, 'cover', '更换封面', ['cover']);
      toast('封面已更换并同步到站点');
    } catch (err) {
      toast('图片读取失败，请换一张');
    }
  }

  async function clearCover() {
    const work = currentWork();
    if (!guard(work)) return;
    work.coverData = null;
    work.coverSrc = (work.cover && typeof work.cover === 'object')
      ? (work.cover.image || '') : (work.cover || '');
    renderCoverPreview(work);
    if (!await sync(work)) return;
    OP().refreshAll();
    renderWorkList();
    logChange(work, 'cover', '恢复原封面', ['cover']);
    toast('已恢复原封面');
  }

  /* ---------------- 导出 / 导入 ---------------- */
  function exportJson() {
    const works = OP().state.works;
    const payload = {
      siteName: 'OP 文学社',
      exportedAt: new Date().toISOString(),
      works: works.map((w) => ({
        id: w.id,
        title: w.title,
        author: w.author,
        creator: w.creator,
        status: w.status,
        tags: w.tags,
        meta: w.meta,
        desc: w.desc,
        slogan: w.slogan,
        year: w.year,
        updated: w.updated,
        theme: w.theme,
        ratingCount: w.ratingCount,
        ratingAvg: w.ratingAvg,
        cover: w.cover,
        isAdded: w.isAdded,
        chapters: w.chapters.map((c) => ({ i: c.i, title: c.title, subtitle: c.subtitle, chars: c.chars })),
        content: w.content || null
      }))
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    link.href = url;
    link.download = 'op-literature-' + stamp + '.json';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('已导出 JSON');
  }

  async function importJson(file) {
    if (!file) return;
    const api = auth();
    if (!api || api.auth.role !== 'initial') { toast('只有初始管理员可以整库导入'); return; }
    let text = '';
    try { text = await file.text(); } catch (err) { toast('文件读取失败'); return; }
    let parsed;
    try { parsed = JSON.parse(text); } catch (err) { toast('导入失败：JSON 格式不正确'); return; }
    const list = Array.isArray(parsed) ? parsed : parsed.works;
    if (!Array.isArray(list) || !list.length) { toast('导入失败：文件里没有作品'); return; }
    if (!window.confirm('将用文件里的 ' + list.length + ' 部作品整体替换站点目录，确定？')) return;
    const works = list.map((raw, i) => {
      const chapters = (raw.chapters || []).map((c, j) => ({
        i: c.i || j + 1,
        title: c.title || ('第' + (j + 1) + '章'),
        subtitle: c.subtitle || '',
        chars: c.chars || 0,
        paras: Array.isArray(c.paras) ? c.paras : null
      }));
      const content = Array.isArray(raw.content)
        ? raw.content
        : chapters.map((c) => (Array.isArray(c.paras) ? c.paras : []));
      return {
        id: raw.id || ('import-' + i),
        index: i,
        title: raw.title || '未命名作品',
        author: raw.author || '佚名',
        creator: raw.creator || '',
        status: raw.status === 'finished' ? 'finished' : 'ongoing',
        tags: Array.isArray(raw.tags) ? raw.tags : [],
        meta: raw.meta || (Array.isArray(raw.tags) ? raw.tags.join(' · ') : ''),
        desc: raw.desc || '',
        slogan: raw.slogan || '',
        year: raw.year || '',
        updated: raw.updated || '',
        theme: raw.theme || '#8a8d86',
        ratingCount: raw.ratingCount || 0,
        ratingAvg: raw.ratingAvg || 0,
        cover: raw.cover || '',
        coverSrc: raw.coverSrc || (raw.cover && raw.cover.image) || raw.cover || '',
        coverData: null,
        isAdded: !!raw.isAdded,
        chapters: chapters,
        content: content,
        contentReady: true,
        contentDirty: true
      };
    });
    ed.els.saveHint.textContent = '正在整库上传……';
    const ok = await OP().importData(works);
    if (!ok) { ed.els.saveHint.textContent = '整库导入失败'; toast('整库导入失败'); return; }
    OP().refreshAll();
    ed.workId = null;
    ed.els.pane.hidden = true;
    ed.els.empty.hidden = false;
    renderWorkList();
    ed.els.saveHint.textContent = '已整库导入 ' + works.length + ' 部作品';
    toast('已导入 ' + works.length + ' 部作品');
  }

  /* ---------------- 初始化 ---------------- */
  function collect() {
    ['editWorkList', 'editWorkCount', 'editMain', 'editEmpty', 'editPane', 'editWorkTitle',
      'editDeleteWork', 'fTitle', 'fAuthor', 'fStatus', 'fTags', 'fDesc', 'fSlogan',
      'fCoverPreview', 'fCoverPick', 'fCoverClear', 'fCoverFile', 'editChapterList',
      'editAddChapter', 'chapterEditor', 'chapterEditorLabel', 'editDeleteChapter',
      'cTitle', 'cSub', 'cBody', 'cStat', 'cSave', 'editSaveMeta', 'editSaveHint',
      'editNewWork', 'editExport', 'editImportBtn', 'editImportFile', 'editReset',
      'editDone', 'editDirty', 'editNote'].forEach((id) => { ed.els[id.replace(/^edit/, 'edit')] = $(id); });

    // 便捷别名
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
    $('editExport').addEventListener('click', exportJson);
    $('editImportBtn').addEventListener('click', () => $('editImportFile').click());
    $('editImportFile').addEventListener('change', (event) => {
      const file = event.target.files && event.target.files[0];
      importJson(file);
      event.target.value = '';
    });
    $('fCoverPick').addEventListener('click', () => $('fCoverFile').click());
    $('fCoverFile').addEventListener('change', (event) => {
      const file = event.target.files && event.target.files[0];
      pickCover(file);
      event.target.value = '';
    });
    $('fCoverClear').addEventListener('click', clearCover);
    $('editReset').addEventListener('click', async () => {
      if (!window.confirm('放弃当前未保存的改动，从站点重新读取最新数据？')) return;
      ed.els.saveHint.textContent = '正在从站点读取……';
      const ok = await OP().reload({ forceContent: true });
      if (!ok) { ed.els.saveHint.textContent = '读取失败，请稍后再试'; toast('读取失败'); return; }
      ed.workId = null;
      ed.els.pane.hidden = true;
      ed.els.empty.hidden = false;
      renderWorkList();
      ed.els.saveHint.textContent = '已从站点读取最新数据';
      clearDirty();
      toast('已重新读取站点数据');
    });
    $('editDone').addEventListener('click', () => {
      const work = currentWork();
      window.location.hash = work ? '#work/' + encodeURIComponent(work.id) : '#';
    });

    $('cBody').addEventListener('input', () => {
      updateChapterStat();
      markDirty('本章有未保存的正文改动');
    });
    ['cTitle', 'cSub'].forEach((id) => {
      $(id).addEventListener('input', () => markDirty('本章有未保存的标题改动'));
    });
    window.addEventListener('beforeunload', (event) => {
      if (!ed.dirty && !ed.syncing) return;
      event.preventDefault();
      event.returnValue = '';
    });
    ['fTitle', 'fAuthor', 'fTags', 'fDesc', 'fSlogan'].forEach((id) => {
      $(id).addEventListener('input', () => markDirty('有未保存的作品信息'));
    });
    $('fStatus').addEventListener('change', () => markDirty('有未保存的作品信息'));
  }

  window.OPEditor = {
    isDirty: function () { return !!(ed.dirty || ed.syncing); },
    open: function () {
      if (!ed.ready) {
        collect();
        bind();
        ed.ready = true;
      }
      const api = auth();
      const works = editableWorks();
      if (!works.length) {
        renderWorkList();
        ed.els.pane.hidden = true;
        ed.els.empty.hidden = false;
        ed.els.empty.innerHTML = '<p>' + (api && api.isWriter()
          ? '你名下还没有可编辑的作品。' : '你当前没有编辑权限，请先登录并签署创作者协议。')
          + '</p>';
        return;
      }
      ed.els.empty.innerHTML = '<p>从左侧选择一部作品开始编辑，或新建一部作品。</p>';
      const preferred = OP().state.editFocusId;
      renderWorkList();
      const target = (preferred && works.some((w) => w.id === preferred))
        ? preferred
        : (ed.workId && works.some((w) => w.id === ed.workId) ? ed.workId : works[0].id);
      // 认证状态刷新可能重复调用 open；已有未保存草稿时不得重选作品、重置表单。
      if (ed.workId === target && ed.dirty) return;
      selectWork(target);
    }
  };
})();
