/* ============================================================
   OP文学社 · 全站侧边栏导航（sitenav.js）
   ------------------------------------------------------------
   由主站托管：https://www.opliterature.com/assets/sitenav.js
   用法：页面引入本脚本 + 任一 [data-opnav-open] 触发器即可。
   侧边栏内容在这里统一维护（四个站点共用同一份菜单）。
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
    }
  ];

  /* ---------- 当前站点判定：按路径前缀，无需每个模板传参 ---------- */
  function currentKey() {
    var p = (location.pathname || "/").toLowerCase();
    if (p.indexOf("/tagbattle") === 0) return "tagbattle";
    if (p.indexOf("/storyrelay") === 0) return "storyrelay";
    if (p.indexOf("/stylecheck") === 0) return "stylecheck";
    if (p.indexOf("/qa") === 0) return "qa";
    return "main";
  }

  var current = currentKey();

  /* ---------- 构建侧边栏 ---------- */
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

  function mount() {
    document.body.appendChild(mask);
    document.body.appendChild(aside);
    document.querySelectorAll("[data-opnav-open]").forEach(function (btn) {
      if (btn.__opnavBound) return;
      btn.__opnavBound = true;
      btn.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        open();
      });
    });
  }

  function open() {
    mask.classList.add("open");
    aside.classList.add("open");
    aside.setAttribute("aria-hidden", "false");
    document.documentElement.classList.add("opnav-lock");
    var t = document.querySelector("[data-opnav-open]");
    if (t) t.setAttribute("aria-expanded", "true");
  }

  function close() {
    mask.classList.remove("open");
    aside.classList.remove("open");
    aside.setAttribute("aria-hidden", "true");
    document.documentElement.classList.remove("opnav-lock");
    var t = document.querySelector("[data-opnav-open]");
    if (t) t.setAttribute("aria-expanded", "false");
  }

  mask.addEventListener("click", close);
  aside.addEventListener("click", function (e) {
    var el = e.target.closest ? e.target.closest("[data-opnav-close]") : null;
    if (el) close();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && aside.classList.contains("open")) close();
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }

  window.OPNav = { open: open, close: close, sites: SITES };
})();
