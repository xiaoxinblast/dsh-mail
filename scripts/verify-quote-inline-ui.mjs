// 本轮修复的界面验收：回复引用里用 cid: 指向的内嵌图片，在「引用往来」和发送预览里按正文显示；
// 不再列为附件或计入附件数量；普通附件、转发带全部附件、新邮件插入图片的行为保持不变。
// 独立合成数据库 + 真实 React App；不启动日常 Host，不读写用户邮箱数据，不发送邮件。
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { build } from "esbuild";
import { deflateSync } from "node:zlib";
import { MailService } from "../src/service.mjs";
import { normalizeAccount, composeDraft } from "../src/mail.mjs";
import { draftAttachments } from "../src/attachments.mjs";
import { simpleParser } from "mailparser";

function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function makePng(w, h, rgb) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.alloc(1 + w * 3); for (let x = 0; x < w; x++) { row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2]; }
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

await mkdir(".cache/screenshots", { recursive: true });
const directory = await mkdtemp(resolve(".cache/quote-inline-ui-"));
let sends = 0;
const service = new MailService({ directory, transport: { close: async () => {}, send: async () => { sends++; throw new Error("No SMTP in UI verification"); } } });
service.store.put("accounts", { ...normalizeAccount({ id: "demo", name: "验收邮箱", email: "me@example.invalid", imapHost: "127.0.0.1", smtpHost: "127.0.0.1" }), initialSynced: true, authFailed: true, status: "connected", folders: {} });
service.store.put("folders", { id: "inbox", accountId: "demo", path: "INBOX", role: "\\Inbox", uidValidity: "1", selectable: true });

const logo = makePng(180, 56, [37, 99, 235]);
const logoPath = join(directory, "inline-logo.png"); await writeFile(logoPath, logo);
const pdf = Buffer.from("%PDF-1.4\nsynthetic attachment\n%%EOF");
const pdfPath = join(directory, "brief.pdf"); await writeFile(pdfPath, pdf);
const inlineImage = { id: "inline-logo-id", filename: "inline-logo.png", contentType: "image/png", size: logo.length, cid: "inline-logo@example.invalid", disposition: "inline", path: logoPath, messageId: "mail-inline" };
const regularFile = { id: "quote-brief-id", filename: "报价单.pdf", contentType: "application/pdf", size: pdf.length, cid: null, disposition: "attachment", path: pdfPath, messageId: "mail-inline" };
service.store.put("attachments", inlineImage);
service.store.put("attachments", regularFile);
const message = service.store.upsertMessage({ id: "mail-inline", accountId: "demo", folderId: "inbox", uid: 1, uidValidity: "1", messageId: "<inline@review.invalid>", date: new Date(Date.UTC(2026, 11, 17, 2, 0)).toISOString(), subject: "带内嵌图片的原信", seen: true, flags: ["\\Seen"], bodyLoaded: true,
  from: [{ name: "客户", address: "client@example.invalid" }], to: [{ name: "验收邮箱", address: "me@example.invalid" }], cc: [], text: "请查看正文中的图片和随信附件。",
  html: '<p>请查看正文中的图片：</p><p><img src="cid:inline-logo@example.invalid" alt="内嵌图片" width="180" height="56"></p><p>以及随信附件。</p>',
  attachments: [inlineImage, regularFile] });
await service.invoke({ action: "settings.save", value: { theme: "light", pageSize: 50 } }, { kind: "human" });
service.start();

