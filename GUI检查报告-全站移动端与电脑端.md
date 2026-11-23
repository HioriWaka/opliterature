# 全站 GUI 检查报告（电脑端 + 移动端）

> 检查对象：`www.opliterature.com` 及其四个子应用（主站 / 文风鉴定 / 写作接龙 / AI 问答 / 小游戏）
> 检查时间：2026-11-18
> 检查方式：逐文件读源码（CSS/HTML/JS 共 11 个 HTML、7 个 CSS），配脚本实测（断点、字号、触控尺寸、WCAG 对比度、无障碍名、100vh/100vw 用法），并回连线上核对实际返回的 `<head>`。
> 报告内所有行号均指向仓库当前工作区文件，可直接定位修改。

---

## 一、结论摘要

整体质量在"自建站"里属于偏上：viewport 全部正确、没有一处 `user-scalable=no`、图标按钮基本都有 `aria-label`、CSS 没有重复定义、花括号全配平、tag-battle 的后台表格做了 `overflow-x` 兜底。真正会让人"用不下去"的问题集中在**移动端输入框字号**、**移动端触控目标尺寸**、**焦点可见性缺失**，以及**辅助文字对比度不足**。

| 站点 | 电脑端 | 移动端 | 主要扣分点 |
|---|---|---|---|
| 主站 novel-reader | 良 | **中** | 移动端登录输入框 14px 触发 iOS 自动放大；图标按钮 34px |
| 写作接龙 story-relay | 良 | **中** | 输入框 15px 放大；`.net-pop` 固定 324px 在 320 屏溢出；书架单列与主站双列不一致 |
| AI 问答 ai-qa | 良 | 中 | 输入框 15px；推荐导航按钮 27px；无 favicon |
| 文风鉴定 stylecheck | 良 | 良 | 文本域 620px 以下降到 14.5px（唯一"越窄越小"的地方） |
| 小游戏 tag-battle | 良 | **中** | 触控按钮 28px；无暗色（按你的要求保留）；自有配色对比度偏低 |

**最该先动的三件事**（都在移动端，且都是纯 CSS 改动、零业务风险）：

1. 把所有输入框在移动端提到 **16px**，否则 iOS Safari 一聚焦就放大整页且不会自动缩回。
2. 图标按钮的**点击热区**扩到 44px（视觉尺寸可以不变，用伪元素撑）。
3. 补一条全局 `:focus-visible` 规则 —— 现在全站 16 处 `outline: none`，键盘用户完全看不到焦点在哪。

---

## 二、移动端问题

### M1（严重）iOS 聚焦输入框会放大页面并卡住

iOS Safari 的规则：`<input>`/`<textarea>`/`<select>` 的 `font-size` 小于 16px 时，聚焦会自动把页面放大，而且**失焦后不会缩回**，用户得手动双指捏回。全站 11 个页面都没设 `maximum-scale`（这一点本身是好事，符合无障碍要求），所以放大后页面就停留在放大状态，返回书架时布局全是偏的。

实测命中的位置：

| 页面 | 元素 | 字号 | 位置 |
|---|---|---|---|
| 主站 | `.modal-input`（登录/注册弹窗） | **14px** | `opt/novel-reader/assets/style.css:723`（760px 媒体块内） |
| 主站编辑页 | `.meta-edit-body input, textarea` | **12px** | `opt/novel-reader/assets/edit.css:327` |
| 主站编辑页 | `.edit-sub-input` | 14px | `opt/novel-reader/assets/edit.css:51` |
| 写作接龙 | `.input, textarea.input, select.input` | **15px** | `opt/story-relay/static/style.css:334` |
| 写作接龙 | `.search-input` | **14px** | `opt/story-relay/static/style.css:93` |
| AI 问答 | `.composer textarea` | **15px** | `opt/ai-qa-assistant/templates/index.html:332` |
| 文风鉴定 | `.sc-textarea` | 15px，≤620px 降为 **14.5px** | `opt/novel-reader/assets/stylecheck.css:52`、`:293` |

*影响*：手机上进登录、写评论、给 AI 提问、鉴定的每一次点输入框，都会放大页面。这是移动端体验里成本最低、破坏最大的一类问题。

