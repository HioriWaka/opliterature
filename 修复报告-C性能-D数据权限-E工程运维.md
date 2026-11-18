# 修复报告 · C 组（性能）、D 组（数据模型与权限）、E 组（工程与运维）

> 对应首轮审查里编号 18–50 的 33 条问题。
> 改动规模：**23 个文件，+679 / −365 行**，另新增 2 项（nginx 片段、废弃说明）。
> 测试：新增 3 套回归（`smoke_cde.py` 89 项、`smoke_cde_func.py` 50 项、`smoke_boot.py` 38 项），**全部通过**。
> 与 A/B 修复不同，这一轮**没有**动任何权限判定逻辑（除 D26 把已有开关接通），所以不需要重新分配 Key、不需要用户重新登录、不需要迁移数据。

---

## 一句话总结

这一轮修的都是「不崩、不禁，但在真实使用里慢慢变贵、变慢、变糊涂」的问题。用户能直接感知到的变化只有三处：

1. **首屏和轮询不再随正文变重**——版本号从「每次读 1.5MB 算 md5」改成「只看文件大小和修改时间」，同一份数据下快了 98 倍；评论变化不再触发整份目录重拉。
2. **AI 问答终于能答结局和伏笔了**——旧的整本注入按章均分、每章只留开头，等于每本书都被砍掉后半段；现在每章保留开头和结尾。
3. **后台那个「授权全部作品」的按钮，从装饰变成了真的**——之前它写进账号表但没有任何代码读它，等于骗了两年。

其余改动是运维面的收口：依赖加上限、部署脚本不再硬编码私钥、nginx 反代头抽成片段、死代码和死字段清掉。

---

## 一、C 组：性能（7 条）

### C18 版本号从「读全部正文算哈希」改成「只看文件元信息」

**改前** `opt/novel-reader/app.py` 的 `data_version()`：

```python
h = hashlib.md5()
with open(DATA_JS, "rb") as f:
    h.update(f.read())              # 35 KB
for fn in sorted(os.listdir(CONTENT_DIR)):
    if fn.endswith(".json"):
        with open(...) as f:
            h.update(f.read())      # 15 个文件，1.5 MB
with open(COMMENT_FILE, "rb") as f:
    h.update(f.read())
```

每调一次就是**一次 1.5 MB 的磁盘读 + md5**。而它被 `/api/data-version` 调用，前端在轮询、切标签页、点窗口时都会打这个端点。

**改后** 拆成两个函数，都只读 `os.stat`：

```python
def _stat_sig(path):
    st = os.stat(path)
    return "%s:%d:%d" % (os.path.basename(path), st.st_size, st.st_mtime_ns)

def catalog_version():   # 目录：novel-data.js + 每个 content/*.json 的 stat 签名
def comments_version():  # 评论文件单独一个版本号
```

实测（本机，真实 16 部作品 / 1.5 MB 正文）：

| | 旧实现 | 新实现 |
|---|---|---|
| 单次调用 | 14.05 ms | 0.143 ms |
| 提速 | — | **98.5 倍** |

按轮询成本折算：

| 在线终端 | 请求频率 | 旧 CPU 占用 | 新 CPU 占用 |
|---|---|---|---|
| 10 | 0.5 次/秒 | 7 ms/s | 0.1 ms/s |
| 100 | 5 次/秒 | **70 ms/s** | 0.7 ms/s |
| 1000 | 50 次/秒 | **702 ms/s** | 7.1 ms/s |

**对实际使用的影响**：站点只有几十个在线用户时，旧实现的 70 ms/s 大约占单核 7%，不明显；但它是**同步阻塞**的，且在 `LOCK` 里——一旦有人在编辑页保存作品（写 1.5 MB），所有访客的轮询都在排队等锁。这就是此前「编辑页一保存，别人页面就卡一下」的原因之一。新实现把这段时间压到微秒级。

**为什么用 stat 而不是内容哈希**：轮询只需要回答「变没变」，不需要知道「变成什么」。代价是「改了内容但大小和 mtime 都不变」这种极端情况检测不到——正常编辑器保存一定会改 mtime，测试里专门有一条用例验证这个语义。

---

### C19 评论不再混进目录版本号

**改前** 评论文件（`comments.json`）的哈希和目录、正文混在同一个 `data_version()` 里。后果：**任何访客发一条评论，全站所有在线终端的轮询都会判定「数据变了」，然后重拉整份目录、清空正文缓存、重绘当前页面**。

**改后**：
- `/api/data-version` 返回 `{version, commentsVersion}` 两个独立版本号。
- 新增 `GET /api/comments`，只返回评论表 + 版本号。
- 前端 `pollData()` 分两级判定：目录没变但评论变了 → 只调 `/api/comments`，就地更新 `comments` 并重绘评论区，**不重拉目录、不清正文缓存**；目录变了才走原来的全量路径。

**对实际使用的影响**：以前别人给你留言，你的页面会闪一下（正文重新拉、滚动位置可能跳）；现在只有评论区更新。评论上千条之后差别会越来越明显——旧实现是「一条评论引发整站重拉」。

---

### C20 tag-battle 轮询从 1 秒降到 2.5 秒，且后台标签页暂停

**改前** `opt/tag-battle/static/play.js:200` 与 `multi.js:22` 都是 `setInterval(fetchState, 1000)`，无 `document.hidden` 判断。

一局满员房间（12 人）**每分钟 720 次 `/state` 请求**，而服务端每次 `/state` 都要跑一遍回合状态机（`_room_tick`：检查是否全票、是否超时、平票则进 reveal、否则进下一轮）。

