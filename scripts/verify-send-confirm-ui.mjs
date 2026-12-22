// 本轮修复的界面验收：回复正文段尾硬换行（Shift+Enter）留下的空行在预览里保留；
// 反复「预览并发送」只留一条待确认预览，发送后不再残留旧预览；重开旧草稿/已发送阅读也能保留空行。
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
let clockNow = Date.now(), sends = 0;
const transport = {
  close: async () => {},
  send: async () => { sends++; return { accepted: ["client@example.invalid"], rejected: [] }; },
  findSent: async () => [],
  append: async () => true
};
const service = new MailService({ directory: await mkdtemp(resolve(".cache/send-confirm-ui-")), transport, clock: () => clockNow });
service.store.put("accounts", { ...normalizeAccount({ id: "demo", name: "验收邮箱", email: "me@example.invalid", imapHost: "127.0.0.1", smtpHost: "127.0.0.1" }), initialSynced: true, authFailed: true, status: "connected", folders: { sent: "sent" } });
for (const [id, path, role] of [["inbox", "INBOX", "\\Inbox"], ["sent", "已发送", "\\Sent"]]) service.store.put("folders", { id, path, role, accountId: "demo", uidValidity: "1", selectable: true, delimiter: "/" });
service.store.upsertMessage({
  id: "mail-reply", accountId: "demo", folderId: "inbox", uid: 1, uidValidity: "1", messageId: "<reply@review.invalid>",
  date: new Date(Date.UTC(2026, 11, 21, 3, 0)).toISOString(), subject: "需要回复的邮件", text: "原信第一行\n\n原信第二行", html: "<p>原信第一行</p><p>原信第二行</p>",
  bodyLoaded: true, from: [{ name: "客户", address: "client@example.invalid" }], to: [{ name: "验收邮箱", address: "me@example.invalid" }], cc: [], attachments: [], flags: ["\\Seen"]
});
await service.invoke({ action: "settings.save", value: { theme: "light", pageSize: 50 } }, { kind: "human" });
service.start();