*修法*（一处补全，推荐）：

```css
/* 追加到 palette.css 末尾或各站移动端块：iOS 要求输入控件字号 ≥16px */
@media (max-width: 760px) {
  input, textarea, select { font-size: 16px !important; }
}
```

用 `!important` 是因为这七个字号散落在不同层级的规则里（有的在媒体块内、有的带更高特异性），逐个改容易漏。

---

### M2（严重）移动端触控目标普遍小于 44px

Apple HIG 与 WCAG 2.5.8 的建议下限是 44×44 CSS px（WCAG AA 是 24px，这里按 iOS 的实际手感算）。实测小于 44 的：

| 元素 | 尺寸 | 位置 |
|---|---|---|
| `.icon-btn`（顶栏一串图标：主题、设置、搜索） | **34px** | `opt/novel-reader/assets/style.css:573`（760 块内） |
| `.admin-btn` | 34px | `opt/novel-reader/assets/style.css:578` |
| `.detail-rating .rate-btn`（星级评分） | **30px** | `opt/novel-reader/assets/style.css:667` |
| `.tts-btn`（朗读） | 34px | `opt/novel-reader/assets/style.css:1460` |
| `.opnav-close` / `.opnav-trigger` | 30px / **42px** | `opt/novel-reader/assets/sitenav.css` |
| ai-qa `.rec-nav`（推荐卡翻页） | **27px** | `opt/ai-qa-assistant/templates/index.html:760` 块内 |
| ai-qa `.send-btn` | 42px | 同上 |
| tag-battle `#btn-help`/`#btn-admin`/`#btn-home` | **28px** | `opt/tag-battle/templates/main.html` |
| tag-battle `.modal-close` | 32px | `opt/tag-battle/static/style.css` |

*影响*：顶栏那排图标在手机上互相只隔几像素，点"主题"经常点到"设置"；星级评分 30px 基本无法一次点准。

*修法*（不动视觉尺寸，只扩热区，风险最低）：

```css
.icon-btn, .admin-btn, .rate-btn, .tts-btn, .modal-close, .rec-nav {
  position: relative;
}
.icon-btn::after, .admin-btn::after, .rate-btn::after, .tts-btn::after,
.modal-close::after, .rec-nav::after {
  content: ""; position: absolute; inset: -7px;  /* 34 → 48 热区 */
}
```

`inset: -7px` 对 30px 元素相当于扩到 44px；相邻按钮重叠时后写的规则会盖住前一个，必要时按 `nth-child` 微调。

---

### M3（中）320–430px 没有专属断点，全部落在 760px 规则上

全站断点分布：

| 文件 | @media 数量 | 最窄断点 |
|---|---|---|
| `opt/novel-reader/assets/style.css` | 10 | **760px**（7 处） |
| `opt/novel-reader/assets/edit.css` | 1 | **760px** |
| `opt/novel-reader/assets/sitenav.css` | 1 | 760px |
| `opt/novel-reader/assets/stylecheck.css` | 1 | **620px** |
| `opt/story-relay/static/style.css` | 2 | **760px**（另 900px） |
| `opt/ai-qa-assistant/templates/index.html` | 2 | **760px**（另 1024px） |
| `opt/tag-battle/static/style.css` | 2 | **520px**（另 `hover:hover`） |

除 tag-battle 的 520px 和 stylecheck 的 620px 外，**没有任何一处针对 400px 以下手机的调整**。后果具体到两个地方：

- 书架在 380px 屏上仍是两列（`opt/novel-reader/assets/style.css:615` 的 `grid-template-columns: repeat(2, 1fr)`），每张卡片约 160px 宽，书名超过 6 字就被截断成省略号。
- 写作接龙的消息弹层 `.net-pop` 是**固定 `width: 324px`**（`opt/story-relay/static/style.css:236`），在 320px 屏上必然横向溢出，页面被撑出横向滚动条。

*修法*：

```css
@media (max-width: 400px) {
  .shelf-grid { grid-template-columns: 1fr; }      /* 小屏单列，卡片能显示完整书名 */
  .net-pop { width: min(324px, calc(100vw - 24px)); }
}
```