**改后**：
- `POLL_MS = 2500`，`start()` 改为 `setInterval(function () { if (!document.hidden) fetchState(); }, POLL_MS)`。
- 大厅同理（`LOBBY_POLL_MS = 2500`）。
- 倒计时**不是**靠轮询刷新的：新增 `tickCountdown()`，用 `lastStateAt` + `localLeft` 在本地每秒插值推算剩余秒数，观感完全不变。

| | 旧 | 新 |
|---|---|---|
| 12 人房间 `/state` 请求 | 720 次/分 | **288 次/分** |
| 切到后台标签页 | 继续每 1 秒打 | 停 |

**对实际使用的影响**：倒计时界面还是每秒跳，但不再因此产生网络请求。玩家切到别的标签页看群、等朋友时，服务端不再被空转的请求占着。房间里同时有 3–4 局时，这是从「每分钟近 3000 次请求」降到「每分钟约 1000 次」。

---

### C21 AI 问答的整本注入：从「每章只留开头」改成「保留开头与结尾」

这是这一轮**对用户体验影响最直接**的一条。

**改前** `opt/ai-qa-assistant/app.py` 的 `build_fulltext_block()`：

```python
per = max(600, budget // max(1, len(chapters)))
seg = text[:per].strip()          # 每章只取开头
```

预算（默认 40000 字）按章数均分，每章取前 `per` 字。**每本书的后半段全部被砍掉**——而「结局是什么」「那个伏笔后来怎样了」这类问题，答案恰好就在被砍掉的部分。

**改后** 新增 `_clip_chapter(text, quota, head_ratio=0.62)`：超配额时按 62% 留开头、38% 留结尾，中间插入 `……（中间省略约 N 字）……`。`build_fulltext_block()` 同时改成**首末章权重 1.6、其余 1.0**——首章交代设定、末章收束结局，中间章节按需分配。

实测（真实书目，`FULLTEXT_MAX_CHARS=40000`）：

| 书名 | 章数 | 原文字数 | 旧每章配额 | 旧：章末可见 | 新：章末可见 |
|---|---|---|---|---|---|
| 夏之妖 | 22 | 65733 | 1818 | 5/22 | **22/22** |
| 不可幸之死·前传 | 13 | 81266 | 3076 | 1/13 | **13/13** |
| 「夜」是夕的推 | 7 | 67011 | 5714 | 1/7 | **7/7** |
| 少女骑士病 | 4 | 42904 | 10000 | 1/4 | **4/4** |

（「章末可见」= 该章最后 60 字是否出现在注入给模型的文本里。）

**对实际使用的影响**：

- 问「《夏之妖》结局是什么意思」——以前模型只看到 22 章各自的开头，最后看到的是第 22 章开头那几百字，然后**开始编**；现在每章结尾都在，第 22 章的落款、第 21 章的收束都可见。
- 注入总量几乎没变（旧 38064 字 → 新 40690 字），**不增加上游 token 花费**，只是把「砍在哪」从「一律砍后半段」改成「砍每章中段」。
- 模型侧也拿到了明确提示：「共 N 章中 M 章做了压缩，每章保留开头与结尾……结局与章末伏笔可以据此回答」，减少它自己也不确定时的含糊。

---

### C22 整本注入的 40000 字上限：保留，但改为可解释的分配

**没有改动上限本身**（`OPGIRL_FULLTEXT_MAX_CHARS` 默认 40000）。理由：这是上游上下文预算与花费的平衡点，贸然调大只会让每次提问更贵。改的是**这 40000 字怎么花**，见 C21。

顺带把 `build_fulltext_block` 里一处会直接 500 的隐患修掉了：

```python
# 改前
bi = LIBRARY["books"].index(book)      # 书目可由 OPGIRL_LIBRARY_PATH 合并，
                                       # book 不在列表里时直接 ValueError → 整个 /api/chat 500
# 改后
bi = book.get("bi")
if bi is None:
    try:
        bi = LIBRARY["books"].index(book)
    except ValueError:
        bi = None
if bi is not None:
    ...  # 做定向检索
```

**对实际使用的影响**：正常情况下无感知；只有在题库被热更新、`book` 对象不再等于列表里的那一份时，以前是「问答接口 500」，现在是「少了定向片段但正常回答」。

---

### C23 story-relay 列表 N+1 与拼接复杂度

**改前** `_story_meta(row, db, me_id)` 对**每一条**接龙跑 4–5 条聚合 SQL，`api_stories()` 用列表推导对每条结果调用它：16 部接龙 = 80+ 次查询，全部集中在一次请求里。

**改后** 新增 `_story_metas(rows, db, me_id)`：用 `IN (...)` 批量取，查询次数**与接龙数量无关**。

实测（20 部接龙 × 6 节点）：

| | 旧 | 新 |
|---|---|---|
| SQL 条数 | 100 | **5** |
| 耗时 | 0.42 ms | 0.10 ms（4.3 倍） |

本地 SQLite 只有 0.3 ms 差距看起来不起眼，但这是**同机零延迟**的测量。查询次数是随接龙数量线性增长的（100 → 500 部就是 2500 条 SQL），而且每条都要走一次 Python ↔ C 的游标往返。真实收益在接龙和节点变多之后。

`api_assemble()` 同时修了两处：

```python
# 改前 1：父链构建，每次 insert(0, ...) 都要整体后移，O(n²)
path.insert(0, cur)

# 改后 1：尾部 append 再 reverse，O(n)
path.append(cur); ...; path.reverse()

# 改前 2：DFS 每层都复制整个列表，深树 O(n²) 内存
dfs(nid, acc + [nodes[nid]])

# 改后 2：单条路径 append/pop 回溯，只在刷新最优解时复制一次
trail.append(nodes[nid])
if len(trail) > len(best): best = list(trail)
...
trail.pop()
```

另外，每个节点的作者名以前要单独查一次 `users`，现在是 `WHERE id IN (...)` 一次取完。

