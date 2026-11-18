/* ============================================================
   OP文学社 · 全站主题（theme.js）
   ------------------------------------------------------------
   四站共用：主站阅读器 / 文风鉴定 / 写作接龙 / AI 问答。
   小游戏（tag-battle）刻意不接入——它自带一套玫瑰粉配色
   和完全不同的变量名（--text/--border/--pink），见其 style.css 顶部。

   唯一真相：localStorage['skd_theme'] = 'light' | 'dark'。
   没存过值时跟随系统 prefers-color-scheme；用户一旦自己切过，就以他的选择为准，
   此后系统再变也不跟（否则用户手动选了深色、系统恰好是浅色，会显得"没记住"）。

   为什么需要这个文件：此前四个站各存各的键——
     主站 skd_theme、写作接龙 sr_theme、文风鉴定 theme（键名还写错了）、
     AI 问答 skd_theme + 遗留 aiqa-theme。
   结果是同一个浏览器从主站切到写作接龙，主题会「打脸」退回浅色；
   从主站进文风鉴定更是完全不带记忆。这里统一成一个键并做旧键迁移。

   必须在 <head> 里同步执行（不要 defer / async）：先定下 data-theme，
   页面才按正确配色绘制；否则会先闪一下浅色再跳成深色。
   ============================================================ */
(function () {
  "use strict";

  var KEY = "skd_theme";
  // 旧键，按读取优先级排列；读到一个就迁移并停手
  var LEGACY = ["sr_theme", "theme", "aiqa-theme"];
  var VALID = { light: 1, dark: 1 };

  function readKey(k) {
    try { return localStorage.getItem(k); } catch (e) { return null; }
  }

  function writeKey(k, v) {
    try { localStorage.setItem(k, v); } catch (e) {}
  }

  function read() {
    var t = readKey(KEY);
    if (t && VALID[t]) return t;
    for (var i = 0; i < LEGACY.length; i++) {
      var v = readKey(LEGACY[i]);
      if (v && VALID[v]) { writeKey(KEY, v); return v; }
    }
    return null;
  }

  // 页面底色：与 palette.css 的 --bg 保持一致。移动端地址栏、iOS 状态栏
  // 用它上色，不跟着主题走的话切到深色时顶上会留一条刺眼的白条。
  var BGC = { light: "#F4F2EC", dark: "#0E141B" };

  function apply(t) {
    t = VALID[t] ? t : "light";
    document.documentElement.setAttribute("data-theme", t);
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute("content", BGC[t]);
    return t;
  }

  // 系统偏好。系统里把「外观」设成深色的用户，第一次进站就该看到深色——
  // 此前一律先给浅色，等于替用户做了个他没做的选择。
  var mq = null;
  try { mq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null; } catch (e) {}
  function sysTheme() { return mq && mq.matches ? "dark" : "light"; }

  var saved = read();
  // explicit = 用户自己选过。选过就一律听他的，系统再变也不跟。
  var explicit = !!saved;
  var current = apply(saved || sysTheme());

  // 没选过的人，系统在浏览期间切换深/浅色时实时跟随
  if (mq) {
    var onSysChange = function (e) {
      if (explicit) return;
      current = apply(e.matches ? "dark" : "light");
      paint();
    };
    if (mq.addEventListener) mq.addEventListener("change", onSysChange);
    else if (mq.addListener) mq.addListener(onSysChange);
  }

  function set(t) {
    current = apply(t);
    writeKey(KEY, current);
    explicit = true;
    return current;
  }

  function toggle() {
    return set(current === "dark" ? "light" : "dark");
  }

  // 跨标签页、跨子站同步：别处改了主题，本页立刻跟上
  window.addEventListener("storage", function (e) {
    if (e && e.key === KEY && e.newValue && VALID[e.newValue]) {
      current = apply(e.newValue);
      explicit = true;
      paint();
    }
  });

  // 主站设置面板里的 .theme-chip[data-theme] 高亮跟随
  function paint(root) {
    var nodes = (root || document).querySelectorAll(".theme-chip[data-theme]");
    for (var i = 0; i < nodes.length; i++) {
      var on = nodes[i].getAttribute("data-theme") === current;
      nodes[i].classList.toggle("active", on);
    }
  }

  window.OPTheme = {
    key: KEY,
    get: function () { return current; },
    apply: apply,
    set: set,
    toggle: toggle,
    paint: paint
  };
})();