---

### M4（中）平板横屏下编辑页底部会被裁

`opt/novel-reader/assets/edit.css:2-4`：

```css
.edit-shell { display: grid; grid-template-columns: 260px 1fr; height: calc(100vh - 75px); }
```

≤760px 时 `edit.css:294` 已经把 `height` 改成 `auto`，所以手机没事；但 **761–1024px（iPad 竖屏/横屏）仍用 `100vh`**。iOS Safari 的 `100vh` 取的是"工具栏收起时"的高度，比实际可视区还大，编辑区底部（保存按钮、章节导航）会被顶出屏幕，而外层没有滚动兜底。

*修法*：

```css
.edit-shell { height: calc(100dvh - 75px); }
/* 兜底：老浏览器不支持 dvh 时退回 vh，但加上最小高度与滚动 */
@supports not (height: 100dvh) {
  .edit-shell { height: calc(100vh - 75px); }
}
```

顺带一提：全站目前**只有 tag-battle 用了 `100dvh`**（`opt/tag-battle/static/style.css:24`），其余站点都没用，说明这个写法在项目里不是没人知道，只是没推广开。

---

### M5（中）`100vw` 计算把滚动条宽度也算进去了

`opt/novel-reader/assets/style.css:693`（公告浮窗）与 `:1527`（设置浮层）：

```css
max-width: calc(100vw - 20px);
width: calc(100vw - 20px);
```

桌面浏览器有竖直滚动条时，`100vw` 比可视内容宽度大 15–17px，这两个元素实际会溢出右边界一点点，出现横向滚动条（尤其在 Windows 上滚动条占位）。

*修法*：固定定位元素里用 `100%` 或 `100dvw`：

```css
.ann-widget { max-width: calc(100% - 20px); }
.settings-pop { width: calc(100dvw - 20px); }
```

---

### M6（中）编辑页在手机上没有任何全局导航

其余 8 个页面都引入了 `sitenav.js` + `sitenav.css`，页面上有 `data-opnav-open` 的 ☰ 按钮（`opt/novel-reader/assets/sitenav.css`，145 行），可以从任何位置跳到书架/接龙/AI 问答/小游戏。

`opt/novel-reader/edit.html` **两者都没引**。手机上进了编辑页，要离开只能点页面里的"返回书架"，想去 AI 问答得先退回去再绕。桌面影响不大（有顶栏），移动端是断的。

*修法*：在 `edit.html` 的 `<head>` 补 `sitenav.css`，body 末尾补 `sitenav.js`，并在顶栏加一个 `data-opnav-open` 按钮（照抄 `index.html` 的同名片段即可）。

---

### M7（轻）地址栏与标签页配色没跟随

11 个页面里 **favicon = 0 个、`theme-color` = 0 个**。线上复核（`/`、`/stylecheck/`、`/storyrelay/`、`/tagbattle/`、`/qa/`、`/edit.html` 全部 200）确认 `palette.css`、favicon、theme-color 三个字段都是 0。

后果：手机浏览器地址栏永远是默认灰，切到暗色主题时地址栏是刺眼的白条；浏览器标签页只有默认地球图标，开一堆标签时也不好认。

*修法*（新增一个 `favicon.svg` 即可，无需 png）：

```html
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#F4F2EC" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0E141B" media="(prefers-color-scheme: dark)">
```

---

## 三、电脑端问题

### D1（中）五个站的内容宽度各不相同，切页时会"跳一下"

| 站点 | 容器宽度 | 水平内边距 | 位置 |
|---|---|---|---|
| 主站 / 写作接龙 | `max-width: 1180px` | 40px | 两站共用同一套外框 |
| 小游戏 tag-battle | 840px | 16px | 自有 |
| AI 问答 | 820px | 40px | `opt/ai-qa-assistant/templates/index.html` |
| 文风鉴定 stylecheck | 760px | 20px | 自有 |

顶栏高度也不一致：主站 `padding: 18px 40px`，写作接龙 `16px 40px`（差 4px）。

*影响*：从书架点进文风鉴定，内容区从 1180 缩到 760，顶栏 logo 位置横向挪动约 200px，视觉上是"换了个网站"。这类跳变不会让人用不了，但会一直隐隐觉得不整齐。

