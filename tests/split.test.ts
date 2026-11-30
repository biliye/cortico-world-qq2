/**
 * 拆句器的边界。这里钉的都是「她真会写出来的样子」,以及几种不能拆错的东西
 * (网址、方括号标记、中文引号收尾)。
 */
import { describe, expect, it } from 'vitest';
import { splitForSending } from '../src/split.ts';

const opts = { maxChunks: 6 };

/** 他给的那段真实草稿(她写回复的习惯:段落之间空行)。 */
const HIS_EXAMPLE = [
  '落了。',
  '',
  '09:00 那条节律改成了：切专注 + 当场挂一条 40 分钟后的提醒。到点我看一眼，热就续、静就切回攒批。',
  '',
  '今天这条已经补上了，10:12 响。',
].join('\n');

describe('splitForSending', () => {
  it('他给的那段:空行分段 + 句号断句,4 条', () => {
    expect(splitForSending(HIS_EXAMPLE, opts)).toEqual([
      '落了。',
      '09:00 那条节律改成了：切专注 + 当场挂一条 40 分钟后的提醒。',
      '到点我看一眼，热就续、静就切回攒批。',
      '今天这条已经补上了，10:12 响。',
    ]);
  });

  it('单句(哪怕很长)不拆:拆句不该制造气泡', () => {
    const one = '我把她那条 40 分钟的提醒挂上了，到点看一眼再决定续还是切回攒批，先跟你说一声。';
    expect(splitForSending(one, opts)).toEqual([one]);
  });

  it('问号与叹号也算句末(含半角,但半角要后面跟空白或结尾)', () => {
    expect(splitForSending('在吗？我看一眼。好！', opts)).toEqual(['在吗？', '我看一眼。', '好！']);
    expect(splitForSending('在吗? 我看一眼。好!', opts)).toEqual(['在吗?', '我看一眼。', '好!']);
  });

  it('半角 ?/! 后面紧跟着字时不断句:那是网址的参数,不是句末', () => {
    const one = '真的吗?那就这样!';
    expect(splitForSending(one, opts)).toEqual([one]);
  });

  it('逗号与分号不拆:它们是同一句里的停顿', () => {
    const one = '我先看一眼，热就续；静就切回攒批。';
    expect(splitForSending(one, opts)).toEqual([one]);
  });

  it('ASCII 句点与查询串里的 ? 都不会把网址拆碎', () => {
    const one = '网址是 https://a.b.example/c?x=1.5 记一下。';
    expect(splitForSending(one, opts)).toEqual(['网址是 https://a.b.example/c?x=1.5 记一下。']);
  });

  it('没有句末标点时按换行拆(她分行写就是在分段)', () => {
    expect(splitForSending('第一行\n第二行\n\n第三行', opts)).toEqual(['第一行', '第二行', '第三行']);
  });

  it('方括号标记里的标点不算断句:图片行的省略号不会把标记劈开', () => {
    const one = '看看这个 [图片 IMG-3 42KB;与 IMG-1 是同一份文件…] 再说。';
    expect(splitForSending(one, opts)).toEqual([one]);
  });

  it('断句点后面的收尾引号跟着这一句走', () => {
    expect(splitForSending('他说“走了。”我也走了。', opts)).toEqual(['他说“走了。”', '我也走了。']);
  });

  it('省略号是断句点,连续两个算一次(不拆成两个气泡)', () => {
    expect(splitForSending('嗯……好。', opts)).toEqual(['嗯……', '好。']);
  });

  it('CRLF 当换行', () => {
    expect(splitForSending('落了。\r\n\r\n补上了。', opts)).toEqual(['落了。', '补上了。']);
  });

  it('空白与空串不产出气泡', () => {
    expect(splitForSending('   \n\n  ', opts)).toEqual([]);
    expect(splitForSending('', opts)).toEqual([]);
  });

  it('超过上限:前 max-1 条照发,剩下的并成最后一条(换行接回,保住分段)', () => {
    const text = '一。二。三。四。五。六。七。八。';
    const out = splitForSending(text, { maxChunks: 6 });
    expect(out).toHaveLength(6);
    expect(out.slice(0, 5)).toEqual(['一。', '二。', '三。', '四。', '五。']);
    expect(out[5]).toBe('六。\n七。\n八。');
  });

  it('上限为 1 时整段并成一条', () => {
    expect(splitForSending('一。二。', { maxChunks: 1 })).toEqual(['一。\n二。']);
  });
});

