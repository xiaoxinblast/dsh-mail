// 本轮修复的界面验收：未读行加粗加深、点击后立即恢复常规字体并去掉未读圆点、全部标为已读立即生效。
// 独立合成数据库 + 真实 React App；服务器标记被故意放慢，用来证明界面反馈不再等网络往返。
// 不启动日常 Host，不读写用户邮箱数据。
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { MailService } from "../src/service.mjs";
import { normalizeAccount } from "../src/mail.mjs";

await mkdir(".cache/screenshots", { recursive: true });
const FLAG_REPLY_DELAY = 2000;
const service = new MailService({
  directory: await mkdtemp(resolve(".cache/read-feedback-")),
  transport: { close: async () => {}, flags: async () => { await new Promise((done) => setTimeout(done, FLAG_REPLY_DELAY)); } }
});
service.store.put("accounts", { ...normalizeAccount({ id: "demo", name: "验收邮箱", email: "me@example.invalid", imapHost: "127.0.0.1", smtpHost: "127.0.0.1" }), initialSynced: true, authFailed: true, status: "connected", folders: { sent: "sent" } });
for (const [id, path, role] of [["inbox", "INBOX", "\\Inbox"], ["sent", "已发送", "\\Sent"]]) service.store.put("folders", { id, path, role, accountId: "demo", uidValidity: "1", selectable: true });
const seed = [
  { id: "read-1", subject: "未读邮件 1：周五交付确认", seen: false },
  { id: "read-2", subject: "未读邮件 2：报价单复核", seen: false },
  { id: "read-3", subject: "未读邮件 3：会议纪要", seen: false },
  { id: "read-4", subject: "已读邮件 4：历史记录", seen: true },
  { id: "read-5", subject: "已读邮件 5：归档通知", seen: true }
];
for (const [index, message] of seed.entries()) service.store.upsertMessage({ id: message.id, accountId: "demo", folderId: "inbox", uid: index + 1, uidValidity: "1", messageId: `<${message.id}@review.invalid>`, date: new Date(Date.UTC(2026, 11, 2, 3, index)).toISOString(), subject: message.subject, text: `${message.subject}的合成正文。`, html: `<p>${message.subject}的合成正文。</p>`, bodyLoaded: true, from: [{ name: "客户", address: "client@example.invalid" }], to: [{ address: "me@example.invalid" }], cc: [], attachments: [], flags: message.seen ? ["\\Seen"] : [] });
await service.invoke({ action: "settings.save", value: { theme: "light", pageSize: 50 } }, { kind: "human" });
service.start();

const built = await build({ stdin: { contents: "import React from 'react';import{createRoot}from'react-dom/client';import{App} from'./ui/workbench.jsx';const call=async(_id,operation,signal)=>{const r=await fetch('/api',{method:'POST',body:JSON.stringify(operation),signal});const v=await r.json();if(v.fixtureError)throw new Error(v.fixtureError);return v;};createRoot(document.getElementById('root')).render(<App sessionId='read-feedback-ui' call={call}/>);", resolveDir: process.cwd(), loader: "jsx" }, bundle: true, write: false, loader: { ".css": "text" }, define: { "process.env.NODE_ENV": '"production"' } });
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/client.js") { res.setHeader("Content-Type", "text/javascript"); res.end(built.outputFiles[0].text); return; }
    if (req.url === "/api") { const chunks = []; for await (const chunk of req) chunks.push(chunk); const args = JSON.parse(Buffer.concat(chunks).toString() || "{}"); const result = await service.invoke(args, { kind: "human", sessionId: "read-feedback-ui" }); res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(result)); return; }
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>DSH Mail 已读反馈验收</title><style>:root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f5f6fa;--dsw-alias-border-l2:#d7dce5;--dsw-alias-label-primary:#17212b;--dsw-alias-label-secondary:#5a6675;--dsw-alias-brand-primary:#2563eb;--dsw-alias-state-error-primary:#c44555}[data-theme=dark]{--dsw-alias-bg-layer-1:#141a24;--dsw-alias-bg-layer-2:#1c2431;--dsw-alias-border-l2:#333e4f;--dsw-alias-label-primary:#e7edf7;--dsw-alias-label-secondary:#95a2b8;--dsw-alias-brand-primary:#4d8dff;--dsw-alias-state-error-primary:#e05c6a}body{margin:0;font:14px system-ui}#root{height:100vh}</style><div id="root"></div><script src="/client.js"></script></html>');
  } catch (error) { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ fixtureError: error.message })); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "msedge", headless: true }), checks = [], errors = [];