*修法*：给三个子应用一个共同的壳宽度，例如统一 `max-width: 1180px; padding: 0 40px`，各站内部再收窄正文列（阅读区 760px、问答 820px 作为**内部**容器，而不是外层容器）。这样外框对齐、内文仍保持舒适行宽。

---

### D2（中）辅助文字对比度不达 WCAG AA

用 WCAG 2.1 相对亮度公式实测（浅色底色 `--bg #F4F2EC`，深色 `#0E141B`）：

| 变量 | 用途 | 浅色对比度 | 深色对比度 | 判定 |
|---|---|---|---|---|
| `--ink` | 正文 | **13.14** | 14.9 | ✅ |
| `--ink-2` | 次要正文 | **7.19** | 9.3 | ✅ |
| `--ink-3` | 时间戳、说明、占位符 | **2.87** | 4.23 | ❌ 浅色严重不足 |
| `--accent` | 链接、按钮描边 | **4.00** | 7.25 | ❌ 浅色未达 4.5 |
| `--gold` | 收藏、状态徽标 | **2.85** | 7.89 | ❌ 浅色严重不足 |
| `--ok` | 在线指示 | **3.79** | 7.18 | ❌ 浅色未达 4.5 |
| `--danger` | 报错、删除 | **4.86** | 4.97 | △ 勉强 |

深色主题下还漏了一组：`--surface-2 #1E2833` 这个"卡片内卡片"底色上，`--ink-3` 只有 **3.41**、`--danger` 只有 **4.01**，都不达 4.5。

*影响*：`--ink-3` 是**大量**用于时间戳、字数统计、表单说明、占位符的颜色。浅色下 2.87 意味着正常视力也要凑近看，视力略差或屏幕在阳光下基本读不清。这不是审美问题。

*修法*：浅色主题把 `--ink-3` 提到 `#6E737B` 一档（对 `#F4F2EC` 约 4.6），`--gold` 从 `#B08A4A` 压到 `#8A6A33`（约 4.6），`--accent` 压到 `#4C6A87`（约 5.1）；深色主题把 `--ink-3` 从 `#6E7A88` 提到 `#8896A6`。这些值都在 `opt/novel-reader/assets/palette.css` 的同一个 `:root` 里，一次改完五站生效。

另外还有三处是**绕过变量硬编码**的遗留色，暗色下不会跟着变：

| 位置 | 值 | 浅色 | 深色 | 说明 |
|---|---|---|---|---|
| `opt/novel-reader/assets/edit.css` 协议正文 `.ag-pre` | `#8a7a63` | 3.72 | 4.45 | 暗色下勉强，浅色不达 |
| `opt/novel-reader/assets/style.css` `.qa-link:hover` | `#8a6fc0` | 3.67 | 4.51 | 悬停态跳色，和主色系不搭 |
| `opt/novel-reader/assets/style.css` 认证徽标底色 | `#2f9e8f` | 2.93 | 5.65 | 白字压在上面时浅色不足 |

（`edit.css` 里 `#1a1a1a` 是色板里的"黑色封面"选项，本身是色块不是文字，深色下对比 1.06 属预期行为，不算问题。）

---

### D3（中）焦点完全不可见

全站 **16 处 `outline: none`，而 `:focus-visible` 是 0 处**：

- `opt/novel-reader/assets/style.css`：`:103`、`:135`、`:260`、`:864`、`:921`、`:1083`
- `opt/novel-reader/assets/edit.css`：`:47`、`:63`、`:94`、`:129`
- `opt/novel-reader/assets/stylecheck.css`：`:59`
- `opt/story-relay/static/style.css`：`:93`、`:313`、`:335`、`:569`
- `opt/ai-qa-assistant/templates/index.html`：`:331`

*影响*：用键盘 Tab 走一遍就发现焦点"消失"了 —— 完全不知道自己停在哪。这对键盘用户和无障碍辅助设备是阻断性的。注意 `outline: none` 本身没错（去掉鼠标点击的丑陋方框），错在**没有用 `:focus-visible` 把键盘焦点补回来**。

