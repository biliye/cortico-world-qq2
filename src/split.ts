/**
 * 发送前的自动拆句。
 *
 * 她写草稿的习惯是一整段(句号连句号、段落之间空行),到 QQ 上就是一堵墙。他让她
 * 「分批发」说过很多次,但那条口头规矩只活在上下文里,一次交接或重启就没了
 * (2026-09-28 那轮已有先例:交接后她把回复发去了控制台)。所以改成机械执行:
 * 拆句不再依赖她记得住,也不依赖她在草稿里自己做格式。
 *
 * 默认模式在两类位置断开:
 * - 换行(含空行)—— 她分段的地方本来就想断开;
 * - 句末标点 `。！？!?…` —— 一句一个气泡。
 *
 * 不在这里断:`，` 与 `；` 是同一句里的停顿;ASCII `.` 会把网址、小数、`e.g.` 拆碎。
 * `[表情包:x.png]`、`[表情22:白眼]` 这类方括号标记内部的标点不参与断句。
 *
 * 纯函数,边界在 `tests/split.test.ts` 里钉死。
 */

/** 断句标点(句末)。半角 `!?` 与 `…` 都算,`…` 常见于被打断的句子。 */
const TERMINATORS = new Set(['。', '！', '？', '!', '?', '…']);

/**
 * 半角的 `!` `?` 只在下一位是空白或结尾时才断句。
 * 理由是网址与查询串:`…/c?x=1.5` 里的 `?` 后面紧跟参数,不是句末。
 * (半角标点出现在中文里本来就少,少拆一次的代价远小于把一条网址劈成两半。)
 */
const HALF_WIDTH = new Set(['!', '?']);

/** 下一位是空白/结尾就算句末。 */
function endsSentenceHere(chars: readonly string[], i: number): boolean {
  const next = chars[i + 1];
  return next === undefined || next === ' ' || next === '\t' || next === '\n' || next === '\r';
}

/**
 * 断句点之后跟着的收尾符号,要一起留在这一句里:
 * `他说“走了。”` 断在最后一个 `”` 之后,而不是引号前面。
 */
const CLOSERS = new Set(['”', '’', '」', '』', '》', '〉', '）', ')', '】', '"', "'"]);

const QQ_MARKER = /\[(?:表情|CQ:)[^[\]\r\n]*\]/iyu;
const PROTECTED_START = new RegExp(QQ_MARKER.source + '|https?://|www\\.', 'giu');
const URL_BOUNDARY = /[\s<>"]/u;
const SENTENCE_END_PUNCTUATION = /[。！？…]/u;

export interface SplitOptions {
  /**
   * 一条草稿最多发几条。超出的并成最后一条。
   * 防的是「一份长报告拆成二十个气泡」——那既像刷屏,也离 QQ 风控更近一步。
   */
  maxChunks: number;
  /** 指定时只按这个字面字符串拆分，网址及表情标记内的分隔符保留。 */
  delimiter?: string;
}

/** 拆成要逐条发送的正文。整段没有断点时返回单元素数组(与不拆等价)。 */
export function splitForSending(text: string, opts: SplitOptions): string[] {
  const max = Number.isFinite(opts.maxChunks) ? Math.max(1, Math.floor(opts.maxChunks)) : 1;
  const delimiter = opts.delimiter;
  // 按换行拆时兼容 Windows 草稿。其他分隔符保留段内换行的原样。
  const src = !delimiter || delimiter === '\n' ? text.replace(/\r\n?/g, '\n') : text;
  const chunks = delimiter ? splitOnDelimiter(src, delimiter) : splitOnSentences(src);
  if (chunks.length <= max) return chunks;
  // 上限之外的正文合并到最后一条，保留段落边界。
  return [...chunks.slice(0, max - 1), chunks.slice(max - 1).join('\n')];
}

function* protectedSpans(src: string, delimiter: string): Generator<{ start: number; end: number }> {
  const pattern = new RegExp(PROTECTED_START);
  const marker = new RegExp(QQ_MARKER);
  for (let match = pattern.exec(src); match; match = pattern.exec(src)) {
    const start = match.index;
    let end = pattern.lastIndex;
    if (!match[0].startsWith('[')) {
      // URL 可含路径括号和 IPv6 方括号。仅紧贴 URL 左侧的成对外层括号界定链接范围。
      const opener = src[start - 1];
      const closer = opener === '(' ? ')' : opener === '[' ? ']' : undefined;
      let depth = 1;
      for (; end < src.length; end += 1) {
        const ch = src[end]!;
        if (URL_BOUNDARY.test(ch)) break;
        // 全角标点可出现在路径里。只有句末标点紧接分隔符时，才视为句子结束。
        if (SENTENCE_END_PUNCTUATION.test(ch) && src.startsWith(delimiter, end + 1)) break;
        if (ch === '[') {
          marker.lastIndex = end;
          if (marker.test(src)) break;
        }
        // 撇号是合法 URL 字符。单引号包裹的链接只在收尾位置结束。
        if (ch === "'" && opener === "'") {
          const next = src[end + 1];
          if (next === undefined || URL_BOUNDARY.test(next) || SENTENCE_END_PUNCTUATION.test(next)
            || next === ')' || next === ']'
            || src.startsWith(delimiter, end + 1)) break;
        }
        if (closer) {
          if (ch === opener) depth += 1;
          else if (ch === closer && --depth === 0) break;
        }
      }
      if (end === pattern.lastIndex) continue;
      pattern.lastIndex = end;
    }
    yield { start, end };
  }
}

function splitOnDelimiter(src: string, delimiter: string): string[] {
  const spans = protectedSpans(src, delimiter);
  let protectedSpan = spans.next().value;
  const chunks: string[] = [];
  let start = 0;
  let index = src.indexOf(delimiter);
  while (index !== -1) {
    const end = index + delimiter.length;
    while (protectedSpan && protectedSpan.end <= index) {
      protectedSpan = spans.next().value;
    }
    // 分隔符的任何部分碰到受保护的内容，都保留原文。
    if (protectedSpan && protectedSpan.start < end) {
      index = src.indexOf(delimiter, protectedSpan.end);
      continue;
    }
    chunks.push(src.slice(start, index).trim());
    start = end;
    index = src.indexOf(delimiter, start);
  }
  chunks.push(src.slice(start).trim());
  return chunks.filter(Boolean);
}

function splitOnSentences(src: string): string[] {
  const chunks: string[] = [];
  let buf = '';
  let depth = 0; // 方括号深度 > 0 = 在标记内部
  let closing = false; // 刚断过句,还在吃收尾符号

  const flush = (): void => {
    const s = buf.trim();
    if (s) chunks.push(s);
    buf = '';
  };

  const chars = [...src];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    // 断句点之后先把收尾符号吃完;遇到别的字符才真的断,并把它当普通字符继续处理。
    if (closing && !TERMINATORS.has(ch) && !CLOSERS.has(ch)) {
      flush();
      closing = false;
    }
    if (ch === '\n') {
      flush();
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']' && depth > 0) depth -= 1;
    buf += ch;
    if (depth > 0 || !TERMINATORS.has(ch)) continue;
    if (HALF_WIDTH.has(ch) && !endsSentenceHere(chars, i)) continue;
    closing = true;
  }
  flush();

  return chunks;
}
