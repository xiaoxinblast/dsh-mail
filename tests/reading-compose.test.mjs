import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { displayName, personLabel, addressPeople, splitQuotedText, quotedTextSections, isQuoteBoundary, quoteBoundaryInfo, quoteTextEnvelope, pendingDrafts, textHtml, keepBlankLines, lineBlocks, lineBlocksAll, isWordHtml, expandTrailingBreaks } from "../src/message-format.mjs";
import { scheduledInstant } from "../src/send-options.mjs";
import { validateAddresses } from "../src/util.mjs";
import { MailService } from "../src/service.mjs";
import { normalizeAccount, composeDraft } from "../src/mail.mjs";
import { simpleParser } from "mailparser";
const human = { kind: "human" };
async function fixture(t, send) {
  let time = Date.parse("2026-11-05T08:00:00Z"), calls = 0;
  const directory = await mkdtemp(join(tmpdir(), "dsh-reading-"));
  const service = new MailService({ directory, clock: () => time, transport: { close: async () => {}, send: async (...args) => { calls++; return send ? send(...args) : { accepted: ["client@example.invalid"] }; }, findSent: async () => { throw new Error("synthetic sent-copy failure"); } } });
  t.after(() => service.close());
  service.store.put("accounts", { ...normalizeAccount({ id: "me", email: "me@example.invalid", imapHost: "127.0.0.1", smtpHost: "127.0.0.1" }), authFailed: true, folders: {} });
  return { service, advance: (ms) => time += ms, calls: () => calls };
}
test("replying to an own sent message targets the original recipients instead of myself", async (t) => {
  const { service } = await fixture(t);
  let uid = 0;
  const add = (id, value) => service.store.upsertMessage({ id, accountId: "me", folderId: "inbox", uid: ++uid, uidValidity: "1", messageId: `<${id}@example.invalid>`, date: "2026-11-05T09:00:00.000Z", subject: "项目确认", text: "合成正文", html: "<p>合成正文</p>", bodyLoaded: true, from: [], to: [], cc: [], attachments: [], flags: ["\\Seen"], ...value });
  add("incoming", { date: "2026-11-05T08:00:00.000Z", from: [{ name: "客户", address: "Client@Example.invalid" }], to: [{ address: "me@example.invalid" }] });
  add("own", { inReplyTo: "<incoming@example.invalid>", references: ["<incoming@example.invalid>"], from: [{ name: "我", address: "ME@example.invalid" }], to: [{ name: "客户", address: "Client@Example.invalid" }], cc: [{ address: "team@example.invalid" }] });
  const reply = await service.invoke({ action: "drafts.reply", id: "own", mode: "reply" }, human);
  assert.deepEqual(reply.to.map((a) => a.address.toLowerCase()), ["client@example.invalid"]);
  const all = await service.invoke({ action: "drafts.reply", id: "own", mode: "replyAll" }, human);
  assert.deepEqual(all.to.map((a) => a.address.toLowerCase()), ["client@example.invalid"]);
  assert.deepEqual(all.cc.map((a) => a.address.toLowerCase()), ["team@example.invalid"]);
  const normal = await service.invoke({ action: "drafts.reply", id: "incoming", mode: "reply" }, human);
  assert.deepEqual(normal.to.map((a) => a.address.toLowerCase()), ["client@example.invalid"]);
});