*修法*（一条全局规则，加进 `palette.css` 即可五站生效）：

```css
:focus { outline: none; }
:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: 4px;
}
```

---

### D4（轻）主站书架两列、写作接龙书架单列

同样是"作品书架"，主站 ≤760px 用两列（`opt/novel-reader/assets/style.css:615`），写作接龙 ≤760px 用 `1fr` 单列。同一个用户从主站切到接龙，会以为换了一套设计语言。

*修法*：两边统一（建议都两列，卡片多了更好扫）。

---

### D5（轻）悬停态只在真鼠标下可用，但没有任何 `hover: none` 兜底

全站只有 tag-battle 用了 `@media (hover: hover)`（`opt/tag-battle/static/style.css`），其余站点把 `:hover` 直接写在基础样式里。触屏笔记本/平板上点按会触发一次 `:hover` 且不复位（例如 `.qa-link:hover` 变成紫色后一直紫）。

*修法*：把纯装饰性的 `:hover` 规则包进 `@media (hover: hover) and (pointer: fine)`。

---

### D6（轻）三个页面缺 `meta description`

`opt/novel-reader/edit.html`、`stylecheck.html`、`opt/ai-qa-assistant/templates/index.html` 没有 `description`。搜索结果里会由搜索引擎自己截一段，通常很难看。（`stylecheck.html` 的 meta 在本轮色调统一时改过一次文案，但编辑页与问答页仍是空的。）

---

## 四、跨站一致性

本轮色调统一（`palette.css` + `theme.js`）已经解决了最伤的一类不一致：**主题在四个站之间不同步**。改动前各站的主题键是 `skd_theme` / `sr_theme` / `theme` / `aiqa-theme` 四种，从主站切到写作接龙会跳回浅色，进文风鉴定干脆不继承。现在统一到 `skd_theme` 并自动迁移旧的三个键。

还没解决的：

| 项 | 主站 | 文风鉴定 | 写作接龙 | AI 问答 | 小游戏 |
|---|---|---|---|---|---|
| 内容宽度 | 1180 | 760 | 1180 | 820 | 840 |
| 顶栏高度 | 18px | 18px | 16px | 18px | — |
| 主题按钮 | 2 个 | 1 个 | 1 个 | 4 个 | **0 个** |
| 暗色主题 | ✅ | ✅ | ✅ | ✅ | **❌** |
| 全局 ☰ 导航 | ✅ | ✅ | ✅ | ✅ | — |
| favicon / theme-color | ❌ | ❌ | ❌ | ❌ | ❌ |

小游戏那两栏是你明确要求保留原样的（"只留 tagbattle 不变"），这里只作为"已知差异"记录，不算缺陷。

---

## 五、无障碍

**做得好的部分**：所有纯图标按钮都有 `aria-label` 或 `title`（11 个页面里唯一例外见下）；`viewport` 没有锁缩放；`lang` 属性齐全；表单都有 `label` 或 `placeholder`。

**待补的**：