let page;
const stylesOf = (locator) => locator.evaluate((row) => {
  const subject = row.querySelector("h3"), sender = row.querySelector(".dm-message-top strong"), dot = getComputedStyle(subject, "::before");
  // color-mix 的计算值在 Chromium 里是 color(srgb r g b) 浮点形式，普通颜色是 rgb(...)。
  const brightness = (element) => {
    const value = getComputedStyle(element).color;
    const srgb = value.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
    if (srgb) return srgb.slice(1, 4).reduce((sum, part) => sum + Number(part) * 255, 0);
    const rgb = value.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/i);
    if (rgb) return rgb.slice(1, 4).reduce((sum, part) => sum + Number(part), 0);
    throw new Error(`无法解析颜色 ${value}`);
  };
  return { subjectWeight: Number(getComputedStyle(subject).fontWeight), senderWeight: Number(getComputedStyle(sender).fontWeight), subjectBrightness: brightness(subject), senderBrightness: brightness(sender), dotContent: dot.content, dotWidth: parseFloat(dot.width) || 0 };
});
try {
  page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  const root = () => page.locator(".dsh-mail");
  const shot = async (name) => { await page.waitForTimeout(150); await page.screenshot({ path: `.cache/screenshots/read-feedback-${name}.png` }); };
  const open = async (theme = "light") => { await service.invoke({ action: "settings.save", value: { theme } }, { kind: "human" }); await page.goto(url); await page.locator(".dsh-mail").waitFor(); await page.waitForTimeout(700); };

  await open();
  const rows = root().locator(".dm-message-row");
  await expect(rows).toHaveCount(seed.length);
  await expect(root().locator(".dm-message-row.unread")).toHaveCount(3);
  const unreadStyle = await stylesOf(root().locator(".dm-message-row.unread").first());
  const readStyle = await stylesOf(root().locator(".dm-message-row:not(.unread)").first());
  assert.ok(unreadStyle.subjectWeight >= 700 && unreadStyle.senderWeight >= 700, `未读行应为加粗 ${JSON.stringify(unreadStyle)}`);
  assert.ok(readStyle.subjectWeight <= 600 && readStyle.senderWeight <= 600, `已读行应为常规字重 ${JSON.stringify(readStyle)}`);
  assert.ok(unreadStyle.subjectBrightness < readStyle.subjectBrightness, "浅色主题下未读主题应更深");
  assert.ok(unreadStyle.senderBrightness < readStyle.senderBrightness, "浅色主题下未读发件人应更深");
  assert.ok(unreadStyle.dotWidth > 0 && readStyle.dotContent === "none", `未读圆点只应出现在未读行 ${JSON.stringify([unreadStyle.dotContent, readStyle.dotContent])}`);
  await shot("light-before");
  checks.push("未读邮件行加粗加深并保留圆点，已读行恢复常规字重与颜色");

  // 标记被故意放慢 2 秒：点击后界面必须立即变为已读，而不是等服务器确认。
  await rows.filter({ hasText: "未读邮件 1" }).locator("button.dm-message").click();
  const opened = root().locator(".dm-message-row").filter({ hasText: "未读邮件 1" });
  await expect(root().locator(".dm-message-row.unread")).toHaveCount(2);
  await expect(opened).not.toHaveClass(/unread/);
  const openedStyle = await stylesOf(opened);
  assert.ok(openedStyle.subjectWeight <= 600 && openedStyle.dotContent === "none", `点击后应立即恢复常规样式 ${JSON.stringify(openedStyle)}`);
  assert.equal(service.message("read-1").seen, false, "服务器标记尚未完成时界面已经按已读显示");
  await shot("light-after-open");
  await expect.poll(() => service.message("read-1").seen, { timeout: 15000 }).toBe(true);
  checks.push("点击未读邮件后立即恢复常规字体、圆点立即消失，服务器标记在后台完成");

  await root().getByRole("button", { name: "全部标为已读", exact: true }).click();
  const dialog = root().getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("将把 2 封未读标为已读");
  await dialog.getByRole("button", { name: "标为已读", exact: true }).click();
  await expect(root().locator(".dm-message-row.unread")).toHaveCount(0);
  await shot("light-after-read-all");
  await expect.poll(() => ["read-2", "read-3"].every((id) => service.message(id).seen), { timeout: 20000 }).toBe(true);
  await page.waitForTimeout(1200);
  await expect(root().locator(".dm-message-row.unread")).toHaveCount(0);
  checks.push("全部标为已读后列表立即全部显示为已读，后台逐封同步完成");

  // 重新放两封未读，检查深色主题下的对比与即时反馈。
  service.store.upsertMessage({ ...service.message("read-2"), flags: [] });
  service.store.upsertMessage({ ...service.message("read-3"), flags: [] });
  await open("dark");
  await expect(root().locator(".dm-message-row.unread")).toHaveCount(2);
  const darkUnread = await stylesOf(root().locator(".dm-message-row.unread").first());
  const darkRead = await stylesOf(root().locator(".dm-message-row:not(.unread)").first());
  assert.ok(darkUnread.subjectWeight >= 700 && darkRead.subjectWeight <= 600, "深色主题同样区分字重");
  assert.ok(darkUnread.subjectBrightness > darkRead.subjectBrightness, "深色主题下未读主题应更亮");
  await shot("dark-before");
  await root().locator(".dm-message-row.unread").first().locator("button.dm-message").click();
  await expect(root().locator(".dm-message-row.unread")).toHaveCount(1);
  await shot("dark-after-open");
  checks.push("深色主题下未读/已读对比同样明显，点击后立即切换");

  assert.deepEqual(errors, []);
  await browser.close();
  await service.close();
  await new Promise((done) => server.close(done));
  console.log(JSON.stringify({ checks, pageErrors: errors }, null, 2));
  process.exit(0);
} catch (error) {
  await page?.screenshot({ path: ".cache/screenshots/read-feedback-failure.png" }).catch(() => {});
  console.error("FAILED", error.message, "pageErrors", JSON.stringify(errors));
  await browser.close().catch(() => {});
  await service.close().catch(() => {});
  process.exit(1);
}