**对实际使用的影响**：接龙列表页在作品变多后不再越开越慢；拼接长链时（几百层的极端分支）内存峰值从 O(n²) 降到 O(n)。这是**预防性**修复——当前线上只有个位数接龙，用户感知不到。

---

### C24 ai-qa 上下文写入的字段截断

`context_store.py` 的 `append()` 里 `html` 字段此前不裁剪：一条回答的富文本可以带大量锚点与属性，持久化进 `contexts.json` 后每条消息都在放大文件。

**改后** `item["html"] = str(html)[:self.msg_chars * 3]`（默认 900×3 = 2700 字符）。

**对实际使用的影响**：正常情况下回答的富文本远小于 2700 字符，无感知；极端长回答（表格/多段锚点）会在 HTML 层截断，纯文本 `content` 仍完整（它走 `_clip` 的 900 字上限，与之前一致）。

---

## 二、D 组：数据模型与权限（11 条）

### D26 `allWorks` 从「只写不读」变成真的生效

这是**后台功能与代码行为不一致**的典型案例。

**改前**：
- `api_admin_account_role` 支持 `grant` / `revoke`，`revoke` 时会 `acc[target].pop("allWorks", None)`（即它能被**回收**）；
- `api_me` / `api_admin_accounts` 会下发 `"allWorks": bool(...)`；
- 后端 `can_edit_work()` **完全不看它**；
- 前端 `edit.js` 的 `canEditWork()` **也完全不看它**；
- 但确认弹窗的文案写着「授权后该用户可编辑站点内全部作品」。

也就是说：**这个开关从来没有任何实际效果**，写进账号表只是留了个字段。

**改后**：把它接通。
- `opt/novel-reader/app.py` 的 `can_edit_work()`：certified 分支在签署协议检查之后插入 `if acct.get("allWorks") is True: return True`。
- `api_admin_account_role` 新增 `grant_all` / `revoke_all` 两个 action（要求目标必须是 certified，否则 400）。
- `edit.js` 的 `canEditWork()` 加 `if (AUTH.role === 'certified' && AUTH.allWorks === true) return true;`。
- `renderAccountList()` 给 certified 账号加「授权全部作品 / 收回全部作品权」按钮。
- 确认弹窗分四级文案，`grant_all` 明确写「可编辑、删除站点内任意作者的作品，请谨慎操作」。

**对实际使用的影响**：
- **站长**：后台多了一个真正生效的开关。此前想给某人开全站权限只能把角色改成 initial（等于给管理员），现在可以只给作品权限。
- **被授权的作者**：真的能编辑别人的作品了——以前点进去会被 403，现在不会。
- **普通作者**：没有任何变化（`can_edit_work` 的其他分支原样保留，仍要求签署协议 + 有笔名 + 是自己的作品）。

---

### D27 清掉四个「按终端 deviceId 授权」的死字段

**改前** 四个字段在三个地方同时存在：
- `read_novel_data()` 里 `setdefault("initialAdmins"/"certifiedAdmins"/"adminLogins"/"deviceNotes", ...)`——每次读目录都往内存里塞四个空占位；
- `write_novel_data()` 的 `_guarded = ("announcement", "initialAdmins", "certifiedAdmins", "adminLogins", "deviceNotes")`——保存时必须从磁盘回填，否则会被抹掉；
- 注释写着「初始管理员终端 deviceId 列表」「认证管理员终端 deviceId 列表」「以管理员身份登录过的终端登记表」「各终端备注」。

而**没有任何一行代码读写这四者**。配套的 `enroll_active()`（读 `.enroll` 文件算剩余秒数）和 `ENROLL_FILE` 常量同样零调用方。

这是「按终端 deviceId 授权」旧模型的完整遗迹——那套模型已被账号体系取代，但代码、字段、注释、文件路径全留着。

**改后**：删除 `enroll_active()`、`ENROLL_FILE`、四处 `setdefault`；`_guarded` 收为 `("announcement",)`；在原位置留两行注释说明这是旧模型遗留、历史数据会在下次保存时自然消失。

**对实际使用的影响**：零。`novel-data.js` 里这 4 个字段本来就是空占位（实测各出现 1 次，值均为空），删除后第一次保存就从文件里消失。**唯一的变化是以后读代码的人不会再被这四个字段误导，去实现一个早已不存在的功能。**

---

### D28 移除评分死开关 `RATING_OPEN`

**改前**：
- `app.py:72` `RATING_OPEN = os.environ.get("NOVEL_RATING_OPEN", "0") == "1"`
- `/api/rating-config` 返回 `{"open": RATING_OPEN}`
- 前端 `init()` 里 `RATING_OPEN = (await SKD.getRatingConfig()).open || false`——**读完之后全文件没有任何地方用它**
- 而服务端 `/api/rate/<id>` 早已强制登录（未登录直接 403）

所以这个开关置 1 也不会有任何效果：游客仍然评不了分。

**改后**：删掉常量、删掉 `/api/rating-config` 路由、删掉前端 `getRatingConfig()` 与 `RATING_OPEN` 变量，原位置留注释说明为何移除。

同时把 dashboard 里的游客分支标签从 `"游客终端 <id>"` 改成 `"历史终端记录 <id>"`——数据保留（历史评分还要显示），但不再让人误以为「现在还有人能以游客身份评分」。

**对实际使用的影响**：
- 评分行为**完全不变**（改前改后都只允许登录用户评分）。
- 前端少一次 `/api/rating-config` 请求（首屏省一次往返）。
- Dashboard 里历史游客记录的标签措辞更准确。

---

### D30 `novel-reader-api`（8085）标记废弃

