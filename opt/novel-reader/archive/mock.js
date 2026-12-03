/* ------------------------------------------------------------------
   演示数据层（静态前端阶段）

   这两个栏目最终要接的是两个独立服务：
     · OP娘   → opt/ai-qa-assistant（Flask，SSE 流式回复）
     · 故事接龙 → opt/story-relay（Flask，节点树 + 分叉）

   在服务接通之前，本文件提供一份完全本地的数据与一口「假的 OP娘」。
   接真实接口时，只需要把 window.OPMOCK.relays 换成 GET /api/relays 的
   返回、把 OPMOCK.reply() 换成 SSE 请求即可，UI 层（opgirl.js / relay.js）
   不用动。
   ------------------------------------------------------------------ */
(function () {
  'use strict';

  /* ================================================================
     一、故事接龙
     ================================================================ */

  var RELAYS = [
    {
      id: 'wu-hai-you-chai',
      title: '雾海邮差',
      host: '林间',
      tags: ['城市怪谈', '书信', '雾'],
      status: 'open',
      lead: '雾港的邮局只在退潮时开门。一封信没有寄件人，信封里装着一小撮白色的沙——于是三个人开始追问它该送到哪里去。',
      workId: 'user-mujd6dck',
      created: '2026-11-02',
      updated: '2026-11-15',
      nodes: [
        { id: 'n1', parent: null, author: '林间', time: '11.02 21:40', title: '第一封信', paras: [
          '雾港的邮局只在退潮时开门。我第一次去，是因为住址被房东写错了一个字，所有的信都堆在柜台上等人认领。',
          '柜台最上面压着一封没有寄件人的信，牛皮纸发潮，边角卷起。我拆开看，里面没有信纸，只有一小撮白色的沙。信封背面用铅笔写着一行字：请交给看得见的人。'
        ] },
        { id: 'n2', parent: 'n1', author: '沈迟', time: '11.03 09:12', title: '收信人是灯塔', paras: [
          '看得见的，是灯塔。',
          '雾港的灯塔已经停用十七年，守塔人搬走的时候，把钥匙埋在第七级台阶下面。这件事只有邮局的老职员知道，因为他就是那个守塔人。'
        ] },
        { id: 'n3', parent: 'n2', author: '林间', time: '11.04 22:05', title: '第七级台阶', paras: [
          '台阶在涨潮时会被淹掉一半，我们等到退潮才动手。土是湿的，挖起来有海藻的腥味。铁盒里除了钥匙，还有一本没写完的航海日志。',
          '日志最后一页写着：如果有一天沙被寄回来了，说明海把它还给了岸。'
        ] },
        { id: 'n4', parent: 'n3', author: '阿弋', time: '11.06 14:20', title: '沙是咸的', paras: [
          '我把那撮沙舔了一下。别问我为什么，我就是想知道它是不是真的从海里来的。',
          '是咸的。可是雾港的沙从来不咸，风把盐都吹到对岸去了。'
        ] },
        { id: 'n5', parent: 'n3', author: '沈迟', time: '11.07 19:33', title: '另一种走法', paras: [
          '先别急着开灯塔。我们连谁寄的信都还不知道。',
          '邮戳模糊，但还能看出一个日期：十七年前的今天。那一年守塔人离开，灯塔熄灯，而信是那天寄出的。'
        ] },
        { id: 'n6', parent: 'n4', author: '林间', time: '11.09 23:58', title: '雾里的钟', paras: [
          '那天夜里的雾很厚，灯塔的钟在没有人的时候响了一声。我们三个同时停下脚步。',
          '钟声是从水里来的，闷闷的，像有人在海底敲一块铁。'
        ] },
        { id: 'n7', parent: 'n6', author: '阿弋', time: '11.12 08:15', title: '潮汐回信', paras: [
          '我们把沙倒回海里，写信的人会收到吗？',
          '第二天，邮局的柜台上又出现了一封同样的信。这次信封里不是沙，是一枚生了锈的钥匙。'
        ] },
        { id: 'n8', parent: 'n7', author: '沈迟', time: '11.15 02:40', title: '最后一班邮差', paras: [
          '开灯的那一刻，整片雾都变成了暖黄色。海面上漂浮着许多发光的东西，像被折起来的信。',
          '我没有找到寄信的人。但我知道，明天退潮的时候，邮局会照常开门。'
        ] }
      ]
    },
    {
      id: 'shao-nv-ling-yi-ge-jie-ju',
      title: '少女骑士病 · 另一个结局',
      host: '佚名',
      tags: ['同人续写', '百合', '校园'],
      status: 'closed',
      lead: '从风间奏那封没有寄出的信开始，重走一遍那条通向黑土和残雪的路。已收束。',
      workId: 'shao-nv-qi-shi-bing',
      created: '2026-11-10',
      updated: '2026-11-18',
      nodes: [
        { id: 'n1', parent: null, author: '佚名', time: '11.10 20:00', title: '风间奏没有寄出的信', paras: [
          '信写在一张作业本撕下来的纸上，折了三折，塞进《文学箱庭》的第三页。亚伦娜要是翻到那里，就会看见。',
          '可她没有翻。她把书合上，像合上一扇不会开的窗。'
        ] },
        { id: 'n2', parent: 'n1', author: '白鸦', time: '11.11 21:30', title: '围墙上多了一行字', paras: [
          '第二天，围墙上多了一行粉笔字：骑士不会在春天生病。',
          '字迹是风间奏的。她写完就走了，粉笔灰落了一地，像很小的雪。'
        ] },
        { id: 'n3', parent: 'n2', author: '佚名', time: '11.12 19:45', title: '亚伦娜的第二次出界', paras: [
          '马车第二次驶出皇室地界的时候，亚伦娜没有带随从。她把那本《文学箱庭》放在膝上，一路翻到第三个折角。',
          '信还在。沙也还在。'
        ] },
        { id: 'n4', parent: 'n3', author: '白鸦', time: '11.14 23:10', title: '如果骑士先开口', paras: [
          '如果骑士先开口，故事会不会更容易一点？',
          '她站在残雪里，说她其实一直看得见。看得见灰白色黑土的尽头，也看得见那个总把视线移开的人。'
        ] },
        { id: 'n5', parent: 'n3', author: '林间', time: '11.15 10:22', title: '雪落在剑鞘上', paras: [
          '剑出鞘的时候没有声音。雪落在剑鞘上，也没有声音。',
          '她们谁都没有说话。远处教堂的钟敲了三下，春天就这样过去了。'
        ] },
        { id: 'n6', parent: 'n4', author: '佚名', time: '11.18 22:02', title: '尾声之前', paras: [
          '故事到这里就该结束了。可是我想让她们再走一段。',
          '就走到马车看不见的地方为止。'
        ] }
      ]
    },
    {
      id: 'shu-dian-da-yang-zhi-hou',
      title: '书店打烊之后',
      host: 'OP娘',
      tags: ['元叙事', '书店', '夜'],
      status: 'open',
      lead: '凌晨两点，店里来了一个没有借书证的客人。他问：《少女骑士病》最后一页之后，发生了什么？',
      workId: null,
      created: '2026-11-20',
      updated: '2026-11-27',
      nodes: [
        { id: 'n1', parent: null, author: 'OP娘', time: '11.20 02:00', title: '02:00 的顾客', paras: [
          '打烊之后，我通常会把灯留一盏。不是为了等谁，只是书架在黑暗里排得太整齐，像没有人读过。',
          '今天那盏灯照到一个客人。他没有借书证，也没有影子。'
        ] },
        { id: 'n2', parent: 'n1', author: '阿弋', time: '11.21 01:15', title: '第三排书架', paras: [
          '他说他要找一本书，书脊是白的，作者的名字他忘了。',
          '第三排书架最里面，确实有一本白书脊的书。我抽出来的时候，灰在光里浮了很久。'
        ] },
        { id: 'n3', parent: 'n2', author: '沈迟', time: '11.22 23:40', title: '借书证没有名字', paras: [
          '借书证上该写名字的地方是空的。他递过来的时候，我注意到他的手指有一点点透明。',
          '「不用登记。」他说，「我只是想确认它还在这里。」'
        ] },
        { id: 'n4', parent: 'n3', author: 'OP娘', time: '11.23 02:30', title: '书脊上的折痕', paras: [
          '那本书被翻过很多次，折痕在同一个位置。我认得那个折法——先把角压平，再往回折一次。',
          '整个店里，只有一个人这样折书。'
        ] },
        { id: 'n5', parent: 'n4', author: '林间', time: '11.24 00:05', title: '雨夜还书', paras: [
          '他走的时候在下雨。他没有伞，也没有淋湿。',
          '第二天早上，柜台上多了一本白书脊的书，扉页多了一行字：谢谢你替我留着。'
        ] },
        { id: 'n6', parent: 'n3', author: '佚名', time: '11.25 03:12', title: '关于那本不存在的书', paras: [
          '我查了库存。那本书从来没有入过库，编号是空的。',
          '可它确实在第三排书架的最里面，而且被人读过。'
        ] },
        { id: 'n7', parent: 'n6', author: '阿弋', time: '11.27 01:58', title: '打烊时间延后十分钟', paras: [
          '从那天起，我把打烊时间延后了十分钟。',
          '不为别的，只是想看看灯亮着的时候，会不会还有人推门进来。'
        ] }
      ]
    },
    {
      id: 'can-zi-bu-yi',
      title: '残滓 · 补遗',
      host: '忧黎',
      tags: ['原作补遗', '实验', '碎片'],
      status: 'open',
      lead: '被删掉的段落自己长回来了。作者本人也很为难。',
      workId: 'user-mwrw2im1-cj5lse',
      created: '2026-11-05',
      updated: '2026-11-19',
      nodes: [
        { id: 'n1', parent: null, author: '忧黎', time: '11.05 18:30', title: '被删掉的那一段', paras: [
          '这段原本在第三章和第四章之间，后来被我整段删了。',
          '删掉的理由很充分：它解释得太清楚。但我现在有点后悔。'
        ] },
        { id: 'n2', parent: 'n1', author: '白鸦', time: '11.08 20:11', title: '他们说残滓不该有名字', paras: [
          '残滓是剩下的东西，剩下的东西不需要名字。',
          '可我还是想给它一个。就叫它「还没说完」。'
        ] },
        { id: 'n3', parent: 'n2', author: '忧黎', time: '11.13 22:47', title: '补遗 · 一', paras: [
          '那天下午的光是斜的，落在桌角，像一块没有擦干净的污渍。',
          '他坐在那里很久，久到杯子里的水都凉了。他想的其实是另一件事，一件和这间屋子没有关系的事。'
        ] },
        { id: 'n4', parent: 'n2', author: '沈迟', time: '11.16 19:20', title: '另一种补遗', paras: [
          '如果补遗只是把删掉的东西放回去，那它就不算补遗，只算还原。',
          '真正的补遗应该写那些原本就不可能被写下的部分。'
        ] },
        { id: 'n5', parent: 'n3', author: '忧黎', time: '11.19 23:05', title: '补遗 · 二', paras: [
          '他后来还是走了。走之前把杯子放回原处，杯底留下一圈水印。',
          '很多年以后，那圈水印还在。没有人知道它为什么没有干。'
        ] }
      ]
    }
  ];

  /* ================================================================
     二、OP娘 的本地应答
     ================================================================ */

  var QUICK_PROMPTS = [
    '《少女骑士病》讲的是什么？',
    '推荐一部安静的短篇',
    '店里现在有几本书？',
    '故事接龙也能问你吗？'
  ];

  function pick(list, seed) {
    return list[Math.abs(seed) % list.length];
  }

  function fmtWorks(works) {
    if (!works || !works.length) return [];
    return works;
  }

  function describeWork(w) {
    var bits = [];
    bits.push('《' + w.title + '》，' + w.author + ' 写的那本。');
    if (w.slogan) bits.push(w.slogan);
    if (w.chaps) bits.push('一共 ' + w.chaps + ' 章，' + (w.chars || '') + '字。');
    if (w.desc) {
      var d = w.desc.replace(/\s+/g, ' ');
      if (d.length > 72) d = d.slice(0, 72) + '……';
      bits.push(d);
    }
    return bits.join('');
  }

  /**
   * 生成一条 OP娘 的回复。
   * @param {string} text 访客的话
   * @param {{works: Array}} ctx 当前书架（来自主站目录）
   */
  function reply(text, ctx) {
    var q = String(text || '').trim();
    var works = fmtWorks((ctx && ctx.works) || []);
    var seed = q.length * 7 + (q.charCodeAt(0) || 0);
    var self = this;

    if (!q) return '在的。想聊哪一本？';

    /* 1. 明确提到书名 */
    var hit = null;
    for (var i = 0; i < works.length; i += 1) {
      var w = works[i];
      if (q.indexOf('《' + w.title + '》') >= 0 || q.indexOf(w.title) >= 0) { hit = w; break; }
    }
    if (hit) {
      var body = describeWork(hit);
      if (hit.status === 'finished') body += '这本已经完结了，可以一口气读完。';
      else body += '这本还在连载，最新章节我还没读熟。';
      return {
        text: body,
        work: hit.id
      };
    }

    /* 2. 问作者 */
    if (/Saruma|作者|谁写/.test(q)) {
      var authors = {};
      works.forEach(function (w) { authors[w.author] = (authors[w.author] || 0) + 1; });
      var names = Object.keys(authors).slice(0, 4).join('、');
      return '店里现在的作者有 ' + names + '。写得最多的是 Saruma，' + (authors['Saruma'] || 0) + ' 本。';
    }

    /* 3. 问数量 / 书店 */
    if (/几本|多少|库存|书店/.test(q)) {
      return '现在架上有 ' + works.length + ' 本，短篇和连载都有。你要是不知道从哪本开始，我可以按心情给你挑。';
    }

    /* 4. 求推荐 */
    if (/推荐|随便|挑一本|看什么/.test(q)) {
      if (/安静|短|夜里|睡前/.test(q)) {
        var shorty = works.filter(function (w) { return (w.chaps || 0) <= 4; });
        var s = shorty.length ? pick(shorty, seed) : pick(works, seed);
        return { text: '那就《' + s.title + '》。不长，适合一个晚上读完。读完了可以回来告诉我结尾那句好不好。', work: s.id };
      }
      var r = pick(works, seed);
      return { text: '《' + r.title + '》吧，' + (r.meta || '原创') + '。这本是我最近放在最外面的一本，读过的人不多。', work: r.id };
    }

    /* 5. 问接龙 */
    if (/接龙|接力|续写/.test(q)) {
      return '接龙是另一间屋子。四条线还开着，最热闹的是《雾海邮差》。你写完一段，下一个人可以接着你的写，也可以从别的地方分叉出去。';
    }

    /* 6. 寒暄 */
    if (/你好|在吗|hello|hi/i.test(q)) {
      return '在的。灯还亮着，书还摊在桌上。想问什么？';
    }

    /* 7. 兜底 */
    return pick([
      '这个问题我得翻翻书。你可以先告诉我，是想找某一本，还是想让我随便说点什么。',
      '店里太安静了，你说话我能听见。不过这个我确实不确定——要不换个问法，或者直接点一本书名？',
      '我把这句话记在便签上了。等我把手上的这本读完，再来回答你。'
    ], seed);
  }

  window.OPMOCK = {
    relays: RELAYS,
    quickPrompts: QUICK_PROMPTS,
    reply: reply,
    demo: true
  };
})();