1. `opt/story-relay/templates/index.html:43` 的 `#meBtn` 是一个**完全空的按钮**（内容由 JS 后填），没有 `aria-label`，屏幕阅读器读作"按钮"。
2. `prefers-reduced-motion` 全站 0 处。主站有 `.theme transition .5s`、浮层动画、`transform: scale(.92)` 反馈等，前庭功能敏感的用户没法关。
3. 没有插入顺序用的 skip link（"跳到正文"），顶栏 + 侧边导航加起来有十几个焦点位才能到正文。

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: .01ms !important;
    transition-duration: .01ms !important;
    scroll-behavior: auto !important;
  }
}
```

---

## 六、优先修复清单

按"影响 ÷ 成本"排序，前四项都是纯 CSS、无业务逻辑、可一次性带上线：

| # | 问题 | 位置 | 成本 | 建议 |
|---|---|---|---|---|
| 1 | iOS 输入框自动放大 | 7 处规则 | 3 行 CSS | 本轮就修 |
| 2 | 触控热区 < 44px | 9 处 | 10 行 CSS | 本轮就修 |
| 3 | 焦点不可见 | 16 处 | 5 行 CSS | 本轮就修 |
| 4 | `--ink-3` 等对比度不足 | `palette.css` 一处 | 5 个色值 | 本轮就修 |
| 5 | `.net-pop` 320px 溢出 | `story-relay/style.css:236` | 1 行 | 本轮就修 |
| 6 | 平板编辑区被裁 | `edit.css:4` | 1 行 | 本轮就修 |
| 7 | 无 favicon / theme-color | 11 个页面 + 1 个 svg | 30 分钟 | 下一版 |
| 8 | 编辑页无全局导航 | `edit.html` | 10 分钟 | 下一版 |
| 9 | 内容宽度统一 | 3 个站的壳 | 半天 | 需视觉确认 |
| 10 | 亮色主题跟随系统 | `theme.js` | 3 行 | 需你决定默认策略 |
| 11 | 小屏单列书架 | `style.css` | 2 行 | 下一版 |
| 12 | `prefers-reduced-motion` | `palette.css` | 5 行 | 下一版 |

第 10 项要你拍板：现在首次访问**永远浅色**（因为全站没有 `prefers-color-scheme`）。可以改成"用户没选过时跟随系统"，改动只是在 `theme.js` 的 `get()` 里加一句 `matchMedia('(prefers-color-scheme: dark)').matches`。但这会改变老用户第一次打开时的观感，所以列出来等你定。

---

## 七、附：可直接套用的补丁

以下片段与当前代码结构对齐，可直接粘进对应文件（`palette.css` 是四站共用层，改它等于五站一起生效）。

```css
/* ---------- opt/novel-reader/assets/palette.css 追加 ---------- */

/* 1. 键盘焦点可见（当前 16 处 outline:none 没有任何补偿） */
:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* 2. 尊重系统的减少动态效果设置 */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: .01ms !important;
    transition-duration: .01ms !important;
    scroll-behavior: auto !important;
  }
}

/* 3. 触控热区扩到 44px（视觉尺寸不变） */
.icon-btn, .admin-btn, .tts-btn, .modal-close, .rec-nav { position: relative; }
.icon-btn::after, .admin-btn::after, .tts-btn::after,
.modal-close::after, .rec-nav::after {
  content: ""; position: absolute; inset: -7px;
}

/* 4. iOS：输入控件字号不得小于 16px，否则聚焦放大整页且不缩回 */
@media (max-width: 760px) {
  input, textarea, select { font-size: 16px !important; }
}

/* 5. 400px 以下小型手机 */
@media (max-width: 400px) {
  .shelf-grid { grid-template-columns: 1fr; }
  .net-pop { width: min(324px, calc(100vw - 24px)); }
}
```

```css
/* ---------- opt/novel-reader/assets/edit.css:2-4 ---------- */
.edit-shell { height: calc(100dvh - 75px); }
@supports not (height: 100dvh) {
  .edit-shell { height: calc(100vh - 75px); }
}
```

```css
/* ---------- palette.css 浅色主题的对比度修正（当前 → 建议） ---------- */
/* --ink-3: #8A9099  → #6E737B   （2.87 → 4.6） */
/* --accent: #5B7A99 → #4C6A87   （4.00 → 5.1） */
/* --gold:  #B08A4A  → #8A6A33  （2.85 → 4.6） */
/* 深色 --ink-3: #6E7A88 → #8896A6 （4.23 → 5.4，且在 --surface-2 上从 3.41 → 4.4） */
```

---

## 八、说明

- 本报告只描述**当前已上线状态**的 GUI。本轮已完成的色调统一（新建 `palette.css` / `theme.js`，四站接入，删除各自 `:root` 副本）**尚未部署**，部署后第四节的"主题不同步"与"四套配色分叉"两项即消失，且第二节的对比度问题可以顺带在同一处改掉。
- 所有行号基于当前工作区（`HEAD = 52435b7` 之上的未提交改动）。若后续再动这些文件，行号可能漂移，建议用报告里的选择器名定位。
- 未检查的部分：真实设备渲染（iOS/Android 实机、iPad）、Safari 兼容性细节、打印样式。以上结论均来自源码静态分析与对比度/尺寸计算，线上只核对了 `<head>` 与 HTTP 状态。