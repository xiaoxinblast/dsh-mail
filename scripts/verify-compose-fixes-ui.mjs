// 本轮修复的界面验收：未读筛选；写信、预览、阅读本机发出的旧邮件行距/空行一致（含模板与 AI 写入）；AI 回复默认回复全部并可切换收件范围。
// 独立合成数据库 + 真实 React App；不启动日常 Host，不读写用户邮箱数据。
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { MailService } from "../src/service.mjs";
import { normalizeAccount } from "../src/mail.mjs";

await mkdir(".cache/screenshots", { recursive: true });
const service = new MailService({ directory: await mkdtemp(resolve(".cache/compose-fixes-")), transport: { close: async () => {} } });
service.store.put("accounts", { ...normalizeAccount({ id: "demo", name: "验收邮箱", email: "me@example.invalid", imapHost: "127.0.0.1", smtpHost: "127.0.0.1" }), initialSynced: true, authFailed: true, status: "connected", folders: { sent: "sent" } });
for (const [id, path, role] of [["inbox", "INBOX", "\\Inbox"], ["sent", "已发送", "\\Sent"]]) service.store.put("folders", { id, path, role, accountId: "demo", uidValidity: "1", selectable: true });
const seed = [
  { id: "mail-unread-1", subject: "未读邮件：周五交付确认", seen: false },
  { id: "mail-unread-2", subject: "未读邮件：报价单复核", seen: false },
  { id: "mail-read-1", subject: "已经读过的历史记录", seen: true },
  { id: "mail-reply", subject: "需要回复的邮件", seen: true, from: [{ name: "客户", address: "client@example.invalid" }], to: [{ name: "团队成员", address: "team@example.invalid" }], cc: [{ name: "抄送同事", address: "cc@example.invalid" }] },
  { id: "mail-read-2", subject: "已读通知", seen: true },
  { id: "mail-word", subject: "对方发来的 Outlook 邮件", seen: true, text: "对方第一行\n\n对方第二行", html: "<html><head><style>p.MsoNormal, div.MsoNormal { margin:0mm; }</style></head><body><div class=\"WordSection1\"><p class=\"MsoNormal\">对方第一行</p><p class=\"MsoNormal\"><span>&nbsp;</span></p><p class=\"MsoNormal\">对方第二行</p></div></body></html>" }
];
for (const [index, message] of seed.entries()) service.store.upsertMessage({ id: message.id, accountId: "demo", folderId: "inbox", uid: index + 1, uidValidity: "1", messageId: `<${message.id}@review.invalid>`, date: new Date(Date.UTC(2026, 11, 3, 3, index)).toISOString(), subject: message.subject, text: `${message.subject}的合成正文。`, html: `<p>${message.subject}的合成正文。</p>`, bodyLoaded: true, from: [{ name: "客户", address: "client@example.invalid" }], to: [{ address: "me@example.invalid" }], cc: [], attachments: [], flags: message.seen ? ["\\Seen"] : [], ...message });
// 阅读界面验收数据：旧版本发出的邮件（段落 + 空行）及其对应的已发送草稿；收到的邮件保持原样。
const sentHtml = "<p>第一行</p><p><br></p><p>第二行</p><p><br></p><p>第三行</p><blockquote data-mail-quote=\"true\"><p>—— 2026-12-09T09:00:00.000Z client@example.invalid ——</p><p class=\"MsoNormal\">引用原文</p></blockquote>";
service.store.upsertMessage({ id: "mail-sent-old", accountId: "demo", folderId: "sent", uid: 1, uidValidity: "1", messageId: "<sent-old@review.invalid>", date: new Date(Date.UTC(2026, 11, 3, 4, 0)).toISOString(), subject: "Re: 阅读排版验收", text: "第一行\n\n第二行\n\n第三行", html: sentHtml, bodyLoaded: true, from: [{ name: "验收邮箱", address: "me@example.invalid" }], to: [{ name: "客户", address: "client@example.invalid" }], cc: [], attachments: [], flags: ["\\Seen"] });
service.store.put("drafts", { id: "mail-sent-old-draft", accountId: "demo", status: "sent", messageId: "<sent-old@review.invalid>", subject: "Re: 阅读排版验收", text: "第一行\n\n第二行\n\n第三行", html: sentHtml, to: [{ name: "客户", address: "client@example.invalid" }] });
// 合成 AI：只验证界面把生成内容写回草稿，不联网、不调用真实模型。
service.ai = async () => ({ text: "感谢联系。\n\n这是 AI 生成的回复。" });
await service.invoke({ action: "resources.save", kind: "templates", value: { name: "行距验收模板", text: "模板第一行\n\n模板第二行", subject: "" } }, { kind: "human" });
await service.invoke({ action: "settings.save", value: { theme: "light", pageSize: 50 } }, { kind: "human" });
service.start();

