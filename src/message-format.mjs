// Keep display normalization separate from the original MIME data.
export function displayName(value) {
  let name = String(value || "").trim();
  while (/^["“”'‘’].*["“”'‘’]$/s.test(name)) name = name.slice(1, -1).trim();
  return /^[\s"“”'‘’]*$/.test(name) ? "" : name;
}
export const personLabel = (person) => displayName(person?.name) || person?.address || "未知发件人";
export function addressPeople(value) {
  if (Array.isArray(value)) return value.flatMap(addressPeople);
  if (value?.address) return [{ name: displayName(value.name), address: String(value.address).trim().toLowerCase() }];
  const parts = []; let part = "", quoted = false, angle = 0, escaped = false;
  for (const c of String(value || "")) {
    if (c === '"' && !escaped) quoted = !quoted;
    if (!quoted && c === "<") angle++;
    if (!quoted && c === ">") angle = Math.max(0, angle - 1);
    if (!quoted && !angle && /[,;；\n]/.test(c)) { parts.push(part); part = ""; } else part += c;
    escaped = c === "\\" && !escaped;
  }
  parts.push(part);
  return parts.map((item) => { const match = item.trim().match(/^(.*?)<([^<>]+)>$/); return { name: match ? displayName(match[1]) : "", address: (match ? match[2] : item).trim().toLowerCase() }; }).filter((p) => p.address);
}
// Confident standalone markers only: never infer a boundary from an ordinary
// date, email address, signature rule, or mathematical greater-than sign.
const FLAT_ADDRESS = "[^\\s<>@]+@[^\\s<>@]+\\.[^\\s<>@]+";
const FLAT_DATE = "\\d{4}-\\d{2}-\\d{2}(?:[T ][\\d:.]+(?:Z|[+-]\\d{2}:?\\d{2})?)?|\\d{4}年\\d{1,2}月\\d{1,2}日(?:\\s*\\d{1,2}:\\d{2}(?::\\d{2})?)?";
const FLAT_SENDER = `(?:[^<>—–\\n]{1,80}?\\s*<${FLAT_ADDRESS}>|${FLAT_ADDRESS}(?:\\s*[,;]\\s*${FLAT_ADDRESS})*)`;
const FLAT_MARKER = new RegExp(`^(?:[—–_-]{1,}|-{2,})\\s*(${FLAT_DATE})\\s+(${FLAT_SENDER})\\s*(?:[—–_-]{1,}|-{2,})$`, "i");
// 部分中文客户端用「在／开 … 撰写：」或「在 … 写道：」作为引用头。
const WRITTEN_HEADER = /^(On .{1,400}wrote:|(?:在|开).{1,400}(?:写道|寫道|撰写|撰寫)[：:])\s*$/i;
const WEB_QUOTE_LABEL = /^-{2,}\s*(?:回复的原邮件|Original Message|原始邮件|原始郵件)\s*-{2,}$/i;
// 引用分隔行除了用于分节，还携带可展示的日期和发件人；无法可靠解析时返回 null。
export function quoteBoundaryInfo(value) {
  const line = String(value || "").replace(/\u00a0/g, " ").trim().replace(/[\t ]+/g, " ");
  const flat = line.match(FLAT_MARKER);
  if (flat) return { kind: "separator", date: flat[1], sender: flat[2], raw: line };
  if (WEB_QUOTE_LABEL.test(line)) return { kind: "label", raw: line };
  if (WRITTEN_HEADER.test(line)) {
    const gmail = line.match(/^On\s+(.{1,120}?)\s+<?([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>?\s*wrote:/i);
    if (gmail) return { kind: "written", date: gmail[1].trim(), sender: gmail[2], raw: line };
    const chinese = line.match(/^(?:在|开)\s*(.{1,80}?)\s*[，,]\s*(?:[^<>@]{0,80}?)?<?([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>?\s*(?:写道|寫道|撰写|撰寫)/);
    if (chinese) return { kind: "written", date: chinese[1].trim(), sender: chinese[2], raw: line };
    return { kind: "written", raw: line };
  }
  return null;
}
export const isQuoteBoundary = (value) => quoteBoundaryInfo(value) !== null;
// 163 网页版把被回复邮件做成「---- 回复的原邮件 ----」表格；纯文本版本会退化成竖线行。
const TEXT_ENVELOPE = /^\| *([^|]+?) *\| *([^|]+?) *\|[ \t]*$/;
export function quoteTextEnvelope(body) {
  const fields = {};
  let rest = body, match;
  while ((match = rest.match(/^\|[^\n]*\|[ \t]*\r?\n/))) {
    const row = match[0].replace(/\r?\n$/, "").match(TEXT_ENVELOPE);
    if (!row) break;
    if (!/^(?:发件人|收件人|抄送至|抄送|日期|主题|From|To|Cc|Date|Subject)$/i.test(row[1].trim())) break;
    fields[row[1].trim()] = row[2].trim();
    rest = rest.slice(match[0].length);
  }
  const sender = fields["发件人"] || fields.From, date = fields["日期"] || fields.Date;
  return sender || date ? { date, sender, rest } : null;
}
export function quotedTextSections(value) {
  const text = String(value || ""), sections = []; let offset = 0, start = 0, quoting = false;
  for (const line of text.split(/(?<=\n)/)) {
    const boundary = isQuoteBoundary(line) || (!quoting && /^>/.test(line));
    if (boundary) { if (offset > start) sections.push({ quoted: quoting, text: text.slice(start, offset) }); quoting = true; start = offset; }
    offset += line.length;
  }
  if (start < text.length) sections.push({ quoted: quoting, text: text.slice(start) });
  return sections;
}
export function splitQuotedText(value) {
  const text = String(value || ""), sections = quotedTextSections(text);
  const current = sections[0]?.quoted ? "" : sections[0]?.text || "";
  return { current, quoted: text.slice(current.length) };
}
export function draftTextParts(draft) {
  const text = String(draft.text || "");
  if (!draft.sourceMessageId) return { current: text, quoted: "" };
  if (draft.quotedText !== undefined) return draft.quotedText && text.endsWith(draft.quotedText) ? { current: text.slice(0, -draft.quotedText.length), quoted: draft.quotedText } : { current: text, quoted: "" };
  return splitQuotedText(text); // Older replies have no stored boundary.
}
export const escapeHtml = (value) => String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// 空的 <p></p> 在浏览器和邮件客户端里高度为 0；空行要写成 <p><br></p>，按两次回车留出的空行才不会消失。
export const textHtml = (value) => {
  const text = String(value || "").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!text) return "<p></p>";
  return text.split("\n").map((line) => line.trim() ? `<p>${escapeHtml(line)}</p>` : "<p><br></p>").join("");
};
// 编辑器靠段尾补的光标占位把硬换行（Shift+Enter）显示成空行；HTML 没有这个占位，段尾 <br> 不占一行。
// 保存、预览和发信前把正文后面的段尾硬换行展开成同数量的空段落，空行才不会丢。引用原文保持原样。
export const expandTrailingBreaks = (html) => String(html || "").replace(/<p(\s[^>]*)?>([\s\S]*?)<\/p>/gi, (match, attrs = "", inner) => {
  const trailing = inner.match(/(?:\s*<br\b[^>]*>)+\s*$/i);
  if (!trailing) return match;
  const content = inner.slice(0, inner.length - trailing[0].length), breaks = trailing[0].match(/<br\b[^>]*>/gi).length;
  if (!content.replace(/&nbsp;/gi, "").trim()) return match; // <p><br></p> 这类空段落保持原样
  return `<p${attrs}>${content}</p>` + "<p><br></p>".repeat(breaks);
});
// 富文本草稿用空的 <p></p> 表示空行；补一个 <br> 保住空行。引用原文（data-mail-quote）保持原样。
export const keepBlankLines = (html) => {
  const value = String(html || ""), quote = value.search(/<blockquote\b[^>]*\bdata-mail-quote\b/i), compose = quote < 0 ? value : value.slice(0, quote);
  return expandTrailingBreaks(compose.replace(/<p(\s[^>]*)?>\s*<\/p>/gi, "<p$1><br></p>")) + (quote < 0 ? "" : value.slice(quote));
};
// 邮件客户端会给 <p> 加段落边距，空行会被撑成两行；本次撰写部分改用没有默认边距的 <div> 逐行承载，
// 这样写信界面、发送预览和对方收到的行距一致，空一行就是一行。引用原文保持原样。
export const lineBlocks = (html) => {
  const value = String(html || ""), quote = value.search(/<blockquote\b[^>]*\bdata-mail-quote\b/i), compose = quote < 0 ? value : value.slice(0, quote);
  return expandTrailingBreaks(compose).replace(/<p(\s[^>]*)?>/gi, "<div$1>").replace(/<\/p>/gi, "</div>") + (quote < 0 ? "" : value.slice(quote));
};
// 阅读显示用：整封邮件（包括引用历史）逐行化。Outlook/Word 生成的邮件自带 `p.MsoNormal{margin:0}` 样式，
// 阅读界面只渲染正文时会丢掉这段样式，段落便多出默认边距；把这类邮件的 <p> 换成无默认边距的 <div>，
// 恢复它们原本的紧凑行距。仅用于显示，不改动存储的邮件内容。
export const lineBlocksAll = (html) => String(html || "").replace(/<p(\s[^>]*)?>/gi, "<div$1>").replace(/<\/p>/gi, "</div>");
// Outlook/Word 生成的 HTML 带 mso-* 内联样式或 MsoNormal/WordSection 标记。
export const isWordHtml = (html) => /mso-[a-z-]+\s*:|\bMsoNormal\b|WordSection\d/i.test(String(html || ""));
export const pendingDrafts = (drafts) => drafts.filter((d) => !["sent", "discarded"].includes(d.status));
