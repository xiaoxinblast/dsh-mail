// 本轮修复的界面验收：发送/回复成功后自动同步已发送副本；点击未读邮件立即标记已读；
// 未读行有「未读」标签、淡底色、加粗加深，与已读行一眼可分。
// 独立合成数据库 + 真实 React App + 合成邮件传输（不联网、不发真实邮件）。
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { MailService } from "../src/service.mjs";
import { normalizeAccount } from "../src/mail.mjs";

await mkdir(".cache/screenshots", { recursive: true });
let clockNow = Date.now(), sends = 0, flags = 0, foldersCalls = 0, scans = 0, appended = null, replyDraftId = null;
const transport = {
  close: async () => {},
  send: async (account, raw) => { sends++; return { accepted: ["client@example.invalid"], rejected: [] }; },
  findSent: async () => [],
  append: async (account, folder, raw, flagsList, date) => { appended = { folderId: folder.id, flags: flagsList, date }; return true; },
  folders: async () => { foldersCalls++; return [{ id: "inbox", path: "INBOX", role: "\\Inbox", selectable: true, delimiter: "/" }, { id: "sent", path: "已发送", role: "\\Sent", selectable: true, delimiter: "/" }]; },
  scan: async (account, folder, known, batch) => {
    scans++;
    const uids = known.map((m) => m.uid);
    if (folder.id === "sent" && appended && !uids.includes(1)) {
      const draft = replyDraftId ? service.store.get("drafts", replyDraftId) : null;
      await batch([{ accountId: "demo", folderId: "sent", uid: 1, uidValidity: "1", messageId: draft?.messageId || "<sent-reply@review.invalid>", threadId: draft?.inReferences?.[0] || "<reply-sync@review.invalid>", rulesPending: false, subject: draft?.subject || "Re: 需要回复的邮件", text: "自动同步回来的已发送邮件正文", html: "<p>自动同步回来的已发送邮件正文</p>", bodyLoaded: true, from: [{ address: "me@example.invalid" }], to: [{ address: "client@example.invalid" }], cc: [], attachments: [], flags: ["\\Seen"], date: appended.date || new Date(clockNow).toISOString() }]);
      uids.unshift(1);
    }
    return { uids, uidValidity: "1", highestModseq: null };
  },
  flags: async () => { flags++; await new Promise((done) => setTimeout(done, 350)); return true; }
};
const service = new MailService({ directory: await mkdtemp(resolve(".cache/send-sync-read-ui-")), transport, clock: () => clockNow });
service.store.put("accounts", { ...normalizeAccount({ id: "demo", name: "验收邮箱", email: "me@example.invalid", imapHost: "127.0.0.1", smtpHost: "127.0.0.1" }), initialSynced: true, authFailed: true, status: "connected", folders: { sent: "sent" } });
for (const [id, path, role] of [["inbox", "INBOX", "\\Inbox"], ["sent", "已发送", "\\Sent"]]) service.store.put("folders", { id, path, role, accountId: "demo", uidValidity: "1", selectable: true, delimiter: "/", count: 0 });
const seed = [
  { id: "unread-a", subject: "未读邮件 A：周五交付确认", seen: false },
  { id: "unread-b", subject: "未读邮件 B：报价单复核", seen: false },
  { id: "read-c", subject: "已读邮件 C：历史记录", seen: true },
  { id: "reply-mail", subject: "需要回复的邮件", seen: true }
];
for (const [index, message] of seed.entries()) service.store.upsertMessage({ id: message.id, accountId: "demo", folderId: "inbox", uid: index + 1, uidValidity: "1", messageId: `<${message.id}@review.invalid>`, date: new Date(Date.UTC(2026, 11, 22, 3, index)).toISOString(), subject: message.subject, text: `${message.subject}的合成正文。`, html: `<p>${message.subject}的合成正文。</p>`, bodyLoaded: true, from: [{ name: "客户", address: "client@example.invalid" }], to: [{ address: "me@example.invalid" }], cc: [], attachments: [], flags: message.seen ? ["\\Seen"] : [] });
await service.invoke({ action: "settings.save", value: { theme: "light", pageSize: 50 } }, { kind: "human" });
service.start();