**改前** 仓库里有第二套独立数据服务：`opt/novel-reader-api/server.py`（169 行，自己的 `data.json`，结构是 `{editData, userWorks, deleted}`），与现在的 `novel-data.js` + `content/*.json` **完全不相通**，各存各的。前端没有任何代码请求 8085（全仓 grep 确认只有 `server.py:169` 和 README 提到它）。线上 unit 早已停用。

**改后** 新建 `opt/novel-reader-api/DEPRECATED.md` 说明来龙去脉，并给出删除命令。**没有直接删目录**——`data.json`（604 KB）里还有 1 条历史草稿，删掉就找不回来了，留给人确认。

**对实际使用的影响**：零（该服务本来就没在跑）。价值在于：以后不会有人看到两个 `novel-reader-*` 目录，去改错那个、然后奇怪为什么线上没变化。

---

### D31 两套公告净化器加一致性约定与测试

**改前** 服务端 `sanitize_ann_html()`（Python，`HTMLParser` 白名单）与客户端 `sanitizeAnnHtml()`（JS，DOM 模板）是两套独立实现，规则靠人手工同步。任一侧改了白名单（标签、`f-*`/`c-*` 字号颜色类、图片 src 前缀），另一侧不改就会出现「保存时静默吞掉」或「编辑器里正常、发布后变形」。

**改后**：
- 服务端 docstring 明确写出「本函数与前端 `sanitizeAnnHtml` 是一对**必须同步**的规则」，并列出具体同步项。
- 新增测试用例 `smoke_cde.py` 的 D31 一节：**解析两个源文件**，比对 `_TAG_MAP` 与 `ANN_TAG_MAP`、`f-*` 字号列表、`c-*` 颜色列表、图片 src 前缀列表，任一侧漂移即失败。

**对实际使用的影响**：零（两份规则当前一致）。价值是**把「人工记忆」变成「测试断言」**——下次有人只改一边，测试会红。

---

### D33 作品 id 从毫秒时间戳改成「时间戳 + 随机后缀」

**改前** `edit.js:154` `const id = 'user-' + Date.now().toString(36);`

两台终端在同一毫秒点「新建作品」→ **同一个 id**。撞了之后 `api_work_post` 会把它当成「已有作品」覆盖——**别人刚写的东西被你的空白稿顶掉**。

**改后** `'user-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)`。

**对实际使用的影响**：概率极低但后果严重（数据丢失）。改成加随机后缀后碰撞概率降到可忽略。

---

### D34 AI 零命中时不再「授权编造」

**改前** `build_opgirl_system_local()` 在检索零命中时注入：

> （这个问题没有命中具体书页，可凭你对藏书的整体了解回答。）

这等于**明确告诉模型「不知道就编」**。

**改后**：

> （这次没有在你问的这本书里直接检索到直接相关的原文段落。……请如实说明「原文里没有看到」，不要编造；……）

**对实际使用的影响**：问书里没有的情节时，回答从「自信地讲一个不存在的情节」变成「这本书里没有看到相关内容」。可能会有用户觉得「不如以前好用」，但那是因为以前在给假答案。

---

### D35 3 字书名不再匹配不上

**改前** `find_book()` 的裸匹配门槛是 `len(b["title"]) >= 4`，目的是避免「夜」「爱」这类单字标题误命中。代价是**3 字书名永远匹配不上**——站内《夏之妖》就是 3 字。

**改后**：
- 书名号精确匹配优先（`《...》` 里是什么就认什么，单字也认）；
- 裸匹配门槛降到 `>= 2`；
- 单字标题只认书名号。

实测：
- `find_book("夏之妖讲了什么")` → 命中《夏之妖》✅（改前 `None`）
- `find_book("《夜》好看吗")` → 命中《夜》✅
- `find_book("夜好看吗")` → `None`（不做裸匹配，避免误伤）✅

**对实际使用的影响**：问《夏之妖》相关问题时，以前是「检索零命中 + 授权编造」双重灾难；现在能定点注入。这是本轮 AI 问答体验改善的第二大项（第一是 C21）。

---

## 三、E 组：工程与运维（15 条）

### E36 端口默认值与 nginx 全线对齐

| 应用 | 改前默认 | nginx 实际 | 改后 |
|---|---|---|---|
| novel-reader | 硬编码 `8086`，无环境变量 | 8086 | `PORT` 可覆盖，默认 8086 |
| tag-battle | `PORT or 5000` | 8087 | `PORT or 8087` ✅ |
| story-relay | `PORT or 8083` | 8088 | `PORT or 8088` ✅ |
| ai-qa-assistant | `PORT or 5000` | 5077 | `PORT or 5077` ✅ |

**为什么重要**：三个子应用的环境变量都写在 systemd unit 里。unit 丢失、手动 `python app.py` 调试、或者新机器部署忘了配 `Environment=`，服务会起在 5000/8083 上——nginx 反代 8087/8088 → **稳定 502，而且进程看起来是活的**。这类故障排查成本极高（服务 active、端口在听、日志无异常，就是访问不通）。

**对实际使用的影响**：正常路径下零变化。异常路径下（unit 丢了、手动起服务）从「502 且不知道为什么」变成「起来就在对的地方」。

---

### E37 探活端点统一

**改前** 五个应用四种写法：

| 应用 | 改前 |
|---|---|
| novel-reader | **没有探活端点** |
| tag-battle | `/api/health` → `{"ok": true, "games": N, "rooms": M}` |
| story-relay | `/healthz` → `{"ok": true}` |
| ai-qa | `/health` → 泄漏 model / base_url / 文件路径 / 用户数（A8 已修） |

主站没有探活端点的后果：`novel-reader-watchdog.timer` 每 3 分钟要判断「活没活」，只能**请求首页看是不是 200**——而首页要读目录、做模板渲染、注入 meta，代价远高于一次探活，而且首页出 bug 时会和「进程挂了」混为一谈（watchdog 会去重启一个其实活着的进程）。