const built = await build({ stdin: { contents: "import React from 'react';import{createRoot}from'react-dom/client';import{App} from'./ui/workbench.jsx';const call=async(_id,operation,signal)=>{const r=await fetch('/api',{method:'POST',body:JSON.stringify(operation),signal});const v=await r.json();if(v.fixtureError)throw new Error(v.fixtureError);return v;};createRoot(document.getElementById('root')).render(<App sessionId='send-confirm-ui' call={call}/>);", resolveDir: process.cwd(), loader: "jsx" }, bundle: true, write: false, loader: { ".css": "text" }, define: { "process.env.NODE_ENV": '"production"' } });
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/client.js") { res.setHeader("Content-Type", "text/javascript"); res.end(built.outputFiles[0].text); return; }
    if (req.url === "/api") { const chunks = []; for await (const chunk of req) chunks.push(chunk); const args = JSON.parse(Buffer.concat(chunks).toString() || "{}"); const result = await service.invoke(args, { kind: "human", sessionId: "send-confirm-ui" }); res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(result)); return; }
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>DSH Mail 发送确认验收</title><style>:root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f5f6fa;--dsw-alias-border-l2:#d7dce5;--dsw-alias-label-primary:#17212b;--dsw-alias-label-secondary:#5a6675;--dsw-alias-brand-primary:#2563eb;--dsw-alias-state-error-primary:#c44555}body{margin:0;font:14px system-ui}#root{height:100vh}</style><div id="root"></div><script src="/client.js"></script></html>');
  } catch (error) { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ fixtureError: error.message })); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "msedge", headless: true }), checks = [], errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  const root = () => page.locator(".dsh-mail");
  const composer = () => root().locator(".dm-composer");
  const editor = () => composer().locator(".dm-editor .ProseMirror");
  const preview = () => page.locator(".dm-send-preview");
  const shot = async (name) => { await page.waitForTimeout(200); await page.screenshot({ path: `.cache/screenshots/send-confirm-${name}.png` }); };
  const measureEditor = () => editor().evaluate((el) => [...el.children].map((p) => ({ tag: p.tagName, html: p.innerHTML.slice(0, 40), height: +p.getBoundingClientRect().height.toFixed(1) })));
  const measurePreview = () => page.frameLocator(".dm-send-body iframe").locator("body").evaluate((body) => [...body.children].map((el) => { const r = el.getBoundingClientRect(); return { tag: el.tagName, html: el.innerHTML.slice(0, 40), text: (el.textContent || "").trim().slice(0, 16), top: +r.top.toFixed(1), height: +r.height.toFixed(1) }; }));
  const assertBlankLine = async (label) => {
    const blocks = await measurePreview();
    const three = blocks.slice(0, 3);
    assert.deepEqual(three.map((b) => b.tag), ["DIV", "DIV", "DIV"], `${label}：正文应有正文 / 空行 / 正文三个块 ${JSON.stringify(three)}`);
    assert.equal(three[1].html, "<br>", `${label}：中间应是真正的空行`);
    for (const block of three) assert.ok(Math.abs(block.height - 23.8) < 0.6, `${label}：每行只占一行 ${JSON.stringify(three)}`);
    assert.ok(Math.abs(three[2].top - three[0].top - 47.6) < 1, `${label}：空行占 23.8px，三块之间不能再挤在一起`);
    return blocks;
  };
  const openInbox = async () => {
    await root().locator(".dm-rail button[aria-label='邮件']").click();
    await page.waitForTimeout(400);
    await root().locator(".dm-message-row", { hasText: "需要回复的邮件" }).locator("button.dm-message").click();
    await expect(root().locator(".dm-reader h2")).toHaveText("需要回复的邮件");
  };
  const reply = async () => {
    await root().getByRole("button", { name: "回复", exact: true }).click();
    await expect(composer()).toBeVisible();
    await page.waitForTimeout(400);
  };
  const typeBlankLineBody = async (first, second) => {
    await editor().click();
    await page.keyboard.type(first);
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type(second);
    await page.waitForTimeout(1400);
  };
  const closePreviewByCancel = async () => { await preview().getByRole("button", { name: "取消操作" }).click(); await expect(preview()).toHaveCount(0); };
  const closePreviewByX = async () => { await page.locator("dialog.dm-dialog").getByRole("button", { name: "关闭", exact: true }).click(); await expect(preview()).toHaveCount(0); };
  const closeComposer = async () => { await composer().getByRole("button", { name: "← 关闭" }).click(); await expect(composer()).toHaveCount(0); };

  await page.goto(url); await root().waitFor(); await page.waitForTimeout(700);

  // 1. 回复时用 Shift+Enter 在最后一行上方留空行：保存后是真正的空段落，预览里有空行。
  await openInbox(); await reply();
  await typeBlankLineBody("第一行", "第二行");
  const firstDraft = service.store.list("drafts").filter((d) => d.sourceMessageId === "mail-reply").sort((a, b) => b.revision - a.revision)[0];
  assert.equal(firstDraft.html.split("<blockquote")[0], "<p>第一行</p><p><br></p><p>第二行</p>", "段尾硬换行应保存为真正的空段落");
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await expect(preview()).toBeVisible(); await page.waitForTimeout(700);
  await assertBlankLine("回复预览（空行在最后一行上方）");
  await shot("preview-blank-wide");
  checks.push("回复预览：Shift+Enter 留下的段尾空行展开为真正的空段落，三块各占 23.8px，空行不再消失");

  // 2. 反复「预览并发送」只保留一条待确认预览；确认发送后「待确认」不残留、也不再能点出旧预览。
  assert.equal(service.pendingPreviews().length, 1);
  await shot("preview-before-send");
  await closePreviewByX();
  await expect(page.locator(".dm-approval-bar")).toBeVisible();
  assert.equal(service.pendingPreviews().length, 1, "关闭弹窗仍保留这一条待确认");
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await expect(preview()).toBeVisible(); await page.waitForTimeout(400);
  assert.equal(service.pendingPreviews().length, 1, "再次预览后旧的待确认被替换，不会重复出现");
  assert.equal(service.store.list("previews").filter((p) => p.status === "superseded").length, 1);
  await page.getByRole("button", { name: "确认发送" }).click();
  await expect(preview()).toHaveCount(0);
  await expect(page.locator(".dm-approval-bar")).toHaveCount(0);
  assert.equal(service.pendingPreviews().length, 0, "确认后没有遗留的待确认预览");
  clockNow += 12000; await service.tick();
  await expect.poll(() => service.store.get("drafts", firstDraft.id).status).toBe("sent");
  await page.waitForTimeout(1800);
  assert.equal(sends, 1, "只发送一封邮件");
  assert.equal(service.pendingPreviews().length, 0, "发送完成后没有待确认的操作");
  await expect(page.locator(".dm-approval-bar")).toHaveCount(0);
  await shot("after-send");
  await root().locator(".dm-rail-bottom button[aria-label='通知与任务']").click();
  await page.waitForTimeout(400);
  const activity = page.locator("dialog.dm-dialog");
  await expect(activity).not.toContainText("待确认");
  await expect(activity.getByRole("button", { name: /确认发送/ })).toHaveCount(0);
  await shot("activity-after-send");
  await activity.getByRole("button", { name: "关闭", exact: true }).click();
  checks.push("反复预览只留一条待确认；确认并发出后「通知与任务」里没有「待确认」旧预览，也没有重复的确认发送按钮");

  // 3. 已发送的回复在阅读页里同样保留这个空行。
  const sentDraft = service.store.get("drafts", firstDraft.id);
  service.store.upsertMessage({ id: "sent-reply-1", accountId: "demo", folderId: "sent", uid: 1, uidValidity: "1", messageId: sentDraft.messageId, date: sentDraft.sentAt, subject: sentDraft.subject, text: sentDraft.text, html: sentDraft.html, bodyLoaded: true, from: [{ address: "me@example.invalid" }], to: sentDraft.to, cc: [], attachments: [], flags: ["\\Seen"] });
  await page.reload(); await root().waitFor(); await page.waitForTimeout(700);
  await root().locator(".dm-rail button[aria-label='已发送']").click(); await page.waitForTimeout(500);
  await root().locator(".dm-message-row", { hasText: sentDraft.subject }).locator("button.dm-message").click();
  const sentFrame = page.frameLocator("iframe[title='邮件正文']");
  await sentFrame.locator("body").waitFor(); await page.waitForTimeout(700);
  const sentBlocks = await sentFrame.locator("body").evaluate((body) => [...body.children].slice(0, 4).map((el) => ({ tag: el.tagName, html: el.innerHTML.slice(0, 40), text: (el.textContent || "").trim().slice(0, 12), top: +el.getBoundingClientRect().top.toFixed(1), height: +el.getBoundingClientRect().height.toFixed(1) })));
  assert.deepEqual(sentBlocks.slice(0, 3).map((b) => b.tag), ["DIV", "DIV", "DIV"]);
  assert.equal(sentBlocks[1].html, "<br>");
  const sentLineHeight = sentBlocks[0].height;
  assert.ok(Math.abs(sentBlocks[1].top - sentBlocks[0].top - sentLineHeight) < 1 && Math.abs(sentBlocks[2].top - sentBlocks[1].top - sentLineHeight) < 1, `阅读页空行占一整行 ${JSON.stringify(sentBlocks.slice(0, 3))}`);
  await shot("sent-reader-blank");
  checks.push("已发送回复的阅读页：正文 / 空行 / 正文三块，空行占一整行，发出的邮件和预览一致");

  // 4. 关掉再重开保存过的回复草稿：空行还在编辑器和预览里。
  await openInbox(); await reply();
  await typeBlankLineBody("草稿第一行", "草稿第二行");
  await closeComposer();
  await root().locator(".dm-rail button[aria-label='草稿与发件箱']").click(); await page.waitForTimeout(500);
  await root().locator(".dm-message-list button.dm-message", { hasText: "需要回复的邮件" }).first().click();
  await expect(composer()).toBeVisible(); await page.waitForTimeout(500);
  const reopenedEditor = await measureEditor();
  assert.equal(reopenedEditor.length, 3, `重开草稿后编辑器仍应有 3 段 ${JSON.stringify(reopenedEditor)}`);
  assert.equal(reopenedEditor[1].height, 23.8, "重开草稿后空段落只占一行");
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await expect(preview()).toBeVisible(); await page.waitForTimeout(700);
  await assertBlankLine("重开草稿的预览");
  await shot("reopened-draft-preview");
  await closePreviewByCancel(); await closeComposer();
  checks.push("关闭后重开保存过的回复草稿：编辑器 3 段、空段落 23.8px，预览里的空行仍在");

  // 5. 旧版本保存的 <p>文字<br></p> 草稿：编辑器载入和预览都把它恢复成空行。
  service.store.put("drafts", { id: "legacy-hard-break-draft", accountId: "demo", status: "draft", editorMode: "rich", subject: "旧草稿：段尾硬换行", to: [{ address: "client@example.invalid" }], cc: [], bcc: [], attachments: [], text: "旧第一行\n\n旧第二行", html: "<p>旧第一行<br></p><p>旧第二行</p>" });
  await page.reload(); await root().waitFor(); await page.waitForTimeout(700);
  await root().locator(".dm-rail button[aria-label='草稿与发件箱']").click(); await page.waitForTimeout(500);
  await root().locator(".dm-message-list button.dm-message", { hasText: "旧草稿：段尾硬换行" }).click();
  await expect(composer()).toBeVisible(); await page.waitForTimeout(500);
  const legacyEditor = await measureEditor();
  assert.equal(legacyEditor.length, 3, `旧草稿载入编辑器后也应有 3 段 ${JSON.stringify(legacyEditor)}`);
  assert.equal(legacyEditor[1].height, 23.8);
  await shot("legacy-draft-editor");
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await expect(preview()).toBeVisible(); await page.waitForTimeout(700);
  await assertBlankLine("旧草稿的预览");
  await shot("legacy-draft-preview");
  await closePreviewByCancel(); await closeComposer();
  checks.push("旧版本保存的「文字+段尾换行」草稿：重开时编辑器仍有空行，预览也显示空行");

  // 6. 深色主题（1440 宽）：同样保留空行，截图核对。
  await service.invoke({ action: "settings.save", value: { theme: "dark" } }, { kind: "human" });
  await page.reload(); await root().waitFor(); await page.waitForTimeout(700);
  await openInbox(); await reply();
  await typeBlankLineBody("深色第一行", "深色第二行");
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await expect(preview()).toBeVisible(); await page.waitForTimeout(700);
  await assertBlankLine("深色主题的预览");
  await shot("preview-blank-dark");
  await closePreviewByCancel(); await closeComposer();
  checks.push("深色主题：预览正文里的空行同样保留且行距一致");

  // 7. 390px 窄屏：空行保留，发送预览不横向溢出。
  await service.invoke({ action: "settings.save", value: { theme: "light" } }, { kind: "human" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload(); await root().waitFor(); await page.waitForTimeout(700);
  await openInbox(); await reply();
  await typeBlankLineBody("窄屏第一行", "窄屏第二行");
  await composer().getByRole("button", { name: "预览并发送 →" }).click();
  await expect(preview()).toBeVisible(); await page.waitForTimeout(700);
  await assertBlankLine("390px 窄屏的预览");
  assert.ok(await page.evaluate(() => { const el = document.querySelector(".dm-send-preview"); return el.scrollWidth - el.clientWidth <= 1; }), "窄屏发送预览不应横向溢出");
  await shot("preview-blank-narrow");
  await closePreviewByCancel(); await closeComposer();
  checks.push("390px 窄屏：空行仍保留，发送预览无横向溢出");

  assert.deepEqual(errors, [], `页面不应有报错：${JSON.stringify(errors)}`);
  assert.equal(sends, 1, "界面验收只调用一次 SMTP");
  console.log(checks.map((check) => `✔ ${check}`).join("\n"));
  console.log(`界面验收通过：${checks.length} 组检查，页面错误 ${errors.length} 条，SMTP 调用 ${sends} 次`);
} finally {
  await browser.close();
  await service.close();
  server.close();
}