const built = await build({ stdin: { contents: "import React from 'react';import{createRoot}from'react-dom/client';import{App} from'./ui/workbench.jsx';const call=async(_id,operation,signal)=>{const r=await fetch('/api',{method:'POST',body:JSON.stringify(operation),signal});const v=await r.json();if(v.fixtureError)throw new Error(v.fixtureError);return v;};createRoot(document.getElementById('root')).render(<App sessionId='send-sync-read-ui' call={call}/>);", resolveDir: process.cwd(), loader: "jsx" }, bundle: true, write: false, loader: { ".css": "text" }, define: { "process.env.NODE_ENV": '"production"' } });
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/client.js") { res.setHeader("Content-Type", "text/javascript"); res.end(built.outputFiles[0].text); return; }
    if (req.url === "/api") { const chunks = []; for await (const chunk of req) chunks.push(chunk); const args = JSON.parse(Buffer.concat(chunks).toString() || "{}"); const result = await service.invoke(args, { kind: "human", sessionId: "send-sync-read-ui" }); res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(result)); return; }
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>DSH Mail 发送同步与已读验收</title><style>:root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f4f6fb;--dsw-alias-border-l2:#dce3ef;--dsw-alias-label-primary:#202c43;--dsw-alias-label-secondary:#5b6a83;--dsw-alias-brand-primary:#2563eb;--dsw-alias-state-error-primary:#c44555}[data-theme=dark]{--dsw-alias-bg-layer-1:#151b28;--dsw-alias-bg-layer-2:#1e2738;--dsw-alias-border-l2:#354158;--dsw-alias-label-primary:#e9eef8;--dsw-alias-label-secondary:#a8b5cd}body{margin:0;font:14px system-ui}#root{height:100vh}</style><div id="root"></div><script src="/client.js"></script></html>');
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
  const shot = async (name) => { await page.waitForTimeout(200); await page.screenshot({ path: `.cache/screenshots/send-sync-read-${name}.png` }); };
  const stylesOf = (locator) => locator.evaluate((row) => {
    const subject = row.querySelector("h3"), sender = row.querySelector(".dm-message-top strong"), tag = row.querySelector(".dm-unread-tag");
    return { subjectWeight: Number(getComputedStyle(subject).fontWeight), senderWeight: Number(getComputedStyle(sender).fontWeight), subjectColor: getComputedStyle(subject).color, background: getComputedStyle(row).backgroundColor, tag: tag?.textContent || "", tagVisible: !!tag && getComputedStyle(tag).display !== "none" };
  });
  await page.goto(url); await root().waitFor(); await page.waitForTimeout(800);

  // 1. 未读行有明确的文字标签 + 底色 + 加粗，已读行没有；一眼能看出区别。
  const unreadRow = root().locator(".dm-message-row.unread").first();
  const readRow = root().locator(".dm-message-row:not(.unread)").first();
  await expect(root().locator(".dm-message-row.unread")).toHaveCount(2);
  await expect(root().locator(".dm-unread-tag")).toHaveCount(2);
  await expect(unreadRow.locator(".dm-unread-tag")).toHaveText("未读");
  await expect(readRow.locator(".dm-unread-tag")).toHaveCount(0);
  const unreadStyle = await stylesOf(unreadRow), readStyle = await stylesOf(readRow);
  assert.ok(unreadStyle.subjectWeight >= 700 && readStyle.subjectWeight <= 600, `未读主题应更粗 ${JSON.stringify([unreadStyle.subjectWeight, readStyle.subjectWeight])}`);
  assert.notEqual(unreadStyle.background, readStyle.background, `未读行应有不同底色 ${JSON.stringify([unreadStyle.background, readStyle.background])}`);
  assert.equal(unreadStyle.tag, "未读"); assert.equal(readStyle.tagVisible, false);
  await shot("light-wide-unread-list");
  checks.push("未读行有「未读」文字标签、淡底色与更粗更深的字，已读行没有这些标记（浅色宽屏）");

  // 1.5 关掉「打开邮件时自动标为已读」后，点击未读邮件不应擅自标已读（新加的点击已读也要遵守这个设置）。
  await service.invoke({ action: "settings.save", value: { markReadOnOpen: false } }, { kind: "human" });
  await page.reload(); await root().waitFor(); await page.waitForTimeout(800);
  const flagsBefore = flags;
  await root().locator(".dm-message-row", { hasText: "未读邮件 A" }).locator("button.dm-message").click();
  await page.waitForTimeout(900);
  await expect(root().locator(".dm-message-row", { hasText: "未读邮件 A" })).toHaveClass(/unread/);
  assert.equal(service.message("unread-a").seen, false, "关闭自动已读后点击不应标已读");
  assert.equal(flags, flagsBefore, "关闭自动已读后点击不应提交已读标记");
  await service.invoke({ action: "settings.save", value: { markReadOnOpen: true } }, { kind: "human" });
  await page.reload(); await root().waitFor(); await page.waitForTimeout(800);
  checks.push("关闭「打开邮件时自动标为已读」后，点击未读邮件仍保持未读（新加的点击已读遵守设置）");

  // 2. 点击未读邮件：不用等服务器，行立即变已读（标签、圆点、底色消失）；随后服务器也确实标为已读。
  const targetId = "unread-a";
  assert.equal(service.message(targetId).seen, false);
  await root().locator(".dm-message-row", { hasText: "未读邮件 A" }).locator("button.dm-message").click();
  await expect(root().locator(".dm-message-row", { hasText: "未读邮件 A" })).not.toHaveClass(/unread/);
  await expect(root().locator(".dm-unread-tag")).toHaveCount(1);
  await expect.poll(() => service.message(targetId).seen, { timeout: 10000 }).toBe(true);
  assert.ok(flags >= 1, "点击未读邮件应自动提交已读标记");
  await page.waitForTimeout(600);
  await expect(root().locator(".dm-message-row", { hasText: "未读邮件 A" })).not.toHaveClass(/unread/);
  await shot("light-after-click-unread");
  checks.push("点击未读邮件后立即去掉未读样式（不等服务器往返），随后服务器也标为已读，没有点任何「标为已读」按钮");
  await root().getByRole("button", { name: "返回邮件列表" }).click();
  await page.waitForTimeout(300);

  // 3. 回复并发送：发出后自动同步一次，已发送副本不用手动点「同步邮箱」就会出现。
  await root().locator(".dm-message-row", { hasText: "需要回复的邮件" }).locator("button.dm-message").click();
  await root().getByRole("button", { name: "回复", exact: true }).click();
  await root().locator(".dm-composer").waitFor();
  await page.locator(".dm-editor .ProseMirror").click();
  await page.keyboard.type("这是回复正文");
  await page.waitForTimeout(1400);
  replyDraftId = service.store.list("drafts").filter((d) => d.sourceMessageId === "reply-mail").sort((a, b) => b.revision - a.revision)[0]?.id || null;
  assert.ok(replyDraftId, "回复草稿应保存");
  await root().getByRole("button", { name: "预览并发送 →" }).click();
  await expect(page.locator(".dm-send-preview")).toBeVisible();
  await page.getByRole("button", { name: "确认发送" }).click();
  await expect(page.locator(".dm-send-preview")).toHaveCount(0);
  const foldersBeforeSend = foldersCalls;
  assert.equal(foldersBeforeSend, 0, "发送前没有自动同步");
  clockNow += 12000; await service.tick();
  await expect.poll(() => service.store.get("drafts", replyDraftId).status, { timeout: 10000 }).toBe("sent");
  while (service.syncing.size) await Promise.all([...service.syncing.values()]);
  assert.equal(sends, 1, "只调用一次 SMTP");
  assert.ok(foldersCalls > 0 && scans > 0, "发送成功后应自动同步一次邮箱（不需要手动点同步）");
  const synced = service.store.search({ folderIds: ["sent"] }).items;
  assert.ok(synced.some((m) => m.subject === "Re: 需要回复的邮件"), "自动同步后已发送文件夹里应出现这封邮件");
  // 不点「同步邮箱」，刷新页面后直接打开已发送就能看到刚发出的邮件。
  await page.reload(); await root().waitFor(); await page.waitForTimeout(800);
  await root().locator(".dm-rail button[aria-label='已发送']").click(); await page.waitForTimeout(600);
  await expect(root().locator(".dm-message-row", { hasText: "Re: 需要回复的邮件" })).toHaveCount(1);
  await shot("sent-list-auto-synced");
  checks.push("回复并发送成功后自动同步一次（未点「同步邮箱」），已发送列表马上能看到刚发出的邮件");
  await root().locator(".dm-rail button[aria-label='邮件']").click(); await page.waitForTimeout(500);

  // 4. 深色主题：未读标签、底色、加粗仍然清楚，已读与未读可分。
  await service.invoke({ action: "settings.save", value: { theme: "dark" } }, { kind: "human" });
  await page.reload(); await root().waitFor(); await page.waitForTimeout(800);
  await expect(root().locator(".dm-message-row.unread")).toHaveCount(1);
  await expect(root().locator(".dm-unread-tag")).toHaveCount(1);
  const darkUnread = await stylesOf(root().locator(".dm-message-row.unread").first());
  const darkRead = await stylesOf(root().locator(".dm-message-row:not(.unread)").first());
  assert.ok(darkUnread.subjectWeight >= 700 && darkRead.subjectWeight <= 600, "深色主题未读字重更粗");
  assert.notEqual(darkUnread.background, darkRead.background, "深色主题未读行底色不同");
  assert.equal(darkUnread.tag, "未读");
  await shot("dark-wide-unread-list");
  checks.push("深色主题：未读标签、底色与字重仍清楚，和已读行可分");

  // 5. 390px 窄屏：未读标签不挤掉日期、不横向溢出。
  await service.invoke({ action: "settings.save", value: { theme: "light" } }, { kind: "human" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload(); await root().waitFor(); await page.waitForTimeout(800);
  await expect(root().locator(".dm-unread-tag")).toHaveCount(1);
  assert.ok(await page.evaluate(() => { const el = document.querySelector(".dm-message-list"); return el.scrollWidth - el.clientWidth <= 1; }), "窄屏未读标签不应横向溢出");
  const narrowTag = await root().locator(".dm-unread-tag").boundingBox();
  assert.ok(narrowTag && narrowTag.width > 0 && narrowTag.height > 0, "窄屏未读标签仍完整显示");
  await shot("narrow-unread-list");
  checks.push("390px 窄屏：未读标签完整显示，列表无横向溢出");

  assert.deepEqual(errors, [], `页面不应有报错：${JSON.stringify(errors)}`);
  console.log(checks.map((check) => `✔ ${check}`).join("\n"));
  console.log(`界面验收通过：${checks.length} 组检查，页面错误 ${errors.length} 条，SMTP 调用 ${sends} 次`);
} finally {
  await browser.close();
  await service.close();
  server.close();
}