const built = await build({ stdin: { contents: "import React from 'react';import{createRoot}from'react-dom/client';import{App} from'./ui/workbench.jsx';const call=async(_id,operation,signal)=>{const r=await fetch('/api',{method:'POST',body:JSON.stringify(operation),signal});const v=await r.json();if(v.fixtureError)throw new Error(v.fixtureError);return v;};createRoot(document.getElementById('root')).render(<App sessionId='quote-inline-ui' call={call}/>);", resolveDir: process.cwd(), loader: "jsx" }, bundle: true, write: false, loader: { ".css": "text" }, define: { "process.env.NODE_ENV": '"production"' } });
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/client.js") { res.setHeader("Content-Type", "text/javascript"); res.end(built.outputFiles[0].text); return; }
    if (req.url === "/api") { const chunks = []; for await (const chunk of req) chunks.push(chunk); const args = JSON.parse(Buffer.concat(chunks).toString() || "{}"); const result = await service.invoke(args, { kind: "human", sessionId: "quote-inline-ui" }); res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(result)); return; }
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>DSH Mail 内嵌图片验收</title><style>:root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f5f6fa;--dsw-alias-border-l2:#d7dce5;--dsw-alias-label-primary:#17212b;--dsw-alias-label-secondary:#5a6675;--dsw-alias-brand-primary:#2563eb;--dsw-alias-state-error-primary:#c44555}body{margin:0;font:14px system-ui}#root{height:100vh}</style><div id="root"></div><script src="/client.js"></script></html>');
  } catch (error) { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ fixtureError: error.message })); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "msedge", headless: true }), checks = [], errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  const root = () => page.locator(".dsh-mail");
  const composer = () => root().locator(".dm-composer");
  const shot = async (name) => { await page.waitForTimeout(200); await page.screenshot({ path: `.cache/screenshots/quote-inline-${name}.png` }); };
  const quoteFrame = () => page.frameLocator("iframe[title='回复引用原文']");
  const previewFrame = () => page.frameLocator("iframe[title='邮件正文预览']");
  const imageWidth = async (frame, selector = "img") => frame.locator(selector).first().evaluate((img) => img.naturalWidth);
  const openInboxMail = async () => {
    if (await root().locator(".dm-rail button[aria-label='邮件']").count()) await root().locator(".dm-rail button[aria-label='邮件']").click();
    await root().locator(".dm-message-row", { hasText: message.subject }).locator("button.dm-message").click();
    await expect(root().locator(".dm-reader h2")).toHaveText(message.subject);
  };
  const openQuote = async () => {
    const details = composer().locator("details.dm-quoted");
    if (!(await details.getAttribute("open") !== null)) await details.locator("summary").click();
    await expect.poll(() => imageWidth(quoteFrame())).toBe(180);
    const source = await quoteFrame().locator("img").first().getAttribute("src");
    assert.match(source || "", /^data:image\/png;base64,/, "引用卡片内嵌图片应换成可显示的图片数据");
    assert.match(await quoteFrame().locator("body").innerText(), /请查看正文中的图片/, "引用原文文字保持完整");
  };
  const closeComposer = async () => { await composer().getByRole("button", { name: "← 关闭" }).click(); await expect(composer()).toHaveCount(0); };
  const closePreview = async () => { await page.locator(".dm-send-preview").getByRole("button", { name: "取消操作" }).click(); await expect(page.locator(".dm-send-preview")).toHaveCount(0); };
  const assertPreview = async (attachmentName) => {
    const preview = page.locator(".dm-send-preview");
    await expect(preview).toBeVisible();
    await expect.poll(() => imageWidth(previewFrame())).toBe(180);
    if (attachmentName) {
      await expect(preview.locator(".dm-send-files-label")).toHaveText("附件 · 1");
      await expect(preview.locator(".dm-send-files .dm-chip")).toHaveCount(1);
      await expect(preview.locator(".dm-send-files")).toContainText(attachmentName);
      assert.doesNotMatch(await preview.locator(".dm-send-files").innerText(), /inline-logo\.png/);
    } else {
      await expect(preview.locator(".dm-send-files")).toHaveCount(0);
    }
  };

  await page.goto(url); await root().waitFor(); await page.waitForTimeout(700);

  // 1. 阅读原信：内嵌图片照常显示，附件列表只有真正的附件。
  await openInboxMail();
  await expect.poll(() => imageWidth(page.frameLocator("iframe[title='邮件正文']"))).toBe(180);
  await expect(root().locator(".dm-attachment-toggle")).toHaveText("附件 · 1");
  assert.doesNotMatch(await root().locator(".dm-attachments").innerText(), /inline-logo\.png/);
  checks.push("阅读原信：内嵌图片按正文显示，附件 · 1 只列出 报价单.pdf");

  // 2. 回复：内嵌图片不列为附件，但在「引用往来」里按正文显示。
  await root().getByRole("button", { name: "回复", exact: true }).click();
  await expect(composer()).toBeVisible();
  await expect(composer().locator(".dm-compose-attachments")).toHaveCount(0);
  assert.doesNotMatch(await composer().innerText(), /inline-logo\.png/);
  const replyDraft = service.store.list("drafts").find((d) => d.sourceMessageId === message.id);
  assert.ok(replyDraft, "回复草稿应保存在本机");
  assert.deepEqual(replyDraft.attachments.map((a) => [a.filename, a.cid]), [["inline-logo.png", "inline-logo@example.invalid"]], "草稿仍保留内嵌图片资源用于随信发送");
  assert.deepEqual(draftAttachments(replyDraft), [], "草稿附件列表不包含内嵌图片");
  await openQuote();
  await shot("reply-quote");
  checks.push("回复写信页：内嵌图片不显示为附件，引用往来里重新显示出来，草稿仍保留内嵌资源随信发送");

  // 3. 回复时自己再加一个普通附件：附件区与发送预览只列它；预览里内嵌图片照常显示；发出 MIME 仍带内嵌资源。
  await composer().getByLabel("添加附件", { exact: true }).setInputFiles({ name: "补充说明.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic reply attachment") });
  await expect(composer().locator(".dm-compose-attachments .dm-chip")).toHaveCount(1);
  await expect(composer().locator(".dm-compose-attachments")).toContainText("补充说明.txt");
  assert.doesNotMatch(await composer().locator(".dm-compose-attachments").innerText(), /inline-logo\.png/);
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await assertPreview("补充说明.txt");
  await shot("reply-preview");
  const savedDraft = service.store.list("drafts").find((d) => d.sourceMessageId === message.id);
  assert.deepEqual(savedDraft.attachments.map((a) => a.filename).sort(), ["inline-logo.png", "补充说明.txt"].sort());
  const mime = await composeDraft(savedDraft, service.account("demo"), (key) => service.store.get("attachments", key));
  const sent = await simpleParser(mime.raw, { skipImageLinks: true });
  const inlinePart = sent.attachments.find((a) => a.cid === "inline-logo@example.invalid");
  assert.ok(inlinePart, "发出的邮件仍带内嵌图片资源");
  assert.equal(inlinePart.related, true); assert.equal(inlinePart.contentDisposition, "inline");
  const ordinaryPart = sent.attachments.find((a) => a.filename === "补充说明.txt");
  assert.ok(ordinaryPart && !ordinaryPart.related && !ordinaryPart.cid, "普通附件仍作为独立附件发送");
  assert.match(sent.html || "", /src="cid:inline-logo@example\.invalid"/);
  assert.match(sent.html || "", /补充说明|请查看正文中的图片/);
  await closePreview();
  await closeComposer();
  checks.push("回复时新增普通附件：写信页和发送预览只列 补充说明.txt（附件 · 1），预览里内嵌图片正常显示，发出的邮件仍正确内嵌图片并附带普通附件");

  // 4. 转发：原信全部附件照旧随信发送，但内嵌图片仍按正文显示、不列为附件。
  await root().getByRole("button", { name: "转发", exact: true }).click();
  await expect(composer()).toBeVisible();
  await expect(composer().locator(".dm-compose-attachments .dm-chip")).toHaveCount(1);
  await expect(composer().locator(".dm-compose-attachments")).toContainText("报价单.pdf");
  assert.doesNotMatch(await composer().locator(".dm-compose-attachments").innerText(), /inline-logo\.png/);
  await openQuote();
  await composer().getByLabel("收件人").fill("client@example.invalid");
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await assertPreview("报价单.pdf");
  await shot("forward-preview");
  await closePreview(); await closeComposer();
  checks.push("转发：普通附件 报价单.pdf 仍列出并带出，内嵌图片只作为引用正文显示、不列为附件");

  // 5. 新写邮件插入内嵌图片：图片在正文里显示，不再作为附件列出，也不计入附件数量。
  await root().getByRole("button", { name: "写邮件" }).click();
  await expect(composer()).toBeVisible();
  await composer().getByLabel("收件人").fill("client@example.invalid");
  await composer().getByLabel("主题").fill("内嵌图片新邮件");
  await composer().getByLabel("插入图片").setInputFiles({ name: "inline-note.png", mimeType: "image/png", buffer: logo });
  await expect(composer().locator(".dm-editor .ProseMirror img")).toHaveCount(1);
  await expect(composer().locator(".dm-compose-attachments")).toHaveCount(0);
  await composer().getByLabel("添加附件", { exact: true }).setInputFiles({ name: "补充说明.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic new mail attachment") });
  await expect(composer().locator(".dm-compose-attachments .dm-chip")).toHaveCount(1);
  await expect(composer().locator(".dm-compose-attachments")).toContainText("补充说明.txt");
  assert.doesNotMatch(await composer().locator(".dm-compose-attachments").innerText(), /inline-note\.png/);
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await assertPreview("补充说明.txt");
  await shot("new-compose-preview");
  await closePreview(); await closeComposer();
  checks.push("新邮件插入图片：照片只显示在正文里，不列为附件；普通附件照常显示，预览附件仍为 1 个");

  // 6. 深色主题：回复引用卡片的图片与发送预览正常。
  await service.invoke({ action: "settings.save", value: { theme: "dark" } }, { kind: "human" });
  await page.reload(); await root().waitFor(); await page.waitForTimeout(700);
  await openInboxMail();
  await root().getByRole("button", { name: "回复", exact: true }).click();
  await expect(composer()).toBeVisible();
  await expect(composer().locator(".dm-compose-attachments")).toHaveCount(0);
  await openQuote();
  await shot("dark-reply-quote");
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await assertPreview(null);
  await shot("dark-reply-preview");
  await closePreview(); await closeComposer();
  checks.push("深色主题：回复引用卡片与发送预览里内嵌图片正常显示，附件列表为空");

  // 7. 390px 窄屏：回复与预览不横向溢出，内嵌图片仍按正文显示、不列为附件。
  await service.invoke({ action: "settings.save", value: { theme: "light" } }, { kind: "human" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload(); await root().waitFor(); await page.waitForTimeout(700);
  await openInboxMail();
  await root().getByRole("button", { name: "回复", exact: true }).click();
  await expect(composer()).toBeVisible();
  await expect(composer().locator(".dm-compose-attachments")).toHaveCount(0);
  await openQuote();
  assert.ok(await page.evaluate(() => { const el = document.querySelector(".dsh-mail"); return el.scrollWidth - el.clientWidth <= 1; }), "窄屏回复页不应横向溢出");
  await shot("narrow-reply-quote");
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await assertPreview(null);
  assert.ok(await page.evaluate(() => { const el = document.querySelector(".dm-send-preview"); return el.scrollWidth - el.clientWidth <= 1; }), "窄屏发送预览不应横向溢出");
  await shot("narrow-reply-preview");
  await closePreview(); await closeComposer();
  checks.push("390px 窄屏：回复页和发送预览无横向溢出，内嵌图片仍按正文显示、不列为附件");

  assert.deepEqual(errors, [], `页面不应有报错：${JSON.stringify(errors)}`);
  assert.equal(sends, 0, "界面验收不应调用 SMTP");
  console.log(checks.map((check) => `✔ ${check}`).join("\n"));
  console.log(`界面验收通过：${checks.length} 组检查，页面错误 ${errors.length} 条，SMTP 调用 ${sends} 次`);
} finally {
  await browser.close();
  await service.close();
  server.close();
}
