import { isQuoteBoundary, quoteBoundaryInfo } from "../src/message-format.mjs";

const BLOCKS = new Set(["ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DIV", "DL", "DT", "DD", "FIGCAPTION", "FIGURE", "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "OL", "P", "PRE", "SECTION", "TABLE", "TR", "UL"]);
const NATIVE_QUOTES = "blockquote,.gmail_quote,.yahoo_quoted,[data-mail-quote]";
const QUOTE_CANDIDATES = ".ntes-mailmaster-quote,blockquote,#ntes-pcmail-quote,[class*='quoted'],[class*='quote-']";
const WEB_QUOTE_LABEL = /^-{2,}\s*(?:回复的原邮件|Original Message|原始邮件|原始郵件)\s*-{2,}$/i;
const ENVELOPE_LABELS = /^(?:发件人|From|日期|Date|发送时间|Sent|收件人|To|抄送至|抄送|Cc|主题|Subject|送信|差出人|件名)$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
// 引用头显示用户本地时间，与阅读页「北京时间」一致。
const QUOTE_TIME_ZONE = "Asia/Shanghai";
const QUOTE_DATE_FORMAT = new Intl.DateTimeFormat("zh-CN", { timeZone: QUOTE_TIME_ZONE, year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const cleanText = (value) => String(value || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();

export function formatQuoteDate(value) {
  const text = cleanText(value);
  if (!text) return "";
  const slash = text.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (slash) { const date = new Date(Date.UTC(Number(slash[1]), Number(slash[2]) - 1, Number(slash[3]), Number(slash[4] || 0) - 8, Number(slash[5] || 0), Number(slash[6] || 0))); if (!Number.isNaN(date.getTime())) return QUOTE_DATE_FORMAT.format(date); }
  if (ISO_DATE.test(text)) {
    const date = new Date(/[T ]/.test(text) ? text : `${text}T00:00:00+08:00`);
    if (!Number.isNaN(date.getTime())) return QUOTE_DATE_FORMAT.format(date);
  }
  return text; // 163 等客户端已给出本地日期文本，保留原文
}
export function formatQuoteSender(value) {
  return cleanText(value).replace(/\s*<\s*/g, " <").replace(/\s*>\s*/g, ">").replace(/ {2,}/g, " ").trim();
}
// 卡片头部：优先显示「本地日期 · 发件人」，无法解析时回退原始分隔行。
export function quoteSourceLabel(info, raw = "") {
  if (!info) return cleanText(raw);
  if (info.kind === "label") return "";
  const date = formatQuoteDate(info.date), sender = formatQuoteSender(info.sender);
  if (date && sender) return `${date} · ${sender}`;
  return date || sender || cleanText(raw);
}
function quoteDateISO(value) {
  const text = cleanText(value);
  if (!text) return "";
  const zh = text.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(?:[(（][^)）]*[)）]\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(上午|下午)?)?/);
  if (zh) {
    let hour = Number(zh[4] || 0); const minute = Number(zh[5] || 0), second = Number(zh[6] || 0);
    if (zh[7] === "下午" && hour < 12) hour += 12;
    const date = new Date(Date.UTC(Number(zh[1]), Number(zh[2]) - 1, Number(zh[3]), hour - 8, minute, second));
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (ISO_DATE.test(text)) { const date = new Date(text); if (!Number.isNaN(date.getTime())) return date.toISOString(); }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}
// 归一化后的引用容器只有可被分节逻辑识别的分隔行，正文保持原节点与顺序。
function markerLine(doc, date, sender) {
  const iso = quoteDateISO(date), from = formatQuoteSender(sender);
  // 没有可识别地址的邮件头保持原样，避免把信息变成无法解析的普通文本。
  if (!iso || !from.includes("@")) return null;
  const paragraph = doc.createElement("p"); paragraph.textContent = `—— ${iso} ${from} ——`; return paragraph;
}
// 163/Outlook 等客户端把被回复邮件写成「发件人 / 日期 / 收件人 / 主题」表格；
// 提取为可展示的头信息，并把表格本身从正文中移除。
function envelopeOf(table) {
  const fields = {};
  for (const row of table.querySelectorAll("tr")) {
    const cells = row.children; if (cells.length !== 2) continue;
    const key = cleanText(cells[0].textContent).replace(/[：:]\s*$/, ""); if (!ENVELOPE_LABELS.test(key)) continue;
    fields[key.toLowerCase()] = cleanText(cells[1].textContent);
  }
  const sender = fields["发件人"] || fields.from, date = fields["日期"] || fields.date || fields["发送时间"] || fields.sent;
  return sender && date ? { sender, date, count: Object.keys(fields).length } : null;
}
function envelopeFields(container) {
  for (const table of container.querySelectorAll("table")) { const found = envelopeOf(table); if (found) return { ...found, table }; }
  return null;
}
function isWebQuoteLabel(node) { return node.children.length === 0 && WEB_QUOTE_LABEL.test(cleanText(node.textContent)); }
// 把各类客户端的引用容器统一成标准分隔行 + 原正文，让同一封邮件无论由哪个客户端
// 引用都进入同一套引用卡片；只移除邮件头表格与标签，正文节点保持原顺序。
function normalizeEnvelopeQuotes(doc) {
  for (const container of [...doc.querySelectorAll(QUOTE_CANDIDATES)]) {
    if (!container.isConnected) continue;
    const found = envelopeFields(container); if (!found) continue;
    const marker = markerLine(doc, found.date, found.sender); if (!marker) continue;
    for (const label of container.querySelectorAll("div,p")) if (isWebQuoteLabel(label)) label.remove();
    const wrapper = found.table.closest("div") || found.table;
    wrapper.replaceWith(marker);
    if (container.classList.contains("ntes-mailmaster-quote")) container.replaceWith(...container.childNodes);
  }
}
// DSH 回复会把引用容器解包，163 的邮件头表格可能直接落在正文流里；这里补做一次识别。
function normalizeEnvelopeTables(doc) {
  for (const table of [...doc.querySelectorAll("table")]) {
    if (!table.isConnected) continue;
    const found = envelopeOf(table);
    // 至少 3 个邮件头字段才算引用头，避免误删正文里的普通表格。
    if (!found || found.count < 3) continue;
    const marker = markerLine(doc, found.date, found.sender); if (!marker) continue;
    const wrapper = table.closest("div") || table, label = wrapper.previousElementSibling;
    if (label && isWebQuoteLabel(label)) label.remove();
    wrapper.replaceWith(marker);
  }
}
const OUTLOOK_FROM = /^(?:差出人|发件人|From)\s*[:：]/i;
const OUTLOOK_FIELDS = /(差出人|发件人|送信日時|送信|发送时间|宛先|收件人|件名|主题|From|Sent|To|Cc|CC|Bcc|Subject|Date)\s*[:：]/g;
function outlookQuoteSource(block) {
  if (!block || block.querySelector("div,p,table,blockquote,ul,ol,section")) return null;
  const text = cleanText(block.textContent);
  if (text.length > 400 || !OUTLOOK_FROM.test(text)) return null;
  const matches = [...text.matchAll(OUTLOOK_FIELDS)];
  if (matches.length < 2) return null;
  const fields = {};
  for (const [index, match] of matches.entries()) { const end = index + 1 < matches.length ? matches[index + 1].index : text.length; fields[match[1].toLowerCase()] = text.slice(match.index + match[0].length, end).replace(/^[;；,，、\s]+|[;；,，、\s]+$/g, ""); }
  const date = fields["送信"] || fields["发送时间"] || fields["送信日時"] || fields.sent || fields.date, sender = fields["差出人"] || fields["发件人"] || fields.from;
  return markerLine(block.ownerDocument, date, sender);
}
// Outlook / 163 移动版在 <hr> 后放置「发件人／发送时间／…」头块；只替换纯头部块，保留正文。
function normalizeOutlookQuotes(doc) {
  for (const hr of [...doc.querySelectorAll("hr")]) {
    const block = hr.nextElementSibling, marker = block && outlookQuoteSource(block);
    if (!marker) continue;
    block.replaceWith(marker);
    // 这条例线只是引用头分隔，头信息已进入卡片标题。
    if (hr.parentNode) hr.remove();
  }
}

// Walk rendered line boundaries without replacing the email with plain text.
// Range cloning preserves links, inline formatting, tables and original order.
function markerLines(doc) {
  const lines = []; let text = "", start = null, end = null;
  const flush = () => { if (start && isQuoteBoundary(text)) lines.push({ text, start, end }); text = ""; start = end = null; };
  const walk = (node) => {
    if (node.nodeType === 3) {
      if (!node.parentElement.closest("pre,[style*='white-space: pre'],[style*='white-space:pre']")) {
        if (node.data) { start ||= { node, offset: 0 }; text += node.data.replace(/[\r\n\t]/g, " "); end = { node, offset: node.data.length }; }
        return;
      }
      let offset = 0;
      for (const part of node.data.split(/(\r?\n)/)) {
        if (/^\r?\n$/.test(part)) flush();
        else if (part) { start ||= { node, offset }; text += part; end = { node, offset: offset + part.length }; }
        offset += part.length;
      }
      return;
    }
    if (node.nodeType !== 1 || ["STYLE", "SCRIPT", "TEMPLATE"].includes(node.tagName)) return;
    if (node.tagName === "BR") { flush(); return; }
    const block = BLOCKS.has(node.tagName); if (block) flush();
    for (const child of node.childNodes) walk(child);
    if (block) flush();
  };
  walk(doc.body); flush(); return lines;
}
function fragment(doc, start, end) {
  const range = doc.createRange(); range.setStart(start.node, start.offset); range.setEnd(end.node, end.offset); return range.cloneContents();
}
const bodyStart = (doc) => ({ node: doc.body, offset: 0 });
const bodyEnd = (doc) => ({ node: doc.body, offset: doc.body.childNodes.length });

function quoteSection(doc, source, body, { number, open }) {
  const section = doc.createElement("section");
  section.setAttribute("data-mail-history", "true"); section.setAttribute("aria-label", number ? `引用邮件 ${number}` : "引用邮件");
  const details = doc.createElement("details"); details.className = "dm-quote"; if (open) details.setAttribute("open", "");
  const summary = doc.createElement("summary"); summary.className = "dm-quote-heading";
  const title = doc.createElement("strong"); title.textContent = number ? `引用邮件 · ${number}` : "引用邮件";
  const label = doc.createElement("span"); label.className = "dm-quote-source"; label.textContent = source;
  const hint = doc.createElement("span"); hint.className = "dm-quote-hint"; hint.setAttribute("aria-hidden", "true");
  summary.append(title); if (source) summary.append(label); summary.append(hint);
  const content = doc.createElement("div"); content.className = "dm-quote-body"; content.append(body);
  // One clear generated title per section, including already marked input.
  for (const old of content.querySelectorAll("[data-mail-history]")) old.removeAttribute("data-mail-history");
  details.append(summary, content); section.append(details); return section;
}

export function splitReplyHtml(doc) {
  const marker = markerLines(doc)[0]; if (!marker) return null;
  const current = doc.createElement("div"), quoted = doc.createElement("div");
  current.append(fragment(doc, bodyStart(doc), marker.start)); quoted.append(fragment(doc, marker.start, bodyEnd(doc)));
  return { current: current.innerHTML, quoted: quoted.innerHTML };
}

export function decorateHtmlQuotes(doc) {
  // [data-mail-quote] 是 DSH Mail 回复时插入的引用容器，不是一层历史邮件；
  // 解包后交给下方按分隔行/原生引用分节的逻辑，避免多出一张空的「引用邮件」卡片。
  for (let quote = doc.querySelector("[data-mail-quote]"); quote; quote = doc.querySelector("[data-mail-quote]")) quote.replaceWith(...quote.childNodes);
  normalizeEnvelopeQuotes(doc);
  normalizeEnvelopeTables(doc);
  normalizeOutlookQuotes(doc);
  const markers = markerLines(doc);
  if (markers.length) {
    // 「---- 回复的原邮件 ----」这类标签行只是引用头的装饰；若它后面紧跟真正的头信息标记
    // （中间没有任何正文），就不能单独成一张空卡片。
    const sections = [];
    for (const [index, marker] of markers.entries()) {
      const info = quoteBoundaryInfo(marker.text), body = fragment(doc, marker.end, markers[index + 1]?.start || bodyEnd(doc));
      if (info?.kind === "label" && !cleanText(body.textContent || "") && !body.querySelector("img,table")) continue;
      sections.push({ info, marker, body });
    }
    if (sections.length) {
      const result = doc.createDocumentFragment(); result.append(fragment(doc, bodyStart(doc), sections[0].marker.start));
      for (const [index, section] of sections.entries()) {
        const source = quoteSourceLabel(section.info, section.marker.text);
        // 第一层（最近一次往来）保持展开，更早的历史默认收起，避免整段往来占据正文。
        result.append(quoteSection(doc, source, section.body, { number: index + 1, open: index === 0 }));
      }
      doc.body.replaceChildren(result);
    }
  }
  for (const quote of doc.querySelectorAll(NATIVE_QUOTES)) {
    if (quote.closest("[data-mail-history]") || quote.parentElement.closest(NATIVE_QUOTES)) continue;
    // 只有空白段落/嵌套空引用的 blockquote 不产生空卡片。
    if (!cleanText(quote.textContent || "") && !quote.querySelector("img,table")) continue;
    const parent = quote.parentNode; if (!parent) continue;
    const section = quoteSection(doc, "", doc.createDocumentFragment(), { open: true });
    parent.replaceChild(section, quote); section.querySelector(".dm-quote-body").append(quote);
  }
}

export const QUOTE_FRAME_CSS = `
[data-mail-history]{display:block!important;border:1px solid #d5dde8!important;border-left:4px solid #93a4b8!important;border-radius:8px!important;background:#f6f8fa!important;margin:22px 0!important;padding:0!important;overflow:hidden;clear:both}
[data-mail-history]>details{display:block!important}
[data-mail-history] summary.dm-quote-heading{display:flex!important;align-items:baseline!important;gap:4px 8px!important;flex-wrap:wrap!important;cursor:pointer;list-style:none!important;margin:0!important;padding:10px 14px!important;background:#edf1f7!important;color:#354255!important;font:600 13px/1.5 system-ui!important;outline-offset:-2px}
[data-mail-history] summary.dm-quote-heading::-webkit-details-marker{display:none!important}
[data-mail-history] summary.dm-quote-heading::marker{content:""!important}
[data-mail-history] details[open]>summary.dm-quote-heading{border-bottom:1px solid #dde5ef!important}
[data-mail-history] .dm-quote-heading strong{font:700 13px/1.5 system-ui!important;color:#354255!important;white-space:nowrap!important}
[data-mail-history] .dm-quote-source{margin:0!important;font:400 12px/1.55 system-ui!important;overflow-wrap:anywhere;color:#5d6a7c!important}
[data-mail-history] .dm-quote-hint{margin-left:auto!important;font:400 12px/1.5 system-ui!important;color:#7b8798!important;white-space:nowrap!important}
[data-mail-history] .dm-quote-hint::after{content:"展开原文"}
[data-mail-history] summary:hover .dm-quote-hint{color:#354255!important;text-decoration:underline!important}
[data-mail-history] details[open] .dm-quote-hint::after{content:"收起原文"}
[data-mail-history] .dm-quote-body{padding:6px 16px 14px!important;color:#30394c}
blockquote:not([data-mail-history]){border-left:2px solid #b3bfce;margin:12px 0;padding-left:14px}
`;