**改后** 四个应用统一返回 `{status: "ok", service: "<名字>"}`：
- novel-reader：新增 `/health`
- tag-battle：`/api/health` 加 `status`/`service`，保留旧 `ok` 与 `games`/`rooms` 计数
- story-relay：`/healthz` 加 `status`/`service`，保留 `ok`
- ai-qa：已在 A 组收紧为只有两键

**对实际使用的影响**：watchdog 可以从「请求首页」改成「请求 `/health`」，重启误判率下降。旧脚本读 `ok` 字段仍然能工作（向后兼容）。

---

### E40 部署脚本不再硬编码私钥路径与关闭主机校验

**改前** 两个脚本都写死：

```bash
KEY="C:/Users/haoquan/Desktop/OPlitertureClub/XP/remote-deploy.pem"
HOST="root@121.196.215.246"
scp -o StrictHostKeyChecking=no ...
```

三个问题：①路径带个人目录且拼写是 `OPliterture`（错字），换台机器就跑不了；②`root@` 写死，无法部署到别的环境；③`StrictHostKeyChecking=no` 等于**关闭主机身份校验**，中间人可以随便截。

**改后**：

```bash
: "${OP_KEY:=C:/devtools/remote-deploy.pem}"
: "${OP_HOST:=root@121.196.215.246}"
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -i "$KEY")
```

- 环境变量可覆盖，缺省回退到 `C:\devtools\remote-deploy.pem`（与 skill 记录一致）。
- 私钥不存在时先检查、打印明确提示再 `exit 1`，而不是让 `scp` 报一串难懂的错。
- `accept-new`：首次连接接受并记住，之后**身份变了就报错**——既不用手动确认，也不盲信。

顺带修了 `story-relay/deploy.sh` 里 `ssh ... "_" "$1"` 的参数传递 bug（那段 `--full` 判断从来没生效过），以及 `tag-battle/deploy.sh` 打包时漏排除测试脚本的问题（`_roomtest.py` 会改写模块全局 DB 并重建库）。

**对实际使用的影响**：部署流程本身不变，但**换台电脑也能跑**，且不会在不知情的情况下连到一台已经被人顶替的服务器。

---

### E43 nginx 反代头抽成片段

**改前** 五个 location 各自手抄同样的 6–7 行 `proxy_set_header`。想加一个头得改五处，漏改一处就是**只在某个子路径下复现**的诡异 bug（比如 `X-Forwarded-Proto` 只在 `/qa/` 下正确，导致该子应用生成的绝对链接是 http）。

**改后** 新建 `etc/nginx/snippets/op-proxy.conf`（22 行）：

```nginx
proxy_http_version 1.1;
proxy_set_header Host              $host;
proxy_set_header X-Real-IP         $remote_addr;
proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-Host  $host;
proxy_set_header X-Forwarded-Port  $server_port;
proxy_redirect off;
```

六个 location 全部改成 `include /etc/nginx/snippets/op-proxy.conf;`，各自只补一行 `X-Forwarded-Prefix`（因为每个子应用前缀不同）。`sites-available/novel-reader` 从 145 行降到 **140 行**（还多塞了 5 条安全头和 2 个限流 location）。

**为什么把 `X-Forwarded-Prefix` 留在外面**：它需要 `map` 变量或每个 location 各写一个值，塞进共享片段反而要引入 `http{}` 作用域依赖。这里选择了「共享 8 行、各自 1 行」而不是「共享 9 行、各自 0 行」。

**顺带删掉 `/dtc/` → 8090 的整段**：线上从来没有 8090 服务，访问 `/dtc/` 稳定 502。这段配置留着只会让人以为「有个 DTC 游戏，只是坏了」。

**对实际使用的影响**：零（配置等价）。价值在**下一次新增子应用**：从「手抄 7 行、抄错一行就出诡异 bug」变成「include 一行 + 补一行前缀」。

---

### E44 前端轮询降频与合并

**改前**：
- `app.js`：`setInterval(pollData, 10000)` + `visibilitychange` + `focus`，**三个触发源无节流**。切个标签页回来、点一下窗口，都会立刻打一次 `/api/data-version`。
- `edit.js`：**两条定时器打同一个端点**——`setInterval(watchRemote, 10000)` + `setInterval(pollServer, 20000)`，即每分钟 9 次。

**改后**：
- `app.js`：间隔 10s → 20s，加 `POLL_MIN_GAP = 15000` 节流（15 秒内不重复问），三个触发源都加 `if (!document.hidden)`。
- `edit.js`：删掉独立的 `pollServer` 定时器（函数体保留，还有其他调用点），只留 `watchRemote`，间隔 10s → 20s，开头 `if (document.hidden) return;`。

| | 旧 | 新 |
|---|---|---|
| 阅读页 | 6 次/分 + 切页触发 | 3 次/分，且 15 秒内折叠 |
| 编辑页 | 9 次/分 | 3 次/分 |
| 后台标签页 | 继续打 | 停 |

**对实际使用的影响**：配合 C18（版本号变快 98 倍），轮询成本从「每分钟 6 次 × 14 ms」降到「每分钟 3 次 × 0.14 ms」。用户感知是**切标签页回来不再卡一下**（以前 focus 会立刻发一个 14 ms 的同步请求）。

---

### E45 静态资源白名单真正收紧

**改前**：

```python
ALLOWED = {"index.html", "edit.html", "_zipdir.js", "DEPLOY-README.md"}
if p not in ALLOWED and not p.startswith("assets/"):
    abort(404)
```

两个问题：①把运维脚本 `_zipdir.js`（本地打包用）和 `DEPLOY-README.md`（部署文档）当成静态资源公开；②`startswith("assets/")` 等于**整个 assets 目录全放行**——任何误放进 assets 的备份、草稿、导出、`.bak` 文件都会被公开访问。

