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
  var elNotes = $("scNotes");
  var elError = $("scError");
  var elStat = $("scStat");

  var MIN_CHARS = 60;
  var MAX_CHARS = 20000;
  var running = false;

  // ── 主题：由 assets/theme.js 统一管理（localStorage['skd_theme']）──────
  // 早先这里自己读写 localStorage['theme']，键名和主站的 skd_theme 不是同一个，
  // 结果从主站切到本页主题会跳回浅色。现在只保留一个转发，由 theme.js 负责持久化。
  var btnTheme = $("themeBtn");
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

  function el(tag, cls, text) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    if (text != null) d.textContent = text;   // 只用 textContent
    return d;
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

  function renderList(res) {
    elList.textContent = "";
    (res.matches || []).forEach(function (m, i) {
      var li = el("li", "sc-item");

      var rank = el("span", "sc-rank", String(m.rank || i + 1));
      li.appendChild(rank);

      var main = el("div", "sc-item-main");

      var head = el("div", "sc-item-head");
      var a = el("a", "sc-item-title");
      a.textContent = "《" + (m.title || "无题") + "》";
      // url 由服务端拼（/work/<id>），这里只做一次协议/前缀校验再赋 href
      var u = String(m.url || "");
      if (/^\/work\/[^<>"'\\\s]+$/.test(u)) a.href = u;
      head.appendChild(a);

      if (m.part) {
        head.appendChild(el("span", "sc-item-part", m.part));
      }
      if (m.author) {
        head.appendChild(el("span", "sc-item-author", m.author));
      }
      main.appendChild(head);

      // 强度条：style 是 0~1 之间的小数，视觉上放大到 0~100
      var bar = el("div", "sc-bar");
      var fill = el("i", "sc-bar-fill " + (m.strength || "faint"));
      var pct = Math.max(4, Math.min(100, Math.round((m.style || 0) * 100)));
      fill.style.width = pct + "%";
      bar.appendChild(fill);
      main.appendChild(bar);

      var meta = el("div", "sc-item-meta");
      meta.appendChild(el("span", "sc-badge " + (m.strength || "faint"),
        STRENGTH_LABEL[m.strength] || ""));
      meta.appendChild(el("span", "sc-num", "文风 " + (m.style != null ? m.style.toFixed(3) : "—")));
      if (m.overlap > 0) {
        meta.appendChild(el("span", "sc-num", "重合 " + (m.overlap * 100).toFixed(1) + "%"));
      }
      main.appendChild(meta);

      li.appendChild(main);
      elList.appendChild(li);
    });
  }

  function renderNotes(res) {
    elNotes.textContent = "";
    (res.notes || []).forEach(function (n) {
      elNotes.appendChild(el("li", null, n));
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
      renderNotes(d);
      elResult.hidden = false;
      elResult.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (e) {
      showError("网络出错了：" + (e && e.message ? e.message : "请求失败"));
    } finally {
      setBusy(false);
    }
  }

  btnRun.addEventListener("click", run);
  btnClear.addEventListener("click", function () {
    ta.value = "";
    updateCount();
    clearError();
    elResult.hidden = true;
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