test("empty quoted names fall back to addresses; quoted commas keep one recipient", () => {
  for (const name of ["", '""', '" "', '“”', "''"]) { assert.equal(displayName(name), ""); assert.equal(personLabel({ name, address: "a@example.com" }), "a@example.com"); }
  const value = '"Doe, Jane" <jane@example.com>; "" <empty@example.com>；中文 <cn@example.com>';
  assert.deepEqual(validateAddresses(value), addressPeople(value));
  assert.equal(addressPeople(value).length, 3); assert.equal(addressPeople(value)[0].name, "Doe, Jane");
  assert.equal(displayName('"张三"'), "张三");
});
test("quote segmentation preserves every character and leaves normal prose alone", () => {
  for (const marker of ["> old reply\n>> older", "On Tue, client wrote:\nold", "在昨天客户写道：\n旧文", "-----Original Message-----\nold", "—— 2026-11-05 client@example.com ——\nold"]) {
    const value = `current\n\n${marker}`, parts = splitQuotedText(value); assert.equal(parts.current + parts.quoted, value); assert.equal(parts.current, "current\n\n");
  }
  assert.equal(splitQuotedText("We wrote: on the board\n价格 > 3").quoted, "");
});
test("quote boundaries carry displayable date and sender without guessing prose", () => {
  assert.deepEqual(quoteBoundaryInfo("—— 2026-11-18T02:41:37.000Z xiaoxinblast@163.com ——"), { kind: "separator", date: "2026-11-18T02:41:37.000Z", sender: "xiaoxinblast@163.com", raw: "—— 2026-11-18T02:41:37.000Z xiaoxinblast@163.com ——" });
  assert.deepEqual(quoteBoundaryInfo("—\u00a02026-11-03T12:00:00+09:00\u00a0older@example.invalid\u00a0—").date, "2026-11-03T12:00:00+09:00");
  const named = quoteBoundaryInfo("—— 2026年11月26日 15:13 Lorenzo Marsico <Lorenzo.Marsico@side.inc> ——");
  assert.equal(named.kind, "separator"); assert.equal(named.date, "2026年11月26日 15:13"); assert.equal(named.sender, "Lorenzo Marsico <Lorenzo.Marsico@side.inc>");
  assert.deepEqual(quoteBoundaryInfo("---- 回复的原邮件 ----"), { kind: "label", raw: "---- 回复的原邮件 ----" });
  const chinese = quoteBoundaryInfo("在2024年7月11日 20:45，<xiaoxinblast@163.com> 写道：");
  assert.deepEqual([chinese.kind, chinese.date, chinese.sender], ["written", "2024年7月11日 20:45", "xiaoxinblast@163.com"]);
  const gmail = quoteBoundaryInfo("On Tue, Nov 18, 2026 at 10:41 AM <x@example.invalid> wrote:");
  assert.deepEqual([gmail.kind, gmail.date, gmail.sender], ["written", "Tue, Nov 18, 2026 at 10:41 AM", "x@example.invalid"]);
  for (const line of ["价格 > 3", "---- 回复的原邮件", "差出人: 客户 <client@example.invalid>", "—— 著者 ——"]) assert.equal(quoteBoundaryInfo(line), null);
});
test("plain-text 163 envelope rows expose header fields and leave the quoted body intact", () => {
  const value = "| 发件人 | 客户 林乔 <client@example.invalid> |\r\n| 日期 | 2026年11月26日 15:13 |\r\n| 收件人 | me@example.invalid |\r\n| 抄送至 | jane@example.invalid |\r\n| 主题 | Re: [验收] 报价确认 |\r\n上一封邮件正文：请确认报价。";
  const parsed = quoteTextEnvelope(value);
  assert.equal(parsed.sender, "客户 林乔 <client@example.invalid>"); assert.equal(parsed.date, "2026年11月26日 15:13");
  assert.equal(parsed.rest, "上一封邮件正文：请确认报价。");
  assert.equal(quoteTextEnvelope("普通正文，不是邮件头。"), null);
});
test("flat timestamp/email reply separators split every quoted mail without deleting text", () => {
  const first = "—— 2026-11-04T08:21:44.000Z previous@example.invalid ——", second = "—\u00a02026-11-03T12:00:00+09:00\u00a0older@example.invalid\u00a0—";
  assert.ok(isQuoteBoundary(first)); assert.ok(isQuoteBoundary(second));
  const text = `今回の返信\r\n\r\n${first}\r\n前回のメール\r\n\r\n${second}\r\n以前のメール`;
  const sections = quotedTextSections(text); assert.equal(sections.filter((s) => s.quoted).length, 2); assert.equal(sections.map((s) => s.text).join(""), text);
  assert.equal(splitQuotedText(text).current, "今回の返信\r\n\r\n");
  for (const line of ["2026-11-04 previous@example.invalid", "—— 著者 ——", "—— 2026-11-04 ——", "contact previous@example.invalid on 2026-11-04"]) assert.equal(isQuoteBoundary(line), false);
});
test("send time conversion handles zones and rejects DST gaps, repeated hours and invalid dates", () => {
  assert.equal(scheduledInstant("2026-11-06T09:00", "Asia/Shanghai"), "2026-11-06T01:00:00.000Z");
  for (const [local, zone] of [["2026-03-08T02:30", "America/New_York"], ["2026-11-01T01:30", "America/New_York"], ["bad", "UTC"], ["2026-11-06T09:00", "Bad/Zone"]]) assert.throws(() => scheduledInstant(local, zone));
});
test("blank lines become real line boxes in text-derived HTML and rich drafts, without touching quoted history", () => {
  assert.equal(textHtml("第一行\n\n第二行"), "<p>第一行</p><p><br></p><p>第二行</p>");
  assert.equal(textHtml("第一行\n\n\n第三行"), "<p>第一行</p><p><br></p><p><br></p><p>第三行</p>");
  assert.equal(textHtml(""), "<p></p>"); assert.equal(textHtml("第一行\n"), "<p>第一行</p>");
  assert.equal(keepBlankLines("<p>甲</p><p></p><p>乙</p>"), "<p>甲</p><p><br></p><p>乙</p>");
  const quoted = '<p>新回复</p><p></p><blockquote data-mail-quote="true"><p>原文</p><p></p></blockquote>';
  assert.equal(keepBlankLines(quoted), '<p>新回复</p><p><br></p><blockquote data-mail-quote="true"><p>原文</p><p></p></blockquote>');
  // 发出的邮件用不带默认边距的 <div> 逐行承载，空行不会因客户端段落边距被撑成两行；引用原文保持原样。
  assert.equal(lineBlocks('<p>甲</p><p><br></p><p>乙</p>'), '<div>甲</div><div><br></div><div>乙</div>');
  assert.equal(lineBlocks('<p style="color:red">甲</p><ul><li><p>乙</p></li></ul>'), '<div style="color:red">甲</div><ul><li><div>乙</div></li></ul>');
  assert.equal(lineBlocks(keepBlankLines(quoted)), '<div>新回复</div><div><br></div><blockquote data-mail-quote="true"><p>原文</p><p></p></blockquote>');
  // 阅读 Outlook/Word 邮件：整封逐行化（含引用历史），恢复它自带样式里的 0 段落边距。
  assert.equal(lineBlocksAll('<p class="MsoNormal">甲</p><p class="MsoNormal"><span>&nbsp;</span></p><p class="MsoNormal">乙</p>'), '<div class="MsoNormal">甲</div><div class="MsoNormal"><span>&nbsp;</span></div><div class="MsoNormal">乙</div>');
  assert.equal(lineBlocksAll('<p>甲</p><blockquote data-mail-quote="true"><p>引用</p></blockquote>'), '<div>甲</div><blockquote data-mail-quote="true"><div>引用</div></blockquote>');
  assert.equal(isWordHtml('<p class="MsoNormal">x</p>'), true);
  assert.equal(isWordHtml('<p style="mso-margin-top-alt:auto">x</p>'), true);
  assert.equal(isWordHtml('<div class="WordSection1">x</div>'), true);
  assert.equal(isWordHtml('<p style="margin:0">x</p>'), false);
  assert.equal(isWordHtml('<div>普通邮件</div>'), false);
});
test("composed blank lines survive draft save, send preview and outgoing MIME", async (t) => {
  const { service } = await fixture(t);
  const draft = service.saveDraft({ accountId: "me", to: "client@example.invalid", subject: "空行", html: "<p>第一行</p><p></p><p>第二行</p>", text: "第一行\n\n\n\n第二行" });
  assert.match(draft.html, /<p>第一行<\/p><p><br><\/p><p>第二行<\/p>/);
  const preview = service.preview("send", { draftId: draft.id, scheduledAt: null }, human);
  assert.match(preview.details.html, /<p><br><\/p>/);
  const mime = await composeDraft(service.store.get("drafts", draft.id), service.account("me"), () => {}), parsed = await simpleParser(mime.raw);
  assert.match(parsed.html, /<div>第一行<\/div><div><br><\/div><div>第二行<\/div>/, "发出的正文应使用无段落边距的行块，空行只占一行");
  assert.doesNotMatch(parsed.html.split(/<blockquote/i)[0], /<p[\s>]/, "撰写部分不应残留会被客户端加边距的 <p>");
  // 空行数量：一行正文 + 一个空行 + 一行正文，不应被撑成两行。
  assert.equal((parsed.html.match(/<br>/g) || []).length, 1);
});
test("a trailing hard line break before the quote keeps its blank line in the draft, preview and sent mail", async (t) => {
  // 编辑器里 Shift+Enter 留下的硬换行：写「第一行」→ Shift+Enter → Enter →「第二行」保存为 <p>第一行<br></p><p>第二行</p>。
  // 段尾的 <br> 在普通 HTML 里不占一行，必须展开成真正的空段落，预览里才看得到空行。
  assert.equal(keepBlankLines("<p>第一行<br></p><p>第二行</p>"), "<p>第一行</p><p><br></p><p>第二行</p>");
  assert.equal(keepBlankLines("<p>第一行<br><br></p><p>第二行</p>"), "<p>第一行</p><p><br></p><p><br></p><p>第二行</p>");
  assert.equal(keepBlankLines("<p>第一行</p><p><br></p><p>第二行</p>"), "<p>第一行</p><p><br></p><p>第二行</p>", "已经是空段落的空行保持不变");
  assert.equal(keepBlankLines("<p>第一行<br>中间</p>"), "<p>第一行<br>中间</p>", "段中的硬换行保持原样");
  assert.equal(expandTrailingBreaks("<p>第一行<br></p>"), "<p>第一行</p><p><br></p>");
  // 旧版本已保存的草稿仍是 <p>第一行<br></p>，预览/读信时用 lineBlocks 也要能显示空行；引用原文保持原样。
  assert.equal(lineBlocks("<p>第一行<br></p><p>第二行</p>"), "<div>第一行</div><div><br></div><div>第二行</div>");
  assert.equal(lineBlocks('<p>第一行<br></p><blockquote data-mail-quote="true"><p>原文<br></p></blockquote>'), '<div>第一行</div><div><br></div><blockquote data-mail-quote="true"><p>原文<br></p></blockquote>');
  const { service } = await fixture(t);
  const draft = service.saveDraft({ accountId: "me", to: "client@example.invalid", subject: "引用前空行", html: '<p>第一行<br></p><p>第二行</p><blockquote data-mail-quote="true"><p>原信</p></blockquote>', text: "第一行\n\n第二行\n\n原信" });
  assert.equal(draft.html, '<p>第一行</p><p><br></p><p>第二行</p><blockquote data-mail-quote="true"><p>原信</p></blockquote>');
  const preview = service.preview("send", { draftId: draft.id, scheduledAt: null }, human);
  assert.equal(preview.details.html, draft.html);
  const mime = await composeDraft(service.store.get("drafts", draft.id), service.account("me"), () => {}), parsed = await simpleParser(mime.raw);
  assert.match(parsed.html, /<div>第一行<\/div><div><br><\/div><div>第二行<\/div><blockquote data-mail-quote="true">/);
});
test("reply scope switch reuses the same draft, keeps written content and quoted history", async (t) => {
  const { service } = await fixture(t);
  service.store.put("folders", { id: "inbox", accountId: "me", path: "INBOX" });
  const message = service.store.upsertMessage({ accountId: "me", folderId: "inbox", uid: 1, uidValidity: "1", messageId: "<scope@example.invalid>", from: [{ name: "客户", address: "client@example.invalid" }], to: [{ address: "team@example.invalid" }], cc: [{ address: "cc@example.invalid" }], subject: "scope", text: "原信", html: "<p>原信</p>", attachments: [], bodyLoaded: true, date: "2026-11-05T07:00:00Z" });
  let draft = await service.invoke({ action: "drafts.reply", id: message.id, mode: "replyAll" }, human);
  assert.equal(draft.replyMode, "replyAll");
  assert.deepEqual(draft.to.map((a) => a.address), ["client@example.invalid"]);
  assert.deepEqual(draft.cc.map((a) => a.address).sort(), ["cc@example.invalid", "team@example.invalid"]);
  assert.ok(!draft.html.startsWith("<p></p>"), "没有签名时不应先出现空段落");
  assert.match(draft.html, /<blockquote data-mail-quote="true">/);
  draft = service.saveDraft({ ...draft, text: draft.text.replace("原信", "我的回复"), html: draft.html.replace("<blockquote", "<p>我的回复</p><p></p><blockquote") });
  const switched = await service.invoke({ action: "drafts.reply", id: message.id, mode: "reply", draftId: draft.id }, human);
  assert.equal(switched.id, draft.id); assert.equal(switched.replyMode, "reply");
  assert.deepEqual(switched.to.map((a) => a.address), ["client@example.invalid"]); assert.equal(switched.cc.length, 0);
  assert.match(switched.text, /我的回复/); assert.match(switched.html, /<p>我的回复<\/p><p><br><\/p><blockquote data-mail-quote="true">/);
  const restored = await service.invoke({ action: "drafts.reply", id: message.id, mode: "replyAll", draftId: draft.id }, human);
  assert.equal(restored.replyMode, "replyAll"); assert.equal(restored.cc.length, 2);
});
test("reply preserves HTML and text history in sent MIME; drafting AI receives only new text", async (t) => {
  const { service } = await fixture(t);
  service.store.put("folders", { id: "inbox", accountId: "me", path: "INBOX" });
  const message = service.store.upsertMessage({ accountId: "me", folderId: "inbox", uid: 1, uidValidity: "1", messageId: "<original@example.invalid>", from: [{ address: "client@example.invalid" }], to: [], cc: [], subject: "topic", text: "Original\n> Older", html: "<p>Original</p><blockquote>Older</blockquote>", attachments: [], bodyLoaded: true, date: "2026-11-05T07:00:00Z" });
  let draft = await service.replyDraft({ id: message.id });
  assert.match(draft.html, /data-mail-quote/); assert.match(draft.html, /Older/);
  draft = service.saveDraft({ ...draft, text: `New answer\n> literal new code\n\n${draft.quotedText}` });
  service.ai = async ({ source }) => { assert.equal(source.text.trim(), "New answer\n> literal new code"); return { text: "Polished" }; };
  await service.invoke({ action: "ai.generate", task: "polish", draftId: draft.id, revision: draft.revision }, human);
  const mime = await composeDraft(draft, service.account("me"), () => {}), parsed = await simpleParser(mime.raw);
  assert.match(parsed.text, /New answer/); assert.match(parsed.text, /Older/); assert.match(parsed.html, /Original/);
});
test("replies keep only inline CID images from the quoted mail; forwards keep every attachment", async (t) => {
  const { service } = await fixture(t), directory = service.directory;
  service.store.put("folders", { id: "inbox", accountId: "me", path: "INBOX" });
  const logo = Buffer.from("synthetic inline image"), logoPath = join(directory, "logo.png"); await writeFile(logoPath, logo);
  const pdf = Buffer.from("synthetic pdf"), pdfPath = join(directory, "brief.pdf"); await writeFile(pdfPath, pdf);
  const inline = { id: "inline-logo", filename: "logo.png", contentType: "image/png", size: logo.length, cid: "logo@example.invalid", disposition: "inline", path: logoPath };
  const regular = { id: "regular-brief", filename: "brief.pdf", contentType: "application/pdf", size: pdf.length, cid: null, disposition: "attachment", path: pdfPath };
  const message = service.store.upsertMessage({ accountId: "me", folderId: "inbox", uid: 1, uidValidity: "1", messageId: "<inline@example.invalid>", from: [{ address: "client@example.invalid" }], to: [], cc: [], subject: "inline", text: "See image", html: '<p>See <img src="cid:logo@example.invalid"></p>', attachments: [inline, regular], bodyLoaded: true, date: "2026-11-05T07:00:00Z" });
  service.store.put("attachments", { ...inline, messageId: message.id }); service.store.put("attachments", { ...regular, messageId: message.id });
  const draft = await service.replyDraft({ id: message.id });
  assert.deepEqual(draft.attachments.map((a) => [a.filename, a.cid]), [["logo.png", "logo@example.invalid"]]);
  const mime = await composeDraft(service.store.get("drafts", draft.id), service.account("me"), (key) => service.store.get("attachments", key));
  const parsed = await simpleParser(mime.raw, { skipImageLinks: true });
  const inlinePart = parsed.attachments.find((a) => a.cid === "logo@example.invalid");
  assert.ok(inlinePart); assert.equal(inlinePart.related, true); assert.equal(inlinePart.contentDisposition, "inline");
  assert.match(parsed.html, /src="cid:logo@example\.invalid"/);
  assert.equal(parsed.attachments.some((a) => a.filename === "brief.pdf"), false);
  const forwarded = await service.replyDraft({ id: message.id, mode: "forward" });
  assert.deepEqual(forwarded.attachments.map((a) => a.filename).sort(), ["brief.pdf", "logo.png"]);
});
test("schedule persists, stale confirmations reject and cancellation during MIME preparation prevents SMTP", async (t) => {
  const { service, advance, calls } = await fixture(t);
  const scheduledAt = "2026-11-05T08:01:00Z";
  const draft = service.saveDraft({ accountId: "me", to: "client@example.invalid", text: "synthetic", scheduledAt, sendTimeZone: "Asia/Shanghai" });
  assert.equal(service.store.get("drafts", draft.id).scheduledAt, scheduledAt);
  const stale = service.preview("send", { draftId: draft.id, scheduledAt }, human); advance(55000);
  await assert.rejects(service.confirm(stale.id, human), { code: "INVALID_SEND_TIME" });
  const preview = service.preview("send", { draftId: draft.id, scheduledAt: null }, human); const queued = await service.confirm(preview.id, human);
  advance(10000); const delivery = service.deliver(queued); await service.invoke({ action: "drafts.cancel", id: draft.id }, human); await delivery;
  assert.equal(calls(), 0); assert.equal(service.store.get("drafts", draft.id).status, "draft");
});
for (const scheduled of [false, true]) test(`${scheduled ? "scheduled" : "immediate"} accepted mail leaves drafts even if sent copy fails; failed and uncertain stay`, async (t) => {
  const { service, advance, calls } = await fixture(t);
  const draft = service.saveDraft({ accountId: "me", to: "client@example.invalid", text: "synthetic" });
  const preview = service.preview("send", { draftId: draft.id, scheduledAt: scheduled ? "2026-11-05T08:01:00Z" : null }, human);
  await service.confirm(preview.id, human); assert.equal(pendingDrafts(service.state(human).drafts).length, 1);
  advance(scheduled ? 60000 : 10000); await service.tick(); assert.equal(calls(), 1);
  assert.equal(service.store.get("drafts", draft.id).status, "sent"); assert.equal(pendingDrafts(service.store.list("drafts")).length, 0);
  await service.tick(); assert.equal(calls(), 1);
});
for (const scheduled of [false, true]) for (const [code, status] of [["EAUTH", "failed"], ["ECONNRESET", "uncertain"]]) test(`${scheduled ? "scheduled" : "immediate"} ${status} sends retain the draft and never retry`, async (t) => {
  const { service, advance, calls } = await fixture(t, async () => { throw Object.assign(new Error("synthetic"), { code }); });
  const draft = service.saveDraft({ accountId: "me", to: "client@example.invalid", text: "synthetic" });
  const preview = service.preview("send", { draftId: draft.id, scheduledAt: scheduled ? "2026-11-05T08:01:00Z" : null }, human); await service.confirm(preview.id, human); advance(scheduled ? 60000 : 10000); await service.tick(); await service.tick();
  assert.equal(calls(), 1); assert.equal(service.store.get("drafts", draft.id).status, status); assert.equal(pendingDrafts(service.store.list("drafts")).length, 1);
});
test("MIME failure after cancel cannot overwrite the user's updated draft", async (t) => {
  const { service, calls } = await fixture(t);
  const attachment = await service.upload({ filename: "synthetic.txt", contentType: "text/plain", base64: Buffer.from("fixture").toString("base64") });
  const draft = service.saveDraft({ accountId: "me", to: "client@example.invalid", text: "old", attachments: [attachment] });
  const queued = await service.confirm(service.preview("send", { draftId: draft.id, scheduledAt: null }, human).id, human);
  let reject; service.ensureAttachment = () => new Promise((_resolve, fail) => reject = fail);
  const delivery = service.deliver(queued); const cancelled = await service.invoke({ action: "drafts.cancel", id: draft.id }, human); service.saveDraft({ ...cancelled, text: "new user input" }); reject(new Error("synthetic read failure")); await delivery;
  assert.equal(service.store.get("drafts", draft.id).text, "new user input"); assert.equal(service.store.get("drafts", draft.id).status, "draft"); assert.equal(calls(), 0);
});
test("sender config changes during MIME compilation require a fresh preview", async (t) => {
  const { service, calls } = await fixture(t);
  const attachment = await service.upload({ filename: "synthetic.txt", contentType: "text/plain", base64: Buffer.from("fixture").toString("base64") });
  const draft = service.saveDraft({ accountId: "me", to: "client@example.invalid", text: "old", attachments: [attachment] });
  const queued = await service.confirm(service.preview("send", { draftId: draft.id, scheduledAt: null }, human).id, human);
  let done; const stored = service.store.get("attachments", attachment.id); service.ensureAttachment = () => new Promise((resolve) => done = () => resolve(stored));
  const delivery = service.deliver(queued); service.store.put("accounts", { ...service.account("me"), email: "changed@example.invalid" }); done(); await delivery;
  assert.equal(service.store.get("drafts", draft.id).status, "needs-confirmation"); assert.equal(calls(), 0);
});
test("all recipients rejected keeps the draft with a definite failure", async (t) => {
  const { service, advance } = await fixture(t, async () => ({ accepted: [], rejected: ["client@example.invalid"] }));
  const draft = service.saveDraft({ accountId: "me", to: "client@example.invalid", text: "synthetic" });
  await service.confirm(service.preview("send", { draftId: draft.id, scheduledAt: null }, human).id, human); advance(10000); await service.tick();
  assert.equal(service.store.get("drafts", draft.id).status, "failed"); assert.equal(pendingDrafts(service.store.list("drafts")).length, 1);
});