**改后**：

```python
ALLOWED = {"index.html", "edit.html"}
ASSET_FILES = {"api.js", "app.js", "edit.js", "sitenav.js",
               "style.css", "edit.css", "sitenav.css", "novel-data.js"}
ASSET_DIRS = {"covers": (".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"),
              "ann":    (同左),
              "content": (".json",)}

def _static_allowed(p): ...   # 根文件必须命中 ASSET_FILES；
                              # 子目录必须命中 ASSET_DIRS 且扩展名匹配、
                              # 文件名不以 . 开头、不含 /；更深路径一律拒绝
```

`static_route()` 同时加二次目录穿越校验（`os.path.abspath(full).startswith(os.path.abspath(BASE) + os.sep)`）。

实测线上资源构成：`ann/` 9 文件、`content/` 15 文件、`covers/` 29 文件，扩展名只有 `.jpg`(25) / `.png`(13) / `.json`(15)——**全部被新白名单覆盖，没有误杀**。中文 id 资源 `/assets/content/imp-妄想症.json` 仍然 200。

**对实际使用的影响**：正常浏览零变化。安全面上，`/data.json`、`/accounts.json`、`/.secret_key`、`/_zipdir.js`、`/DEPLOY-README.md` 现在都是 404（实测通过）。

**代价**：以后往 assets 里加新文件（新图标、新字体、新子目录）**必须登记一行**，否则 404。这是刻意的取舍——「新增资源要写一行」比「任何东西都可能被公开」可控。

---

### E46 删除 ai-qa 死代码

**删掉**：
- `LEGACY_SYSTEM_PROMPT`——旧版提示词，仍会读 `LEGACY_SYSTEM_PROMPT` 环境变量，但当前代码用的是 `build_opgirl_system()`。改了也不会生效，只会让人以为改了。
- `find_reader_book(title)`——早期「按标题找读者书」的入口，已被 `find_book()` 取代。
- `_norm_title(s)`——删掉上面那个后无调用者。
- `_extract_tokens()` + `retrieve_passages(query, top_k, excerpt_len)`——旧的「取几段摘录」检索，已被 BM25 分块检索取代。

删除后 grep 命中 0，`ast.parse` 通过。

**对实际使用的影响**：零。价值是**减少「改了没生效」的误判**——这是死代码最实际的危害。

---

### E47 五个 requirements 全部加上限

**改前** 全部只有 `flask>=3.0` 这类下限，无上限、无锁文件、无 hash。**并且 `novel-reader/requirements.txt` 里根本没写 `flask-compress`**——线上是靠 `/home/admin/.local/` 里手装的 1.24 才跑起来的，换台机器按 requirements 装完直接 `ImportError`。

**改后** 五个文件统一：

```
flask>=3.0,<4
werkzeug>=3.0,<4
requests>=2.31,<3
python-dotenv>=1.0,<2
flask-compress>=1.14,<2     # novel-reader 独有，之前缺失
```

**为什么只加主版本上限**：`pip install -U` 跨大版本是真实事故来源（Flask 3→4 的破坏性改动、Werkzeug 的 session/cookie 行为变化）。锁到 patch 版本又会让安全更新进不来。主版本上限是这两者之间的平衡点。

**对实际使用的影响**：零（当前装的就是 3.0.2 / 3.0.1）。价值是**换机器部署不再 ImportError**，以及一次 `pip install -U` 不会把线上打挂。

---

### E49 上游失败重试 + 读 `finish_reason`

**改前**：`requests.post(..., stream=True, timeout=API_TIMEOUT)` **单次无重试**；不读 `finish_reason`，回答被单次长度上限截断时前端毫无提示。

**改后**：
- `generate()` 内 `for attempt in (0, 1)`，**仅在还没有向下游吐字节前**重试（吐了字节就不能重试，否则前端会收到重复内容）；5xx 与连接异常重试，`< 500` 直接失败；间隔 `time.sleep(0.8)`。
- 错误分类：`timeout` / `conn` / `http` 三种，各自给不同用户文案。
- 流内解析取 `choice = obj["choices"][0]` 并记录 `finish_reason`；结束时若为 `"length"`，最终 payload 带 `{"truncated": True, "hint": "..."}`，前端在气泡下方插一行 `✂️ 回答达到单次长度上限被截断，可以追问「接着说」让我继续。`

**对实际使用的影响**：
- 上游偶发 502/超时时，用户不再直接看到错误，重试一次多半就过了。
- 长回答被截断时**用户能知道**，而不是以为模型说到一半停了。

---

### E30（补充）`novel-reader-api` 保留但标废弃

见 D30。**没有物理删除**，因为 `data.json` 里有历史数据。

---

## 四、按角色看：谁能感觉到什么

| 角色 | 能感觉到的变化 |
|---|---|
| **普通读者** | 浏览时切标签页回来不再卡一下；别人发评论时页面不再整体闪；（如果评论多）评论加载更快。**看不到**任何功能上的变化或丢失。 |
| **作者（编辑页）** | 保存后不再出现「别人页面卡一下」；两台电脑同时新建作品不会互相覆盖；编辑页轮询从每分钟 9 次降到 3 次。 |
| **被授予「全部作品权」的作者** | **真的能编辑别人的作品了**（以前点了会被 403）。 |
| **站长（后台）** | 多了一个真正生效的「授权/收回全部作品」按钮；评分开关（从来没生效过）已移除；dashboard 里历史游客评分标注为「历史终端记录」。 |
| **用 AI 问答的人** | 问结局、伏笔、章末转折——**能答了**；问书里没有的情节——**不再编了**；回答被截断时**会提示**；上游抖动时**自动重试**。 |
| **运维/部署** | 五个应用端口默认值都对得上 nginx；四个探活端点统一；依赖有版本上限；部署脚本换电脑能跑；nginx 加子应用只需 include 一行。 |

