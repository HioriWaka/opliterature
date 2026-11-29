/* ============================================================
   OP文学社 · 全站导航（sitenav.js）
   ------------------------------------------------------------
   由主站托管：https://www.opliterature.com/assets/sitenav.js

   两件事：
   1. 左侧站点抽屉：[data-opnav-open] 触发，装的是全站五个站点的链接。
   2. 窄屏（≤760px）操作抽屉：顶栏右侧那些按钮/icons 收进右侧抽屉。
      桌面端不启用，节点原位不动。
   ============================================================ */
(function () {
  "use strict";
  if (window.__opnavReady) return;
  window.__opnavReady = true;

  /* ---------- 菜单定义：改这里即可全站生效 ---------- */
  var SITES = [
    {
      key: "main",
      href: "/",
      label: "主站",
      desc: "书架 · 沉浸式阅读器",
      icon: '<path d="M3 11l9-7 9 7"/><path d="M5 10v9h5v-5h4v5h5v-9"/>'
    },
    {
      key: "tagbattle",
      href: "/tagbattle/",
      label: "小游戏",
      desc: "ACGN Tag 大师",
      icon: '<rect x="2" y="6" width="20" height="12" rx="3"/><line x1="7" y1="12" x2="11" y2="12"/><line x1="13" y1="10" x2="13" y2="14"/><circle cx="16.5" cy="12" r="1.2" fill="currentColor" stroke="none"/>'
    },
    {
      key: "storyrelay",
      href: "/storyrelay/",
      label: "写作接龙",
      desc: "多人协作续写",
      icon: '<path d="M12 20h9"/><path d="M16.6 3.4a2.1 2.1 0 0 1 3 3L7.4 18.6 3 20l1.4-4.4Z"/>'
    },
    {
      key: "qa",
      href: "/qa/",
      label: "AI 问答",
      desc: "OP娘 · 书店少女",
      icon: '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>'
    },
    {
      key: "stylecheck",
      href: "/stylecheck/",
      label: "文风鉴定",
      desc: "哪三部作品最像你",
      icon: '<path d="M4 19V5a2 2 0 0 1 2-2h9l5 5v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><path d="M14 3v6h6"/><path d="M8 14l2.5 2.5L16 11"/>'
    },
    {
      key: "archive",
      href: "/?layout=rail",
      label: "档案轨道",
      desc: "书架的另一版式",
      icon: '<rect x="3" y="4" width="4" height="16" rx="1"/><rect x="9.5" y="4" width="4" height="16" rx="1"/><rect x="16" y="4" width="4" height="16" rx="1"/>'
    }
  ];

  /* ---------- 当前站点判定：按路径前缀，无需每个模板传参 ---------- */
  function currentKey() {
    var p = (location.pathname || "/").toLowerCase();
    if (p.indexOf("/tagbattle") === 0) return "tagbattle";
    if (p.indexOf("/storyrelay") === 0) return "storyrelay";
    if (p.indexOf("/stylecheck") === 0) return "stylecheck";
    if (p.indexOf("/archive") === 0) return "archive";
    if (p.indexOf("/qa") === 0) return "qa";
    return "main";
  }

  var current = currentKey();

  /* ============================================================
     第一部分：左侧站点抽屉
     ============================================================ */
  var mask = document.createElement("div");
  mask.className = "opnav-mask";
  mask.setAttribute("data-opnav-close", "");

  var aside = document.createElement("aside");
  aside.className = "opnav";
  aside.id = "siteNav";
  aside.setAttribute("aria-hidden", "true");
  aside.setAttribute("aria-label", "站点导航");

  var items = SITES.map(function (s) {
    var active = s.key === current;
    return (
      '<a class="opnav-item' + (active ? " active" : "") + '" href="' + s.href + '"' +
      (active ? ' aria-current="page"' : "") + '>' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
        'stroke-linecap="round" stroke-linejoin="round">' + s.icon + "</svg>" +
        '<span class="opnav-item-txt"><b>' + s.label + "</b><i>" + s.desc + "</i></span>" +
        (active ? '<span class="opnav-here">当前</span>' : "") +
      "</a>"
    );
  }).join("");

  aside.innerHTML =
    '<div class="opnav-head">' +
      '<svg class="opnav-crest" viewBox="0 0 100 56" fill="none">' +
        '<path d="M50 4L60 14V30L50 40L40 30V14L50 4Z" stroke-width="2"/>' +
        '<line x1="50" y1="40" x2="50" y2="52" stroke-width="2"/>' +
        '<circle cx="50" cy="52" r="2.5"/>' +
      "</svg>" +
      '<div class="opnav-head-txt">' +
        '<div class="opnav-title">OP<em>文学社</em></div>' +
        '<div class="opnav-sub">OP Literature Club</div>' +
      "</div>" +
      '<button class="opnav-close" type="button" aria-label="关闭菜单" data-opnav-close>✕</button>' +
    "</div>" +
    '<nav class="opnav-list" role="menu">' + items + "</nav>" +
    '<div class="opnav-foot">本站为 OP文学社 旗下站点<br>同域共用一套账号与主题</div>';

  /* 两个抽屉（左侧站点栏、右侧操作栏）共用同一把滚动锁。
     各自 close 时不能无脑删类 —— 另一个还开着就会被一起解锁，
     于是出现「抽屉开着、页面却能滚」的半开状态。
     统一由 setLock() 按两边真实状态决定要不要锁。 */
  function setLock() {
    var any = aside.classList.contains("open") ||
              (actsPanel && actsPanel.classList.contains("open"));
    document.documentElement.classList.toggle("opnav-lock", any);
  }

  function open() {
    closeActs();          // 两个抽屉互斥：右边开着时先收右边
    mask.classList.add("open");
    aside.classList.add("open");
    aside.setAttribute("aria-hidden", "false");
    setLock();
    document.querySelectorAll("[data-opnav-open]").forEach(function (t) {
      t.setAttribute("aria-expanded", "true");
    });
  }

  function close() {
    mask.classList.remove("open");
    aside.classList.remove("open");
    aside.setAttribute("aria-hidden", "true");
    setLock();
    document.querySelectorAll("[data-opnav-open]").forEach(function (t) {
      t.setAttribute("aria-expanded", "false");
    });
  }

  mask.addEventListener("click", close);
  aside.addEventListener("click", function (e) {
    var el = e.target.closest ? e.target.closest("[data-opnav-close]") : null;
    if (el) close();
  });

  /* ============================================================
     第二部分：窄屏操作抽屉
     ------------------------------------------------------------
     背景：登录之后主站顶栏右侧有「搜索 / 账号管理 / 登录态 / 主题」，
     接龙有「私信 / 创建 / 主题 / 登录 / 我」，AI 问答有「官网 / 权限 /
     状态 / 清空 / 主题」。390px 上品牌名只剩 77px，再挤就互撞。

     做法：不改各站模板（每个站都有权限相关的显隐逻辑，搬一次容易漏），
     运行时把这些节点原地移进抽屉。移的是真身，onclick / 事件监听 /
     显隐全由原逻辑继续管，抽屉只是换了个地方渲染。拉宽回桌面时按记录
     的原始顺序（nextSibling）还回原位。
     ============================================================ */
  var MQ_NARROW = window.matchMedia("(max-width: 760px)");

  // 不搬的：主站那条搜索输入框。窄屏已由它自己的圆形按钮接管，
  // 搬进抽屉会和搜索浮窗抢焦点。
  var SKIP = ".top-search";

  // 没有 .top-actions 结构的站（小游戏 header 里按钮各自绝对定位）：
  // 从 header 的直属子节点里按这个选择器挑要收进去的。
  var FALLBACK_SEL = "#btn-admin, #btn-help";

  var actsMask = document.createElement("div");
  actsMask.className = "opnav-mask";
  actsMask.setAttribute("data-opnav-acts-close", "");

  var actsPanel = document.createElement("aside");
  actsPanel.className = "opnav-acts";
  actsPanel.setAttribute("aria-hidden", "true");
  actsPanel.setAttribute("aria-label", "页面操作");
  actsPanel.innerHTML =
    '<div class="opnav-acts-head">' +
      '<span class="opnav-acts-title">页面操作</span>' +
      '<button class="opnav-close" type="button" aria-label="关闭" data-opnav-acts-close>✕</button>' +
    "</div>" +
    '<div class="opnav-acts-list" data-opnav-acts-list></div>';

  var actsList = actsPanel.querySelector("[data-opnav-acts-list]");
  var moved = [];       // [{node, parent, next}]
  var actsBtn = null;

  function narrow() {
    return MQ_NARROW.matches;
  }

  function buildTrigger() {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "icon-btn opnav-actions-btn";
    btn.setAttribute("aria-label", "页面操作");
    btn.setAttribute("aria-haspopup", "dialog");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("title", "页面操作");
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none">' +
      '<circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/>' +
      '<circle cx="12" cy="19" r="1.7"/></svg>';
    btn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      openActs();
    });
    return btn;
  }

  /* 只收「此刻真的看得见」的控件。
     各站都会用 CSS 或内联 style 把某些按钮在窄屏藏起来（AI 问答的
     #accessSetBtn 是内联 display:none，.status 是窄屏 display:none），而抽屉
     里的条目规则为了压过小游戏站的 id 选择器用了 display:flex !important ——
     一旦把藏起来的节点搬进来，就会把它强行点亮，凭空多出「使用权限设置」
     「服务在线」这类本该消失的条目。所以先筛可见性：看不见的就不搬，它们
     留在原处，继续由各站自己的逻辑决定什么时候出现。 */
  function visible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden) return false;
    /* 收进抽屉的条目被我们写了行内 display:flex（见 adopt），所以不能再靠
       计算样式判断显隐 —— 会永远显示为可见。各站若要把它藏起来，只能改写
       行内 display:none（CSS 规则压不过行内样式），于是这一个判断就够。 */
    if (el.__opnavMoved) {
      return el.style.display !== "none" && el.getClientRects().length > 0;
    }    var cs = window.getComputedStyle(el);
    if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
    return el.getClientRects().length > 0;
  }

  function collectSources() {
    var out = [];
    var host = document.querySelector(".top-actions");
    if (host) {
      Array.prototype.forEach.call(host.children, function (el) {
        if (el === actsBtn) return;
        if (el.matches && el.matches(SKIP)) return;
        if (!visible(el)) return;
        out.push({ node: el, parent: host });
      });
      return out;
    }
    var hd = document.querySelector("header");
    if (!hd) return out;
    Array.prototype.forEach.call(hd.children, function (el) {
      if (!el.matches || !el.matches(FALLBACK_SEL)) return;
      if (!visible(el)) return;
      out.push({ node: el, parent: hd });
    });
    return out;
  }

  function collapse() {
    if (moved.length) return;
    var sources = collectSources();
    if (!sources.length) return;

    actsBtn = actsBtn || buildTrigger();
    var host = document.querySelector(".top-actions");
    if (host) {
      host.appendChild(actsBtn);
      actsBtn.classList.remove("opnav-actions-btn--float");
    } else {
      var hd = document.querySelector("header");
      if (!hd) return;
      hd.appendChild(actsBtn);
      actsBtn.classList.add("opnav-actions-btn--float");
    }
    actsBtn.hidden = false;

    sources.forEach(function (s) { adopt(s.node, s.parent); });

    /* 有些控件是登录态查回来之后才被 JS 放出来的（主站的「账号管理」就是这样，
       它要等 /api/me 返回才知道该不该显示）。collapse() 跑在那一刻之前，于是
       它会留在顶栏里继续挤着。这里补几次延迟收编 —— 而不是用 MutationObserver
       盯着 body 属性变化，那样抽屉内部的节点改动会触发自己。 */
    [200, 700, 1600].forEach(function (ms) {
      setTimeout(refresh, ms);
    });
  }

  /* 把一个按钮收进抽屉。
     顶栏里这些按钮多是纯图标（搜索 / 账号 / 主题），搬进来只剩一个光秃秃的
     图标，没人看得懂。所以这里给没有文字的节点补一条标签，文案优先取
     aria-label，其次 title，都没有就不补 —— 那种情况宁可少一条也不要乱写。

     判断「没有文字」不能只看 trim() 后是否为空：小游戏站的 ⚙ / ? 是有内容的
     单个符号，视觉上和没字一样。所以要求文本里至少有一个汉字或字母。 */
  var HAS_WORD = /[\u4e00-\u9fa5a-zA-Z0-9]/;

  function labelOf(node) {
    var t = node.getAttribute("aria-label") || node.getAttribute("title") || "";
    return t.replace(/\s+/g, " ").trim();
  }

  /* 把条目摆成统一的一行：图标在左、文字在右、整行撑满。
     为什么必须写行内样式而不是改 CSS：
       - AI 问答的 .icon-btn 是 display:grid（图标与文字上下两行），
         接龙的 #dmBtn 也是 grid —— 截图里「私信」就是图标压在字上面；
       - 问答的 #whoTag 带 max-width:160px + overflow:hidden + ellipsis，
         塞进 239px 宽的条目里只占左边 160px，文字被裁成「HiroiWaka · 初…」。
     这些规则来自各站页面内的 <style>，特异性与 .opnav-acts-list > * 相同
     (0,1,0)，而它们的样式块在 sitenav.css 之后，同特异性下后写者胜 ——
     在 CSS 里加选择器权重又得堆 !important，会连带压掉各站的显隐控制
     （3.9.3 就是被 display:flex !important 反向点亮隐藏按钮坑过）。
     行内样式天然压过任何 CSS 规则，且各站要隐藏时写 style.display='none'
     也照样能生效，正好和 visible() 的判断对上。 */
  function styleAsItem(node) {
    /* 站点把它设成 display:none 就是要它消失（接龙登录后 auth.style.display='none'），
       这时候一个字都不能改 —— refresh() 每轮都会调这里，改回去就等于把站点
       刚藏起来的「登录 / 注册」又翻出来，正是 3.9.3 修过的那个 bug。 */
    if (node.style.display === "none") return;
    node.style.display = "flex";
    node.style.flexDirection = "row";
    node.style.flexWrap = "nowrap";
    node.style.alignItems = "center";
    node.style.justifyContent = "flex-start";
    node.style.width = "auto";
    node.style.maxWidth = "none";
    node.style.minWidth = "0";
    node.style.overflow = "visible";
    node.style.textOverflow = "clip";
    node.style.whiteSpace = "normal";
  }

  function adopt(node, parent) {
    moved.push({
      node: node, parent: parent, next: node.nextSibling,
      style: node.getAttribute("style")   // 原内联样式，还原时按原样写回
    });
    node.__opnavMoved = true;
    styleAsItem(node);
    var addedLabel = false;
    if (!node.querySelector(".opnav-acts-label")) {
      var txt = (node.textContent || "").trim();
      if (!HAS_WORD.test(txt)) {
        var label = labelOf(node);
        if (label) {
          var sp = document.createElement("span");
          sp.className = "opnav-acts-label";
          sp.textContent = label;
          node.appendChild(sp);
          addedLabel = true;
        }
      }
    }
    /* 补了标签但本身没有 svg 的，说明它的「图标」是一个纯符号文本
       （小游戏站的 ⚙ 管理后台 / ? 玩法说明）。那个符号直接排在流里宽度
       随字体变，会把后面的文字推到 x=210，比其它站的 186 靠右一截。
       把它包进固定 18px 的图标位，既留着符号又能和别站对齐。 */
    if (addedLabel && !node.querySelector("svg, img")) wrapGlyph(node);
    /* 抽屉里每条都是「图标 + 文字」左对齐。像接龙的「登录 / 注册」这种纯文字
       按钮没有图标，文字会顶到最左边、跟上下几条对不齐，补一个等宽占位。 */
    if (!node.querySelector("svg, img, .opnav-acts-glyph") && !node.querySelector(".opnav-acts-gap")) {
      var gap = document.createElement("span");
      gap.className = "opnav-acts-gap";
      node.insertBefore(gap, node.firstChild);
    }
    actsList.appendChild(node);
  }

  /* 把一个开头的纯符号文本节点包成 <span class="opnav-acts-glyph">，
     还原时由 unwrapGlyph() 换回原样的文本节点。 */
  function wrapGlyph(node) {
    for (var i = 0; i < node.childNodes.length; i++) {
      var c = node.childNodes[i];
      if (c.nodeType === 3 && c.textContent.trim()) {
        var sp = document.createElement("span");
        sp.className = "opnav-acts-glyph";
        sp.textContent = c.textContent.trim();
        node.replaceChild(sp, c);
        return;
      }
    }
  }

  function unwrapGlyph(node) {
    var g = node.querySelector ? node.querySelector(".opnav-acts-glyph") : null;
    if (!g || !g.parentNode) return;
    g.parentNode.replaceChild(document.createTextNode(g.textContent), g);
  }

  /* 把一个条目还原回它原来的位置：先摘掉为抽屉补的标签/占位，
     再按移动前记下的 nextSibling 插回去（那个兄弟节点要是也被搬走或
     已经不在原处了，就直接追加到父节点末尾，不至于丢掉这个按钮）。 */
  function putBack(m) {
    var hid = m.node.style.display === "none";   // 站点最新的隐藏意图
    unwrapGlyph(m.node);
    var sp = m.node.querySelector ? m.node.querySelector(".opnav-acts-label") : null;
    if (sp && sp.parentNode) sp.parentNode.removeChild(sp);
    var gap = m.node.querySelector ? m.node.querySelector(".opnav-acts-gap") : null;
    if (gap && gap.parentNode) gap.parentNode.removeChild(gap);
    /* 行内样式按搬进来之前的样子原样写回（原来是 null 就整个删掉，
       不能留空 style 属性 —— 有些站的 JS 用 hasAttribute('style') 判断）。 */
    m.node.__opnavMoved = false;
    if (m.style === null) m.node.removeAttribute("style");
    else m.node.setAttribute("style", m.style);
    /* 站点在我们搬走之后才把它设成 display:none（比如登录成功后藏掉
       「登录 / 注册」）。还原时不能把这条最新的意图用旧快照盖掉，
       否则按钮会重新出现在顶栏上。 */
    if (hid) m.node.style.display = "none";
    if (m.next && m.next.parentNode === m.parent) m.parent.insertBefore(m.node, m.next);
    else m.parent.appendChild(m.node);
  }

  function expand() {
    if (!moved.length) return;
    closeActs();
    moved.forEach(putBack);
    moved = [];
    if (actsBtn) {
      actsBtn.hidden = true;
      if (actsBtn.parentNode) actsBtn.parentNode.removeChild(actsBtn);
    }
  }

  function syncLayout() {
    if (narrow()) collapse();
    else expand();
  }

  /* 登录之后才出现的控件（AI 问答的「使用权限设置」、主站的「账号管理」）
     在 collapse() 那一刻还不存在或还藏着，等用户点开抽屉时再补收一次，
     免得抽屉里永远是打开页面那一瞬间的快照。

     反过来也要处理：collapse() 那一刻还看得见的控件，可能随后被各站自己的
     逻辑藏起来（接龙的 #authBtn 在登录成功后就 display:none、问答的 #whoTag
     在未登录时也是）。这些必须从抽屉里退回去，否则抽屉里会同时挂着
     「登录 / 注册」和「我」，用户点前者就被要求登录 —— 看起来就是
     「明明登录了还一直提示登录」。退回去而不是留在抽屉里，是为了让它
     回到原来的位置，各站的显隐逻辑照常管它。 */
  function refresh() {
    if (!moved.length) return;
    for (var i = moved.length - 1; i >= 0; i--) {
      if (visible(moved[i].node)) continue;
      putBack(moved[i]);
      moved.splice(i, 1);
    }
    /* 各站的 JS 会把内联 display 写成 ""（AI 问答给 #whoTag 写
       style.display = who ? "" : "none"），这会把我们加的行内 flex 清掉，
       条目立刻退回 grid、图标又压到字上面。每次刷新都重铺一遍即可 ——
       写的是同样的值，没有副作用，也不会和「写成 none 要它藏起来」打架，
       因为那种情况上面的循环已经把它退回去了。 */
    moved.forEach(function (m) { styleAsItem(m.node); });
    collectSources().forEach(function (s) {
      var known = false;
      for (var i = 0; i < moved.length; i++) {
        if (moved[i].node === s.node) { known = true; break; }
      }
      if (!known) adopt(s.node, s.parent);
    });
  }

  function openActs() {
    refresh();
    if (!moved.length) return;   // 桌面端没有可收的东西，别开空抽屉
    close();                     // 两个抽屉互斥：左边开着时先收左边
    actsMask.classList.add("open");
    actsPanel.classList.add("open");
    actsPanel.setAttribute("aria-hidden", "false");
    setLock();
    if (actsBtn) actsBtn.setAttribute("aria-expanded", "true");
  }

  function closeActs() {
    actsMask.classList.remove("open");
    actsPanel.classList.remove("open");
    actsPanel.setAttribute("aria-hidden", "true");
    setLock();
    if (actsBtn) actsBtn.setAttribute("aria-expanded", "false");
  }

  actsMask.addEventListener("click", closeActs);

  /* 点了某条操作就收抽屉。
     这些条目是真身节点，它们自己的 onclick 已经在冒泡到这里的路上
     跑完了（打开账号管理、切主题、跳个人主页……）。抽屉要是还开着，
     它 160 的层级就会盖住刚弹出来的浮层（搜索浮窗 120、.modal-mask 200
     之类的同样会被 160 压住），用户看到的是「点了没反应、页面还点不动」。

     用捕获阶段而不是冒泡：条目的监听里有 e.stopPropagation() 的
     （主站 #searchToggle 就是——它要拦掉文档级的「点外面关浮窗」），
     冒泡阶段根本收不到这个点击，抽屉就一直挂着、把刚开的搜索浮窗盖死。
     捕获阶段在目标之前跑，stopPropagation 拦不住。 */
  actsPanel.addEventListener("click", function (e) {
    var el = e.target.closest ? e.target.closest("[data-opnav-acts-close]") : null;
    if (el) { closeActs(); return; }
    for (var i = 0; i < moved.length; i++) {
      if (moved[i].node === e.target || (moved[i].node.contains && moved[i].node.contains(e.target))) {
        closeActs();
        return;
      }
    }
  }, true);

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    if (actsPanel.classList.contains("open")) closeActs();
    else if (aside.classList.contains("open")) close();
  });

  /* ============================================================
     挂载
     ============================================================ */
  function mount() {
    document.body.appendChild(mask);
    document.body.appendChild(aside);
    document.body.appendChild(actsMask);
    document.body.appendChild(actsPanel);

    document.querySelectorAll("[data-opnav-open]").forEach(function (btn) {
      if (btn.__opnavBound) return;
      btn.__opnavBound = true;
      btn.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        open();
      });
    });

    syncLayout();
    if (MQ_NARROW.addEventListener) MQ_NARROW.addEventListener("change", syncLayout);
    else if (MQ_NARROW.addListener) MQ_NARROW.addListener(syncLayout);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }

  window.OPNav = {
    open: open,
    close: close,
    sites: SITES,
    openActions: openActs,
    closeActions: closeActs
  };
})();
