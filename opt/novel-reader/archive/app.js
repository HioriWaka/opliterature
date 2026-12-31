/* =====================================================================
   OP 文学社 · 作品档案
   轨道式作品浏览 / 详情 / 阅读器 / 索引 / 关于 — 全部本地运行
   ===================================================================== */
(function () {
  'use strict';

  /* ------------------------------------------------------------------
     0. 小工具
     ------------------------------------------------------------------ */
  const $ = (id) => document.getElementById(id);
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

  function mixHex(from, to, amount) {
    const parse = (hex) => {
      let h = String(hex || '').trim().replace('#', '');
      if (h.length === 3) h = h.split('').map((c) => c + c).join('');
      if (!/^[0-9a-fA-F]{6}$/.test(h)) h = '888888';
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    };
    const a = parse(from);
    const b = parse(to);
    const out = a.map((channel, i) => {
      const value = Math.round(channel + (b[i] - channel) * amount);
      return clamp(value, 0, 255).toString(16).padStart(2, '0');
    });
    return '#' + out.join('');
  }

  function hexToHsl(hex) {
    let h = String(hex || '').replace('#', '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (!/^[0-9a-fA-F]{6}$/.test(h)) h = '888888';
    const r = parseInt(h.slice(0, 2), 16) / 255;
    const g = parseInt(h.slice(2, 4), 16) / 255;
    const b = parseInt(h.slice(4, 6), 16) / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let s = 0, hue = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) hue = ((g - b) / d + (g < b ? 6 : 0));
      else if (max === g) hue = (b - r) / d + 2;
      else hue = (r - g) / d + 4;
      hue *= 60;
    }
    return { h: hue, s: s, l: l };
  }

  /* 主题：与主站共用 localStorage['skd_theme']，取值 light / dark。
     两套基底各自派生作品色，明暗切换后再按当前视图重算一次。 */
  const THEME_KEY = 'skd_theme';

  const THEME_BASE = {
    dark: {
      bg: '#141414', fg: '#d9dcd5', muted: '#82857e', homeMutedFrom: '#858780',
      accentL: [0.62, 0.82], accentLOffset: 0.5, accentS: [0.12, 0.46],
      bgMix: 0.16, fgMix: 0.34, mutedMix: 0.28,
      homeBgMix: 0.42, homeFgMix: 0.30, homeMutedMix: 0.30
    },
    light: {
      bg: '#F4F2EC', fg: '#23292E', muted: '#6B6F69', homeMutedFrom: '#6B6F69',
      accentL: [0.20, 0.38], accentLOffset: 0.05, accentS: [0.10, 0.40],
      bgMix: 0.10, fgMix: 0.22, mutedMix: 0.20,
      homeBgMix: 0.16, homeFgMix: 0.14, homeMutedMix: 0.14
    }
  };

  function themeMode() {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'light' || attr === 'dark') return attr;
    try {
      const stored = localStorage.getItem(THEME_KEY);
      if (stored === 'light' || stored === 'dark') return stored;
    } catch (err) { /* 隐私模式下忽略 */ }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  function themeBase() {
    return themeMode() === 'light' ? THEME_BASE.light : THEME_BASE.dark;
  }

  function themeFor(hex) {
    const base = themeBase();
    const hsl = hexToHsl(hex);
    const accent = {
      h: hsl.h,
      s: clamp(hsl.s * 0.92, base.accentS[0], base.accentS[1]),
      l: clamp(hsl.l * 0.42 + base.accentLOffset, base.accentL[0], base.accentL[1])
    };
    const accentHex = hslToHex(accent.h, accent.s, accent.l);
    return {
      bg: mixHex(base.bg, hex, base.bgMix),
      fg: mixHex(base.fg, accentHex, base.fgMix),
      muted: mixHex(base.muted, accentHex, base.mutedMix),
      accent: accentHex
    };
  }

  function hslToHex(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const hp = ((h % 360) + 360) % 360 / 60;
    const x = c * (1 - Math.abs((hp % 2) - 1));
    let rgb = [0, 0, 0];
    if (hp < 1) rgb = [c, x, 0];
    else if (hp < 2) rgb = [x, c, 0];
    else if (hp < 3) rgb = [0, c, x];
    else if (hp < 4) rgb = [0, x, c];
    else if (hp < 5) rgb = [x, 0, c];
    else rgb = [c, 0, x];
    const m = l - c / 2;
    return '#' + rgb.map((v) => Math.round(clamp(v + m, 0, 1) * 255).toString(16).padStart(2, '0')).join('');
  }

  function fmtWords(n) {
    if (!n) return '0';
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
    return String(n);
  }

  const STATUS_TEXT = { ongoing: '连载中', finished: '已完结' };

  /* ------------------------------------------------------------------
     1. 数据层：全部来自主站 API（/api/data 目录 + /api/content/<id> 正文）
     与主站阅读器、书架、/edit 共用同一份 novel-data.js 与 content/*.json。
     ------------------------------------------------------------------ */
  const API_BASE = '/api';
  const skd = () => window.SKD || null;

  let themeMap = {};   /* id -> 主题色，来自 /archive/data/themes.json（可选） */

  function makeChapters(list) {
    return (list || []).map((c, i) => ({
      i: typeof c.index === 'number' ? c.index : (typeof c.i === 'number' ? c.i : i + 1),
      title: c.title || ('第' + (i + 1) + '章'),
      subtitle: c.subtitle || '',
      chars: c.charCount || c.chars || 0,
      paras: Array.isArray(c.paras) && c.paras.length ? c.paras.slice() : null
    }));
  }

  function coverSrcOf(raw) {
    if (!raw) return '';
    if (typeof raw === 'string') return raw;
    if (typeof raw.image === 'string') return raw.image;
    return '';
  }

  /* 无图封面不是一张空白占位图：直接以标题构成封面，轨道 / 索引 / 作者页共用。
     保留 cover 对象给保存层，coverSrc 只负责显示（见 makeWork / serializeWork）。 */
  function coverHtml(work) {
    const src = work && work.coverSrc ? String(work.coverSrc) : '';
    if (src) return '<img src="' + escapeHtml(src) + '" alt="" loading="lazy" draggable="false">';
    return '<span class="cover-fallback" aria-hidden="true">' +
      '<span class="cover-fallback__mark">OP / LITERATURE</span>' +
      '<span class="cover-fallback__title">' + escapeHtml(work && work.title || '未命名作品') + '</span>' +
      '<span class="cover-fallback__rule"></span></span>';
  }

  function makeWork(raw, index, isAdded) {
    const id = raw.id || ('work-' + index + '-' + Math.random().toString(36).slice(2, 7));
    const chapters = makeChapters(raw.chapters);
    return {
      id: id,
      index: index,
      title: raw.title || '未命名作品',
      author: raw.author || '佚名',
      creator: raw.creator || '',
      status: raw.status === 'finished' ? 'finished' : 'ongoing',
      tags: Array.isArray(raw.tags) ? raw.tags.slice() : String(raw.meta || '').split(/[·\/]/).map((t) => t.trim()).filter(Boolean),
      meta: raw.meta || '',
      desc: raw.desc || '',
      slogan: raw.slogan || '',
      year: raw.year || '',
      updated: raw.updated || raw.lastModified || '',
      lastModified: raw.lastModified || '',
      baseModified: raw.lastModified || '',
      revision: Number(raw.revision) || 0,
      baseRevision: Number(raw.revision) || 0,
      theme: themeMap[id] || raw.theme || '#8a8d86',
      ratingCount: raw.ratingCount || 0,
      ratingSum: raw.ratingSum || 0,
      ratingAvg: raw.ratingCount ? Math.round(((raw.ratingSum || 0) / raw.ratingCount) * 10) / 10 : 0,
      raters: (raw.raters && typeof raw.raters === 'object') ? raw.raters : {},
      cover: raw.cover || '',
      coverSrc: coverSrcOf(raw.cover),
      isAdded: !!isAdded,
      chapters: chapters,
      content: null,
      contentReady: false
    };
  }

  let works = [];

  const state = {
    works: works,
    view: 'home',
    focusIndex: 0,
    project: 0,
    chapter: 0,
    readId: null,
    slices: [],
    currentRail: 0,
    targetRail: 0,
    maxRail: 0,
    dragging: false,
    dragMoved: false,
    hovering: false,
    settled: false,
    hoverTimer: 0,
    reduceMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches
  };

  const els = {};

  /* ------------------------------------------------------------------
     2. 数据辅助
     ------------------------------------------------------------------ */
  function workById(id) {
    return state.works.find((w) => w.id === id) || null;
  }

  function workIndexById(id) {
    return state.works.findIndex((w) => w.id === id);
  }

  function totalChars() {
    let sum = 0;
    for (const w of state.works) sum += w.chars || chapterChars(w);
    return sum;
  }

  function totalChapters() {
    return state.works.reduce((sum, w) => sum + w.chapters.length, 0);
  }

  function chapterChars(work) {
    if (work.content) {
      return work.content.reduce((sum, paras) => sum + (paras || []).join('').length, 0);
    }
    return work.chapters.reduce((sum, c) => sum + (c.chars || 0), 0);
  }

  function refreshChars(work) {
    if (!work.content) return;
    work.chapters.forEach((c, i) => {
      const paras = work.content[i] || [];
      c.chars = paras.join('').length;
    });
    work.chars = chapterChars(work);
  }

  /* 载入某部作品的正文：GET /api/content/<id>，返回按章节的 paras 数组 */
  function ensureContent(work) {
    if (work.contentReady) return Promise.resolve(work.content);
    if (Array.isArray(work.content)) {
      work.contentReady = true;
      refreshChars(work);
      return Promise.resolve(work.content);
    }
    if (work.contentLoading) return work.contentLoading;
    const api = skd();
    work.contentLoading = (async function () {
      let loaded = null;
      if (api) {
        try { loaded = await api.getContent(work.id); } catch (err) { loaded = null; }
      }
      // null 代表网络/服务端失败，绝不能写成空数组并标成已加载：
      // 否则后续编辑会把未取回的章节当空正文覆盖到主站。
      if (!Array.isArray(loaded)) {
        work.contentLoading = null;
        work.contentReady = false;
        throw new Error('正文读取失败，请稍后重试');
      }
      work.content = loaded;
      work.contentReady = true;
      work.contentLoading = null;
      refreshChars(work);
      return work.content;
    })();
    return work.contentLoading;
  }

  /* 把一部作品（含正文）推回主站：POST /api/work/<id>
     服务端会写 novel-data.js 与 content/<id>.json，并刷新 lastModified。 */
  function serializeWork(w) {
    // 保留主站的封面配置（kind / image / css / titleColor 等），绝不把对象压成裸 URL。
    let cover = (w.cover && typeof w.cover === 'object') ? Object.assign({}, w.cover) : {};
    if (w.coverData) {
      cover.kind = 'image';
      cover.image = w.coverData;
    } else if (w.cover && typeof w.cover !== 'object') {
      cover = w.cover;                 // 兼容历史字符串数据，原样回写
    } else if (!cover.image && !cover.css && w.coverSrc) {
      cover.kind = 'image';
      cover.image = w.coverSrc;
    }
    const out = {
      id: w.id,
      title: w.title,
      author: w.author,
      creator: w.creator,
      status: w.status,
      tags: w.tags,
      meta: w.meta || (Array.isArray(w.tags) ? w.tags.join(' · ') : ''),
      desc: w.desc,
      slogan: w.slogan,
      year: w.year,
      updated: w.updated,
      cover: cover,
      chapters: w.chapters.map((c, i) => ({
        index: typeof c.i === 'number' ? c.i : i + 1,
        title: c.title,
        subtitle: c.subtitle,
        paras: Array.isArray(w.content) ? (w.content[i] || []) : undefined
      }))
    };
    return out;
  }

  /* 异步保存；返回 { ok, version } 或 false。
     传 work 只存这一部；不传则存所有标了 dirty 的。 */
  const dirtyIds = new Set();
  const persistQueues = {};   // 每部作品一条 Promise 链，杜绝连点造成旧稿后写覆盖新稿
  function markDirty(id) { if (id) dirtyIds.add(id); }

  function persist(target, options) {
    const key = (target && target.id) || (typeof target === 'string' ? target : '*');
    const run = () => persistNow(target, options);
    const previous = persistQueues[key] || Promise.resolve();
    const next = previous.then(run, run);
    persistQueues[key] = next.catch(() => false);
    return next;
  }

  async function persistNow(target, options) {
    const api = skd();
    if (!api) return false;
    const ids = [];
    if (target && target.id) ids.push(target.id);
    else if (typeof target === 'string') ids.push(target);
    else dirtyIds.forEach((id) => ids.push(id));
    if (!ids.length) return { ok: true, skipped: true };
    let last = null;
    for (const id of ids) {
      const work = workById(id);
      if (!work) continue;
      await ensureContent(work);
      const res = await api.saveWork(serializeWork(work), {
        baseLastModified: work.baseModified || '',
        baseRevision: work.baseRevision || 0,
        // 只有显式保存正文时才允许整本为空；元数据 / 封面的保存绝不能触发清空。
        allowEmptyContent: !!(options && options.allowEmptyContent === true)
      });
      if (!res || res.ok !== true) {
        if (res && res.error) toast(res.error);
        return false;
      }
      last = res;
      dirtyIds.delete(id);
      work.baseModified = res.lastModified || work.baseModified;
      work.lastModified = res.lastModified || work.lastModified;
      work.baseRevision = Number(res.revision) || work.baseRevision;
      work.revision = Number(res.revision) || work.revision;
    }
    return last || { ok: true };
  }

  /* 与主站对齐：重新拉目录（并把评论表交给账号层） */
  async function reload(options) {
    const opts = options || {};
    const api = skd();
    if (!api) return false;
    let data = null;
    try { data = await api.getData(); } catch (err) { data = null; }
    if (!data || !Array.isArray(data.works)) {
      if (!opts.silent) toast('读取作品目录失败，请刷新页面');
      return false;
    }
    const seen = new Set();
    state.works = data.works.map((raw, i) => {
      const next = makeWork(raw, i, false);
      const old = works.find((w) => w.id === next.id);
      if (old && old.contentReady && Array.isArray(old.content) && !opts.forceContent) {
        next.content = old.content;
        next.contentReady = true;
        refreshChars(next);
      }
      seen.add(next.id);
      return next;
    });
    works = state.works;
    const table = {};
    data.works.forEach((raw) => { table[raw.id] = Array.isArray(raw.comments) ? raw.comments : []; });
    if (window.OPAuth && window.OPAuth.setCommentTable) window.OPAuth.setCommentTable(table);
    state.announcement = (data.announcement && typeof data.announcement === 'object')
      ? data.announcement : {};
    return true;
  }

  function clearLocal() { /* 数据已在服务端，无本地存档可清 */ }

  function hasLocal() { return false; }

  /* 删除一部作品：DELETE /api/work/<id>，失败返回 false */
  async function deleteWork(work) {
    const api = skd();
    if (!api || !work) return false;
    try {
      const ok = await api.deleteWork(work.id);
      return ok === true;
    } catch (err) {
      return false;
    }
  }

  /* 整库替换（仅初始管理员）：POST /api/data */
  async function importData(list) {
    const api = skd();
    if (!api) return false;
    try {
      const payload = {
        siteName: 'OP 文学社',
        works: list.map(function (w) {
          const item = serializeWork(w);
          item.cover = item.cover || '';
          return item;
        })
      };
      const res = await api.saveData(payload);
      return !!(res && res.ok !== false);
    } catch (err) {
      return false;
    }
  }

  /* ------------------------------------------------------------------
     3. 主题
     ------------------------------------------------------------------ */
  function applyTheme(theme) {
    const root = document.documentElement;
    root.style.setProperty('--page-bg', theme.bg);
    root.style.setProperty('--page-fg', theme.fg);
    root.style.setProperty('--muted', theme.muted);
    root.style.setProperty('--accent', theme.accent);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme.bg);
  }

  function clearTheme() {
    const root = document.documentElement;
    const base = themeBase();
    root.style.setProperty('--page-bg', base.bg);
    root.style.setProperty('--page-fg', base.fg);
    root.style.setProperty('--muted', base.homeMutedFrom);
    root.style.setProperty('--accent', base.fg);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', base.bg);
  }

  function homeTheme(work) {
    const base = themeBase();
    if (!work) return { bg: base.bg, fg: base.fg, muted: base.homeMutedFrom, accent: base.fg };
    const t = themeFor(work.theme);
    return {
      bg: mixHex(base.bg, t.bg, base.homeBgMix),
      fg: mixHex(base.fg, t.fg, base.homeFgMix),
      muted: mixHex(base.homeMutedFrom, t.muted, base.homeMutedMix),
      accent: t.accent
    };
  }

  /* 明暗切换：写 html[data-theme] + skd_theme，然后按当前视图重算配色 */
  function currentMode() {
    return themeMode();
  }

  function retheme() {
    if (state.view === 'home') {
      const work = state.works[state.focusIndex] || state.works[0];
      if (work) applyTheme(homeTheme(work));
      else clearTheme();
    } else if (state.view === 'work' || state.view === 'read') {
      const work = state.works[state.project] || state.works[0];
      if (work) applyTheme(themeFor(work.theme));
      else clearTheme();
    } else {
      clearTheme();
    }
    refreshThemeButtons();
    refreshReaderButtons();
  }

  function setThemeMode(mode) {
    const next = mode === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem(THEME_KEY, next); } catch (err) { /* ignore */ }
    retheme();
  }

  function toggleTheme() {
    setThemeMode(currentMode() === 'light' ? 'dark' : 'light');
  }

  /* ------------------------------------------------------------------
     3b. 阅读器字号 + 目录内的明暗开关
     阅读器（作品阅读 / 接龙阅读）的目录里都带这两个设置，
     字号写到 --reader-font，CSS 用它覆盖正文与行高。
     ------------------------------------------------------------------ */
  const READER_PX_KEY = 'skd_reader_px';
  const READER_PX_MIN = 15;
  const READER_PX_MAX = 23;

  function readerDefaultPx() {
    return window.matchMedia && window.matchMedia('(max-width: 600px)').matches ? 16 : 17;
  }

  function readerPx() {
    let raw = parseInt(localStorage.getItem(READER_PX_KEY) || '', 10);
    if (!raw || isNaN(raw)) raw = readerDefaultPx();
    return clamp(raw, READER_PX_MIN, READER_PX_MAX);
  }

  function applyReaderPx(px, persist) {
    const value = clamp(px, READER_PX_MIN, READER_PX_MAX);
    document.documentElement.style.setProperty('--reader-font', value + 'px');
    document.querySelectorAll('[data-reader-px]').forEach((el) => { el.textContent = value; });
    if (persist) {
      try { localStorage.setItem(READER_PX_KEY, String(value)); } catch (err) { /* ignore */ }
    }
    refreshReaderButtons();
  }

  function stepReaderPx(delta) {
    applyReaderPx(readerPx() + delta, true);
  }

  function refreshReaderButtons() {
    const mode = currentMode();
    document.querySelectorAll('[data-reader-theme-label]').forEach((el) => {
      el.textContent = mode === 'light' ? '切成深色' : '切成浅色';
      el.setAttribute('aria-label', mode === 'light' ? '切换到深色主题' : '切换到浅色主题');
    });
  }

  function bindReaderSettings() {
    document.querySelectorAll('[data-reader-font]').forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => {
        stepReaderPx(parseInt(btn.getAttribute('data-reader-font'), 10) || 0);
      });
    });
    document.querySelectorAll('[data-reader-theme]').forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => { toggleTheme(); refreshReaderButtons(); });
    });
  }

  const THEME_ICON = {
    dark: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8Z"/></svg>',
    light: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.4 5.4l1.5 1.5M17.1 17.1l1.5 1.5M18.6 5.4l-1.5 1.5M6.9 17.1l-1.5 1.5"/></svg>'
  };

  function refreshThemeButtons() {
    const mode = currentMode();
    const label = mode === 'light' ? '切换到深色主题' : '切换到浅色主题';
    document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
      btn.setAttribute('aria-pressed', mode === 'light' ? 'true' : 'false');
      const icon = btn.querySelector('.theme-btn__icon');
      if (icon) icon.innerHTML = mode === 'light' ? THEME_ICON.dark : THEME_ICON.light;
      const text = btn.querySelector('.theme-btn__text');
      if (text) text.textContent = mode === 'light' ? '深色' : '浅色';
      const chip = btn.querySelector('.theme-btn__chip');
      if (chip) chip.textContent = mode === 'light' ? 'LIGHT' : 'DARK';
    });
    document.querySelectorAll('[data-theme-set]').forEach((el) => {
      const on = el.getAttribute('data-theme-set') === mode;
      el.classList.toggle('is-active', on);
      el.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const panelChip = document.getElementById('settingsChip');
    if (panelChip) {
      panelChip.textContent = mode === 'light' ? 'LIGHT' : 'DARK';
      panelChip.setAttribute('data-mode', mode);
    }
  }

  /* ------------------------------------------------------------------
     4. 轨道
     ------------------------------------------------------------------ */
  function splitTitle(text) {
    const t = String(text || '').replace(/\s+/g, '');
    if (!t) return [''];
    if (t.length <= 5) return [t];
    const punct = '，。、；：！？）」』》〉】';
    let cut = Math.ceil(t.length / 2);
    if (punct.includes(t[cut])) cut += 1;
    if (punct.includes(t[cut - 1])) cut -= 1;
    cut = clamp(cut, 1, t.length - 1);
    return [t.slice(0, cut), t.slice(cut)];
  }

  function buildRail() {
    els.rail.innerHTML = '';
    state.slices = [];
    state.works.forEach((work, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'slice';
      button.dataset.index = String(index);
      button.dataset.id = work.id;
      button.style.setProperty('--i', String(index));
      button.setAttribute('role', 'listitem');
      button.setAttribute('aria-label', work.title + ' · ' + work.author);
      button.innerHTML =
        '<span class="slice__frame">' + coverHtml(work) + '</span>' +
        '<span class="slice__number">' + String(index + 1).padStart(2, '0') + '</span>';

      button.addEventListener('pointerenter', () => {
        if (state.dragging) return;
        selectWork(index, { hover: true });
        showHoverCaption(index);
      });
      button.addEventListener('click', () => {
        if (state.dragMoved) return;
        openWork(work.id);
      });
      els.rail.appendChild(button);
      state.slices.push(button);
    });
  }

  function showHoverCaption(index) {
    const work = state.works[index];
    if (!work) return;
    els.hoverNumber.textContent = String(index + 1).padStart(2, '0');
    els.hoverTitle.textContent = work.title;
    els.hoverCaption.classList.add('is-visible');
    els.hoverCaption.setAttribute('aria-hidden', 'false');
  }

  function hideHoverCaption() {
    els.hoverCaption.classList.remove('is-visible');
    els.hoverCaption.setAttribute('aria-hidden', 'true');
  }

  function renderRailTitle(index) {
    const work = state.works[index];
    if (!work) return;
    const lines = splitTitle(work.title);
    els.railTitleIndex.textContent = String(index + 1).padStart(2, '0');
    els.railTitleYear.textContent = work.year || '—';
    els.railTitleCn.textContent = (work.author || '') + (work.status ? ' · ' + STATUS_TEXT[work.status] : '');
    els.railTitleLines.innerHTML = lines
      .map((line) => '<span class="rail-title__line"><span>' + escapeHtml(line) + '</span></span>')
      .join('');
    els.railTitleLines.style.setProperty('--chars', String(Math.max.apply(null, lines.map((l) => l.length).concat([1]))));
    els.railTitle.classList.remove('is-switching');
    void els.railTitle.offsetWidth;
    els.railTitle.classList.add('is-switching');
    window.clearTimeout(state.titleTimer);
    state.titleTimer = window.setTimeout(() => els.railTitle.classList.remove('is-switching'), 1300);
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function safeDecode(text) {
    try { return decodeURIComponent(String(text || '')); } catch (err) { return ''; }
  }

  function selectWork(index, options) {
    const opts = options || {};
    if (!state.works.length) return;
    const next = clamp(index, 0, state.works.length - 1);
    if (next === state.focusIndex && !opts.force) return;
    state.focusIndex = next;
    state.slices.forEach((slice, i) => slice.classList.toggle('is-active', i === next));
    renderRailTitle(next);
    if (state.view === 'home') applyTheme(homeTheme(state.works[next]));
    if (opts.moveRail) centerRailOn(next);
    updateRailProgress();
  }

  function centerRailOn(index) {
    const slice = state.slices[index];
    if (!slice) return;
    const sRect = slice.getBoundingClientRect();
    const rRect = els.rail.getBoundingClientRect();
    const center = (sRect.left - rRect.left) + sRect.width / 2;
    const target = center - els.railShell.clientWidth / 2;
    state.targetRail = clamp(target, 0, state.maxRail);
  }

  function sliceCenterOffset(slice) {
    const sRect = slice.getBoundingClientRect();
    const rRect = els.rail.getBoundingClientRect();
    return (sRect.left - rRect.left) + sRect.width / 2;
  }

  function nearestSliceIndex() {
    const pointer = state.currentRail + els.railShell.clientWidth / 2;
    let best = 0;
    let bestDistance = Infinity;
    state.slices.forEach((slice, i) => {
      const distance = Math.abs(sliceCenterOffset(slice) - pointer);
      if (distance < bestDistance) { bestDistance = distance; best = i; }
    });
    return best;
  }

  function settleRail() {
    if (state.hovering || state.dragging) return;
    if (state.maxRail <= 0) { selectWork(0, { force: true }); return; }
    const index = nearestSliceIndex();
    if (index !== state.focusIndex) selectWork(index, { force: true });
    const slice = state.slices[state.focusIndex];
    if (!slice) return;
    const offset = sliceCenterOffset(slice) - (state.currentRail + els.railShell.clientWidth / 2);
    if (Math.abs(offset) > 2) centerRailOn(state.focusIndex);
  }

  function stepWork(direction) {
    selectWork(clamp(state.focusIndex + direction, 0, state.works.length - 1), { force: true, moveRail: true });
  }

  function measureRail() {
    const shellWidth = els.railShell.clientWidth;
    const edge = Math.round(shellWidth * 0.5);
    els.rail.style.setProperty('--rail-edge', edge + 'px');
    state.maxRail = Math.max(0, els.rail.scrollWidth - shellWidth);
    state.targetRail = clamp(state.targetRail, 0, state.maxRail);
    state.currentRail = clamp(state.currentRail, 0, state.maxRail);
  }

  function updateRailProgress() {
    const count = state.works.length;
    const progress = state.maxRail > 0 ? state.currentRail / state.maxRail : 0;
    els.railCounter.textContent = String(state.focusIndex + 1).padStart(2, '0') + ' / ' + String(count).padStart(2, '0');
    const active = Math.round(progress * (els.ruler.children.length - 1));
    Array.prototype.forEach.call(els.ruler.children, (tick, i) => tick.classList.toggle('is-active', i === active));
  }

  function tickRail() {
    const ease = state.dragging ? 0.3 : (state.reduceMotion ? 1 : 0.1);
    let next = state.currentRail + (state.targetRail - state.currentRail) * ease;
    if (Math.abs(state.targetRail - next) < 0.05) next = state.targetRail;
    state.currentRail = next;
    els.rail.style.transform = 'translate3d(' + (-next).toFixed(2) + 'px,0,0)';

    const settled = Math.abs(state.targetRail - state.currentRail) < 0.6;
    if (settled && !state.settled) {
      state.settled = true;
      if (state.view === 'home') settleRail();
    } else if (!settled) {
      state.settled = false;
    }

    if (state.view === 'home' && state.settled && !state.dragging && !state.hovering) {
      const slice = state.slices[state.focusIndex];
      if (slice) {
        const diff = sliceCenterOffset(slice) - (state.currentRail + els.railShell.clientWidth / 2);
        if (Math.abs(diff) > 0.8) {
          const adjusted = clamp(state.targetRail + diff, 0, state.maxRail);
          if (Math.abs(adjusted - state.targetRail) > 0.3) {
            state.targetRail = adjusted;
            state.settled = false;
          }
        }
      }
    }

    updateRailProgress();
    requestAnimationFrame(tickRail);
  }

  function bindRailEvents() {
    els.railShell.addEventListener('wheel', (event) => {
      if (state.view !== 'home') return;
      event.preventDefault();
      state.targetRail = clamp(state.targetRail + event.deltaY * 0.85, 0, state.maxRail);
    }, { passive: false });

    els.railShell.addEventListener('pointerenter', () => {
      state.hovering = true;
      window.clearTimeout(state.hoverTimer);
    });

    els.railShell.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'touch') return;
      els.hoverCaption.style.left = event.clientX + 'px';
      els.hoverCaption.style.top = event.clientY + 'px';
    });

    els.railShell.addEventListener('pointerleave', () => {
      state.hovering = false;
      hideHoverCaption();
      window.clearTimeout(state.hoverTimer);
      state.hoverTimer = window.setTimeout(() => {
        if (state.hovering || state.view !== 'home') return;
        selectWork(nearestSliceIndex(), { force: true });
      }, 140);
    });

    let startX = 0;
    let startRail = 0;
    let pointerId = null;

    els.railShell.addEventListener('pointerdown', (event) => {
      if (state.view !== 'home' || event.button !== 0) return;
      pointerId = event.pointerId;
      startX = event.clientX;
      startRail = state.targetRail;
      state.dragMoved = false;
      state.dragging = true;
      els.railShell.classList.add('is-dragging');
    });

    els.railShell.addEventListener('pointermove', (event) => {
      if (!state.dragging || event.pointerId !== pointerId) return;
      const dx = event.clientX - startX;
      if (Math.abs(dx) > 7) state.dragMoved = true;
      state.targetRail = clamp(startRail - dx * 1.15, 0, state.maxRail);
    });

    const finishDrag = (event) => {
      if (!state.dragging) return;
      if (pointerId !== null && event && event.pointerId !== pointerId) return;
      state.dragging = false;
      pointerId = null;
      els.railShell.classList.remove('is-dragging');
    };
    els.railShell.addEventListener('pointerup', finishDrag);
    els.railShell.addEventListener('pointercancel', finishDrag);
    els.railShell.addEventListener('pointerleave', finishDrag);

    window.addEventListener('resize', () => {
      measureRail();
      centerRailOn(state.focusIndex);
      state.currentRail = state.targetRail;
    });

    els.rail.addEventListener('transitionend', (event) => {
      if (event.propertyName !== 'flex-basis') return;
      measureRail();
      if (state.view === 'home' && !state.dragging) {
        window.setTimeout(() => centerRailOn(state.focusIndex), 40);
      }
    });
  }

  /* ------------------------------------------------------------------
     5. 首页
     ------------------------------------------------------------------ */
  function initHome() {
    buildRail();
    measureRail();
    selectWork(0, { force: true });
    centerRailOn(0);
    state.currentRail = state.targetRail;
    state.settled = false;
    requestAnimationFrame(() => {
      measureRail();
      centerRailOn(state.focusIndex);
      state.currentRail = state.targetRail;
    });
  }

  /* ------------------------------------------------------------------
     6. 作品详情
     ------------------------------------------------------------------ */
  function renderChapterList(work) {
    els.chapterCount.textContent = String(work.chapters.length).padStart(2, '0') + ' 章';
    els.chapterList.innerHTML = '';
    work.chapters.forEach((chapter, i) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'chapter-row';
      row.setAttribute('role', 'listitem');
      row.innerHTML =
        '<span class="chapter-row__no">' + String(i + 1).padStart(2, '0') + '</span>' +
        '<span class="chapter-row__title">' + escapeHtml(chapter.title) +
        (chapter.subtitle ? '<span class="chapter-row__sub">' + escapeHtml(chapter.subtitle) + '</span>' : '') + '</span>' +
        '<span class="chapter-row__len">' + fmtWords(chapter.chars) + ' 字</span>';
      row.addEventListener('click', () => openRead(work.id, i));
      els.chapterList.appendChild(row);
    });
  }

  function showWork(work) {
    state.project = workIndexById(work.id);
    if (state.project >= 0) selectWork(state.project, { force: true });
    applyTheme(themeFor(work.theme));

    const lines = splitTitle(work.title);
    els.workTitle.innerHTML = lines.map((line) => '<span>' + escapeHtml(line) + '</span>').join('');
    els.workTitle.style.setProperty('--chars', String(Math.max.apply(null, lines.map((l) => l.length).concat([1]))));

    els.workHero.innerHTML = coverHtml(work) +
      '<span class="work-hero__veil" aria-hidden="true"></span>';
    els.workCover = els.workHero.querySelector('img');
    els.workAuthor.textContent = work.author;
    els.workStatus.textContent = STATUS_TEXT[work.status] || '';
    els.workLength.textContent = String(work.chapters.length).padStart(2, '0') + ' 章 · ' + fmtWords(work.chars || chapterChars(work)) + '字';
    els.workRating.textContent = work.ratingCount ? (work.ratingAvg + ' / 10 · ' + work.ratingCount + ' 人') : '暂无评分';
    els.workTags.textContent = (work.tags || []).join(' · ') || work.meta || '';
    els.workDesc.textContent = work.desc || '';
    els.workSlogan.textContent = work.slogan ? '「' + work.slogan.replace(/^「|」$/g, '') + '」' : '';
    els.workSlogan.hidden = !work.slogan;
    els.sideNumber.textContent = String(state.project + 1).padStart(2, '0');
    renderChapterList(work);

    if (window.OPAccount && typeof window.OPAccount.trackWorkView === 'function') {
      window.OPAccount.trackWorkView();
    }

    els.workView.classList.remove('is-changing');
    void els.workView.offsetWidth;
    els.workView.classList.add('is-changing');

    document.title = work.title + ' — OP 文学社';
    announce(work.title + '，' + work.author + '，' + (STATUS_TEXT[work.status] || '') + '，' + work.chapters.length + ' 章');
  }

  /* ------------------------------------------------------------------
     7. 阅读器
     ------------------------------------------------------------------ */
  async function openRead(id, chapterIndex) {
    const work = workById(id);
    if (!work) return;
    state.readId = id;
    state.chapter = clamp(chapterIndex || 0, 0, Math.max(0, work.chapters.length - 1));
    navigate('#read/' + encodeURIComponent(id) + '/' + state.chapter);
  }

  async function renderRead() {
    const work = workById(state.readId);
    if (!work) { navigate('#'); return; }
    setView('read');
    applyTheme(themeFor(work.theme));

    els.readCrumb.textContent = work.title;
    els.readKicker.textContent = 'CHAPTER ' + String(state.chapter + 1).padStart(2, '0') + ' / ' + String(work.chapters.length).padStart(2, '0');
    els.readChapterTitle.textContent = '正在载入…';
    els.readChapterSub.textContent = '';
    els.readBody.innerHTML = '';
    els.readPos.textContent = String(state.chapter + 1).padStart(2, '0') + ' / ' + String(work.chapters.length).padStart(2, '0');
    els.readPrev.disabled = state.chapter <= 0;
    els.readNext.disabled = state.chapter >= work.chapters.length - 1;
    els.readView.scrollTop = 0;
    updateReadProgress();

    try {
      await ensureContent(work);
    } catch (err) {
      if (state.view !== 'read' || state.readId !== work.id) return;
      els.readChapterTitle.textContent = '正文读取失败';
      els.readBody.innerHTML = '<p class="is-plain">请检查网络后重试，当前没有可保存或覆盖的内容。</p>' +
        '<p class="is-plain"><button class="pill" id="readRetry" type="button">重新读取</button></p>';
      const retry = $('readRetry');
      if (retry) retry.addEventListener('click', () => renderRead());
      return;
    }
    if (state.view !== 'read' || state.readId !== work.id) return;

    const chapter = work.chapters[state.chapter];
    const paras = (work.content && work.content[state.chapter]) || [];
    els.readChapterTitle.textContent = chapter ? chapter.title : '';
    els.readChapterSub.textContent = chapter && chapter.subtitle ? chapter.subtitle : '';
    els.readBody.innerHTML = paras.map((p) => '<p>' + escapeHtml(p) + '</p>').join('') ||
      '<p class="is-plain">这一章还没有正文</p>';
    document.title = (chapter ? chapter.title : work.title) + ' · ' + work.title;
    announce('第 ' + (state.chapter + 1) + ' 章，' + (chapter ? chapter.title : ''));
  }

  function updateReadProgress() {
    const el = els.readView;
    const max = el.scrollHeight - el.clientHeight;
    const ratio = max > 0 ? clamp(el.scrollTop / max, 0, 1) : 0;
    els.readProgressBar.style.transform = 'scaleX(' + ratio.toFixed(4) + ')';
  }

  function stepChapter(delta) {
    const work = workById(state.readId);
    if (!work) return;
    const next = state.chapter + delta;
    if (next < 0 || next >= work.chapters.length) return;
    state.chapter = next;
    navigate('#read/' + encodeURIComponent(work.id) + '/' + next);
  }

  function buildToc() {
    const work = workById(state.readId);
    if (!work) return;
    els.tocWorkTitle.textContent = work.title + ' · 目录';
    els.tocList.innerHTML = '';
    work.chapters.forEach((chapter, i) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'chapter-row' + (i === state.chapter ? ' is-current' : '');
      row.innerHTML =
        '<span class="chapter-row__no">' + String(i + 1).padStart(2, '0') + '</span>' +
        '<span class="chapter-row__title">' + escapeHtml(chapter.title) +
        (chapter.subtitle ? '<span class="chapter-row__sub">' + escapeHtml(chapter.subtitle) + '</span>' : '') + '</span>' +
        '<span class="chapter-row__len">' + fmtWords(chapter.chars) + '</span>';
      row.addEventListener('click', () => {
        closeToc();
        state.chapter = i;
        navigate('#read/' + encodeURIComponent(work.id) + '/' + i);
      });
      els.tocList.appendChild(row);
    });
  }

  function openToc() {
    buildToc();
    els.tocDrawer.classList.add('is-open');
    els.tocDrawer.setAttribute('aria-hidden', 'false');
  }

  function closeToc() {
    els.tocDrawer.classList.remove('is-open');
    els.tocDrawer.setAttribute('aria-hidden', 'true');
  }

  /* ------------------------------------------------------------------
     8. 索引
     ------------------------------------------------------------------ */
  let indexFilter = 'all';
  let indexQuery = '';

  function isShort(work) {
    return work.chapters.length <= 1 || (work.chars || chapterChars(work)) < 6000;
  }

  function buildIndex() {
    els.workGrid.innerHTML = '';
    state.works.forEach((work, i) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'work-card';
      card.dataset.index = String(i);
      card.dataset.filter = work.status;
      card.dataset.short = isShort(work) ? '1' : '0';
      card.dataset.search = [work.title, work.author, (work.tags || []).join(' '), work.desc, work.meta].join(' ').toLowerCase();
      card.innerHTML =
        '<span class="work-card__image">' + coverHtml(work) + '</span>' +
        '<span class="work-card__meta">' +
        '<span>' + String(i + 1).padStart(2, '0') + '</span>' +
        '<span class="work-card__name">' + escapeHtml(work.title) + '<em>' + escapeHtml(work.author) + '</em></span>' +
        '<span>' + (STATUS_TEXT[work.status] || '') + '</span>' +
        '</span>';
      card.addEventListener('click', () => openWork(work.id));
      els.workGrid.appendChild(card);
    });
    updateFilterCounts();
    applyIndexFilter();
  }

  function updateFilterCounts() {
    const counts = { all: state.works.length, ongoing: 0, finished: 0, short: 0 };
    state.works.forEach((work) => {
      if (work.status === 'ongoing') counts.ongoing += 1;
      if (work.status === 'finished') counts.finished += 1;
      if (isShort(work)) counts.short += 1;
    });
    Array.prototype.forEach.call(els.filters.children, (button) => {
      const key = button.dataset.filter;
      const badge = button.querySelector('span');
      if (badge) badge.textContent = String(counts[key] || 0).padStart(2, '0');
    });
  }

  function applyIndexFilter() {
    let visible = 0;
    Array.prototype.forEach.call(els.workGrid.children, (card) => {
      const matchesFilter =
        indexFilter === 'all' ||
        (indexFilter === 'short' && card.dataset.short === '1') ||
        card.dataset.filter === indexFilter;
      const matchesQuery = !indexQuery || card.dataset.search.indexOf(indexQuery) !== -1;
      const show = matchesFilter && matchesQuery;
      card.classList.toggle('is-filtered', !show);
      if (show) visible += 1;
    });
    els.visibleCount.textContent = String(visible);
    els.indexEmpty.hidden = visible !== 0;
  }

  /* ------------------------------------------------------------------
     9. 关于
     ------------------------------------------------------------------ */
  function fillAbout() {
    const works = state.works;
    const chapters = totalChapters();
    const words = totalChars();
    els.aboutWorkCount.textContent = String(works.length);
    els.aboutChapterCount.textContent = String(chapters);
    els.aboutStatWorks.textContent = String(works.length);
    els.aboutStatChapters.textContent = String(chapters);
    els.aboutStatWords.textContent = fmtWords(words);
    els.footerStats.textContent = works.length + ' 部作品 · ' + chapters + ' 章 · ' + fmtWords(words) + '字';
    const picks = [0, 1, 2].map((n) => works[(n * 5 + 1) % works.length]).filter(Boolean);
    const imgs = [els.aboutCollage1, els.aboutCollage2, els.aboutCollage3];
    imgs.forEach((img, i) => {
      const work = picks[i] || works[i];
      if (work) {
        const html = coverHtml(work);
        const holder = document.createElement('template');
        holder.innerHTML = html.trim();
        const next = holder.content.firstChild;
        next.id = img.id;
        next.classList.add('about-collage__art');
        img.replaceWith(next);
        els[img.id] = next;
        imgs[i] = next;
      }
    });
    const ann = state.announcement || {};
    if (els.archiveAnnouncement) {
      const show = !!(ann.title || ann.content);
      els.archiveAnnouncement.hidden = !show;
      if (show) {
        els.archiveAnnouncementTitle.textContent = ann.title || '站点公告';
        // 公告正文在主站保存时已净化；档案页只展示纯文本，不再引入第二套富文本规则。
        const doc = new DOMParser().parseFromString(String(ann.content || ''), 'text/html');
        els.archiveAnnouncementBody.textContent = (doc.body.textContent || '').trim();
        els.archiveAnnouncementTime.textContent = ann.updatedAt || '';
      }
    }
  }

  /* ------------------------------------------------------------------
     10. 视图与路由
     ------------------------------------------------------------------ */
  const VIEWS = {
    home: 'homeView',
    work: 'workView',
    read: 'readView',
    about: 'aboutView',
    index: 'indexView',
    edit: 'editView',
    nav: 'navView',
    opgirl: 'opgirlView',
    stylecheck: 'stylecheckView',
    relay: 'relayView',
    relayStory: 'relayStoryView',
    relayRead: 'relayReadView',
    profile: 'profileView'
  };

  const VIEW_LABELS = {
    work: '作品', read: '作品', index: '索引', about: '关于',
    relay: '接龙', relayStory: '接龙', relayRead: '接龙',
    opgirl: '问答', stylecheck: '鉴定', nav: '目录', profile: '主页'
  };

  function setView(view) {
    state.view = view;
    document.body.dataset.view = view;
    Object.keys(VIEWS).forEach((key) => {
      const el = $(VIEWS[key]);
      if (el) el.setAttribute('aria-hidden', key === view ? 'false' : 'true');
    });
    els.centerNavLabel.textContent = VIEW_LABELS[view] || '首页';
    els.aboutLink.textContent = view === 'about' ? '关闭' : '关于';
    if (view === 'about' || view === 'index' || view === 'edit' ||
        view === 'nav' || view === 'opgirl' || view === 'stylecheck' || view === 'relay' ||
        view === 'relayStory' || view === 'relayRead' || view === 'profile') clearTheme();
    if (view !== 'read') closeToc();
    if (view === 'edit' && window.OPEditor && typeof window.OPEditor.open === 'function') {
      window.OPEditor.open();
      // 深链 / 登录后：等 /api/me 就绪再打开一次，避免目录先到时把作者当成游客。
      if (window.OPAuth && window.OPAuth.ready) {
        window.OPAuth.ready.then(() => {
          if (state.view === 'edit' && window.OPEditor) window.OPEditor.open();
        }).catch(() => {});
      }
    }
    if (view === 'opgirl' && window.OPGirl) window.OPGirl.open();
  }

  function announce(text) {
    if (els.announcer) els.announcer.textContent = text;
  }

  function navigate(hash) {
    const target = hash || '#';
    // 作者页 / 个人主页使用真实路径；离开它们时回到 archive 根路径再写 hash，
    // 否则 /archive/author/xxx#work/y 会把两个路由同时留在地址栏里。
    if (/^\/archive\/(author\/|me$)/.test(location.pathname)) {
      history.pushState(null, '', '/archive/' + (target === '#' ? '' : target));
      handleRoute();
      return;
    }
    if (location.hash === target || (target === '#' && (!location.hash || location.hash === '#'))) {
      handleRoute();
    } else {
      location.hash = target;
    }
  }

  function handleRoute() {
    const path = (location.pathname || '').replace(/\/+$/, '') || '/';
    if (path.indexOf('/archive/author/') === 0) {
      const pen = safeDecode(path.slice('/archive/author/'.length));
      if (!pen) { goHome(); return; }
      if (window.OPAccount && window.OPAccount.isReady()) {
        window.OPAccount.openProfile(pen, { navigate: false });
      } else {
        setView('profile');
        document.title = pen + ' — OP 文学社 · 作者主页';
      }
      return;
    }
    if (path === '/archive/me') {
      if (window.OPAccount && window.OPAccount.isReady()) {
        window.OPAccount.openSelfProfile({ navigate: false });
      } else {
        setView('profile');
      }
      return;
    }
    const hash = location.hash || '';
    if (hash.indexOf('#work/') === 0) {
      const id = safeDecode(hash.slice(6));
      const work = workById(id);
      if (work) { setView('work'); showWork(work); return; }
      navigate('#');
      return;
    }
    if (hash.indexOf('#read/') === 0) {
      const parts = hash.slice(6).split('/');
      const id = safeDecode(parts[0] || '');
      const chapter = parseInt(parts[1], 10);
      const work = workById(id);
      if (work) {
        state.readId = id;
        state.chapter = clamp(isNaN(chapter) ? 0 : chapter, 0, Math.max(0, work.chapters.length - 1));
        renderRead();
        return;
      }
      navigate('#');
      return;
    }
    if (hash === '#about') { setView('about'); document.title = '关于 — OP 文学社'; return; }
    if (hash === '#index') { setView('index'); document.title = '作品索引 — OP 文学社'; return; }
    if (hash === '#edit') { setView('edit'); document.title = '编辑 — OP 文学社'; return; }
    if (hash === '#nav') { setView('nav'); document.title = '栏目 — OP 文学社'; return; }
    if (hash === '#opgirl') { setView('opgirl'); document.title = 'OP娘 · 问答 — OP 文学社'; return; }
    if (hash === '#stylecheck') { setView('stylecheck'); document.title = '文风鉴定 — OP 文学社'; return; }
    if (hash === '#relay') {
      setView('relay');
      if (window.OPRelay) window.OPRelay.openList();
      document.title = '故事接龙 — OP 文学社';
      return;
    }
    if (hash.indexOf('#relay-read/') === 0) {
      const parts = hash.slice(12).split('/');
      const id = safeDecode(parts[0] || '');
      const node = safeDecode(parts[1] || '');
      setView('relayRead');
      if (!window.OPRelay || !window.OPRelay.showRead(id, node)) {
        navigate('#relay/' + encodeURIComponent(id));
      }
      return;
    }
    if (hash.indexOf('#relay/') === 0) {
      const id = safeDecode(hash.slice(7));
      if (window.OPRelay && window.OPRelay.showStory(id)) {
        setView('relayStory');
        return;
      }
      navigate('#relay');
      return;
    }

    // 手机的默认入口是可扫描、可筛选的作品索引，桌面仍是原有的作品轨道。
    if (window.matchMedia && window.matchMedia('(max-width: 600px)').matches &&
        /^\/archive\/?(?:index\.html)?$/.test(path)) {
      history.replaceState(null, '', '/archive/#index');
      setView('index');
      document.title = '作品索引 — OP 文学社';
      return;
    }
    setView('home');
    if (!state.works.length) clearTheme();
    else applyTheme(homeTheme(state.works[state.focusIndex]));
    document.title = 'OP 文学社 · 作品档案';
    state.settled = false;
    requestAnimationFrame(() => {
      measureRail();
      centerRailOn(state.focusIndex);
    });
  }

  function openWork(id) {
    navigate('#work/' + encodeURIComponent(id));
  }

  function openProfilePath(pen, self) {
    const path = self ? '/archive/me' : '/archive/author/' + encodeURIComponent(pen || '');
    if (location.pathname !== path || location.hash) history.pushState(null, '', path);
    handleRoute();
  }

  function goHome() {
    navigate('#');
  }

  /* ------------------------------------------------------------------
     11. 杂项交互
     ------------------------------------------------------------------ */
  function toast(message) {
    els.toast.textContent = message;
    els.toast.classList.add('is-visible');
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => els.toast.classList.remove('is-visible'), 2200);
  }

  function bindGlobalEvents() {
    document.addEventListener('click', (event) => {
      const trigger = event.target.closest('[data-action]');
      if (!trigger) return;
      const action = trigger.dataset.action;
      if (action === 'home') goHome();
      else if (action === 'about') navigate(location.hash === '#about' ? '#' : '#about');
      else if (action === 'index') navigate('#index');
      else if (action === 'edit') navigate('#edit');
      else if (action === 'nav') navigate(location.hash === '#nav' ? '#' : '#nav');
      else if (action === 'opgirl') navigate('#opgirl');
      else if (action === 'stylecheck') navigate('#stylecheck');
      else if (action === 'relay') navigate('#relay');
      else if (action === 'random') {
        if (!state.works.length) return;
        const index = Math.floor(Math.random() * state.works.length);
        selectWork(index, { force: true, moveRail: true });
        openWork(state.works[index].id);
      } else if (action === 'reset') {
        state.focusIndex = 0;
        selectWork(0, { force: true, moveRail: true });
        navigate('#');
        measureRail();
        state.targetRail = 0;
        state.currentRail = 0;
        state.settled = false;
      }
    });

    window.addEventListener('hashchange', handleRoute);
    window.addEventListener('popstate', handleRoute);

    /* 主题切换：顶部快捷按钮 + 设置面板 */
    const themeBtn = $('themeBtn');
    const settingsBtn = $('settingsBtn');
    const settingsPop = $('settingsPop');
    const themeReset = $('themeReset');
    const settingsChip = $('settingsChip');

    function closeSettings() {
      if (!settingsPop || settingsPop.hidden) return;
      settingsPop.hidden = true;
      settingsPop.classList.remove('is-open');
      if (settingsBtn) {
        settingsBtn.setAttribute('aria-expanded', 'false');
        settingsBtn.classList.remove('is-active');
      }
    }

    function openSettings() {
      if (!settingsPop) return;
      closeSettings();
      settingsPop.hidden = false;
      // 强制回流后再加类，保证展开动效
      void settingsPop.offsetWidth;
      settingsPop.classList.add('is-open');
      if (settingsBtn) {
        settingsBtn.setAttribute('aria-expanded', 'true');
        settingsBtn.classList.add('is-active');
      }
      refreshThemeButtons();
    }

    if (themeBtn) themeBtn.addEventListener('click', () => { toggleTheme(); closeSettings(); });
    if (settingsBtn) {
      settingsBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (settingsPop && !settingsPop.hidden) closeSettings();
        else openSettings();
      });
    }
    if (settingsPop) {
      settingsPop.addEventListener('click', (event) => {
        event.stopPropagation();
        const setter = event.target.closest('[data-theme-set]');
        if (!setter) return;
        const mode = setter.getAttribute('data-theme-set');
        if (mode === 'auto') {
          try { localStorage.removeItem(THEME_KEY); } catch (err) { /* ignore */ }
          const auto = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
          document.documentElement.setAttribute('data-theme', auto);
          retheme();
        } else {
          setThemeMode(mode);
        }
        if (settingsChip) settingsChip.textContent = currentMode() === 'light' ? 'LIGHT' : 'DARK';
      });
    }
    if (themeReset) {
      themeReset.addEventListener('click', () => {
        setThemeMode('dark');
        if (settingsChip) settingsChip.textContent = 'DARK';
      });
    }
    document.addEventListener('click', (event) => {
      if (!settingsPop || settingsPop.hidden) return;
      if (settingsPop.contains(event.target) || (settingsBtn && settingsBtn.contains(event.target))) return;
      closeSettings();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeSettings();
    });
    if (settingsChip) settingsChip.textContent = currentMode() === 'light' ? 'LIGHT' : 'DARK';

    /* 跨标签页 / 主站切换主题时同步 */
    window.addEventListener('storage', (event) => {
      if (event.key !== THEME_KEY) return;
      const value = event.newValue;
      const next = (value === 'light' || value === 'dark')
        ? value
        : (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
      document.documentElement.setAttribute('data-theme', next);
      retheme();
      if (settingsChip) settingsChip.textContent = next === 'light' ? 'LIGHT' : 'DARK';
    });

    document.addEventListener('keydown', (event) => {
      const tag = (event.target && event.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if (event.key === 'Escape') {
        if (els.tocDrawer.classList.contains('is-open')) { closeToc(); return; }
        if (state.view === 'read') { navigate('#work/' + encodeURIComponent(state.readId)); return; }
        if (state.view === 'about' || state.view === 'index' || state.view === 'edit' ||
            state.view === 'profile') { navigate('#'); return; }
        return;
      }
      if (typing) return;

      if (state.view === 'home') {
        if (!state.works.length) return;
        if (event.key === 'ArrowRight') { event.preventDefault(); stepWork(1); }
        else if (event.key === 'ArrowLeft') { event.preventDefault(); stepWork(-1); }
        else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openWork(state.works[state.focusIndex].id);
        }
      } else if (state.view === 'read') {
        if (event.key === 'ArrowRight') { event.preventDefault(); stepChapter(1); }
        else if (event.key === 'ArrowLeft') { event.preventDefault(); stepChapter(-1); }
      } else if (state.view === 'work') {
        if (event.key === 'ArrowRight') { event.preventDefault(); stepWork(1); openWork(state.works[state.focusIndex].id); }
        else if (event.key === 'ArrowLeft') { event.preventDefault(); stepWork(-1); openWork(state.works[state.focusIndex].id); }
        else if (event.key === 'Enter') { event.preventDefault(); openRead(state.works[state.project].id, 0); }
      }
    });

    els.startReading.addEventListener('click', () => {
      const work = state.works[state.project];
      if (work) openRead(work.id, 0);
    });
    els.editThisWork.addEventListener('click', () => {
      const work = state.works[state.project];
      if (work) { state.editFocusId = work.id; navigate('#edit'); }
    });
    els.readBack.addEventListener('click', () => navigate('#work/' + encodeURIComponent(state.readId)));
    els.readPrev.addEventListener('click', () => stepChapter(-1));
    els.readNext.addEventListener('click', () => stepChapter(1));
    els.readTocBtn.addEventListener('click', openToc);
    els.tocClose.addEventListener('click', closeToc);
    els.tocDrawer.addEventListener('click', (event) => { if (event.target === els.tocDrawer) closeToc(); });
    els.readView.addEventListener('scroll', updateReadProgress, { passive: true });

    Array.prototype.forEach.call(els.filters.children, (button) => {
      button.addEventListener('click', () => {
        indexFilter = button.dataset.filter;
        Array.prototype.forEach.call(els.filters.children, (other) => {
          const active = other === button;
          other.classList.toggle('is-active', active);
          other.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        applyIndexFilter();
      });
    });

    els.indexSearch.addEventListener('input', () => {
      indexQuery = els.indexSearch.value.trim().toLowerCase();
      applyIndexFilter();
    });

    let resizeTimer = 0;
    window.addEventListener('resize', () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => { measureRail(); }, 150);
    });
  }

  /* ------------------------------------------------------------------
     12. 加载动画
     ------------------------------------------------------------------ */
  function runLoader() {
    const duration = state.reduceMotion ? 120 : 1150;
    const start = performance.now();
    function frame(now) {
      const raw = clamp((now - start) / duration, 0, 1);
      const eased = 1 - Math.pow(1 - raw, 3);
      els.loaderBar.style.transform = 'scaleX(' + eased.toFixed(4) + ')';
      els.loaderCount.textContent = String(Math.round(eased * 100)).padStart(3, '0');
      if (raw < 1) {
        requestAnimationFrame(frame);
      } else {
        els.loader.classList.add('is-finished');
        document.body.classList.add('is-ready');
        setTimeout(() => { els.loader.setAttribute('aria-hidden', 'true'); }, 800);
      }
    }
    requestAnimationFrame(frame);
  }

  /* ------------------------------------------------------------------
     13. 启动
     ------------------------------------------------------------------ */
  function collectElements() {
    [
      'loader', 'loaderBar', 'loaderCount', 'ruler', 'railShell', 'rail', 'projectRail',
      'railTitle', 'railTitleIndex', 'railTitleYear', 'railTitleLines', 'railTitleCn',
      'hoverCaption', 'hoverNumber', 'hoverTitle', 'railCounter', 'workView', 'workTitle',
      'workHero', 'workCover', 'workAuthor', 'workStatus', 'workLength', 'workRating',
      'workTags', 'workDesc', 'workSlogan', 'chapterCount', 'chapterList', 'sideNumber',
      'startReading', 'editThisWork', 'readView', 'readProgressBar', 'readBack', 'readCrumb',
      'readTocBtn', 'readKicker', 'readChapterTitle', 'readChapterSub', 'readBody',
      'readPrev', 'readNext', 'readPos', 'workGrid', 'visibleCount', 'indexEmpty',
      'indexSearch', 'aboutWorkCount', 'aboutChapterCount', 'aboutStatWorks',
      'aboutStatChapters', 'aboutStatWords', 'footerStats', 'aboutCollage1',
      'aboutCollage2', 'aboutCollage3', 'centerNavLabel', 'aboutLink', 'tocDrawer',
      'tocList', 'tocWorkTitle', 'tocClose', 'toast', 'announcer',
      'archiveAnnouncement', 'archiveAnnouncementTitle', 'archiveAnnouncementBody', 'archiveAnnouncementTime'
    ].forEach((id) => { els[id] = $(id); });

    els.rail = $('projectRail');
    els.filters = document.querySelector('#indexView .filters');
  }

  async function loadThemeMap() {
    try {
      const res = await fetch('/archive/data/themes.json', { cache: 'no-cache' });
      if (!res.ok) return;
      const map = await res.json();
      if (map && typeof map === 'object') themeMap = map;
    } catch (err) { /* 没有主题表也能跑，用默认灰 */ }
  }

  /* 与主站共用版本号：目录 / 正文变化时重拉目录，评论变化只换评论表。
     编辑中不静默覆盖草稿，而是提示用户先保存或重置。 */
  let serverVersion = '';
  let commentsVersion = '';
  let syncBusy = false;

  async function syncFromServer(force) {
    const api = skd();
    if (!api || syncBusy || document.hidden) return;
    syncBusy = true;
    try {
      const v = await api.getDataVersion();
      if (!v) return;
      const nextVersion = v.version || '';
      const nextComments = v.commentsVersion || '';
      if (!serverVersion) {
        serverVersion = nextVersion;
        commentsVersion = nextComments;
        return;
      }
      if (!force && nextVersion === serverVersion) {
        if (nextComments && nextComments !== commentsVersion) {
          const comments = await api.getComments();
          if (comments && comments.comments) {
            commentsVersion = nextComments;
            if (window.OPAuth) window.OPAuth.setCommentTable(comments.comments);
            if (window.OPAccount) window.OPAccount.refresh();
          }
        }
        return;
      }
      if (state.view === 'edit' && window.OPEditor && window.OPEditor.isDirty && window.OPEditor.isDirty()) {
        toast('站点有新改动；当前编辑未自动覆盖，请先保存或备份');
        return;
      }
      const keepId = state.view === 'work' && state.works[state.project]
        ? state.works[state.project].id : state.readId;
      const routeKey = location.pathname + location.hash;
      const ok = await reload({ silent: true, forceContent: nextVersion !== serverVersion });
      if (!ok) return;
      serverVersion = nextVersion;
      commentsVersion = nextComments;
      const routeChanged = routeKey !== location.pathname + location.hash;
      const idx = !routeChanged && keepId ? workIndexById(keepId) : -1;
      if (idx >= 0) state.project = idx;
      window.OP.refreshAll();
      if (routeChanged) handleRoute();
      if (!routeChanged && state.view === 'read' && workById(state.readId)) {
        const top = els.readView.scrollTop;
        await renderRead();
        els.readView.scrollTop = top;
      }
      if (state.view === 'profile' && window.OPAccount) window.OPAccount.refreshProfile();
    } catch (err) {
      // 轮询失败保持现有内容，下一次再试；不把读取失败当作空站点。
    } finally {
      syncBusy = false;
    }
  }

  async function boot() {
    collectElements();
    refreshThemeButtons();
    applyReaderPx(readerPx(), false);

    await loadThemeMap();

    // 目录来自主站 /api/data；失败则渲染空态，不阻塞其它交互
    await reload({ silent: true });
    if (!state.works.length) {
      state.works = works;
    }

    // 「主站」返回入口只在以子站形式挂载（/archive/）时出现；
    // 直接 file:// 打开这个静态包时没有主站可回，隐藏掉。
    const backLink = document.querySelector('.back-link');
    if (backLink && location.pathname.indexOf('/archive') !== 0) backLink.hidden = true;

    // 顶部刻度
    for (let i = 0; i < 35; i += 1) {
      const span = document.createElement('span');
      els.ruler.appendChild(span);
    }

    buildRail();
    bindRailEvents();
    bindGlobalEvents();
    bindReaderSettings();
    fillAbout();
    buildIndex();

    // 首次进入：定位到当前作品
    const firstIndex = state.readId ? workIndexById(state.readId) : 0;
    selectWork(clamp(firstIndex, 0, Math.max(0, state.works.length - 1)), { force: true });
    measureRail();
    centerRailOn(state.focusIndex);
    state.currentRail = state.targetRail;

    handleRoute();
    updateRailProgress();
    requestAnimationFrame(tickRail);

    runLoader();

    window.setInterval(() => syncFromServer(false), 20000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncFromServer(false); });
    window.addEventListener('focus', () => syncFromServer(false));

    window.addEventListener('load', () => {
      measureRail();
      if (state.view === 'home') { centerRailOn(state.focusIndex); state.currentRail = state.targetRail; }
    });

    // 图片加载完成后重新量一次
    window.setTimeout(() => {
      measureRail();
      if (state.view === 'home') { centerRailOn(state.focusIndex); state.currentRail = state.targetRail; }
    }, 400);
  }

  /* 对外 API —— 给编辑器 */
  window.OP = {
    state: state,
    get works() { return state.works; },
    workById: workById,
    workIndexById: workIndexById,
    ensureContent: ensureContent,
    refreshChars: refreshChars,
    persist: persist,
    reload: reload,
    syncFromServer: syncFromServer,
    deleteWork: deleteWork,
    importData: importData,
    markDirty: markDirty,
    clearLocal: clearLocal,
    hasLocal: hasLocal,
    toast: toast,
    themeFor: themeFor,
    toggleTheme: toggleTheme,
    setThemeMode: setThemeMode,
    readerFont: { get: readerPx, apply: applyReaderPx, step: stepReaderPx },
    escapeHtml: escapeHtml,
    refreshAll: function () {
      buildRail();
      measureRail();
      selectWork(clamp(state.focusIndex, 0, state.works.length - 1), { force: true });
      centerRailOn(state.focusIndex);
      state.currentRail = state.targetRail;
      fillAbout();
      buildIndex();
      if (state.view === 'work' && state.works[state.project]) showWork(state.works[state.project]);
    },
    rebuildRail: function () {
      buildRail();
      measureRail();
      selectWork(clamp(state.focusIndex, 0, state.works.length - 1), { force: true });
      centerRailOn(state.focusIndex);
      state.currentRail = state.targetRail;
    },
    rebuildIndex: buildIndex,
    fillAbout: fillAbout,
    coverHtml: coverHtml,
    showWork: showWork,
    openWork: openWork,
    openProfilePath: openProfilePath,
    handleRoute: handleRoute,
    setView: setView,
    getView: function () { return state.view; }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