describe('按分隔符拆分', () => {
  it('只按 /n 拆，保留段内标点和真正的换行', () => {
    expect(splitForSending('收到！我去看看。\r\n现在出门。/n晚点回你。', { ...opts, delimiter: '/n' }))
      .toEqual(['收到！我去看看。\r\n现在出门。', '晚点回你。']);
  });

  it('自定义字符串按字面匹配，忽略连续、开头和结尾的空段', () => {
    expect(splitForSending('||| 一 ||| ||| 二 |||', { ...opts, delimiter: '|||' })).toEqual(['一', '二']);
    expect(splitForSending('一Aa二AA三', { ...opts, delimiter: 'Aa' })).toEqual(['一', '二AA三']);
  });

  it('保护链接和表情标记，链接以空白或中文句读结束后仍可拆分', () => {
    const url = 'https://example.com/news?q=/n';
    const face = '[表情包:/n.png]';
    expect(splitForSending('见 ' + url + '。/n' + face + '/n下次聊', { ...opts, delimiter: '/n' }))
      .toEqual(['见 ' + url + '。', face, '下次聊']);
    expect(splitForSending(url + ' /n下次聊', { ...opts, delimiter: '/n' }))
      .toEqual([url, '下次聊']);
  });

  it('用真实换行作分隔符时兼容 CRLF，保留段内句末标点', () => {
    expect(splitForSending('一。二！\r\n\r\n三？四。', { ...opts, delimiter: '\n' }))
      .toEqual(['一。二！', '三？四。']);
  });

  it.each([
    'https://example.com/wiki/Guide_(topic)/news',
    'https://example.com/wiki/part)/news',
    'https://[2001:db8::1]/news',
    'https://example.com/wiki/指南：/news',
    'https://example.com/wiki/章节。更新？甲，乙/news',
  ])('保留网址 %s 里的 /n，只在链接外拆分', (url) => {
    expect(splitForSending('看 ' + url + ' /n再聊', { ...opts, delimiter: '/n' }))
      .toEqual(['看 ' + url, '再聊']);
  });

  it.each([
    'https://example.com/wiki/指南。/news',
    'https://example.com/wiki/指南。/n章节',
    'https://example.com/wiki/指南，甲乙/n章节',
    'https://example.com/wiki/指南。/n章节?topic=甲，乙&next=/news#note',
    'www.example.com/wiki/指南。/news',
  ])('空白分隔符优先，完整保留 %s', (url) => {
    expect(splitForSending(url + '\t /n后文/n第三条', { ...opts, delimiter: '/n' }))
      .toEqual([url, '后文', '第三条']);
  });

  it('没有显式分隔时保留看起来仍是网址路径的 /news', () => {
    const url = 'https://example.com/wiki/指南。/news';
    expect(splitForSending(url, { ...opts, delimiter: '/n' })).toEqual([url]);
  });

  it.each([' ', '\t', '\r\n', '　'])('裸链接后有空白 %j 时正文可以直接继续', (space) => {
    const url = 'https://example.com/wiki/指南。/n章节';
    const draft = url + space + '先看说明';
    expect(splitForSending(draft, { ...opts, delimiter: '/n' })).toEqual([draft]);
    expect(splitForSending(draft + '/n再聊/n下次见', { ...opts, delimiter: '/n' }))
      .toEqual([draft, '再聊', '下次见']);
  });

  it('自定义分隔符也用空白确定裸链接的末尾', () => {
    const draft = 'www.example.com/wiki/指南。|||章节 See the guide';
    expect(splitForSending(draft + '|||Bye', { ...opts, delimiter: '|||' })).toEqual([draft, 'Bye']);
  });

  it('包裹符优先于链接和后文之间的空白', () => {
    const link = "'https://example.com/wiki/O'Reilly。/n章节'";
    expect(splitForSending(link + '/n再聊 明天见', { ...opts, delimiter: '/n' }))
      .toEqual([link, '再聊 明天见']);
    expect(splitForSending(link + '先看说明/n再聊 明天见', { ...opts, delimiter: '/n' }))
      .toEqual([link + '先看说明', '再聊 明天见']);
    const withApostrophe = "'https://example.com/wiki/O'中文。/n章节'";
    expect(splitForSending(withApostrophe + '/n再聊 明天见', { ...opts, delimiter: '/n' }))
      .toEqual([withApostrophe, '再聊 明天见']);
  });

  it.each([
    ['<', '>'],
    ['[指南](', ')'],
    ['"', '"'],
    ["'", "'"],
    ['《', '》'],
    ['「', '」'],
    ['（', '）'],
  ])('优先用 %s 和 %s 确定明确包裹的网址范围', (open, close) => {
    const link = open + 'https://example.com/wiki/指南。/n章节' + close;
    expect(splitForSending(link + '/n后文', { ...opts, delimiter: '/n' }))
      .toEqual([link, '后文']);
  });

  it('自定义分隔符也优先使用明确的链接边界', () => {
    const url = 'https://example.com/wiki/指南。|||章节';
    expect(splitForSending(url + ' |||后文', { ...opts, delimiter: '|||' }))
      .toEqual([url, '后文']);
    expect(splitForSending('https://example.com/docs，先看说明|||后文', { ...opts, delimiter: '|||' }))
      .toEqual(['https://example.com/docs，先看说明', '后文']);
  });

  it('Markdown 链接的外层括号仍是网址的边界', () => {
    const link = '[指南](https://example.com/wiki/Guide_(topic)/news)';
    expect(splitForSending(link + '/n再聊', { ...opts, delimiter: '/n' }))
      .toEqual([link, '再聊']);
  });

  it('区分网址路径内的撇号和外层单引号', () => {
    const link = "'https://example.com/wiki/O'Reilly/news'";
    expect(splitForSending(link + '/n再聊', { ...opts, delimiter: '/n' })).toEqual([link, '再聊']);
  });

  it.each(['[表情包:/n.png]', '[CQ:image,file=/n.png]'])('保护紧贴网址的标记 %s', (marker) => {
    const first = 'https://example.com' + marker;
    expect(splitForSending(first + '/n再聊', { ...opts, delimiter: '/n' })).toEqual([first, '再聊']);
  });

  it('紧贴网址的表情标记也给出明确的链接边界', () => {
    const first = 'https://example.com/wiki/指南。/n章节[表情:微笑]';
    expect(splitForSending(first + '/n后文', { ...opts, delimiter: '/n' })).toEqual([first, '后文']);
  });

  it('空格能消除 ASCII 后文和网址路径之间的歧义', () => {
    const url = 'https://example.com/wiki/指南。/news';
    expect(splitForSending(url + ' /nSee you/nBye', { ...opts, delimiter: '/n' }))
      .toEqual([url, 'See you', 'Bye']);
  });

  it('只剩空段时不生成消息，超出上限的段用换行合并', () => {
    expect(splitForSending(' /n /n ', { ...opts, delimiter: '/n' })).toEqual([]);
    expect(splitForSending('一/n二/n三', { maxChunks: 2, delimiter: '/n' })).toEqual(['一', '二\n三']);
  });
});