**没有任何用户会失去什么**：这一轮没有删功能、没有改权限模型（除了把已有开关接通）、没有动数据库结构、不需要重新登录。

---

## 五、验证记录

### 测试套件

| 套件 | 项数 | 结果 |
|---|---|---|
| `_tmp_test/smoke_cde.py`（源码级：断言改写落地、无残留旧调用） | 89 | 全部通过 |
| `_tmp_test/smoke_cde_func.py`（功能级：真 import、真调函数） | 50 | 全部通过 |
| `_tmp_test/smoke_boot.py`（四个服务真的能起来 + 关键路由） | 38 | 全部通过 |

### 关键实测数据

| 项目 | 改前 | 改后 |
|---|---|---|
| `data_version()` 单次 | 14.05 ms | 0.143 ms（98.5 倍） |
| 100 终端轮询 CPU | 70 ms/s | 0.7 ms/s |
| 接龙列表 SQL 条数（20 部） | 100 | 5（4.3 倍） |
| 12 人房间 `/state` 请求 | 720 次/分 | 288 次/分 |
| 《夏之妖》章末可见 | 5/22 | 22/22 |
| 《不可幸之死·前传》章末可见 | 1/13 | 13/13 |
| 阅读页轮询 | 6 次/分 | 3 次/分（15s 折叠） |
| 编辑页轮询 | 9 次/分 | 3 次/分 |

### 语法检查

- 8 个 Python 文件 `ast.parse` 全部通过
- 5 个 JS 文件 `node --check` 全部 `exit 0`

### 静态白名单实测

`/` 200、`/edit.html` 200、`/index.html` 308（跳 `/`）、`/_zipdir.js` 404、`/DEPLOY-README.md` 404、`/assets/app.js` 200、`/assets/style.css` 200、`/assets/content/imp-妄想症.json` 200、`/assets/whatever.txt` 404、`/assets/content/a/b.json` 404、`/assets/covers/.hidden.jpg` 404、`/data.json` 404、`/accounts.json` 404、`/.secret_key` 404。

---

## 六、这一轮又发现并修掉的 6 个「改到表面」的问题

写测试的过程本身就是审查。以下 6 个是**改动做完后，测试证明没做到位**的地方：

1. **`build_fulltext_block` 的 `ValueError`**：`LIBRARY["books"].index(book)` 在书目被 `OPGIRL_LIBRARY_PATH` 合并后会失配，直接让整个 `/api/chat` 500。改为先取 `book.get("bi")`，异常时降级为不做定向检索。
2. **`truncHint` 未声明**：前端加了引用却没加 `let truncHint = "";`，会在截断时抛 `ReferenceError`。
3. **测试夹具的协议结构**：`agreement_accepted()` 要求 `{"version": "..."}` 结构并与 `agreement_version()` 比对，我一开始写成字符串 `"v1"`，导致 `can_edit_work` 全返回 False —— 这是夹具问题，不是代码问题，但暴露了「协议字段结构在文档里没写清」。
4. **测试夹具的书目字段**：`_book_chars` 用 `ch["text"]`、catalog 需要 `intro/author/status/tags` 四个键，夹具缺一个就 `KeyError`。
5. **`smoke_cde.py` 误报一堆**：多处修复刻意在注释里写旧实现做对照（`text[:per]`、`acc + [nodes[nid]]`），断言必须跑在**去注释**的文本上。而 `tokenize` 重新拼接会把 `def foo()` 变成 `def foo ( )`，必须用「按位置涂白」而不是「按 token 拼接」。
6. **tag-battle 会话绑定被自己的兼容分支绕过**（B 组遗留）：`_resolve_player` 里留的「兼容旧前端」分支等于「知道 8 位 player_id 就能绑定成对方」。冒烟测试发现第三方无会话读状态返回 200，已删除该分支。

---

## 七、还没修 / 刻意不修的

这一轮修完 C/D/E 三组后，仍有以下几项**未动**，都是需要更大决策或超出「修 bug」范畴的：

| 项 | 为什么不动 |
|---|---|
| **novel-reader 单进程 + 全局 `LOCK`** | 这是 A/B 组遗留。改成多进程需要把「整份 JSON 重写」换成数据库或文件锁，是重构级改动，不是修 bug。当前单进程能承载现有流量。 |
| **`/api/data` 仍全量下发目录（30.7 KB）** | 目录本身只有 30 KB，且首屏需要一次拿全。真正的问题（评论混进版本号）已在 C19 修掉。要进一步优化得做分页 + 增量，收益/风险比不划算。 |
| **评论仍全量内嵌在 `/api/data` 里** | 首屏需要一次性拿到评论才能在详情页正确渲染。改成分开后详情页要多一次往返。当前评论量（0 条）下不值得。 |
| **无 CSRF token 体系** | A 组已加的 `_same_origin()` 覆盖了写接口。完整 CSRF token 需要改所有表单和 fetch，收益低于成本。 |
| **`accounts.json` 里仍有历史 `.bak-*`** | 线上有大量 `.bak-*` 备份文件（10379 B vs 仓库 6324 B）。清理需要先确认哪些还有用，属于运维动作而非代码修改。 |
| **`.secret_key` 仍在 git 历史里** | A 组已把文件移出跟踪并把密钥改成环境变量优先。但**历史提交里的旧密钥仍可被任何人 checkout 到**。要彻底清除需要 `filter-repo` 重写历史——会改变所有 commit hash，需要协调所有克隆。 |
| **`tag-battle` 房间不持久化** | 内存态房间重启即清空（A/B 组已加 TTL 与锁）。改成 Redis/SQLite 是架构级改动。当前重启只是丢掉正在进行的局，可接受。 |
| **服务端不净化作品 `title`/`author`** | A 组已在前端做了统一转义出口（`html()`/`attr()`/`safeUrl()`）。服务端净化是纵深防御，需要同步改保存链路与迁移历史数据。 |
| **`requirements.txt` 无锁文件/hash** | 已加上限。要生成 `pip-compile` 锁文件需要确定目标 Python 版本与部署流程，属于工程决策。 |

