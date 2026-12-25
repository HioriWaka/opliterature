/* 文风鉴定子站前端。
 *
 * 两条硬规矩，改代码时别破坏：
 *   1. 服务端返回的 title / author / part 一律用 textContent 写入，不拼 innerHTML。
 *      这些字段来自作品目录，作者可以自己起书名——拼字符串就是给自己开 XSS 后门。
 *   2. 用户贴的文字只发一次 POST，不存 localStorage、不回显到 URL。
 */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };

  var ta = $("scText");
  var btnRun = $("scRun");
  var btnClear = $("scClear");
  var elChars = $("scChars");
  var elHint = $("scHint");
  var elResult = $("scResult");
  var elVerdict = $("scVerdict");
  var elList = $("scList");
  var elOpgirl = $("scOpgirl");
  var elOpgirlBody = $("scOpgirlBody");
  var elError = $("scError");
  var elStat = $("scStat");

  var MIN_CHARS = 60;
  var MAX_CHARS = 20000;
  var running = false;

  // ── 主题：由 assets/theme.js 统一管理（localStorage['skd_theme']）──────
  // 早先这里自己读写 localStorage['theme']，键名和主站的 skd_theme 不是同一个，
  // 结果从主站切到本页主题会跳回浅色。现在只保留一个转发，由 theme.js 负责持久化。
  // archive 的顶栏由 archive/app.js 统一接管主题，不能在这里再绑一次，
  // 否则点一下会连续切换两次。独立 /stylecheck.html 仍沿用原来的绑定。
  var btnTheme = $("stylecheckView") ? null : $("themeBtn");
  if (btnTheme) {
    btnTheme.addEventListener("click", function () {
      if (window.OPTheme) {
        window.OPTheme.toggle();
      } else {
        var now = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
        document.documentElement.setAttribute("data-theme", now);
        try { localStorage.setItem("skd_theme", now); } catch (e) {}
      }
    });
  }

  // ── 字数统计 ────────────────────────────────────────────────────────
  function skinLen(s) {
    return (s || "").replace(/\s+$/, "").replace(/^\s+/, "").length;
  }

  function updateCount() {
    var n = skinLen(ta.value);
    elChars.textContent = String(n);
    elChars.parentNode.classList.toggle("ok", n >= 600);
    if (!n) {
      elHint.textContent = "";
    } else if (n < MIN_CHARS) {
      elHint.textContent = "还差 " + (MIN_CHARS - n) + " 字";
    } else if (n < 600) {
      elHint.textContent = "有点短，建议补到 600 字以上";
    } else {
      elHint.textContent = "";
    }
  }
  ta.addEventListener("input", updateCount);

  // ── 错误展示 ────────────────────────────────────────────────────────
  function showError(msg) {
    elError.textContent = msg;
    elError.hidden = false;
  }
  function clearError() {
    elError.hidden = true;
    elError.textContent = "";
  }

  // ── 渲染结果 ────────────────────────────────────────────────────────
  var STRENGTH_LABEL = { strong: "很接近", medium: "有些接近", faint: "勉强像" };
  // 文风分的条长上限。stylematch.py 的校准表里，2000 字以上输入的 p75 也只到 0.49，
  // 所以按 0.5 画满，条长才有区分度；数字本身照实显示，不做任何缩放。
  var STYLE_BAR_CEIL = 0.5;

  function el(tag, cls, text) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    if (text != null) d.textContent = text;   // 只用 textContent
    return d;
  }

  /* ---------- 封面（作品卡片的缩略图） ----------
     封面配置来自作者自己填的表单，属于不可信输入。这里照抄主站 app.js 的
     三个白名单再进 DOM，不因为「同源写的」就省掉：
       safeUrl()   只放行 data:image / https / 站内 /assets
       safeBgCss() 只放行颜色与渐变，拒绝引号/分号/url()
     封面在 44×62 的缩略图里放不下整套模板（徽标 + 竖直标题 + 英文名），
     所以有图就只留图，没图才把书名压成两行小字——和搜索浮窗一致。 */
  function safeUrl(u) {
    var s = String(u == null ? "" : u).trim();
    if (!s) return "";
    if (/["'\)\s\\]/.test(s)) return "";
    if (/^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml);/i.test(s)) return s;
    if (/^https:\/\//i.test(s)) return s;
    if (/^\/assets\//.test(s)) return s;
    return "";
  }

  function safeBgCss(css) {
    var s = String(css == null ? "" : css).trim();
    if (!s || s.length > 400) return "";
    if (/[;"'<>\\]/.test(s)) return "";
    if (/url\s*\(|expression|javascript:|@import/i.test(s)) return "";
    if (!/^[a-zA-Z0-9#%.,()\s\/-]+$/.test(s)) return "";
    return s;
  }

  function buildCover(cover, label) {
    var box = el("div", "sr-cover");
    var cfg = (cover && typeof cover === "object") ? cover : {};
    var img = (cfg.kind === "image") ? safeUrl(cfg.image) : "";
    if (img) {
      box.style.background = "center/cover no-repeat url('" + img + "')";
      return box;
    }
    var bg = safeBgCss(cfg.css);
    if (bg) box.style.background = bg;
    var text = (cfg.label === "" ? "" : (cfg.label || label || "")).trim();
    if (!text) return box;
    var inner = el("div", "cv-inner");
    var t = el("div", "cv-title", text);
    if (cfg.titleColor === "black") t.style.color = "#141414";
    inner.appendChild(t);
    box.appendChild(inner);
    return box;
  }

  function renderVerdict(res) {
    elVerdict.className = "sc-verdict " + (res.verdict === "same_source" ? "same" : "match");
    elVerdict.textContent = "";
    var icon = el("span", "sc-vd-icon", res.verdict === "same_source" ? "✓" : "≈");
    var body = el("div", "sc-vd-body");
    var h = el("b", null,
      res.verdict === "same_source"
        ? "这段文字来自站内已有作品"
        : "找到三部文风最接近的作品");
    body.appendChild(h);
    var q = res.query || {};
    var sub = el("span", "sc-vd-sub");
    var bits = [];
    if (q.chars) bits.push(q.chars + " 字");
    if (q.confidence === "low") bits.push("样本偏短，参考价值有限");
    if (q.truncatedFrom) bits.push("原文 " + q.truncatedFrom + " 字，已取首尾各 1 万字");
    sub.textContent = bits.join(" · ");
    body.appendChild(sub);
    elVerdict.appendChild(icon);
    elVerdict.appendChild(body);
  }

  // 作品卡片：封面 + 书名 + 篇名 + 作者 + 文风/重合度指数。
  // 用的是 style.css 里搜索浮窗那套 .sr-* 类名，视觉与搜索结果一致。
  function fmtStyle(v) {
    return (typeof v === "number" && isFinite(v)) ? v.toFixed(3) : "—";
  }

  function fmtOverlap(v) {
    if (typeof v !== "number" || !isFinite(v)) return "—";
    return (v * 100).toFixed(1) + "%";
  }

  // 一条指标：标签 + 细条 + 数值
  // ceiling 是这条指标「画满」对应的数值。文风分实测极少超过 0.5（校准表的
  // p75 上限才 0.49），若按 0~1 直接画，凡是 0.1 出头的卡都会是一条空条，
  // 三张卡之间反而看不出差别；重合度本来就是 0~1 的比例，ceiling 取 1。
  function metricRow(label, value, shown, cls, ceiling) {
    var row = el("div", "sr-metric");
    row.appendChild(el("span", "sr-mk-label", label));

    var bar = el("span", "sr-mk-bar");
    var fill = el("i", "sr-mk-fill" + (cls ? " " + cls : ""));
    var v = isFinite(value) ? Math.max(0, value) : 0;
    var ratio = ceiling > 0 ? v / ceiling : 0;
    // 真的 0 就别画：留一个最小值反而会让「重合 0.0%」看起来像有一点重合
    fill.style.width = (v <= 0 ? 0 : Math.max(3, Math.min(100, Math.round(ratio * 100)))) + "%";
    bar.appendChild(fill);
    row.appendChild(bar);

    row.appendChild(el("span", "sr-mk-val", shown));
    return row;
  }

  function renderList(res) {
    elList.textContent = "";
    (res.matches || []).forEach(function (m, i) {
      var item = document.createElement("a");
      item.className = "sr-item sc-card";
      // url 由服务端拼（/work/<id>），这里只做一次协议/前缀校验再赋 href
      var u = String(m.url || "");
      item.href = /^\/work\/[^<>"'\\\s]+$/.test(u) ? u : "/";
      // 确认弹窗里要写清「去哪」，用和卡片上一致的称呼
      item.setAttribute("data-label",
        "《" + (m.title || "无题") + "》" + (m.part ? " · " + m.part : ""));

      item.appendChild(buildCover(m.cover, m.title));

      var body = el("div", "sr-body");

      var top = el("div", "sr-top");
      top.appendChild(el("span", "sr-title", m.title || "无题"));
      if (m.part) top.appendChild(el("span", "sr-kind", "篇"));
      top.appendChild(el("span", "sr-badge " + (m.strength || "faint"),
        STRENGTH_LABEL[m.strength] || "接近程度未知"));
      body.appendChild(top);

      if (m.part) body.appendChild(el("div", "sr-part", m.part));

      // 文风相似度与语句重合度：这两个数是这个功能的核心，卡片上不能只有「很接近」这种形容词
      var metrics = el("div", "sr-metrics");
      metrics.appendChild(metricRow("文风", m.style, fmtStyle(m.style), m.strength || "", STYLE_BAR_CEIL));
      metrics.appendChild(metricRow("重合", m.overlap, fmtOverlap(m.overlap), "", 1));
      body.appendChild(metrics);

      var meta = el("div", "sr-author", m.author || "佚名");
      body.appendChild(meta);

      item.appendChild(body);
      elList.appendChild(item);
    });
  }

  // ── 请求 ────────────────────────────────────────────────────────────
  function setBusy(on) {
    running = on;
    btnRun.disabled = on;
    btnRun.textContent = on ? "比对中…" : "开始鉴定";
  }

  async function run() {
    if (running) return;
    clearError();
    var text = ta.value;
    if (skinLen(text) < MIN_CHARS) {
      showError("文字太短了，至少 " + MIN_CHARS + " 字。文风是靠统计规律看出来的，样本太小就只是噪声。");
      return;
    }
    if (text.length > MAX_CHARS) {
      showError("文字超过 " + MAX_CHARS + " 字上限，请自己截一下再贴。");
      return;
    }

    setBusy(true);
    elResult.hidden = true;
    try {
      var r = await fetch("/stylecheck/api/match", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text })
      });
      var d = null;
      try { d = await r.json(); } catch (e) {}

      if (!r.ok || !d || !d.ok) {
        showError((d && d.error) || ("比对失败（HTTP " + r.status + "），请稍后再试。"));
        return;
      }
      renderVerdict(d);
      renderList(d);
      elResult.hidden = false;
      elResult.scrollIntoView({ behavior: "smooth", block: "nearest" });
      // 卡片先出来，「OP娘想对你说」后到——它要等一次上游模型，不能拖住主结果。
      loadOpgirl(text, d.matches || []);
    } catch (e) {
      showError("网络出错了：" + (e && e.message ? e.message : "请求失败"));
    } finally {
      setBusy(false);
    }
  }

  /* ---------- OP娘想对你说 ----------
     每次鉴定都重新生成，不存 localStorage、不进 URL、服务端也不落库——
     用户要的就是「不保留缓存」。没配密钥时后端回 no_key，这里静默把整块藏起来，
     不给用户看任何报错。 */
  var ogSeq = 0;

  function hideOpgirl() {
    if (!elOpgirl) return;
    elOpgirl.hidden = true;
    if (elOpgirlBody) elOpgirlBody.textContent = "";
  }

  async function loadOpgirl(text, matches) {
    if (!elOpgirl || !elOpgirlBody) return;
    var seq = ++ogSeq;
    hideOpgirl();
    elOpgirlBody.textContent = "……";
    elOpgirl.hidden = false;

    var works = matches.map(function (m) {
      return { title: m.title || "", author: m.author || "", part: m.part || "" };
    });

    try {
      var r = await fetch("/stylecheck/api/opgirl", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text, works: works })
      });
      var d = null;
      try { d = await r.json(); } catch (e) {}
      if (seq !== ogSeq) return;                 // 用户又点了一次，丢弃这次的结果
      if (!r.ok || !d || !d.ok || !d.text) {
        hideOpgirl();
        return;
      }
      elOpgirlBody.textContent = d.text;         // 只用 textContent
      elOpgirl.hidden = false;
    } catch (e) {
      if (seq === ogSeq) hideOpgirl();
    }
  }

  /* ---------- 跳转二次确认 ----------
     卡片是 <a href>，一点就离开本页。而「OP娘想对你说」是一次性生成的、
     没有缓存，离开就真的没了——所以拦截普通左键点击，先问一句。
     按住 Ctrl/Cmd/Shift 或中键（新标签打开）不拦：那种情况本页还在，
     OP娘 那段话没丢，没必要多问一遍。 */
  var leaveHref = "", leaveLabel = "";

  function openLeaveConfirm(card) {
    var mask = $("scLeaveMask");
    if (!mask) return;
    leaveHref = card.getAttribute("href") || "/";
    leaveLabel = card.getAttribute("data-label") || "";

    var sub = $("scLeaveTo");
    if (sub) {
      sub.textContent = leaveLabel ? "即将前往：" + leaveLabel : "即将离开文风鉴定";
    }
    mask.style.display = "flex";
    var okBtn = $("scLeaveOk");
    if (okBtn) okBtn.focus();
  }

  function closeLeaveConfirm() {
    var mask = $("scLeaveMask");
    if (mask) mask.style.display = "none";
    leaveHref = "";
    leaveLabel = "";
  }

  // 卡片点击：拦下普通左键，改成弹确认框
  elList.addEventListener("click", function (e) {
    var a = e.target.closest ? e.target.closest("a.sc-card") : null;
    if (!a) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    openLeaveConfirm(a);
  });

  var leaveOkBtn = $("scLeaveOk");
  var leaveCancelBtn = $("scLeaveCancel");
  var leaveMaskEl = $("scLeaveMask");
  if (leaveOkBtn) {
    leaveOkBtn.addEventListener("click", function () {
      var href = leaveHref;
      closeLeaveConfirm();
      if (href) window.location.href = href;
    });
  }
  if (leaveCancelBtn) {
    leaveCancelBtn.addEventListener("click", function () { closeLeaveConfirm(); });
  }
  if (leaveMaskEl) {
    // 点遮罩空白处 = 放弃跳转
    leaveMaskEl.addEventListener("click", function (e) {
      if (e.target === leaveMaskEl) closeLeaveConfirm();
    });
  }
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && leaveHref) closeLeaveConfirm();
  });

  btnRun.addEventListener("click", run);
  btnClear.addEventListener("click", function () {
    ta.value = "";
    updateCount();
    clearError();
    elResult.hidden = true;
    ogSeq++;                 // 让还在路上的 OP娘 回复作废，别落到已清空的页面上
    hideOpgirl();
    closeLeaveConfirm();
    ta.focus();
  });
  ta.addEventListener("keydown", function (e) {
    // Ctrl/Cmd + Enter 直接跑
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      run();
    }
  });

  // ── 索引状态（页脚一行小字，也顺便验证后端在线）────────────────────
  fetch("/stylecheck/api/status")
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      if (!d || !d.ok) return;
      elStat.textContent = d.units + " 篇候选 · " + (d.chars / 10000).toFixed(1) + " 万字 · 索引 " + d.indexMB + " MB";
    })
    .catch(function () {});

  updateCount();
})();
