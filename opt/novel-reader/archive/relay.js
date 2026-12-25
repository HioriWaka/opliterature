/* ------------------------------------------------------------------
   故事接龙（静态前端版）

   列表 → 详情（节点树）→ 阅读（沿路径拼接）。
   数据来自 relay-data.js（由 story-relay 的 SQLite 导出）；本地新增的节点存在 sessionStorage 里，
   刷新页面仍在，但不会写入服务器 —— 接后端时把 submitNode() 换成
   POST /relay/<id>/node 即可。
   ------------------------------------------------------------------ */
(function () {
  'use strict';

  var MOCK = window.OPMOCK || { relays: [] };
  var STORE_KEY = 'oprelay_ext_v1';

  var state = {
    sort: 'recent',      // recent | nodes
    filter: 'all',       // all | open | closed
    search: '',
    storyId: null,
    writeParent: null,
    pin: null,
    popTimer: null,
    graphExpanded: {},
    read: { id: null, path: [], at: 0 }
  };

  var els = {};
  var extra = loadExtra();

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function loadExtra() {
    try {
      var raw = sessionStorage.getItem(STORE_KEY);
      var obj = raw ? JSON.parse(raw) : {};
      return obj && typeof obj === 'object' ? obj : {};
    } catch (e) { return {}; }
  }

  function saveExtra() {
    try { sessionStorage.setItem(STORE_KEY, JSON.stringify(extra)); } catch (e) { /* ignore */ }
  }

  function relayById(id) {
    for (var i = 0; i < MOCK.relays.length; i += 1) if (MOCK.relays[i].id === id) return MOCK.relays[i];
    return null;
  }

  /* 第 i 条接龙的全部节点（含本地续写的） */
  function nodesOf(relay) {
    var base = (relay.nodes || []).slice();
    var add = extra[relay.id] || [];
    return base.concat(add);
  }

  function depthOf(nodes, node) {
    var map = {};
    nodes.forEach(function (n) { map[n.id] = n; });
    var d = 0;
    var cur = node;
    var guard = 0;
    while (cur && cur.parent && map[cur.parent] && guard < 100) {
      d += 1;
      cur = map[cur.parent];
      guard += 1;
    }
    return d;
  }

  /* 展示用缩进：顺着当前这条线往下接不缩进，只有真的分叉时才缩一层 */
  function displayDepth(nodes, node) {
    var levels = {};
    var prev = null;
    nodes.forEach(function (n) {
      var lvl;
      if (!n.parent || levels[n.parent] === undefined) lvl = 0;
      else if (prev && n.parent === prev.id) lvl = levels[prev.id];
      else lvl = levels[n.parent] + 1;
      levels[n.id] = lvl;
      prev = n;
    });
    return levels[node.id] || 0;
  }

  function leavesOf(nodes) {
    var hasChild = {};
    nodes.forEach(function (n) { if (n.parent) hasChild[n.parent] = true; });
    return nodes.filter(function (n) { return !hasChild[n.id]; });
  }

  function pathTo(nodes, nodeId) {
    var map = {};
    nodes.forEach(function (n) { map[n.id] = n; });
    var out = [];
    var cur = map[nodeId];
    var guard = 0;
    while (cur && guard < 200) {
      out.unshift(cur);
      cur = cur.parent ? map[cur.parent] : null;
      guard += 1;
    }
    return out;
  }

  function shortDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    if (!m) return s || '';
    return m[2] + '.' + m[3];
  }

  function authorName() {
    return (window.AUTH && window.AUTH.username) || '访客';
  }

  /* ================================================================
     列表
     ================================================================ */

  function visibleRelays() {
    var q = state.search.trim().toLowerCase();
    var list = MOCK.relays.slice();

    if (state.filter === 'open') list = list.filter(function (r) { return r.status !== 'closed'; });
    if (state.filter === 'closed') list = list.filter(function (r) { return r.status === 'closed'; });

    if (q) {
      list = list.filter(function (r) {
        var hay = [r.title, r.host, (r.tags || []).join(' '), r.lead].join(' ').toLowerCase();
        return hay.indexOf(q) >= 0;
      });
    }

    list.sort(function (a, b) {
      if (state.sort === 'nodes') return nodesOf(b).length - nodesOf(a).length;
      return String(b.updated || '').localeCompare(String(a.updated || ''));
    });
    return list;
  }

  function renderList() {
    var list = visibleRelays();
    var wrap = els.list;
    if (!wrap) return;
    wrap.innerHTML = '';

    list.forEach(function (r, i) {
      var nodes = nodesOf(r);
      var branches = leavesOf(nodes).length;
      var li = document.createElement('li');
      li.className = 'relay-row';
      li.style.setProperty('--row-delay', (i * 40) + 'ms');
      li.innerHTML =
        '<a class="relay-row__link" href="#relay/' + encodeURIComponent(r.id) + '">' +
          '<span class="relay-row__num">' + String(i + 1).padStart(2, '0') + '</span>' +
          '<span class="relay-row__main">' +
            '<span class="relay-row__title">' + esc(r.title) +
              (r.status === 'closed' ? ' <em class="relay-row__closed">已收束</em>' : '') +
            '</span>' +
            '<span class="relay-row__meta">起头 ' + esc(r.host) + '　·　' + esc((r.tags || []).join(' / ')) + '</span>' +
          '</span>' +
          '<span class="relay-row__stat relay-row__stat--nodes"><b>' + nodes.length + '</b><i>节</i></span>' +
          '<span class="relay-row__stat relay-row__stat--branches"><b>' + branches + '</b><i>支</i></span>' +
          '<span class="relay-row__time">' + esc(shortDate(r.updated)) + '</span>' +
          '<span class="relay-row__go" aria-hidden="true">↗</span>' +
        '</a>';
      wrap.appendChild(li);
    });

    if (els.count) els.count.textContent = String(list.length).padStart(2, '0');
    if (els.empty) els.empty.hidden = list.length > 0;
  }

  /* ================================================================
     详情
     ================================================================ */

  function renderStory(id) {
    var relay = relayById(id);
    if (!relay) return false;
    if (String(state.storyId) !== String(id)) state.graphExpanded = {};
    state.storyId = id;
    state.storyClosed = relay.status === 'closed';
    var nodes = nodesOf(relay);

    if (els.sKicker) els.sKicker.textContent = 'STORY RELAY  /  ' + (relay.status === 'closed' ? '已收束' : '开放中') + '  /  ' + esc((relay.tags || []).join(' · '));
    if (els.sTitle) els.sTitle.textContent = relay.title;
    if (els.sLead) els.sLead.textContent = relay.lead;
    document.title = relay.title + ' · 故事接龙 — OP 文学社';

    if (els.sFacts) {
      var leaves = leavesOf(nodes).length;
      var facts = [
        ['起头', relay.host],
        ['节点', nodes.length + ' 节'],
        ['分支', leaves + ' 支'],
        ['开始', shortDate(relay.created)],
        ['最近', shortDate(relay.updated)]
      ];
      els.sFacts.innerHTML = facts.map(function (f) {
        return '<div><dt>' + esc(f[0]) + '</dt><dd>' + esc(f[1]) + '</dd></div>';
      }).join('');
    }

    if (els.sWork) {
      var w = relay.workId && window.OP ? window.OP.workById(relay.workId) : null;
      if (w) {
        els.sWork.hidden = false;
        els.sWork.innerHTML = '<span>灵感来源</span><button type="button" class="rs-worklink">《' + esc(w.title) + '》 ↗</button>';
        els.sWork.querySelector('.rs-worklink').addEventListener('click', function () {
          location.hash = '#work/' + encodeURIComponent(w.id);
        });
      } else {
        els.sWork.hidden = true;
      }
    }

    state.storyNodes = nodes;
    renderTree(relay, nodes);
    renderGraph(relay, nodes);
    var graphFig = document.querySelector('#relayStoryView .rs-graph');
    if (graphFig) graphFig.hidden = nodes.length === 0;
    return true;
  }

  function renderTree(relay, nodes) {
    var wrap = els.sTree;
    if (!wrap) return;
    wrap.innerHTML = '';

    if (!nodes.length) {
      wrap.innerHTML = '<li class="rs-empty">这一页还空着。点「接一段」，写下第一句，故事就开始了。</li>';
      return;
    }

    nodes.forEach(function (n, i) {
      var depth = displayDepth(nodes, n);
      var li = document.createElement('li');
      li.className = 'rs-node';
      li.setAttribute('data-node', n.id);
      li.style.setProperty('--depth', depth);
      li.style.setProperty('--row-delay', (i * 35) + 'ms');
      if (n.added) li.classList.add('is-extra');

      var excerpt = (n.paras || []).join(' ');
      if (excerpt.length > 92) excerpt = excerpt.slice(0, 92) + '……';

      li.innerHTML =
        '<span class="rs-node__tick" aria-hidden="true"></span>' +
        '<div class="rs-node__head">' +
          '<span class="rs-node__num">' + String(i + 1).padStart(2, '0') + '</span>' +
          '<span class="rs-node__title">' + esc(n.title || '无题') + '</span>' +
          '<span class="rs-node__by">' + esc(n.author) + '</span>' +
          '<span class="rs-node__time">' + esc(n.time || '') + '</span>' +
        '</div>' +
        '<p class="rs-node__text">' + esc(excerpt) + '</p>' +
        '<div class="rs-node__ops">' +
          '<button type="button" data-node-read="' + esc(n.id) + '">读到这里</button>' +
          '<button type="button" data-node-write="' + esc(n.id) + '">从这里接</button>' +
        '</div>';
      wrap.appendChild(li);
    });

    wrap.onclick = function (e) {
      var readBtn = e.target.closest('[data-node-read]');
      if (readBtn) { location.hash = '#relay-read/' + encodeURIComponent(state.storyId) + '/' + readBtn.getAttribute('data-node-read'); return; }
      var writeBtn = e.target.closest('[data-node-write]');
      if (writeBtn) { openWriter(writeBtn.getAttribute('data-node-write')); }
    };
  }

  /* ================================================================
     节点图（SVG）：深度向下、分支横向，线是 1px 的细线
     ================================================================ */

  var G = { COL: 64, ROW: 112, PADX: 40, PADY: 30 };

  function graphBranchKey(id) {
    return String(state.storyId) + '::' + String(id);
  }

  function graphIsExpanded(id) {
    return state.graphExpanded[graphBranchKey(id)] === true;
  }

  function computeGraph(nodes) {
    var byParent = {};
    var byId = {};
    nodes.forEach(function (n) {
      byId[String(n.id)] = n;
      var k = n.parent ? String(n.parent) : '';
      (byParent[k] || (byParent[k] = [])).push(n);
    });

    var cursor = 0;
    var wires = [];
    var placed = [];

    function place(n, depth) {
      var kids = byParent[String(n.id)] || [];
      n._fold = kids.length > 3;
      n._kidCount = kids.length;
      n._collapsed = n._fold && !graphIsExpanded(n.id);
      placed.push(n);
      if (n._collapsed) kids = [];
      kids.forEach(function (k) { place(k, depth + 1); });
      if (kids.length) n._y = (kids[0]._y + kids[kids.length - 1]._y) / 2;
      else { n._y = G.PADY + cursor * G.COL; cursor += 1; }
      n._x = G.PADX + depth * G.ROW;
      kids.forEach(function (k) { wires.push([n, k]); });
    }

    var roots = nodes.filter(function (n) { return !n.parent || !byId[String(n.parent)]; });
    roots.forEach(function (r) { place(r, 0); });

    var maxX = 0, maxY = 0;
    placed.forEach(function (n) {
      if (n._x > maxX) maxX = n._x;
      if (n._y > maxY) maxY = n._y;
    });

    return {
      nodes: placed,
      wires: wires,
      width: Math.ceil(maxX + 104),
      height: Math.ceil(maxY + 56)
    };
  }

  function renderGraph(relay, nodes) {
    var view = els.graphView;
    if (!view) return;
    var g = computeGraph(nodes);

    var html = '<svg class="rg-svg" width="' + g.width + '" height="' + g.height + '" viewBox="0 0 ' + g.width + ' ' + g.height + '" role="img" aria-label="接龙节点图">';
    html += '<g class="rg-wires">';
    g.wires.forEach(function (w) {
      var a = w[0], b = w[1];
      var x1 = a._x + 10, x2 = b._x - 10, mx = (x1 + x2) / 2;
      html += '<path class="rg-wire" data-to="' + esc(String(b.id)) + '" d="M' + x1 + ' ' + a._y +
        ' C' + mx + ' ' + a._y + ', ' + mx + ' ' + b._y + ', ' + x2 + ' ' + b._y + '"/>';
    });
    html += '</g>';

    g.nodes.forEach(function (n) {
      var i = nodes.indexOf(n);
      var root = !n.parent;
      var num = String(i + 1).padStart(2, '0');
      var name = root ? (relay.host || '起头') : (n.author || '');
      var cls = 'rg-node' + (root ? ' is-root' : '') + (n.added ? ' is-extra' : '') +
        (String(state.pin) === String(n.id) ? ' is-pinned' : '') +
        (n._fold ? (n._collapsed ? ' is-folded' : ' is-unfolded') : '');
      var foldLabel = n._fold
        ? '，' + n._kidCount + ' 条分支，' + (n._collapsed ? '已收起，点击展开' : '已展开，点击收起')
        : '';
      html += '<g class="' + cls + '" data-id="' + esc(String(n.id)) + '" tabindex="0" role="button"' +
        (n._fold ? ' data-branch-toggle="true" aria-expanded="' + (n._collapsed ? 'false' : 'true') + '"' : '') +
        ' aria-label="' + esc(num + ' ' + (n.title || '无题') + ' ' + name + foldLabel) + '"' +
        ' transform="translate(' + n._x + ' ' + n._y + ')">' +
        (n._fold ? '<title>' + esc(n._kidCount + ' 条分支 · 点击' + (n._collapsed ? '展开' : '收起')) + '</title>' : '') +
        '<circle r="' + (root ? 11 : 9) + '"/>' +
        '<text class="rg-num" y="2.9" text-anchor="middle">' + num + '</text>' +
        '<text class="rg-name" x="17" y="3" text-anchor="start">' + esc(name) + '</text>' +
        (n._fold ? '<text class="rg-fold" y="-18" text-anchor="middle">' + (n._collapsed ? '+' : '−') + n._kidCount + '</text>' : '') +
        '</g>';
    });

    html += '</svg>';
    view.innerHTML = html;
    state.popEl = null;
    graphDefaultCap(nodes, relay);
    if (state.pin != null && nodeEl(state.pin)) {
      var pinnedEl = nodeEl(state.pin);
      pinnedEl.classList.add('is-pinned');
      showPop(state.pin);
      graphHot(pinnedEl);
    } else {
      state.pin = null;
    }
  }

  /* ---------- 节点的选中态与浮窗（复刻原接龙站交互） ---------- */

  function nodeEl(id) {
    var out = null;
    if (!els.graphView) return out;
    els.graphView.querySelectorAll('.rg-node').forEach(function (el) {
      if (String(el.getAttribute('data-id')) === String(id)) out = el;
    });
    return out;
  }

  function nodeKids(nodes, id) {
    return nodes.filter(function (n) { return String(n.parent || '') === String(id); }).length;
  }

  function popHTML(nodes, node, idx) {
    var paras = node.paras || [];
    var body = paras.map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('');
    var kids = nodeKids(nodes, node.id);
    var root = !node.parent;
    return '<button class="rg-pop__x" type="button" data-pop-close aria-label="收起">×</button>' +
      '<div class="rg-pop__head">' +
        '<span class="rg-pop__num">' + String(idx + 1).padStart(2, '0') + '</span>' +
        '<span class="rg-pop__name">' + esc(node.author || '') + '</span>' +
        (node.time ? '<span class="rg-pop__time">' + esc(node.time) + '</span>' : '') +
      '</div>' +
      '<h3 class="rg-pop__title">' + esc(node.title || '无题') + '</h3>' +
      '<p class="rg-pop__meta">' + (root ? '起头' : '第 ' + String(idx + 1).padStart(2, '0') + ' 节') +
        ' · ' + (kids ? kids + ' 条分支' : '末节') + '</p>' +
      '<div class="rg-pop__body">' + body + '</div>' +
      '<div class="rg-pop__acts">' +
        '<button type="button" class="rg-pop__act" data-pop-read="' + esc(String(node.id)) + '">读这一节 ↗</button>' +
        (state.storyClosed ? '' : '<button type="button" class="rg-pop__act" data-pop-write="' + esc(String(node.id)) + '">从这里接</button>') +
      '</div>';
  }

  function hidePop() {
    clearTimeout(state.popTimer);
    if (state.popEl && state.popEl.parentNode) state.popEl.parentNode.removeChild(state.popEl);
    state.popEl = null;
  }

  function hidePopSoon() {
    clearTimeout(state.popTimer);
    state.popTimer = setTimeout(function () {
      if (state.pin == null) hidePop();
    }, 160);
  }

  function placePop(pop, node) {
    var view = els.graphView;
    var svg = view.querySelector('.rg-svg');
    if (!svg) return;
    var vRect = view.getBoundingClientRect();
    var sRect = svg.getBoundingClientRect();
    var ox = sRect.left - vRect.left + view.scrollLeft;
    var oy = sRect.top - vRect.top + view.scrollTop;
    var x = ox + node._x;
    var y = oy + node._y;
    var pw = pop.offsetWidth;
    var ph = pop.offsetHeight;
    var left = x + 18;
    var isLeft = false;
    var limit = view.scrollLeft + view.clientWidth - 10;
    if (left + pw > limit) {
      left = Math.max(8, x - 18 - pw);
      isLeft = true;
    }
    var minTop = view.scrollTop + 8;
    var maxTop = Math.max(minTop, view.scrollTop + view.clientHeight - ph - 10);
    var top = Math.max(minTop, Math.min(y - ph / 2, maxTop));
    pop.classList.toggle('is-left', isLeft);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    pop.style.setProperty('--arrow-y', Math.max(18, Math.min(y - top, ph - 18)) + 'px');
  }

  function showPop(id) {
    var view = els.graphView;
    var nodes = state.storyNodes || [];
    if (!view || !nodes.length) return;
    var idx = -1, node = null;
    nodes.forEach(function (n, i) { if (String(n.id) === String(id)) { idx = i; node = n; } });
    if (!node) return;

    hidePop();
    var pop = document.createElement('div');
    pop.className = 'rg-pop';
    pop.innerHTML = popHTML(nodes, node, idx);
    view.appendChild(pop);
    state.popEl = pop;
    placePop(pop, node);

    pop.addEventListener('mouseenter', function () { clearTimeout(state.popTimer); });
    pop.addEventListener('mouseleave', function () { if (state.pin == null) hidePopSoon(); });
  }

  function setPinned(id) {
    var view = els.graphView;
    if (!view) return;
    view.querySelectorAll('.rg-node.is-pinned').forEach(function (el) { el.classList.remove('is-pinned'); });
    if (id != null && nodeEl(id)) nodeEl(id).classList.add('is-pinned');
  }

  function pinNode(id) {
    state.pin = String(id);
    setPinned(id);
    showPop(id);
    var el = nodeEl(id);
    if (el) graphHot(el);
  }

  function unpin() {
    state.pin = null;
    setPinned(null);
    hidePop();
    graphHot(null);
  }

  function toggleBranches(id) {
    var relay = relayById(state.storyId);
    var nodes = state.storyNodes || [];
    if (!relay || nodeKids(nodes, id) <= 3) return;
    unpin();
    var key = graphBranchKey(id);
    state.graphExpanded[key] = !state.graphExpanded[key];
    renderGraph(relay, nodes);
    var el = nodeEl(id);
    if (el) graphHot(el);
  }

  function graphDefaultCap(nodes, relay) {
    if (!els.graphCap) return;
    var leaves = leavesOf(nodes).length;
    els.graphCap.innerHTML = '<span>' + leaves + ' 支 · ' + nodes.length + ' 节' +
      (relay.status === 'closed' ? ' · 已收束' : '') + '</span>';
  }

  function graphAncestors(nodes, id) {
    var map = {};
    nodes.forEach(function (n) { map[String(n.id)] = n; });
    var ids = {};
    var cur = map[String(id)];
    var guard = 0;
    while (cur && guard < 200) {
      ids[String(cur.id)] = true;
      cur = cur.parent ? map[String(cur.parent)] : null;
      guard += 1;
    }
    return ids;
  }

  function graphHot(el) {
    var view = els.graphView;
    if (!view) return;
    view.querySelectorAll('.rg-node.is-hot,.rg-wire.is-hot').forEach(function (x) {
      x.classList.remove('is-hot');
    });
    var nodes = state.storyNodes || [];
    var relay = relayById(state.storyId);
    if (!el) { if (relay) graphDefaultCap(nodes, relay); return; }
    el.classList.add('is-hot');
    var id = el.getAttribute('data-id');
    var ids = graphAncestors(nodes, id);
    view.querySelectorAll('.rg-wire').forEach(function (p) {
      if (ids[p.getAttribute('data-to')]) p.classList.add('is-hot');
    });
    if (els.graphCap) {
      var idx = -1, n = null;
      nodes.forEach(function (x, i) { if (String(x.id) === String(id)) { idx = i; n = x; } });
      if (n) {
        els.graphCap.innerHTML = '<b>' + String(idx + 1).padStart(2, '0') + '</b>' +
          '<span>' + esc(n.title || '无题') + '</span>' +
          '<i>' + esc(n.author || '') + (n.time ? '　' + esc(n.time) : '') + '</i>';
      }
    }
  }

  function goReadNode(id) {
    if (!state.storyId) return;
    location.hash = '#relay-read/' + encodeURIComponent(state.storyId) + '/' + encodeURIComponent(id);
  }

  /* ================================================================
     续写
     ================================================================ */

  function openWriter(parentId) {
    var relay = relayById(state.storyId);
    if (!relay || relay.status === 'closed') {
      if (window.OP && window.OP.toast) window.OP.toast('这条接龙已经收束了');
      return;
    }
    if (!(window.AUTH && window.AUTH.username)) {
      if (window.OPAccount && window.OPAccount.openAuth) window.OPAccount.openAuth('login');
      if (window.OP && window.OP.toast) window.OP.toast('登录后才能接龙');
      return;
    }
    state.writeParent = parentId || null;
    var nodes = nodesOf(relay);
    var parent = null;
    nodes.forEach(function (n) { if (n.id === parentId) parent = n; });

    if (!els.sWrite) return;
    els.sWrite.hidden = false;
    els.sWrite.classList.add('is-open');
    els.sWrite.querySelector('.rs-writer__ctx').textContent = parent
      ? ('接在  ' + parent.author + '  ·  ' + (parent.title || '无题') + '  之后')
      : '接在开头';
    els.sWrite.querySelector('.rs-writer__body').value = '';
    els.sWrite.querySelector('.rs-writer__title').value = '';
    window.setTimeout(function () {
      els.sWrite.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      els.sWrite.querySelector('.rs-writer__body').focus({ preventScroll: true });
    }, 120);
  }

  function closeWriter() {
    if (!els.sWrite) return;
    els.sWrite.classList.remove('is-open');
    els.sWrite.hidden = true;
    state.writeParent = null;
  }

  function submitNode() {
    var relay = relayById(state.storyId);
    if (!relay) return;
    var body = els.sWrite.querySelector('.rs-writer__body');
    var title = els.sWrite.querySelector('.rs-writer__title');
    var text = String(body.value || '').trim();
    if (text.length < 10) {
      if (window.OP && window.OP.toast) window.OP.toast('至少写满十个字，接龙才算接上');
      body.focus();
      return;
    }

    var nodes = nodesOf(relay);
    var d = new Date();
    var stamp = String(d.getMonth() + 1).padStart(2, '0') + '.' + String(d.getDate()).padStart(2, '0') +
      ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    var node = {
      id: 'x' + Date.now().toString(36),
      parent: state.writeParent,
      author: authorName(),
      time: stamp,
      title: String(title.value || '').trim() || ('续 ' + String(nodes.length + 1).padStart(2, '0')),
      paras: text.split(/\n{2,}/).map(function (p) { return p.trim(); }).filter(Boolean),
      added: true
    };

    extra[relay.id] = (extra[relay.id] || []).concat([node]);
    saveExtra();
    relay.updated = d.toISOString().slice(0, 10);

    closeWriter();
    renderStory(relay.id);
    var row = els.sTree.querySelector('[data-node="' + node.id + '"]');
    if (row) {
      row.classList.add('is-new');
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    if (window.OP && window.OP.toast) window.OP.toast('已接上（演示数据，未写入服务器）');
  }

  /* ================================================================
     阅读
     ================================================================ */

  function renderRead(id, nodeId) {
    var relay = relayById(id);
    if (!relay) return false;
    var nodes = nodesOf(relay);
    var path = pathTo(nodes, nodeId);
    if (!path.length) return false;

    state.read = { id: id, path: path, at: 0 };

    document.title = (path[path.length - 1].title || relay.title) + ' · 故事接龙 — OP 文学社';
    paintRead();
    setSide(window.matchMedia('(min-width: 901px)').matches);
    return true;
  }

  /* 侧边目录：桌面默认展开，手机上收成抽屉 */
  function setSide(open) {
    if (!els.sSide) return;
    document.body.classList.toggle('rr-side-open', !!open);
    els.sSide.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (els.rToc) els.rToc.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function toggleSide() {
    setSide(!document.body.classList.contains('rr-side-open'));
  }

  function renderToc(read) {
    if (!els.sToc) return;
    els.sToc.innerHTML = read.path.map(function (n, i) {
      var cur = i === read.at;
      return '<li><button type="button" class="rr-toc__item' + (cur ? ' is-current' : '') + '"' +
        ' data-toc-index="' + i + '"' + (cur ? ' aria-current="true"' : '') + '>' +
        '<span class="rr-toc__num">' + String(i + 1).padStart(2, '0') + '</span>' +
        '<span class="rr-toc__title">' + esc(n.title || '无题') + '</span>' +
        '<span class="rr-toc__by">' + esc(n.author || '') + '</span>' +
        '</button></li>';
    }).join('');
    var cur = els.sToc.querySelector('.is-current');
    if (cur && els.sSide && els.sSide.scrollHeight > els.sSide.clientHeight) {
      cur.scrollIntoView({ block: 'nearest' });
    }
  }

  function paintRead() {
    var read = state.read;
    var relay = relayById(read.id);
    if (!relay || !read.path.length) return;
    var node = read.path[read.at];
    var pos = read.at + 1;

    if (els.rKicker) els.rKicker.textContent = 'NODE ' + String(pos).padStart(2, '0') + '  /  ' + String(read.path.length).padStart(2, '0');
    if (els.rTitle) els.rTitle.textContent = node.title || '无题';
    if (els.rBy) els.rBy.textContent = node.author + '  ·  ' + (node.time || '') + '  ·  《' + relay.title + '》';
    if (els.rBody) {
      els.rBody.innerHTML = (node.paras || []).length
        ? node.paras.map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('')
        : '<p class="rr-empty">（这一节只有标题，正文还空着。）</p>';
    }
    if (els.rPos) els.rPos.textContent = String(pos).padStart(2, '0') + ' / ' + String(read.path.length).padStart(2, '0');
    if (els.rPrev) els.rPrev.disabled = read.at <= 0;
    if (els.rNext) els.rNext.disabled = read.at >= read.path.length - 1;
    if (els.rBar) els.rBar.style.width = (read.path.length ? ((pos / read.path.length) * 100) : 0) + '%';

    renderToc(read);

    var shell = document.querySelector('.relay-read');
    if (shell) shell.scrollTop = 0;
  }

  function stepRead(delta) {
    var read = state.read;
    var next = read.at + delta;
    if (next < 0 || next >= read.path.length) return;
    read.at = next;
    paintRead();
    var node = read.path[read.at];
    history.replaceState(null, '', '#relay-read/' + encodeURIComponent(read.id) + '/' + node.id);
  }

  /* ================================================================
     路由入口（由 app.js 调用）
     ================================================================ */

  function openList() {
    state.pin = null;
    hidePop();
    setSide(false);
    state.storyId = null;
    renderList();
    document.title = '故事接龙 — OP 文学社';
  }

  function showStory(id) {
    setSide(false);
    if (String(state.storyId) !== String(id)) { state.pin = null; hidePop(); }
    var ok = renderStory(id);
    if (!ok) { location.hash = '#relay'; return false; }
    return true;
  }

  function showRead(id, nodeId) {
    var ok = renderRead(id, nodeId);
    if (!ok) { location.hash = '#relay/' + encodeURIComponent(id); return false; }
    return true;
  }

  /* ================================================================
     初始化
     ================================================================ */

  function init() {
    els.list = $('relayList');
    els.count = $('relayCount');
    els.empty = $('relayEmpty');
    els.search = $('relaySearch');
    els.sKicker = $('rsKicker');
    els.sTitle = $('rsTitle');
    els.sLead = $('rsLead');
    els.sFacts = $('rsFacts');
    els.sWork = $('rsWork');
    els.sTree = $('rsTree');
    els.sWrite = $('rsWrite');
    els.graphView = $('rsGraphView');
    els.graphCap = $('rsGraphCap');
    els.sHome = $('rsHome');
    els.rKicker = $('rrKicker');
    els.rTitle = $('rrTitle');
    els.rBy = $('rrBy');
    els.rBody = $('rrBody');
    els.rPos = $('rrPos');
    els.rPrev = $('rrPrev');
    els.rNext = $('rrNext');
    els.rBar = $('rrBar');
    els.rBack = $('rBack');
    els.rToc = $('rToc');
    els.sSide = $('rrSide');
    els.sToc = $('rrToc');
    els.sSideClose = $('rrSideClose');

    if (!els.list) return;

    document.querySelectorAll('[data-rsort]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.sort = b.getAttribute('data-rsort');
        document.querySelectorAll('[data-rsort]').forEach(function (x) {
          x.classList.toggle('is-active', x === b);
          x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
        });
        renderList();
      });
    });

    document.querySelectorAll('[data-rfilter]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.filter = b.getAttribute('data-rfilter');
        document.querySelectorAll('[data-rfilter]').forEach(function (x) {
          x.classList.toggle('is-active', x === b);
          x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
        });
        renderList();
      });
    });

    if (els.search) {
      els.search.addEventListener('input', function () {
        state.search = els.search.value;
        renderList();
      });
    }

    var newBtn = $('rsNewNode');
    if (newBtn) newBtn.addEventListener('click', function () {
      var relay = relayById(state.storyId);
      if (!relay) return;
      var nodes = nodesOf(relay);
      openWriter(nodes.length ? nodes[nodes.length - 1].id : null);
    });
    var startBtn = $('rsStartRead');
    if (startBtn) startBtn.addEventListener('click', function () {
      var relay = relayById(state.storyId);
      if (!relay) return;
      var nodes = nodesOf(relay);
      var root = nodes.filter(function (n) { return !n.parent; })[0] || nodes[0];
      if (root) location.hash = '#relay-read/' + encodeURIComponent(relay.id) + '/' + root.id;
    });

    if (els.sWrite) {
      els.sWrite.querySelector('[data-writer-cancel]').addEventListener('click', closeWriter);
      els.sWrite.querySelector('[data-writer-submit]').addEventListener('click', submitNode);
    }

    if (els.graphView) {
      els.graphView.addEventListener('mouseover', function (e) {
        if (state.pin != null) return;
        var el = e.target.closest('.rg-node');
        if (!el || el.contains(e.relatedTarget)) return;
        graphHot(el);
        showPop(el.getAttribute('data-id'));
      });
      els.graphView.addEventListener('mouseout', function (e) {
        if (state.pin != null) return;
        var el = e.target.closest('.rg-node');
        if (!el || el.contains(e.relatedTarget)) return;
        graphHot(null);
        hidePopSoon();
      });
      els.graphView.addEventListener('focusin', function (e) {
        if (state.pin != null) return;
        var el = e.target.closest('.rg-node');
        if (el) { graphHot(el); showPop(el.getAttribute('data-id')); }
      });
      els.graphView.addEventListener('focusout', function (e) {
        if (state.pin != null) return;
        if (e.target.closest('.rg-node')) { graphHot(null); hidePopSoon(); }
      });
      els.graphView.addEventListener('click', function (e) {
        if (e.target.closest('.rg-pop')) {
          var readBtn = e.target.closest('[data-pop-read]');
          if (readBtn) { var rid = readBtn.getAttribute('data-pop-read'); unpin(); goReadNode(rid); return; }
          var writeBtn = e.target.closest('[data-pop-write]');
          if (writeBtn) { var pid = writeBtn.getAttribute('data-pop-write'); unpin(); openWriter(pid); return; }
          if (e.target.closest('[data-pop-close]')) unpin();
          return;
        }
        var el = e.target.closest('.rg-node');
        if (!el) { if (state.pin != null) unpin(); return; }
        var id = el.getAttribute('data-id');
        if (el.hasAttribute('data-branch-toggle')) { toggleBranches(id); return; }
        if (state.pin != null && String(state.pin) === String(id)) unpin();
        else pinNode(id);
      });
      els.graphView.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        var el = e.target.closest('.rg-node');
        if (!el) return;
        e.preventDefault();
        var id = el.getAttribute('data-id');
        if (el.hasAttribute('data-branch-toggle')) { toggleBranches(id); return; }
        if (state.pin != null && String(state.pin) === String(id)) unpin();
        else pinNode(id);
      });
    }

    if (els.sHome) els.sHome.addEventListener('click', function () { location.hash = '#relay'; });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && state.pin != null && document.body.dataset.view === 'relayStory') unpin();
      if (e.key === 'Escape' && document.body.dataset.view === 'relayRead' && document.body.classList.contains('rr-side-open')) setSide(false);
    });

    if (els.rBack) els.rBack.addEventListener('click', function () {
      location.hash = '#relay/' + encodeURIComponent(state.read.id || '');
    });
    if (els.rPrev) els.rPrev.addEventListener('click', function () { stepRead(-1); });
    if (els.rNext) els.rNext.addEventListener('click', function () { stepRead(1); });
    if (els.rToc) els.rToc.addEventListener('click', toggleSide);
    if (els.sSideClose) els.sSideClose.addEventListener('click', function () { setSide(false); });
    if (els.sToc) els.sToc.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-toc-index]');
      if (!btn || !state.read.id) return;
      var idx = parseInt(btn.getAttribute('data-toc-index'), 10);
      if (!isFinite(idx) || idx < 0 || idx >= state.read.path.length) return;
      state.read.at = idx;
      paintRead();
      var node = state.read.path[idx];
      try {
        history.replaceState(null, '', '#relay-read/' + encodeURIComponent(state.read.id) + '/' + encodeURIComponent(node.id));
      } catch (err) { /* ignore */ }
    });

    document.addEventListener('keydown', function (e) {
      if (document.body.dataset.view !== 'relayRead') return;
      if (e.key === 'ArrowLeft') stepRead(-1);
      else if (e.key === 'ArrowRight') stepRead(1);
    });

    renderList();
  }

  window.OPRelay = {
    init: init,
    openList: openList,
    showStory: showStory,
    showRead: showRead,
    data: MOCK.relays
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