const built = await build({ stdin: { contents: "import React from 'react';import{createRoot}from'react-dom/client';import{App}from'./ui/workbench.jsx';const call=async(_id,operation,signal)=>{const r=await fetch('/api',{method:'POST',body:JSON.stringify(operation),signal});const v=await r.json();if(v.fixtureError)throw new Error(v.fixtureError);return v;};createRoot(document.getElementById('root')).render(<App sessionId='compose-fixes-ui' call={call}/>);", resolveDir: process.cwd(), loader: "jsx" }, bundle: true, write: false, loader: { ".css": "text" }, define: { "process.env.NODE_ENV": '"production"' } });
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/client.js") { res.setHeader("Content-Type", "text/javascript"); res.end(built.outputFiles[0].text); return; }
    if (req.url === "/api") { const chunks = []; for await (const chunk of req) chunks.push(chunk); const args = JSON.parse(Buffer.concat(chunks).toString() || "{}"); const result = await service.invoke(args, { kind: "human", sessionId: "compose-fixes-ui" }); res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(result)); return; }
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>DSH Mail 写信验收</title><style>:root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f5f6fa;--dsw-alias-border-l2:#d7dce5;--dsw-alias-label-primary:#17212b;--dsw-alias-label-secondary:#5a6675;--dsw-alias-brand-primary:#2563eb;--dsw-alias-state-error-primary:#c44555}body{margin:0;font:14px system-ui}#root{height:100vh}</style><div id="root"></div><script src="/client.js"></script></html>');
  } catch (error) { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ fixtureError: error.message })); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "msedge", headless: true }), checks = [], errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 780 } });
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  const root = () => page.locator(".dsh-mail");
  const shot = async (name) => { await page.waitForTimeout(150); await page.screenshot({ path: `.cache/screenshots/compose-fixes-${name}.png` }); };
  // 行距验收：编辑器段落与预览行块的字体、行高、段间距必须一致。
  const measureEditor = () => page.locator(".dm-editor .ProseMirror").evaluate((root) => [...root.querySelectorAll(":scope > p")].map((p) => { const r = p.getBoundingClientRect(), s = getComputedStyle(p); return { html: p.innerHTML, height: +r.height.toFixed(1), top: +r.top.toFixed(1), fontSize: s.fontSize, lineHeight: s.lineHeight, marginTop: s.marginTop }; }));
  const measurePreview = () => page.frameLocator(".dm-send-body iframe").locator("body").evaluate((body) => [...body.children].map((el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return { tag: el.tagName, html: el.innerHTML, height: +r.height.toFixed(1), top: +r.top.toFixed(1), fontSize: s.fontSize, lineHeight: s.lineHeight, marginTop: s.marginTop }; }));
  const pitches = (blocks) => blocks.slice(1).map((block, i) => +(block.top - blocks[i].top).toFixed(1));
  const samePitches = (editorPitches, previewPitches, expected) => {
    assert.ok(editorPitches.length >= 1 && previewPitches.length >= editorPitches.length, `行数不足 ${JSON.stringify({ editorPitches, previewPitches })}`);
    for (const pitch of editorPitches) assert.ok(Math.abs(pitch - expected) < 0.6, `编辑器行距应为 ${expected}px，实际 ${JSON.stringify(editorPitches)}`);
    for (const pitch of previewPitches.slice(0, editorPitches.length)) assert.ok(Math.abs(pitch - expected) < 0.6, `预览行距应与编辑器一致 ${expected}px，实际 ${JSON.stringify(previewPitches)}`);
  };
  await page.goto(url);
  await root().waitFor();
  await page.waitForTimeout(700);

  // 1. 邮件列表顶部「只看未读」：点击只留下未读，再点恢复全部。
  const rows = root().locator(".dm-message-row");
  await expect(rows).toHaveCount(seed.length);
  const unreadFilter = root().locator(".dm-list-heading .dm-unread-filter");
  await expect(unreadFilter).toHaveAttribute("aria-pressed", "false");
  await expect(unreadFilter).toHaveText("只看未读");
  await unreadFilter.click();
  await expect(rows).toHaveCount(2);
  await expect(root().locator(".dm-message-row.unread")).toHaveCount(2);
  await expect(unreadFilter).toHaveAttribute("aria-pressed", "true");
  await expect(unreadFilter).toHaveText("显示全部");
  await shot("unread-only");
  await unreadFilter.click();
  await expect(rows).toHaveCount(seed.length);
  await expect(unreadFilter).toHaveAttribute("aria-pressed", "false");
  checks.push(`列表顶部「只看未读」把当前视图筛到 2 封未读，再点「显示全部」恢复 ${seed.length} 封`);

  // 2. 写信按两次回车留空行：编辑器和发送预览的行距、空行高度完全一致。
  await page.getByRole("button", { name: "写邮件" }).click();
  await page.getByLabel("收件人").fill("client@example.invalid");
  await page.getByLabel("主题").fill("空行验收");
  const editor = page.locator(".dm-editor .ProseMirror");
  await editor.click();
  await page.keyboard.type("第一行");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("第二行");
  await page.waitForTimeout(1400);
  const composeDraft = service.store.list("drafts").find((d) => d.subject === "空行验收");
  assert.ok(composeDraft, "应保存空行验收草稿");
  assert.match(composeDraft.html, /<p>第一行<\/p><p><br><\/p><p>第二行<\/p>/, `保存的草稿应保留空行 ${composeDraft.html}`);
  assert.equal(composeDraft.text, ["第一行", "", "第二行"].join(String.fromCharCode(10)), `纯文本版本不一致`);
  const typedEditor = await measureEditor();
  assert.equal(typedEditor.length, 3, `编辑器应有 3 个段落 ${JSON.stringify(typedEditor)}`);
  assert.ok(typedEditor.every((block) => Math.abs(block.height - 23.8) < 0.6), `空段落只应占一行 ${JSON.stringify(typedEditor.map((b) => b.height))}`);
  assert.deepEqual(pitches(typedEditor), [23.8, 23.8]);
  await page.getByRole("button", { name: "预览并发送 →" }).click();
  const preview = page.locator(".dm-send-preview");
  await expect(preview).toBeVisible();
  await page.waitForTimeout(800);
  const typedPreview = (await measurePreview()).slice(0, 3);
  assert.deepEqual(typedPreview.map((block) => block.tag), ["DIV", "DIV", "DIV"], `预览正文应使用无段落边距的行块 ${JSON.stringify(typedPreview)}`);
  assert.ok(typedPreview.every((block) => Math.abs(block.height - 23.8) < 0.6), `预览空行也只应占一行 ${JSON.stringify(typedPreview.map((b) => b.height))}`);
  samePitches(pitches(typedEditor), pitches(typedPreview), 23.8);
  await shot("preview-blank-line");
  await page.getByRole("button", { name: "取消操作" }).click();
  await expect(preview).toHaveCount(0);
  checks.push("写信与发送预览行距一致（每行 23.8px），按两次回车只空一行，草稿纯文本也是单个空行");

  // 3. 模板和 AI 写进来的空行同样只占一行，预览与编辑器一致。
  await page.getByRole("button", { name: "写邮件" }).click();
  await page.getByLabel("收件人").fill("client@example.invalid");
  await page.getByLabel("主题").fill("模板与 AI 行距");
  await page.locator("summary[aria-label='模板与签名']").click();
  await page.getByLabel("插入模板").selectOption({ label: "行距验收模板" });
  await page.waitForTimeout(600);
  const templateEditor = await measureEditor();
  assert.equal(templateEditor.length, 3, `模板应写入 3 个段落 ${JSON.stringify(templateEditor)}`);
  assert.ok(templateEditor.every((block) => Math.abs(block.height - 23.8) < 0.6), `模板空行只应占一行 ${JSON.stringify(templateEditor.map((b) => b.height))}`);
  assert.deepEqual(pitches(templateEditor), [23.8, 23.8]);
  await page.getByRole("button", { name: "AI 写信", exact: true }).click();
  await expect(page.locator(".dm-ai-toolbar")).toBeVisible();
  await page.locator(".dm-ai-toolbar button", { hasText: "生成" }).click();
  await expect(editor).toContainText("这是 AI 生成的回复");
  await page.waitForTimeout(400);
  const aiEditor = await measureEditor();
  assert.equal(aiEditor.length, 3, `AI 正文应有 3 个段落 ${JSON.stringify(aiEditor)}`);
  assert.ok(aiEditor.every((block) => Math.abs(block.height - 23.8) < 0.6), `AI 正文的空行只应占一行 ${JSON.stringify(aiEditor.map((b) => b.height))}`);
  assert.deepEqual(pitches(aiEditor), [23.8, 23.8]);
  await shot("template-ai-compose");
  await page.getByRole("button", { name: "预览并发送 →" }).click();
  await expect(preview).toBeVisible();
  await page.waitForTimeout(800);
  const aiPreview = (await measurePreview()).slice(0, 3);
  samePitches(pitches(aiEditor), pitches(aiPreview), 23.8);
  await shot("template-ai-lines");
  await page.getByRole("button", { name: "取消操作" }).click();
  await expect(preview).toHaveCount(0);
  await page.locator(".dm-composer").getByRole("button", { name: "← 关闭" }).click();
  await page.waitForTimeout(500);
  checks.push("模板与 AI 写进来的空行在编辑器和预览里都只占一行，行距与手工输入一致");

  // 4. 阅读本机发出的邮件：旧版本发出的邮件也按逐行排版显示（只空一行），收到的邮件保持发送方原样。
  await root().locator(".dm-rail button[aria-label='已发送']").click();
  await root().locator(".dm-message-row", { hasText: "阅读排版验收" }).locator("button.dm-message").click();
  const sentFrame = page.frameLocator("iframe[title='邮件正文']");
  await sentFrame.locator("body").waitFor();
  await page.waitForTimeout(900);
  const sentLayout = await sentFrame.locator("body").evaluate((body) => ({
    blocks: [...body.children].map((el) => { const r = el.getBoundingClientRect(); return { tag: el.tagName, text: (el.textContent || "").trim().slice(0, 6), height: +r.height.toFixed(1), top: +r.top.toFixed(1) }; }),
    hasQuoteCard: [...body.children].some((el) => el.tagName === "SECTION"),
    quoteAsDiv: [...body.querySelectorAll("div")].some((el) => el.children.length === 0 && (el.textContent || "").trim() === "引用原文"),
    quoteAsParagraph: [...body.querySelectorAll("p")].some((el) => (el.textContent || "").trim() === "引用原文")
  }));
  const sentLines = sentLayout.blocks.slice(0, 5);
  assert.deepEqual(sentLines.map((block) => block.tag), ["DIV", "DIV", "DIV", "DIV", "DIV"], `已发送邮件正文应逐行显示 ${JSON.stringify(sentLayout.blocks.slice(0, 6))}`);
  assert.deepEqual(sentLines.map((block) => block.text), ["第一行", "", "第二行", "", "第三行"], `已发送邮件中的空行只应占一行 ${JSON.stringify(sentLines)}`);
  assert.ok(sentLines.every((block) => Math.abs(block.height - 23.1) < 1), `已发送邮件行高应与阅读界面一致 ${JSON.stringify(sentLines.map((b) => b.height))}`);
  assert.ok(sentLayout.hasQuoteCard, "已发送邮件的引用原文仍应显示为引用卡片");
  assert.ok(sentLayout.quoteAsDiv && !sentLayout.quoteAsParagraph, `引用卡片里的 Outlook 段落也应逐行显示 ${JSON.stringify({ quoteAsDiv: sentLayout.quoteAsDiv, quoteAsParagraph: sentLayout.quoteAsParagraph })}`);
  await shot("read-sent-tight");
  await root().locator(".dm-rail button[aria-label='邮件']").click();
  await root().locator(".dm-message-row", { hasText: "已经读过的历史记录" }).locator("button.dm-message").click();
  const receivedFrame = page.frameLocator("iframe[title='邮件正文']");
  await receivedFrame.locator("body").waitFor();
  await page.waitForTimeout(700);
  const receivedParas = await receivedFrame.locator("body").evaluate((body) => [...body.querySelectorAll("p")].map((p) => (p.textContent || "").trim()).filter(Boolean));
  assert.ok(receivedParas.some((text) => text.includes("已经读过的历史记录")), `收到的普通邮件不应被改写排版 ${JSON.stringify(receivedParas)}`);
  // Outlook/Word 生成的邮件自带 margin:0 段落样式；阅读界面丢掉那段样式后应按同样效果逐行显示。
  await root().locator(".dm-message-row", { hasText: "对方发来的 Outlook 邮件" }).locator("button.dm-message").click();
  const wordFrame = page.frameLocator("iframe[title='邮件正文']");
  await wordFrame.locator("body").waitFor();
  await page.waitForTimeout(800);
  const wordLayout = await wordFrame.locator("body").evaluate((body) => {
    const section = body.querySelector(".WordSection1");
    const leaves = section ? [...section.children].map((el) => { const r = el.getBoundingClientRect(); return { tag: el.tagName, text: (el.textContent || "").replace(/\u00a0/g, " ").trim(), height: +r.height.toFixed(1), top: +r.top.toFixed(1) }; }) : [];
    return { leaves, paragraphsInside: section ? section.querySelectorAll("p").length : -1 };
  });
  assert.deepEqual(wordLayout.leaves.map((block) => block.tag), ["DIV", "DIV", "DIV"], `Outlook 邮件段落应逐行显示 ${JSON.stringify(wordLayout)}`);
  assert.deepEqual(wordLayout.leaves.map((block) => block.text), ["对方第一行", "", "对方第二行"], `Outlook 邮件的空行只应占一行 ${JSON.stringify(wordLayout.leaves)}`);
  assert.ok(wordLayout.leaves.every((block) => Math.abs(block.height - 23.1) < 1), `Outlook 邮件行高应统一 ${JSON.stringify(wordLayout.leaves.map((b) => b.height))}`);
  assert.equal(wordLayout.paragraphsInside, 0, "Outlook 邮件不应残留带段落边距的 <p>");
  await shot("read-outlook-tight");
  checks.push("阅读本机旧邮件与 Outlook 邮件按逐行排版显示（空行一行、行距一致，含引用卡片），普通收到的邮件保持原样");

  // 5. AI 回复默认回复全部，写信页 AI 工具条可切到仅回复发件人且不丢正文。
  await root().locator(".dm-message-row", { hasText: "需要回复的邮件" }).locator("button.dm-message").click();
  await expect(root().locator(".dm-reader")).toBeVisible();
  await root().locator("summary[aria-label='邮件 AI 工具']").click();
  await root().locator(".dm-reader-ai .dm-menu-panel button", { hasText: "AI 回复" }).click();
  await expect(root().locator(".dm-composer")).toBeVisible();
  const scope = root().locator(".dm-ai-scope");
  await expect(scope).toBeVisible();
  await expect(scope.getByRole("button", { name: "回复全部" })).toHaveAttribute("aria-pressed", "true");
  await expect(scope.getByRole("button", { name: "仅回复发件人" })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByLabel("收件人")).toHaveValue(/client@example\.invalid/);
  await expect(page.getByLabel("抄送")).toHaveValue(/team@example\.invalid/);
  await expect(page.getByLabel("抄送")).toHaveValue(/cc@example\.invalid/);
  await root().locator(".dm-ai-toolbar button", { hasText: "生成" }).click();
  await expect(editor).toContainText("这是 AI 生成的回复");
  await shot("ai-reply-all");
  await scope.getByRole("button", { name: "仅回复发件人" }).click();
  await expect(scope.getByRole("button", { name: "仅回复发件人" })).toHaveAttribute("aria-pressed", "true");
  await expect(scope.getByRole("button", { name: "回复全部" })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByLabel("抄送")).toHaveValue("");
  await expect(page.getByLabel("收件人")).toHaveValue(/client@example\.invalid/);
  await expect(editor).toContainText("这是 AI 生成的回复");
  await page.waitForTimeout(1100);
  const replyDraft = service.store.list("drafts").find((d) => d.sourceMessageId === "mail-reply");
  assert.equal(replyDraft.replyMode, "reply", "切换后草稿应记录仅回复发件人");
  assert.equal(replyDraft.cc.length, 0, "切换后不应再带抄送");
  assert.match(replyDraft.text, /这是 AI 生成的回复/, "切换收件范围不应丢掉已写正文");
  await shot("ai-reply-sender");
  await scope.getByRole("button", { name: "回复全部" }).click();
  await expect(page.getByLabel("抄送")).toHaveValue(/team@example\.invalid/);
  await expect(page.getByLabel("抄送")).toHaveValue(/cc@example\.invalid/);
  checks.push("AI 回复默认回复全部（发件人 + 原收件人 + 抄送），工具条可切到仅回复发件人并保留 AI 正文");

  // 6. 深色主题：未读筛选和 AI 回复范围按钮仍清晰可见。
  const openReplyAi = async () => {
    await root().locator(".dm-message-row", { hasText: "需要回复的邮件" }).locator("button.dm-message").click();
    await expect(root().locator(".dm-reader")).toBeVisible();
    await root().locator("summary[aria-label='邮件 AI 工具']").click();
    await root().locator(".dm-reader-ai .dm-menu-panel button", { hasText: "AI 回复" }).click();
    await expect(root().locator(".dm-ai-scope")).toBeVisible();
  };
  await service.invoke({ action: "settings.save", value: { theme: "dark" } }, { kind: "human" });
  await page.reload();
  await root().waitFor();
  await page.waitForTimeout(700);
  await root().locator(".dm-list-heading .dm-unread-filter").click();
  await expect(rows).toHaveCount(2);
  await shot("dark-unread");
  await root().locator(".dm-list-heading .dm-unread-filter").click();
  await openReplyAi();
  await expect(root().locator(".dm-ai-scope").getByRole("button", { name: "回复全部" })).toHaveAttribute("aria-pressed", "true");
  await shot("dark-ai-reply");
  checks.push("深色主题下「只看未读」与 AI「回复范围」按钮正常显示，默认仍为回复全部");

  // 7. 390px 窄屏：筛选按钮不挤爆列表标题，AI 回复范围按钮可见且无横向溢出。
  await service.invoke({ action: "settings.save", value: { theme: "light" } }, { kind: "human" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await root().waitFor();
  await page.waitForTimeout(700);
  const overflowX = await page.evaluate(() => { const el = document.querySelector(".dsh-mail"); return el.scrollWidth - el.clientWidth; });
  assert.ok(overflowX <= 1, `窄屏不应横向溢出 ${overflowX}`);
  await root().locator(".dm-list-heading .dm-unread-filter").click();
  await expect(rows).toHaveCount(2);
  const headingFits = await root().locator(".dm-list-heading").evaluate((el) => {
    const box = el.getBoundingClientRect(), button = el.querySelector(".dm-unread-filter").getBoundingClientRect();
    return button.left >= box.left && button.right <= box.right + 1 && button.height > 10;
  });
  assert.ok(headingFits, "窄屏下「只看未读」按钮应完整留在列表标题里");
  await shot("narrow-unread");
  await root().locator(".dm-list-heading .dm-unread-filter").click();
  await openReplyAi();
  await expect(page.getByLabel("收件人")).toHaveValue(/client@example\.invalid/);
  await expect(root().locator(".dm-ai-scope").getByRole("button", { name: "仅回复发件人" })).toBeVisible();
  await shot("narrow-ai-reply");
  checks.push("390px 窄屏下未读筛选按钮完整显示、AI 回复范围按钮可见且页面无横向溢出");

  assert.deepEqual(errors, [], `页面不应有报错：${JSON.stringify(errors)}`);
  console.log(checks.map((check) => `✔ ${check}`).join("\n"));
  console.log(`界面验收通过：${checks.length} 组检查，页面错误 ${errors.length} 条`);
} finally {
  await browser.close();
  await service.close();
  server.close();
}