---

## 八、上线前必做

这一轮的改动**大部分不需要额外配置**，但有 3 件必须做：

1. **重启四个服务 + reload nginx**（模板缓存与静态资源版本号已 bump，不重启不生效）：
   ```bash
   systemctl restart novel-reader tag-battle story-relay ai-qa-assistant
   nginx -t && systemctl reload nginx
   ```
   注意 `novel-reader` 的 nginx 配置里新增了 `include /etc/nginx/snippets/op-proxy.conf`，**这个文件必须先传上去**，否则 `nginx -t` 会失败。

2. **确认 `/assets/content/*.json` 可访问**（E45 白名单收紧最大的风险点）：随便挑一个中文 id 的作品，打开阅读页确认正文能加载。

3. **确认后台「授权全部作品」按钮行为**（D26 首次真正生效）：如果之前有人被点过这个按钮，**现在他会突然拥有全站作品的编辑权**——上线前先查一遍 `accounts.json` 里有没有 `"allWorks": true`。

```bash
# 检查是否有人持有 allWorks
python3 -c "import json;d=json.load(open('/var/lib/novel-reader/accounts.json'));print([k for k,v in d.items() if v.get('allWorks')])"
```

要提交的话：

```bash
cd C:\AA-User-flies\Info_新建文件夹\vibe\op文学社\opliterature-deploy
git add -A
git commit -m "perf(reader)+fix(ai-qa)+chore(deploy): C/D/E 三组修复"
git push
```

---

## 九、逐条对照（首轮编号 → 状态）

| 编号 | 问题 | 状态 |
|---|---|---|
| 18 | `data_version()` 全量 md5 | ✅ 改为 stat 指纹，98.5 倍 |
| 19 | 评论混进目录版本号 | ✅ 拆成两个版本号 + `/api/comments` |
| 20 | tag-battle 1 秒轮询 | ✅ 2.5 秒 + 后台暂停 + 本地插值 |
| 21 | 整本注入按章均分只留开头 | ✅ 首末章优先 + 62/38 开头结尾 |
| 22 | 40000 字上限整本重发 | ⚠️ 上限保留（花费考量），分配策略已改 |
| 23 | story-relay 列表 N+1 + DFS 复制 | ✅ 批量 SQL + append/reverse + 回溯 |
| 24 | `contexts.json` 每条整文件重写 + html 不裁剪 | ✅ html 已截断；整文件重写有锁保护（A/B 已修） |
| 25 | 作者归属用笔名字符串 | ✅ 已加笔名唯一校验（A 组） |
| 26 | `allWorks` 半死字段 | ✅ 接通，后台按钮真正生效 |
| 27 | 四个 deviceId 死字段 + `enroll_active` | ✅ 全部删除 |
| 28 | 评分双轨残留 + `RATING_OPEN` 死开关 | ✅ 开关移除，历史记录改标签 |
| 29 | `ADMIN_TOKEN` 死代码 | ✅ 已删（A 组） |
| 30 | `novel-reader-api` 第二套数据源 | ✅ 标 DEPRECATED + 删除指引（未物理删） |
| 31 | 两套 HTML 净化器 | ✅ 加同步约定 + 一致性测试 |
| 32 | `_safe_id` 只挡 `/` 和 `..` | ✅ 已加固（A 组） |
| 33 | 作品 id 用毫秒时间戳 | ✅ 加随机后缀 |
| 34 | 零命中授权编造 | ✅ 改为「不要编造」 |
| 35 | `find_book` 排除 3 字书名 | ✅ 门槛降到 2，单字只认书名号 |
| 36 | 端口默认与 nginx 不一致 | ✅ 四个应用全部对齐，novel-reader 可配置 |
| 37 | 四种健康检查写法 | ✅ 统一 `{status, service}`，主站新增 `/health` |
| 38 | systemd unit 只进 2/5 | ✅ 已补（A/B 组） |
| 39 | novel-reader.service Description 8082 | ✅ 已修（A/B 组） |
| 40 | deploy.sh 硬编码私钥 + 关主机校验 | ✅ 环境变量 + `accept-new` + 私钥检查 |
| 41 | tag-battle deploy.sh 未排除 `_*test*` | ✅ 已排除（A/B 组） |
| 42 | 日志两样命运 | ✅ 已统一（A/B 组） |
| 43 | nginx 一个 location 一个孤岛 | ✅ 抽 `snippets/op-proxy.conf`，6 处 include |
| 44 | 前端反复拉同一接口 | ✅ 降频 + 节流 + 后台暂停 + 合并定时器 |
| 45 | `_zipdir.js` 在外白名单 + `assets/` 全放行 | ✅ 显式清单 + 二次穿越校验 |
| 46 | ai-qa 死代码与 README 漂移 | ✅ 删 4 个死函数；README 已纠偏 |
| 47 | requirements 无上限/无锁文件 | ✅ 五个文件全部加上限 + 补 `flask-compress` |
| 48 | 上下文 TTL 只在启动跑一次 | ✅ 已修（A/B 组） |
| 49 | 上游失败无重试、不读 finish_reason | ✅ 重试 1 次 + 截断提示 |
| 50 | `/api/context/clear` 无 CSRF | ✅ 已加 `_same_origin()`（A/B 组） |
