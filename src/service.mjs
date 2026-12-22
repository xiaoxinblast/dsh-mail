import { mkdir, readFile, writeFile, copyFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import JSZip from "jszip";
import { parse as parseCsv } from "csv-parse/sync";
import { stringify as stringifyCsv } from "csv-stringify/sync";
import ICAL from "ical.js";
import { simpleParser } from "mailparser";
import { Store } from "./store.mjs";
import { WindowsVault } from "./vault.mjs";
import { MailTransport, normalizeAccount, parseMessage, composeDraft } from "./mail.mjs";
import { normalizeEvent, exportEvents, importEvents, occurrences, applyInvitation, zoneFor } from "./calendar.mjs";
import { DEFAULT_SETTINGS, CALENDAR_VIEWS, preferredAccount, validateExperienceSettings, notificationAllowed } from "./settings.mjs";
import { QuickAi } from "./quick-ai.mjs";
import { uiState, resourcePage } from "./ui-state.mjs";
import { storageInfo, cleanupPreview, cleanupConfirm, diagnosticInfo } from "./management.mjs";
import { acknowledgeMail, reconcileMailReminders, unreadReminderIds, unannouncedMailIds, recordAnnouncedMailIds } from "./mail-notifications.mjs";
import { FOLDER_SORTS, sentFolders } from "./folders.mjs";
import { validateRule, matches } from "./rules.mjs";
import { id, now, digest, errorInfo, requireValue, cleanFilename, inside, bounded, validateAddresses, addresses } from "./util.mjs";
import packageInfo from "../package.json" with { type: "json" };
import { draftTextParts, keepBlankLines, textHtml } from "./message-format.mjs";
import { downloadableAttachments } from "./attachments.mjs";

const SAFE_RESOURCES = new Set(["tasks", "contacts", "calendars", "signatures", "templates", "saved-searches", "labels"]);
const HUMAN_ONLY = new Set(["accounts.save", "accounts.remove", "preview.confirm", "rules.enable", "backup.restore", "attachments.upload", "files.save", "settings.save", "folders.color", "workbench.state", "workbench.ack", "exports.read", "notifications.test", "ai.generate", "assistant.session", "assistant.context"]);
const PRIVATE_FIELDS = new Set(["ciphertext", "password", "secret", "rawPath"]);
function publicValue(value) { return JSON.parse(JSON.stringify(value, function (key, item) { return PRIVATE_FIELDS.has(key) || (key === "path" && (this.contentType || this.rawPath)) ? undefined : item; })); }
function draftView(draft) { return publicValue(draft); }
function sendIdentity(account) { const { id, email, name, username, smtpHost, smtpPort, smtpSecure, enabled } = account; return { id, email, name, username, smtpHost, smtpPort, smtpSecure, enabled }; }

export class MailService {
  constructor({ directory, vault = new WindowsVault(), transport, clock = () => Date.now(), notify = () => {}, dismissNotify = () => {}, ai = null }) {
    this.store = new Store(directory); this.directory = directory; this.vault = vault; this.clock = clock; this.notify = notify; this.dismissNotify = dismissNotify; this.nativeNotifications = new Map();
    this.abort = new AbortController(); this.syncing = new Map(); this.syncAgain = new Set(); this.work = new Map(); this.sending = false; this.stopped = false;
    this.workbenchViews = new Map(); this.viewEpoch = id(); this.viewSequence = 0;
    this.notificationWork = new Set();
    this.ai = ai; this.aiWork = new Set(); this.quickAi = new QuickAi(this);
    this.transport = transport || new MailTransport({ getPassword: (key) => this.password(key), onChange: (key) => { const a = this.store.get("accounts", key); if (a?.enabled) this.scheduleSync(a); } });
    if (!this.store.get("calendars", "default")) this.store.put("calendars", { id: "default", name: "我的日历", color: "#155e75" });
    this.recover();
  }
  recover() {
    for (const j of this.store.list("jobs")) if (j.status === "running" || j.status === "queued") this.store.put("jobs", { ...j, items: j.items.map((item) => ({ ...item, status: item.status === "running" ? "interrupted" : item.status, copies: item.copies?.map((copy) => ({ ...copy, status: copy.status === "running" ? "unknown" : copy.status })) })), status: "interrupted", error: { code: "HOST_RESTARTED", message: "DSH 已重启。未开始的复制可继续；结果未知的项目保留供核查。" } });
    for (const d of this.store.list("drafts")) {
      if (d.status === "sending") this.store.put("drafts", { ...d, status: "uncertain", error: "上次发送时 DSH 退出，结果未知；核查已发送文件夹后再决定。" });
      else if (d.status === "queued" && Date.parse(d.sendAt) <= this.clock()) this.store.put("drafts", { ...d, status: "needs-confirmation", error: "错过发送时间，请重新预览并确认。" });
    }
  }
  start() { this.contactBackfill = this.backfillContacts().catch((e) => this.store.log("contact-backfill-error", errorInfo(e))); const run = () => { if (this.ticking || this.stopped) return; this.ticking = this.tick().catch((e) => this.store.log("background-error", errorInfo(e))).finally(() => { this.ticking = null; }); }; run(); this.timer = setInterval(run, 1000); this.timer.unref?.(); }
  async password(accountId) { const value = this.store.get("credentials", accountId); requireValue(value?.ciphertext, "CREDENTIAL_REQUIRED", "请在设置中重新输入账号授权码。"); return this.vault.open(value.ciphertext); }
  account(key) { const a = this.store.get("accounts", key); requireValue(a, "ACCOUNT_NOT_FOUND", "账号不存在。"); return a; }
  folder(key) { const f = this.store.get("folders", key); requireValue(f, "FOLDER_NOT_FOUND", "文件夹不存在，请同步后重试。"); return f; }
  message(key) { const m = this.store.message(key); requireValue(m, "MESSAGE_NOT_FOUND", "邮件不存在或已被移动，请刷新。"); return m; }
  assertHuman(context) { requireValue(context.kind === "human", "USER_ACTION_REQUIRED", "此操作需要在 DSH Mail 界面中由用户完成。"); }
  workbenchView(sessionId) {
    const view = this.workbenchViews.get(sessionId);
    if (view && view.expiresAt <= this.clock()) { this.workbenchViews.delete(sessionId); return null; }
    return view || null;
  }
  queueWorkbenchView(target, context) {
    requireValue(typeof context.sessionId === "string" && context.sessionId, "WORKBENCH_SESSION_REQUIRED", "此操作需要当前邮箱助手会话。");
    const query = this.workbenchQuery(target.query ?? {});
    for (const [key, view] of this.workbenchViews) if (view.expiresAt <= this.clock()) this.workbenchViews.delete(key);
    const view = { ...target, page: target.page || "mail", id: id(), epoch: this.viewEpoch, sequence: ++this.viewSequence, sessionId: context.sessionId, query: target.query ? query : null, expiresAt: this.clock() + 5 * 60000 };
    this.workbenchViews.set(context.sessionId, view); return { id: view.id, status: "queued" };
  }
  workbenchQuery(input) {
    requireValue(input && typeof input === "object" && !Array.isArray(input), "INVALID_WORKBENCH_QUERY", "工作台筛选条件无效。");
    const query = {};
    for (const key of ["q", "accountId", "folderId", "threadId", "from", "to", "cc", "participant", "subject", "after", "before", "label"]) if (input[key] !== undefined) { requireValue(typeof input[key] === "string" && input[key].length <= 2048, "INVALID_WORKBENCH_QUERY", "工作台筛选条件无效。"); query[key] = input[key]; }
    for (const key of ["inbox", "sent", "seen", "starred", "hasAttachment", "includeSnoozed", "groupThreads"]) if (input[key] !== undefined) { requireValue(typeof input[key] === "boolean", "INVALID_WORKBENCH_QUERY", "工作台筛选条件无效。"); query[key] = input[key]; }
    if (input.folderIds !== undefined) { requireValue(Array.isArray(input.folderIds) && input.folderIds.length <= 200 && input.folderIds.every((key) => typeof key === "string" && key.length <= 2048), "INVALID_WORKBENCH_QUERY", "工作台文件夹范围无效。"); query.folderIds = [...new Set(input.folderIds)]; }
    for (const key of ["offset", "limit"]) if (input[key] !== undefined) { requireValue(Number.isSafeInteger(input[key]) && input[key] >= (key === "limit" ? 1 : 0), "INVALID_WORKBENCH_QUERY", "工作台分页条件无效。"); query[key] = key === "limit" ? bounded(input[key]) : input[key]; }
    return query;
  }
  async invoke(operation, context = { kind: "agent" }) {
    const started = performance.now(); let ok = false;
    try { const result = await this.invokeOperation(operation, context); ok = true; return result; }
    finally {
      if (/^[a-z]+(?:\.[a-z]+)?$/.test(operation?.action || "") && operation.action !== "ui.state") { this.operationTimings ||= []; this.operationTimings.push({ action: operation.action, ms: Math.round((performance.now() - started) * 100) / 100, ok }); if (this.operationTimings.length > 40) this.operationTimings.shift(); }
    }
  }
  async invokeOperation(operation, context) {
    if (operation?.action === "search" && context.kind === "agent" && context.sessionId && operation.display !== false) this.workbenchQuery(operation);
    const result = await this.invokeBusiness(operation, context);
    if (context.kind === "agent" && context.sessionId && operation.display !== false) {
      // A presentation failure must not turn an already saved draft/task into a retryable business failure.
      let workbench;
      try { const target = this.workbenchTarget(operation, result); if (target) workbench = this.queueWorkbenchView(target, context); }
      catch (e) { workbench = { status: "unavailable", error: errorInfo(e) }; }
      if (workbench && result && typeof result === "object" && !Array.isArray(result)) return { ...result, workbench };
    }
    return result;
  }
  workbenchTarget(args, result) {
    const action = args.action;
    if (action === "search") return { page: "mail", query: args };
    if (action === "message.read" || action === "thread.read") { const m = this.message(args.id); return { page: "mail", messageId: m.id, query: action === "thread.read" ? { accountId: m.accountId, threadId: result.threadId, includeSnoozed: true } : { accountId: m.accountId, folderId: m.folderId } }; }
    if (["drafts.save", "drafts.reply", "drafts.cancel", "events.invite", "events.rsvp"].includes(action)) return { page: "mail", draftId: result.id };
    if (action === "drafts.delete") return { page: "mail", section: "drafts" };
    if (action === "send.preview") return { page: "mail", draftId: args.id, previewId: result.id };
    if (result?.kind && result?.details && result?.status === "pending") return { page: action.startsWith("rules.") ? "rules" : "mail", previewId: result.id };
    if (action === "messages.action") return { page: "mail", activity: true, selectedIds: [...new Set(args.ids || [])] };
    if (action === "messages.readAll") return { page: "mail", activity: true };
    if (action === "folders.action") return result.kind === "folder-copy" ? { page: "mail", activity: true } : { page: "mail", query: { accountId: result.accountId, folderId: result.id } };
    if (action === "rules.preview") return { page: "rules", rule: validateRule(args.rule), rulePreview: result };
    if (action === "rules.save") return { page: "rules", entityId: result.id };
    if (["mail.export", "attachments.export", "events.export", "contacts.export"].includes(action)) return { page: action === "events.export" ? "calendar" : action === "contacts.export" ? "contacts" : "mail", exportId: result.id };
    if (action === "attachments.read") return { page: "mail", attachmentId: args.id };
    if (action === "events.save" || action === "events.delete") return { page: "calendar", entityId: result.id, date: result.start, calendarId: result.calendarId };
    if (action === "events.list") return { page: "calendar", date: args.start, calendarId: args.calendarId };
    if (action === "events.import") { const e = result.find((item) => item.event)?.event; return { page: "calendar", date: e?.start, calendarId: args.calendarId, entityId: e?.id }; }
    if (action === "resources.save" || action === "resources.delete") {
      if (args.kind === "calendars") return { page: "calendar", calendarId: result.id };
      if (args.kind === "tasks" || args.kind === "contacts") return { page: args.kind, entityId: result.id };
      if (args.kind === "saved-searches" && action === "resources.save") return { page: "mail", query: result.query };
      return { page: "settings", entityId: result.id, resourceKind: args.kind, resourceId: args.kind === "labels" && action === "resources.save" ? result.id : undefined, settingsSection: ["signatures", "templates"].includes(args.kind) ? "签名与模板" : "数据管理" };
    }
    if (action === "contacts.import") return { page: "contacts" };
    if (action === "sync") return { page: "mail" };
    if (action === "accounts.test") return { page: "settings", settingsSection: "邮箱账号" };
    if (action.startsWith("jobs.") || action === "notifications.dismiss") return { page: "mail", activity: true };
    return null;
  }
  async invokeBusiness(operation, context) {
    requireValue(operation && typeof operation.action === "string", "ACTION_REQUIRED", "缺少 action。");
    requireValue(!this.stopped, "STOPPED", "邮箱服务已停止。");
    const { action, ...args } = operation;
    if (["ui.state", "contacts.lookup", "resources.list", "drafts.read", "accounts.sync-settings", "storage.read", "storage.preview", "storage.clean", "diagnostics.read", "diagnostics.export"].includes(action)) {
      this.assertHuman(context);
      if (action === "ui.state") return { version: packageInfo.version, ...uiState(this, args, context, publicValue) };
      if (action === "contacts.lookup") { const email = validateAddresses(args.email, true)[0].address; const row = this.store.db.prepare("SELECT data FROM entities WHERE kind='contacts' AND lower(json_extract(data,'$.email'))=? AND coalesce(json_extract(data,'$.deleted'),0)=0 LIMIT 1").get(email.toLowerCase()); return row ? publicValue(JSON.parse(row.data)) : null; }
      if (action === "resources.list") return publicValue(resourcePage(this.store, args));
      if (action === "drafts.read") { const draft = this.store.get("drafts", args.id); requireValue(draft && draft.status !== "discarded", "DRAFT_NOT_FOUND", "草稿不存在。"); return draftView(draft); }
      if (action === "accounts.sync-settings") {
        const account = this.account(args.id);
        requireValue(typeof args.paused === "boolean" && (args.interval === null || Number.isInteger(args.interval) && args.interval >= 1 && args.interval <= 60), "INVALID_SYNC_INTERVAL", "同步间隔须为 1–60 分钟或继承全局。");
        const next = { ...account, syncPaused: args.paused, syncIntervalMinutes: args.interval };
        if (!args.paused && !account.authFailed && account.status !== "error") next.nextSyncAt = this.clock() + (args.interval || this.settings().syncIntervalMinutes) * 60000;
        return publicValue(this.store.put("accounts", next));
      }
      if (action === "storage.read") return storageInfo(this);
      if (action === "storage.preview") return cleanupPreview(this, args.ids);
      if (action === "storage.clean") return cleanupConfirm(this, args.id);
      if (action === "diagnostics.read") return diagnosticInfo(this, packageInfo.version);
      return this.download("dsh-mail-diagnostics.json", "application/json", Buffer.from(JSON.stringify(diagnosticInfo(this, packageInfo.version), null, 2)));
    }
    if (HUMAN_ONLY.has(action)) this.assertHuman(context);
    // Credential entry never exists on the agent tool surface, even in arbitrary nested JSON.
    if (context.kind !== "human") requireValue(!/"(?:password|ciphertext|secret)"\s*:/.test(JSON.stringify(args)), "SECRET_INPUT_FORBIDDEN", "请通过设置界面输入凭据。");
    if (action === "state") return { ...this.state(), workbench: context.kind === "human" ? publicValue(this.workbenchView(context.sessionId)) : null };
    if (action === "workbench.state") return publicValue(this.workbenchView(context.sessionId));
    if (action === "assistant.session") {
      requireValue(typeof args.key === "string" && args.key.length > 0 && args.key.length <= 200, "INVALID_ASSISTANT", "邮箱助手会话标识无效。");
      if (args.sessionId !== undefined) {
        requireValue(typeof args.sessionId === "string" && args.sessionId.length > 0 && args.sessionId.length <= 200, "INVALID_ASSISTANT", "邮箱助手会话无效。");
        return this.store.put("assistant-sessions", { id: args.key, sessionId: args.sessionId });
      }
      return this.store.get("assistant-sessions", args.key);
    }
    if (action === "assistant.context") {
      requireValue(context.sessionId, "WORKBENCH_SESSION_REQUIRED", "请先打开邮箱助手。");
      const message = args.messageId ? this.message(args.messageId) : null;
      const draft = args.draftId ? this.store.get("drafts", args.draftId) : null;
      if (args.draftId) requireValue(draft, "DRAFT_NOT_FOUND", "草稿不存在。");
      return { ...this.store.put("assistant-contexts", { id: context.sessionId, messageId: args.messageId || null, draftId: args.draftId || null }), subject: draft?.subject || message?.subject || "" };
    }
    if (action.startsWith("assistant.quick.")) {
      if (action === "assistant.quick.result") return this.quickAi.publish(args, context);
      this.assertHuman(context);
      if (action === "assistant.quick.start") return this.quickAi.start(args, context);
      if (action === "assistant.quick.read") return this.quickAi.view(this.quickAi.read(args.id, context.sessionId));
      if (action === "assistant.quick.cancel") return this.quickAi.cancel(args.id, context);
    }
    if (action === "assistant.read") return this.assistantSource(context.sessionId);
    if (action === "workbench.ack") { const current = this.workbenchView(context.sessionId); if (!current || current.id !== args.id) return { acknowledged: false }; this.workbenchViews.delete(context.sessionId); return { acknowledged: true }; }
    if (action === "workbench.show") {
      const page = args.page || "mail"; requireValue(["mail", "drafts", "calendar", "tasks", "contacts", "rules", "settings", "activity"].includes(page), "INVALID_WORKBENCH_PAGE", "请选择有效的工作台页面。");
      if (page === "mail" && args.id) { const m = this.message(args.id); return this.queueWorkbenchView({ page, query: { accountId: m.accountId, folderId: m.folderId }, messageId: m.id }, context); }
      if (page === "drafts" && args.id) { const draft = this.store.get("drafts", args.id); requireValue(draft && draft.status !== "discarded", "DRAFT_NOT_FOUND", "草稿不存在。"); return this.queueWorkbenchView({ page: "mail", draftId: draft.id }, context); }
      if (page === "drafts" || page === "activity") return this.queueWorkbenchView({ page: "mail", section: page === "drafts" ? "drafts" : undefined, activity: page === "activity" }, context);
      const entity = args.id && ["calendar", "tasks", "contacts", "rules"].includes(page) ? this.store.get(page === "calendar" ? "events" : page, args.id) : null;
      if (args.id) requireValue(entity && !entity.deleted, "NOT_FOUND", "目标内容不存在。");
      return this.queueWorkbenchView({ page, query: page === "mail" ? args.query || { inbox: true } : undefined, entityId: entity?.id, date: entity?.start, calendarId: entity?.calendarId }, context);
    }
    if (action === "exports.read") { const file = this.store.get("exports", args.id); requireValue(file, "FILE_NOT_FOUND", "导出文件不存在。"); return { id: file.id, filename: file.filename, contentType: file.contentType, size: file.size, localPath: file.path, base64: file.size <= 60 * 1024 * 1024 ? (await readFile(file.path)).toString("base64") : undefined }; }
    if (action === "accounts.save") return this.saveAccount(args);
    if (action === "accounts.test") {
      if (args.accountId) return this.transport.test(this.account(args.accountId));
      this.assertHuman(context); const account = normalizeAccount(args.account); const temporary = new MailTransport({ getPassword: async () => args.password });
      try { return await temporary.test(account); } finally { await temporary.close(); }
    }
    if (action === "accounts.remove") { const account = this.account(args.id); await this.transport.reset(account.id); this.store.remove("credentials", account.id); return publicValue(this.store.put("accounts", { ...account, enabled: false, disconnected: true })); }
    if (action === "sync") { const accounts = args.accountId ? [this.account(args.accountId)] : this.store.list("accounts").filter((a) => a.enabled && !a.local); return accounts.map((a) => { this.scheduleSync(a, true); return { accountId: a.id, status: "queued" }; }); }
    if (action === "search") {
      if (args.participant !== undefined) { const list = validateAddresses(args.participant, true); requireValue(list.length === 1, "INVALID_PARTICIPANT", "请选择一个往来邮箱地址。"); args.participant = list[0].address; }
      if (args.inbox) args.folderIds = this.store.list("folders").filter((f) => !f.missing && !f.deleted && f.selectable !== false && (f.role === "\\Inbox" || f.path.toUpperCase() === "INBOX")).map((f) => f.id);
      if (args.sent) args.folderIds = sentFolders(this.store.list("accounts"), this.store.list("folders")).map((f) => f.id);
      if ((args.inbox || args.sent) && !args.folderIds.length) return { items: [], total: 0, coverage: { total: 0, indexed: 0 } };
      return publicValue(this.store.search(args));
    }
    if (action === "message.read") {
      // 打开即确认提醒；正文可能要从服务器下载，不能让它拖住提醒清除。
      const acknowledged = context.kind === "human" && args.acknowledge === true ? acknowledgeMail(this, this.message(args.id)) : 0;
      const m = await this.loadMessage(args.id);
      return publicValue({ ...m, locations: this.store.messageLocations(m), ...(acknowledged ? { notificationsChanged: true } : {}) });
    }
    if (action === "thread.read") { const m = this.message(args.id); return publicValue(this.store.search({ accountId: m.accountId, threadId: this.store.conversationId(m), preferredId: m.id, limit: args.limit || 50, offset: args.offset, includeSnoozed: true })); }
    if (action === "drafts.save") return this.saveDraft(args.draft);
    if (action === "ai.generate") {
      if (this.ai?.nativeAgent) {
        const started = await this.quickAi.start(args, context), run = this.quickAi.read(started.id, context.sessionId);
        const cancel = () => this.quickAi.cancel(run.id, context);
        context.signal?.addEventListener("abort", cancel, { once: true });
        try { if (context.signal?.aborted) cancel(); await run.work; requireValue(run.status === "completed", run.errorCode || "AI_FAILED", run.error || "快捷任务未完成。"); return run.result; }
        finally { context.signal?.removeEventListener("abort", cancel); }
      }
      const work = this.generateAi(args, context); this.aiWork.add(work); try { return await work; } finally { this.aiWork.delete(work); }
    }
    if (action === "drafts.reply") return this.replyDraft(args);
    if (action === "drafts.delete") { const d = this.store.get("drafts", args.id); requireValue(d && !["sending", "sent"].includes(d.status), "DRAFT_LOCKED", "发送中的邮件不能删除。"); return draftView(this.store.put("drafts", { ...d, status: "discarded" })); }
    if (action === "drafts.cancel") { const d = this.store.get("drafts", args.id); requireValue(d?.status === "queued", "CANNOT_UNSEND", "投递已经开始，不能撤回。"); return draftView(this.store.put("drafts", { ...d, status: "draft", sendAt: null, scheduledAt: null })); }
    if (action === "send.preview") return this.preview("send", { draftId: args.id, scheduledAt: args.scheduledAt || null }, context);
    if (action === "preview.confirm") return this.confirm(args.id, context);
    if (action === "preview.reject") { this.assertHuman(context); const p = this.store.get("previews", args.id); requireValue(p, "PREVIEW_NOT_FOUND", "预览不存在。"); return this.store.put("previews", { ...p, status: "rejected" }); }
    if (action === "messages.action") {
      const ids = [...new Set(args.ids || [])]; requireValue(ids.length && ids.length <= 1000, "SELECTION_REQUIRED", "请选择 1–1000 封邮件。"); ids.forEach((key) => this.message(key));
      if (args.operation === "purge") return this.preview("purge", { ids }, context);
      return this.createJob("messages", ids, { ...args, ids: undefined });
    }
    if (action === "messages.readAll") {
      requireValue(["view", "account"].includes(args.scope), "INVALID_READ_ALL_SCOPE", "请选择全部已读的适用范围。");
      const filter = args.scope === "account" ? this.readAllAccountFilter(args.accountId) : this.readAllViewFilter(args.query), count = filter ? this.store.search({ ...filter, limit: 1 }).total : 0;
      if (args.preview) return { count };
      const ids = [];
      for (let offset = 0; offset < count; offset += 200) { const page = this.store.search({ ...filter, limit: 200, offset }); ids.push(...page.items.map((m) => m.id)); if (page.items.length < 200) break; }
      const unique = [...new Set(ids)], jobs = [];
      for (let i = 0; i < unique.length; i += 1000) jobs.push(this.createJob("messages", unique.slice(i, i + 1000), { operation: "read", value: true }).id);
      return { count: unique.length, batches: jobs.length, jobs };
    }
    if (action === "folders.action") return this.folderOperation(args, context);
    if (action === "folders.color") {
      requireValue(typeof args.color === "string" && (args.color === "" || /^#[0-9a-f]{6}$/i.test(args.color)), "INVALID_FOLDER_COLOR", "请选择有效的六位十六进制颜色。");
      return publicValue(this.store.put("folders", { ...this.folder(args.id), color: args.color.toLowerCase() }));
    }
    if (action === "rules.preview") { const rule = validateRule(args.rule); const matched = this.store.db.prepare("SELECT data FROM messages").all().map((r) => JSON.parse(r.data)).filter((m) => matches(rule, m)); return { count: matched.length, samples: publicValue(matched.slice(0, 10).map(({ id, subject, from, date }) => ({ id, subject, from, date }))) }; }
    if (action === "rules.save") { const rule = validateRule(args.rule), previous = rule.id ? this.store.get("rules", rule.id) : null; return this.store.put("rules", { ...rule, enabled: false, previouslyEnabled: previous?.enabled || false }, args.rule.revision); }
    if (action === "rules.enable") { const rule = this.store.get("rules", args.id); requireValue(rule, "RULE_NOT_FOUND", "规则不存在。"); return this.store.put("rules", { ...validateRule(rule), enabled: !!args.enabled, approvedAt: now() }); }
    if (action === "rules.apply") { const rule = this.store.get("rules", args.id); requireValue(rule, "RULE_NOT_FOUND", "规则不存在。"); return this.preview("rule-history", { ruleId: rule.id, ids: this.store.db.prepare("SELECT data FROM messages").all().map((r) => JSON.parse(r.data)).filter((m) => matches(rule, m)).map((m) => m.id) }, context); }
    if (action === "events.save") return this.saveEvent(args.event);
    if (action === "events.list") return publicValue(occurrences(this.store.list("events").filter((e) => !args.calendarId || e.calendarId === args.calendarId), args.start, args.end));
    if (action === "events.delete") { const e = this.store.get("events", args.id); requireValue(e, "EVENT_NOT_FOUND", "事件不存在。"); return this.store.put("events", { ...e, status: "CANCELLED" }); }
    if (action === "events.import") { const list = importEvents(args.ics, args.calendarId); return list.map((e) => applyInvitation(this.store, e, { sourceMessageId: args.sourceMessageId })); }
    if (action === "events.export") return this.download("calendar.ics", "text/calendar", Buffer.from(exportEvents(this.store.list("events").filter((e) => !args.ids || args.ids.includes(e.id)))));
    if (action === "events.invite" || action === "events.rsvp") return this.inviteDraft(action, args);
    if (action === "resources.save") { requireValue(SAFE_RESOURCES.has(args.kind), "RESOURCE_FORBIDDEN", "资源类型无效。"); return this.saveResource(args.kind, args.value); }
    if (action === "resources.delete") { requireValue(SAFE_RESOURCES.has(args.kind), "RESOURCE_FORBIDDEN", "资源类型无效。"); const old = this.store.get(args.kind, args.id); requireValue(old, "NOT_FOUND", "记录不存在。"); return this.store.put(args.kind, { ...old, deleted: true }); }
    if (action === "contacts.import") return this.importContacts(args);
    if (action === "contacts.export") return this.exportContacts(args.format);
    if (action === "attachments.upload") return this.upload(args);
    if (action === "attachments.read") return this.attachmentDownload(args);
    if (action === "attachments.export") { const zip = new JSZip(); let total = 0; for (const [index, key] of [...new Set(args.ids || [])].entries()) { const a = await this.ensureAttachment(key), bytes = await readFile(a.path); total += bytes.length; requireValue(total <= 200 * 1024 * 1024, "EXPORT_TOO_LARGE", "单次附件打包不超过 200 MiB，请分批保存。"); zip.file(`${index + 1}-${cleanFilename(a.filename)}`, bytes); } return this.download("attachments.zip", "application/zip", await zip.generateAsync({ type: "nodebuffer" })); }
    if (action === "mail.export") return this.exportMail(args);
    if (action === "mail.import") { this.assertHuman(context); return this.importMail(args); }
    if (action === "files.save") return this.saveFile(args);
    if (action === "backup.create") { this.assertHuman(context); return this.backup(); }
    if (action === "backup.restore") return this.restore(args);
    if (action === "jobs.cancel") { const j = this.store.get("jobs", args.id); requireValue(j, "JOB_NOT_FOUND", "任务不存在。"); this.store.put("jobs", { ...j, cancelRequested: true }); return { id: j.id, status: "cancel-requested" }; }
    if (action === "jobs.retry") return this.retryJob(args.id);
    if (action === "notifications.dismiss") { const n = this.store.get("notifications", args.id); if (n) { this.store.put("notifications", { ...n, dismissed: true }); this.removeNativeNotification(n.id); } return { ok: true }; }
    if (action === "notifications.test") return this.notify({ kind: "test", silent: !this.settings().notificationSound, title: this.settings().notificationSound ? "这是一条 DSH Mail 测试通知，使用 Windows 默认提示音。" : "这是一条 DSH Mail 静音测试通知。" });
    if (action === "settings.save") return this.saveSettings(args.value);
    throw Object.assign(new Error(`不支持的操作：${action}`), { code: "UNKNOWN_ACTION" });
  }
  state() {
    reconcileMailReminders(this);
    const resource = (kind) => publicValue(this.store.list(kind).filter((x) => !x.deleted));
    return { version: packageInfo.version, mailVersion: this.store.mailVersion(), accounts: resource("accounts").map((a) => ({ ...a, credentialConfigured: !!this.store.get("credentials", a.id) })), folders: resource("folders"), drafts: resource("drafts").filter((d) => d.status !== "discarded"), rules: resource("rules"), events: resource("events"), previews: publicValue(this.pendingPreviews()), jobs: resource("jobs").slice(0, 50), notifications: resource("notifications").filter((n) => !n.dismissed).slice(0, 30), logs: this.store.logs(100), settings: this.settings(), ...Object.fromEntries([...SAFE_RESOURCES].map((kind) => [kind, resource(kind)])) };
  }
  settings() { return { ...DEFAULT_SETTINGS, ...this.store.get("settings", "general") }; }
  saveSettings(input) {
    requireValue(input && typeof input === "object" && !Array.isArray(input), "INVALID_SETTINGS", "设置无效。");
    const previous = this.settings(), next = { ...previous };
    for (const key of Object.keys(DEFAULT_SETTINGS)) if (input[key] !== undefined) next[key] = input[key];
    for (const key of ["calendarTimeZone", "eventTimeZone"]) { requireValue(typeof next[key] === "string" && next[key].length > 0, "INVALID_TIMEZONE", "请选择有效时区。"); zoneFor(next[key]); }
    requireValue(CALENDAR_VIEWS.some(([view]) => view === next.calendarView), "INVALID_CALENDAR_VIEW", "请选择有效日历视图。");
    requireValue(Number.isInteger(next.firstDay) && next.firstDay >= 0 && next.firstDay <= 6, "INVALID_FIRST_DAY", "每周起始日必须为 0–6。");
    requireValue(Number.isInteger(next.syncIntervalMinutes) && next.syncIntervalMinutes >= 1 && next.syncIntervalMinutes <= 60, "INVALID_SYNC_INTERVAL", "同步间隔必须为 1–60 分钟的整数。");
    requireValue(typeof next.markReadOnOpen === "boolean", "INVALID_READ_PREFERENCE", "自动已读设置无效。");
    requireValue(typeof next.loadRemoteImages === "boolean", "INVALID_IMAGE_PREFERENCE", "图片加载设置无效。");
    requireValue(typeof next.desktopNotifications === "boolean", "INVALID_NOTIFICATION_PREFERENCE", "系统通知设置无效。");
    validateExperienceSettings(next);
    for (const [key, min, max] of [["mailFolderWidth", 180, 480], ["mailListWidth", 260, 720]]) requireValue(Number.isInteger(next[key]) && next[key] >= min && next[key] <= max, "INVALID_PANE_WIDTH", "邮件栏宽度无效。");
    requireValue(FOLDER_SORTS.some(([sort]) => sort === next.folderSort), "INVALID_FOLDER_SORT", "请选择有效的文件夹排序方式。");
    requireValue(typeof next.defaultAccountId === "string", "INVALID_DEFAULT_ACCOUNT", "默认发件账号无效。");
    if (next.defaultAccountId && next.defaultAccountId !== previous.defaultAccountId) { const account = this.account(next.defaultAccountId); requireValue(account.enabled && !account.local && !account.deleted, "INVALID_DEFAULT_ACCOUNT", "请选择已启用的邮箱作为默认发件账号。"); }
    return this.store.transaction(() => {
      const saved = this.store.put("settings", { ...next, id: "general" });
      if (next.syncIntervalMinutes !== previous.syncIntervalMinutes) for (const account of this.store.list("accounts")) if (!account.local && account.enabled && !account.authFailed && !account.syncPaused && !account.syncIntervalMinutes && account.status !== "error") this.store.put("accounts", { ...account, nextSyncAt: this.clock() + next.syncIntervalMinutes * 60000 });
      return saved;
    });
  }
  async saveAccount({ account: input, password }) {
    const previous = input.id ? this.store.get("accounts", input.id) : null, account = normalizeAccount({ ...previous, ...input });
    if (password) this.store.put("credentials", { id: account.id, ciphertext: await this.vault.seal(password) });
    requireValue(this.store.get("credentials", account.id), "CREDENTIAL_REQUIRED", "请输入客户端授权码。");
    await this.transport.reset(account.id);
    const saved = this.store.put("accounts", { ...previous, ...account, disconnected: false, authFailed: false, error: null, nextSyncAt: 0 });
    this.scheduleSync(saved, true); return publicValue(saved);
  }
  scheduleSync(account, force = false) {
    if (account.syncPaused && !force) return;
    if (this.stopped || account.local || !account.enabled || (!force && account.authFailed)) return;
    if (this.syncing.has(account.id)) { if (force) this.syncAgain.add(account.id); return; }
    const promise = this.syncAccount(account).catch((error) => {
      const info = errorInfo(error), a = this.account(account.id), attempt = (a.failures || 0) + 1;
      this.store.put("accounts", { ...a, status: "error", error: info, failures: attempt, authFailed: info.code === "AUTHENTICATION_FAILED", nextSyncAt: this.clock() + Math.min(1800000, 10000 * 2 ** Math.min(attempt, 7)) * (0.8 + Math.random() * 0.4) });
      this.store.log("sync-error", { accountId: account.id, ...info });
    }).finally(() => {
      this.syncing.delete(account.id);
      // 正在同步时收到的强制同步（如发送成功后）不能丢：等这次同步结束再补一次。
      if (this.syncAgain.delete(account.id) && !this.stopped) { const latest = this.store.get("accounts", account.id); if (latest?.enabled && !latest.deleted) this.scheduleSync(latest, true); }
    });
    this.syncing.set(account.id, promise);
  }
  async syncAccount(account) {
    const wasSynced = account.initialSynced;
    this.store.put("accounts", { ...account, status: "syncing", error: null, authFailed: false });
    const remote = await this.transport.folders(account), oldFolders = this.store.list("folders").filter((f) => f.accountId === account.id);
    const mapped = remote.map((f) => this.store.put("folders", { ...oldFolders.find((x) => x.path === f.path), ...f, accountId: account.id, role: f.path.toUpperCase() === "INBOX" ? "\\Inbox" : f.role }));
    for (const old of oldFolders) if (!mapped.some((f) => f.id === old.id)) this.store.put("folders", { ...old, missing: true });
    const roles = { ...account.folders };
    for (const [role, key] of [["\\Sent", "sent"], ["\\Drafts", "drafts"], ["\\Trash", "trash"], ["\\Junk", "junk"], ["\\Archive", "archive"]]) { const matches = mapped.filter((f) => f.role === role); if (!roles[key] && matches.length === 1) roles[key] = matches[0].id; }
    this.store.put("accounts", { ...this.account(account.id), folders: roles });
    const added = [];
    for (const folder of mapped.filter((f) => f.selectable).sort((a, b) => +(b.role === "\\Inbox") - +(a.role === "\\Inbox"))) {
      this.abort.signal.throwIfAborted();
      const known = this.store.folderMessages(folder.id);
      const result = await this.transport.scan(account, folder, known, async (batch) => {
        for (const message of batch) {
          const previous = this.store.location(account.id, folder.id, message.uidValidity, message.uid);
          const saved = this.store.upsertMessage({ ...message, rulesPending: previous?.rulesPending || (!previous && wasSynced) });
          if (!previous && !saved.seen && folder.role === "\\Inbox" && folder.syncedAt && String(folder.uidValidity) === String(message.uidValidity)) added.push(saved.id);
          if (previous && !previous.seen && saved.seen) acknowledgeMail(this, saved);
          this.collectOutgoingContacts(saved);
          for (const attachment of saved.attachments || []) if (attachment.id && !this.store.get("attachments", attachment.id)) this.store.put("attachments", { ...attachment, messageId: saved.id });
        }
        await new Promise((r) => setImmediate(r));
      }, this.abort.signal);
      const uids = new Set(result.uids);
      for (const m of known) if (m.uidValidity !== result.uidValidity || !uids.has(m.uid)) this.store.deleteMessage(m.id);
      this.store.put("folders", { ...folder, color: this.folder(folder.id).color, uidValidity: result.uidValidity, highestModseq: result.highestModseq, count: result.uids.length, syncedAt: now() });
      const pending = this.store.folderMessages(folder.id).filter((m) => !m.bodyLoaded).sort((a, b) => b.uid - a.uid);
      for (const message of pending) { this.abort.signal.throwIfAborted(); try { await this.loadMessage(message.id); } catch (error) { if (this.abort.signal.aborted) throw error; this.store.log("body-sync-error", { messageId: message.id, ...errorInfo(error) }); } await new Promise((r) => setImmediate(r)); }
    }
    this.store.put("accounts", { ...this.account(account.id), status: "connected", initialSynced: true, lastSyncedAt: now(), nextSyncAt: this.clock() + (this.account(account.id).syncIntervalMinutes || this.settings().syncIntervalMinutes) * 60000, failures: 0, error: null });
    const inbox = mapped.find((f) => f.role === "\\Inbox"); if (inbox && this.transport.idleInbox) await this.transport.idleInbox(account, inbox);
    if (added.length && wasSynced) this.addNotification("new-mail", `未读邮件 · ${added.length} 封`, { accountId: account.id, messageIds: added });
  }
  async loadMessage(key) {
    let message = this.message(key);
    if (!message.bodyLoaded) {
      const folder = this.folder(message.folderId), account = this.account(message.accountId);
      if (this.transport.body && message.bodyStructure) message = this.store.upsertMessage({ ...message, ...await this.transport.body(account, folder, message) });
      else {
        const raw = await this.transport.raw(account, folder, message), rawPath = join(this.directory, "raw", `${digest(raw)}.eml`); await mkdir(join(this.directory, "raw"), { recursive: true }); await writeFile(rawPath, raw);
        const parsed = await parseMessage(raw, join(this.directory, "blobs"));
        message = this.store.upsertMessage({ ...message, ...parsed, date: parsed.date || message.date, rawPath });
        for (const a of parsed.attachments) this.store.put("attachments", { ...a, messageId: message.id });
      }
      await this.inspectReceipts(message);
    }
    if (message.rulesPending) { await this.applyRules(message); message = this.store.message(key) || message; if (this.store.message(key)) message = this.store.upsertMessage({ ...message, rulesPending: false }); }
    this.collectOutgoingContacts(message);
    return message;
  }
  async inspectReceipts(message) {
    if (message.inReplyTo) for (const d of this.store.list("drafts")) if (d.messageId === message.inReplyTo && d.status === "sent") this.store.put("drafts", { ...d, replyReceivedAt: message.date, replyMessageId: message.id });
    for (let attachment of message.attachments || []) {
      if (!["text/calendar", "message/disposition-notification", "message/delivery-status"].includes(attachment.contentType) || attachment.size > 1024 * 1024) continue;
      attachment = await this.ensureAttachment(attachment.id);
      if (attachment.contentType === "text/calendar") {
        try { const events = importEvents(await readFile(attachment.path, "utf8")); this.store.put("invitations", { id: `${message.id}:${attachment.id}`, messageId: message.id, events }); } catch (e) { this.store.log("invalid-invitation", { messageId: message.id, ...errorInfo(e) }); }
      }
      if (!["message/disposition-notification", "message/delivery-status"].includes(attachment.contentType)) continue;
      const content = await readFile(attachment.path, "utf8"), mid = content.match(/^Original-Message-ID:\s*(.+)$/im)?.[1]?.trim();
      if (!mid) continue;
      for (const draft of this.store.list("drafts")) if (draft.messageId === mid && draft.accountId === message.accountId) this.store.put("drafts", { ...draft, receipt: { kind: attachment.contentType === "message/disposition-notification" ? "reported" : "delivery-status", receivedAt: now(), disposition: content.match(/^(Disposition|Action):\s*(.+)$/im)?.[2] || "unknown", messageId: message.id, verification: "recipient-reported" } });
    }
  }
  saveDraft(input) {
    requireValue(input && typeof input === "object", "INVALID_DRAFT", "草稿无效。");
    const previous = input.id ? this.store.get("drafts", input.id) : null;
    requireValue(!previous || ["draft", "failed", "needs-confirmation", "discarded"].includes(previous.status), "DRAFT_LOCKED", "请先取消排队；已发送或状态未知的邮件不能直接编辑重发。");
    const accountId = input.accountId || previous?.accountId || preferredAccount(this.store.list("accounts"), this.settings())?.id;
    requireValue(accountId, "ACCOUNT_REQUIRED", "请先连接并启用邮箱。");
    const account = this.account(accountId), signature = account.signatureId ? this.store.get("signatures", account.signatureId) : null;
    const allowed = ["to", "cc", "bcc", "subject", "text", "html", "attachments", "inReplyTo", "references", "sourceMessageId", "requestReceipt", "ical", "icalMethod", "followUpAt", "scheduledAt", "sendTimeZone", "quotedText", "editorMode", "replyMode"];
    const next = { editorMode: this.settings().composeFormat, ...previous, accountId, id: input.id || id(), status: "draft" };
    if (!previous && input.text === undefined && input.html === undefined) { next.text = !signature?.deleted ? signature?.text || "" : ""; next.html = !signature?.deleted ? signature?.html || "" : ""; }
    for (const key of allowed) if (input[key] !== undefined) next[key] = input[key];
    if (next.html) next.html = keepBlankLines(next.html);
    requireValue(["rich", "plain"].includes(next.editorMode), "INVALID_DRAFT", "草稿编辑格式无效。");
    requireValue(next.quotedText === undefined || typeof next.quotedText === "string", "INVALID_DRAFT", "引用内容格式无效。");
    if (next.scheduledAt) requireValue(typeof next.scheduledAt === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(next.scheduledAt) && Number.isFinite(Date.parse(next.scheduledAt)), "INVALID_SEND_TIME", "定时发送必须包含有效日期和时区。");
    if (next.sendTimeZone) { try { new Intl.DateTimeFormat("en", { timeZone: next.sendTimeZone }); } catch { requireValue(false, "INVALID_TIME_ZONE", "发送时区无效。"); } }
    next.attachments = (next.attachments || []).map((a) => { const stored = this.store.get("attachments", a.id); requireValue(stored, "ATTACHMENT_NOT_FOUND", "附件不存在，请重新选择。"); return { id: stored.id, filename: cleanFilename(a.filename || stored.filename), size: stored.size, contentType: stored.contentType, cid: a.cid || null }; });
    return draftView(this.store.put("drafts", next, input.revision));
  }
  async replyDraft({ id: messageId, mode = "reply", accountId, draftId }) {
    const m = await this.loadMessage(messageId), account = this.account(accountId || m.accountId), mine = new Set(this.store.list("accounts").filter((a) => !a.deleted).map((a) => String(a.email).toLowerCase())), isMine = (a) => mine.has(String(a?.address || "").toLowerCase());
    // 回复自己发出的邮件时原发件人是自己；改用原收件人，避免默认把自己填成收件人。
    const primary = (mode === "forward" ? [] : m.replyTo?.length ? m.replyTo : m.from) || [], others = primary.filter((a) => !isMine(a)), originalRecipients = (m.to || []).filter((a) => !isMine(a));
    const to = mode === "forward" ? [] : others.length ? others : originalRecipients.length ? originalRecipients : primary;
    const cc = mode === "replyAll" ? [...(m.to || []), ...(m.cc || [])].filter((a) => !isMine(a) && !to.some((t) => String(t.address).toLowerCase() === String(a.address).toLowerCase())) : [];
    // 写信页 AI 工具条可切换「回复全部／仅回复发件人」：沿用同一草稿，只更新收件范围，保留已写内容与引用。
    if (draftId) {
      const draft = this.store.get("drafts", draftId);
      requireValue(draft && draft.sourceMessageId === m.id && ["draft", "failed", "needs-confirmation"].includes(draft.status), "DRAFT_NOT_FOUND", "回复草稿不存在或不可编辑。");
      return this.saveDraft({ id: draft.id, accountId: draft.accountId, to, cc, replyMode: mode });
    }
    const signature = account.signatureId ? this.store.get("signatures", account.signatureId) : null;
    const heading = `—— ${m.date} ${m.from.map((a) => a.address).join(", ")} ——`, signatureText = !signature?.deleted ? signature?.text || "" : "";
    const signatureHtml = !signature?.deleted ? signature?.html || (signatureText ? textHtml(signatureText) : "") : "";
    return this.saveDraft({ accountId: account.id, to, cc, replyMode: mode, subject: `${mode === "forward" ? "Fwd" : "Re"}: ${m.subject}`, text: `${signatureText}\n\n${heading}\n${m.text || ""}`, quotedText: `${heading}\n${m.text || ""}`, html: `${signatureHtml}<blockquote data-mail-quote="true">${textHtml(heading)}${m.html || textHtml(m.text)}</blockquote>`, inReplyTo: mode === "forward" ? undefined : m.messageId, references: mode === "forward" ? [] : [...(m.references || []), ...(m.messageId ? [m.messageId] : [])], sourceMessageId: m.id, attachments: m.attachments.filter((a) => mode === "forward" || a.cid).map(({ id, filename, cid }) => ({ id, filename, cid })) });
  }
  previewFingerprint(kind, payload) {
    if (kind === "send") { const d = this.store.get("drafts", payload.draftId); requireValue(d, "DRAFT_NOT_FOUND", "草稿不存在。"); return digest({ draft: d, account: sendIdentity(this.account(d.accountId)), scheduledAt: payload.scheduledAt }); }
    if (kind === "folder-delete") return digest({ folder: this.folder(payload.folderId), messages: this.store.folderMessages(payload.folderId).map((m) => [m.id, m.uid, m.uidValidity]) });
    if (kind === "rule-history") return digest({ rule: this.store.get("rules", payload.ruleId), ids: payload.ids.map((key) => { const m = this.message(key); return [m.id, m.revision]; }) });
    return digest(payload.ids.map((key) => { const m = this.message(key); return [m.id, m.revision, m.folderId, m.uidValidity]; }));
  }
  // 只有仍在有效期内、并且对应草稿还能发送的预览才需要用户核对；已发送、已过期或已作废的预览都不应再出现在「待确认」里。
  pendingPreviews(items = this.store.list("previews")) {
    return items.filter((p) => p.status === "pending" && Date.parse(p.expiresAt) > this.clock() && (p.kind !== "send" || ["draft", "failed", "needs-confirmation"].includes(p.payload?.draftId ? this.store.get("drafts", p.payload.draftId)?.status : undefined)));
  }
  // 同一草稿只保留最新一条发送预览：重复点「预览并发送」或确认、发送后，之前遗留的待确认预览一并作废，避免发出后还反复弹出同一封邮件的发送预览。
  supersedeSendPreviews(draftId, keepId) {
    for (const p of this.store.list("previews")) if (p.kind === "send" && p.status === "pending" && p.id !== keepId && p.payload?.draftId === draftId) this.store.put("previews", { ...p, status: "superseded" });
  }
  expirePreviews() {
    for (const p of this.store.list("previews")) if (p.status === "pending" && !this.pendingPreviews([p]).length) this.store.put("previews", { ...p, status: "expired" });
  }
  preview(kind, payload, context) {
    let details;
    if (kind === "send") {
      const d = this.store.get("drafts", payload.draftId); requireValue(d && ["draft", "failed", "needs-confirmation"].includes(d.status), "DRAFT_NOT_SENDABLE", "此草稿当前不能发送。");
      validateAddresses(d.to, true); validateAddresses(d.cc); validateAddresses(d.bcc);
      if (payload.scheduledAt) requireValue(typeof payload.scheduledAt === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(payload.scheduledAt) && Date.parse(payload.scheduledAt) >= this.clock() + 10000, "INVALID_SEND_TIME", "定时发送时间必须至少在 10 秒后，并包含时区。");
      this.supersedeSendPreviews(d.id);
      details = { ...draftView(d), from: this.account(d.accountId).email, calendarEvents: d.ical ? importEvents(d.ical).map(({ title, start, end, timeZone, organizer, attendees, method }) => ({ title, start, end, timeZone, organizer, attendees, method })) : [], scheduledAt: payload.scheduledAt, warning: "确认后进入本机发件箱；立即发送保留 10 秒取消时间。定时发送需保持 DSH Host 运行并联网，退出或休眠错过时间后须重新确认。SMTP 结果未知不会自动重发。" };
    } else if (kind === "folder-delete") details = { folder: this.folder(payload.folderId).path, count: this.store.folderMessages(payload.folderId).length, warning: "删除服务器文件夹及其中邮件，无法撤销。" };
    else details = { count: payload.ids.length, samples: payload.ids.slice(0, 20).map((key) => { const m = this.message(key); return { id: key, subject: m.subject, accountId: m.accountId }; }), rule: kind === "rule-history" ? this.store.get("rules", payload.ruleId) : undefined };
    return publicValue(this.store.put("previews", { kind, payload, fingerprint: this.previewFingerprint(kind, payload), details, status: "pending", sessionId: context.sessionId || null, expiresAt: new Date(this.clock() + 30 * 60000).toISOString() }));
  }
  async confirm(key, context) {
    this.assertHuman(context); const p = this.store.get("previews", key);
    requireValue(p?.status === "pending" && Date.parse(p.expiresAt) > this.clock(), "PREVIEW_EXPIRED", "预览已失效，请重新生成。");
    requireValue(p.fingerprint === this.previewFingerprint(p.kind, p.payload), "PREVIEW_CHANGED", "预览后内容或目标已改变，请重新核对。");
    if (p.kind === "send" && p.payload.scheduledAt) requireValue(Date.parse(p.payload.scheduledAt) >= this.clock() + 10000, "INVALID_SEND_TIME", "计划时间已临近或错过，请重新选择时间并预览。");
    this.store.put("previews", { ...p, status: "confirmed", confirmedAt: now() });
    this.store.log("user-confirmed", { previewId: p.id, kind: p.kind, fingerprint: p.fingerprint });
    if (p.kind === "send") { this.supersedeSendPreviews(p.payload.draftId, p.id); const d = this.store.get("drafts", p.payload.draftId); return draftView(this.store.put("drafts", { ...d, status: "queued", sendAt: p.payload.scheduledAt || new Date(this.clock() + 10000).toISOString(), approvedRevision: d.revision, approvedAccount: digest(sendIdentity(this.account(d.accountId))), approvalId: p.id })); }
    if (p.kind === "folder-delete") return this.createJob("folder-delete", [p.payload.folderId], {});
    return this.createJob(p.kind === "purge" ? "messages" : "rule-history", p.payload.ids, p.kind === "purge" ? { operation: "purge", approvalId: p.id } : { rule: this.store.get("rules", p.payload.ruleId), approvalId: p.id });
  }
  createJob(kind, ids, args) {
    const job = this.store.put("jobs", { kind, args, status: "queued", items: ids.map((key) => ({ id: key, status: "pending" })), createdAt: now(), completed: 0 });
    const run = this.runJob(job.id).catch((error) => { const current = this.store.get("jobs", job.id); this.store.put("jobs", { ...current, status: "failed", error: errorInfo(error) }); }).finally(() => this.work.delete(job.id)); this.work.set(job.id, run); return publicValue(job);
  }
  async runJob(key) {
    let job = this.store.get("jobs", key); this.store.put("jobs", { ...job, status: "running" });
    for (let i = 0; i < job.items.length; i++) {
      job = this.store.get("jobs", key);
      if (this.stopped || job.cancelRequested) { this.store.put("jobs", { ...job, status: "cancelled" }); return; }
      if (job.items[i].status !== "pending") continue;
      job.items[i].status = "running"; this.store.put("jobs", job);
      try {
        let result;
        if (job.kind === "messages") result = await this.messageAction(job.items[i].id, job.args);
        else if (job.kind === "rule-history") result = await this.runRule(job.args.rule, this.message(job.items[i].id));
        else if (job.kind === "folder-delete") { const f = this.folder(job.items[i].id); requireValue(!this.store.list("folders").some((x) => x.accountId === f.accountId && x.path.startsWith(f.path + f.delimiter)), "HAS_SUBFOLDERS", "请先处理子文件夹。"); if (!this.account(f.accountId).local) requireValue(await this.transport.folderAction(this.account(f.accountId), "delete", f.path), "FOLDER_DELETE_FAILED", "服务器未确认删除文件夹。"); for (const m of this.store.folderMessages(f.id)) this.store.deleteMessage(m.id); this.store.remove("folders", f.id); result = { deleted: true }; }
        else if (job.kind === "folder-copy") result = await this.copyFolderItem(job.items[i].id, job.args, key);
        job = this.store.get("jobs", key); job.items[i] = { ...job.items[i], status: result?.unknown ? "verify-required" : "done", result };
      } catch (e) { job = this.store.get("jobs", key); job.items[i] = { ...job.items[i], status: "failed", error: errorInfo(e) }; }
      job.completed = job.items.filter((x) => x.status === "done").length; this.store.put("jobs", job);
      await new Promise((r) => setImmediate(r));
    }
    job = this.store.get("jobs", key); this.store.put("jobs", { ...job, status: job.items.some((x) => x.status !== "done") ? "partial" : "completed" });
  }
  retryJob(key) {
    const job = this.store.get("jobs", key); requireValue(job && !this.work.has(key), "JOB_RUNNING", "任务仍在运行。");
    if (job.kind === "folder-copy") {
      this.store.put("jobs", { ...job, cancelRequested: false, status: "queued", items: job.items.map((item) => ({ ...item, status: item.status === "done" ? "done" : "pending" })) });
      const run = this.runJob(key).catch((error) => this.store.put("jobs", { ...this.store.get("jobs", key), status: "failed", error: errorInfo(error) })).finally(() => this.work.delete(key)); this.work.set(key, run); return publicValue(this.store.get("jobs", key));
    }
    requireValue(!["purge", "move", "copy"].includes(job.args?.operation) && !["folder-delete", "folder-copy"].includes(job.kind), "VERIFY_BEFORE_RETRY", "此操作可能已在服务器完成，请同步核查后重新选择未完成目标，避免重复复制或删除。");
    return this.createJob(job.kind, job.items.filter((x) => ["pending", "failed"].includes(x.status)).map((x) => x.id), job.args);
  }
  async messageAction(key, { operation, value, destinationId }) {
    let m = this.message(key); const account = this.account(m.accountId), folder = this.folder(m.folderId);
    if (operation === "label" || operation === "snooze") return publicValue(this.store.upsertMessage({ ...m, ...(operation === "label" ? { labels: [...new Set(value || [])] } : { snoozedUntil: value || null }) }));
    if (["star", "read"].includes(operation)) { const flag = operation === "star" ? "\\Flagged" : "\\Seen"; if (!account.local) await this.transport.flags(account, folder, m, value ? [flag] : [], value ? [] : [flag]); const updated = this.store.upsertMessage({ ...m, flags: value ? [...new Set([...m.flags, flag])] : m.flags.filter((f) => f !== flag) }); if (operation === "read" && value) acknowledgeMail(this, updated); return publicValue(updated); }
    if (operation === "purge") { if (!account.local) requireValue(await this.transport.purge(account, folder, m), "PURGE_FAILED", "服务器未确认永久删除。"); this.store.deleteMessage(m.id); return { deleted: true }; }
    requireValue(["copy", "move", "archive", "trash", "junk", "restore"].includes(operation), "INVALID_MAIL_ACTION", "邮件操作无效。");
    const role = { archive: "archive", trash: "trash", junk: "junk" }[operation];
    const targetId = destinationId || (operation === "restore" ? m.previousFolderId : account.folders?.[role]);
    requireValue(targetId, "FOLDER_MAPPING_REQUIRED", "请先在账号设置中选择目标文件夹；恢复邮件需要原文件夹记录，也可手动选择目标。");
    const target = this.folder(targetId);
    requireValue(target.id !== folder.id, "SAME_FOLDER", "目标与来源文件夹相同。");
    const targetAccount = this.account(target.accountId), move = operation !== "copy";
    if (move) for (const a of m.attachments || []) await this.ensureAttachment(a.id);
    let destination;
    const saveDestination = (uid, uidValidity) => {
      const key = move ? m.id : id(), attachments = (m.attachments || []).map((a) => ({ ...a, ...this.store.get("attachments", a.id), id: move ? a.id : id(), messageId: key }));
      return this.store.transaction(() => { for (const a of attachments) this.store.put("attachments", a); return this.store.upsertMessage({ ...m, id: key, accountId: targetAccount.id, folderId: target.id, uid, uidValidity: String(uidValidity), attachments, previousFolderId: move ? folder.id : undefined }); });
    };
    if (!account.local && !targetAccount.local && target.accountId === account.id) {
      // Retain attachment bytes before a destructive transfer even when a server omits COPYUID.
      const transferred = await (move ? this.transport.move(account, folder, m, target) : this.transport.copy(account, folder, m, target));
      requireValue(transferred, "TRANSFER_FAILED", "服务器未确认操作完成。");
      const targetUid = transferred.uidMap?.get(m.uid);
      if (!targetUid || !transferred.uidValidity) { this.scheduleSync(account, true); return { status: "verify-required", unknown: 1, operation, destinationId: target.id, message: "服务器已接受操作但未返回目标 UID，请同步并核查目标，不要直接重试。" }; }
      destination = saveDestination(targetUid, transferred.uidValidity);
    } else {
      m = await this.loadMessage(m.id); const raw = await this.ensureRaw(m.id);
      const parsed = await parseMessage(raw, join(this.directory, "blobs")); m = { ...this.message(m.id), ...parsed };
      if (targetAccount.local) { if (move && !account.local) requireValue(await this.transport.purge(account, folder, m), "SOURCE_RETAINED", "原邮件未确认删除；本地原始副本已保留，请核查后再处理。"); destination = saveDestination(this.nextLocalUid(target.id), "1"); }
      else {
        const appended = await this.transport.append(targetAccount, target, raw, m.flags, m.date);
        requireValue(appended?.uid && appended.uidValidity, "COPY_VERIFICATION_REQUIRED", "目标服务器未返回完整 APPENDUID；原邮件保留，请同步目标文件夹确认后再处理。");
        // A returned APPENDUID is the server's durable acknowledgement of the copied instance.
        // Keep source identity until its removal is acknowledged.
        if (move && !account.local) requireValue(await this.transport.purge(account, folder, m), "SOURCE_RETAINED", "复制已完成，原邮件尚未删除，请核查目标；不要重试复制。");
        destination = saveDestination(appended.uid, appended.uidValidity);
      }
    }
    if (!account.local) this.scheduleSync(account, true);
    if (!targetAccount.local && targetAccount.id !== account.id) this.scheduleSync(targetAccount, true);
    return { status: "completed", operation, destinationId: target.id, messageId: destination.id };
  }
  readAllAccountFilter(accountId) {
    const account = this.account(accountId), folderIds = this.store.list("folders").filter((f) => f.accountId === account.id && !f.missing && !f.deleted).map((f) => f.id);
    return folderIds.length ? { accountId: account.id, folderIds, seen: false } : null;
  }
  readAllViewFilter(input) {
    const query = this.workbenchQuery(input || {});
    delete query.limit; delete query.offset; delete query.seen;
    if (query.folderIds && !query.folderIds.length) return null;
    if (query.inbox) { const folderIds = this.store.list("folders").filter((f) => f.role === "\\Inbox" || f.path.toUpperCase() === "INBOX").map((f) => f.id); delete query.inbox; if (!folderIds.length) return null; query.folderIds = folderIds; }
    if (query.sent) { const folderIds = sentFolders(this.store.list("accounts"), this.store.list("folders")).map((f) => f.id); delete query.sent; if (!folderIds.length) return null; query.folderIds = folderIds; }
    query.seen = false; return query;
  }
  async folderOperation(args, context) {
    const { operation } = args;
    if (operation === "delete") return this.preview("folder-delete", { folderId: args.id }, context);
    if (operation === "create") {
      const account = this.account(args.accountId); requireValue(args.path && !/[\r\n\x00]/.test(args.path), "INVALID_FOLDER", "请填写有效文件夹名。");
      requireValue(!this.store.list("folders").some((f) => f.accountId === account.id && f.path === args.path), "FOLDER_EXISTS", "同名文件夹已存在。");
      if (!account.local) requireValue(await this.transport.folderAction(account, "create", args.path), "FOLDER_CREATE_FAILED", "服务器未确认新建文件夹。");
      const folder = this.store.put("folders", { accountId: account.id, path: args.path, name: args.path, delimiter: args.delimiter || "/", selectable: true, uidValidity: account.local ? "1" : null });
      if (!account.local) this.scheduleSync(account, true); return folder;
    }
    const source = this.folder(args.id);
    if (operation === "rename" || operation === "move") {
      requireValue(args.path && args.path !== source.path && !args.path.startsWith(source.path + source.delimiter), "INVALID_FOLDER_DESTINATION", "不能将文件夹移到自身或其子目录。");
      requireValue(!this.store.list("folders").some((f) => f.accountId === source.accountId && f.path === args.path), "FOLDER_EXISTS", "目标文件夹已存在。");
      const account = this.account(source.accountId); if (!account.local) requireValue(await this.transport.folderAction(account, "rename", source.path, args.path), "FOLDER_RENAME_FAILED", "服务器未确认重命名。");
      for (const folder of this.store.list("folders").filter((f) => f.accountId === source.accountId && (f.path === source.path || f.path.startsWith(source.path + source.delimiter)))) this.store.put("folders", { ...folder, path: args.path + folder.path.slice(source.path.length), name: (args.path + folder.path.slice(source.path.length)).split(source.delimiter).at(-1) });
      return this.folder(source.id);
    }
    requireValue(operation === "copy", "INVALID_FOLDER_ACTION", "文件夹操作无效。");
    const targetAccount = this.account(args.accountId || source.accountId), path = String(args.path || "").trim();
    requireValue(path && !(targetAccount.id === source.accountId && (path === source.path || path.startsWith(source.path + source.delimiter))), "INVALID_FOLDER_DESTINATION", "请选择来源之外的新目标文件夹。");
    const tree = this.store.list("folders").filter((f) => f.accountId === source.accountId && (f.id === source.id || f.path.startsWith(source.path + source.delimiter))).sort((a, b) => a.path.length - b.path.length);
    const delimiter = this.store.list("folders").find((f) => f.accountId === targetAccount.id)?.delimiter || "/";
    const entries = tree.map((f) => ({ sourceId: f.id, path: path + f.path.slice(source.path.length).split(source.delimiter || "/").join(delimiter), delimiter, messageIds: args.structureOnly ? [] : this.store.folderMessages(f.id).map((m) => m.id) }));
    requireValue(!entries.some((e) => this.store.list("folders").some((f) => f.accountId === targetAccount.id && f.path === e.path)), "FOLDER_EXISTS", "目标中存在同名文件夹，请指定新的名称。");
    return this.createJob("folder-copy", entries.map((e) => e.sourceId), { targetAccountId: targetAccount.id, entries });
  }
  async copyFolderItem(key, args, jobId) {
    const entry = args.entries.find((e) => e.sourceId === key);
    const read = () => this.store.get("jobs", jobId).items.find((item) => item.id === key);
    const checkpoint = (patch) => { const job = this.store.get("jobs", jobId); job.items = job.items.map((item) => item.id === key ? { ...item, ...patch } : item); this.store.put("jobs", job); };
    let folder = read().targetFolderId ? this.folder(read().targetFolderId) : null;
    if (!folder) {
      requireValue(!read().creatingFolder, "FOLDER_CREATE_UNKNOWN", "创建目标文件夹时中断，请同步并核查后重新选择目标，避免重复或合并。");
      checkpoint({ creatingFolder: true });
      folder = await this.folderOperation({ operation: "create", accountId: args.targetAccountId, path: entry.path, delimiter: entry.delimiter }, { kind: "background" });
      checkpoint({ targetFolderId: folder.id, creatingFolder: false, copies: entry.messageIds.map((id) => ({ id, status: "pending" })) });
    }
    for (let index = 0; index < read().copies.length; index++) {
      this.abort.signal.throwIfAborted(); requireValue(!this.store.get("jobs", jobId).cancelRequested, "CANCELLED", "复制已停止，可继续未开始项目。");
      let copies = read().copies; if (copies[index].status !== "pending") continue;
      copies[index].status = "running"; checkpoint({ copies });
      try { const result = await this.messageAction(copies[index].id, { operation: "copy", destinationId: folder.id }); copies = read().copies; copies[index] = { ...copies[index], status: result.unknown ? "unknown" : "done", result }; }
      catch (error) { copies = read().copies; copies[index] = { ...copies[index], status: "unknown", error: errorInfo(error) }; }
      checkpoint({ copies }); await new Promise((r) => setImmediate(r));
    }
    const copies = read().copies; return { folderId: folder.id, copied: copies.filter((c) => c.status === "done").length, unknown: copies.filter((c) => c.status !== "done").length };
  }
  async applyRules(message) { for (const rule of this.store.list("rules").filter((r) => r.enabled).sort((a, b) => a.priority - b.priority)) { if (!this.store.message(message.id)) break; if (!matches(rule, message)) continue; const key = `${rule.id}:${rule.revision}:${message.id}`; if (this.store.get("rule-runs", key)) continue; await this.runRule(rule, message); this.store.put("rule-runs", { id: key, ruleId: rule.id, messageId: message.id }); if (rule.stop) break; } }
  async runRule(rule, message) {
    const results = [];
    for (const action of rule.actions) {
      if (action.action === "task") results.push(this.saveResource("tasks", { title: action.title || message.subject, sourceMessageId: message.id, evidence: message.text?.slice(0, 300), priority: "normal" }));
      else {
        try { results.push(await this.messageAction(message.id, { operation: action.action, value: action.value ?? true, destinationId: action.destinationId })); }
        // Imported filters often copy or move mail into a folder it already lives in; that is already done, not a failure.
        catch (error) { if (error.code !== "SAME_FOLDER") throw error; results.push({ status: "unchanged", operation: action.action, destinationId: action.destinationId }); }
      }
      if (["move", "archive"].includes(action.action)) break;
    }
    this.store.log("rule-applied", { ruleId: rule.id, messageId: message.id }); return { actions: results.length };
  }
  saveResource(kind, value) {
    requireValue(value && typeof value === "object", "INVALID_VALUE", "记录无效。");
    if (kind === "tasks") { if (!value.id && value.priority === undefined) value = { ...value, priority: this.settings().taskPriority }; requireValue(value.title?.trim(), "TITLE_REQUIRED", "请填写待办名称。"); if (value.due) requireValue(Number.isFinite(Date.parse(value.due)), "INVALID_DATE", "截止日期无效。"); }
    if (kind === "contacts") {
      const list = validateAddresses(value.email, true); requireValue(list.length === 1, "INVALID_ADDRESS", "一个联系人只能填写一个邮箱地址。");
      const old = this.store.list("contacts").find((c) => String(c.email).trim().toLowerCase() === list[0].address && c.id !== value.id);
      requireValue(!value.id || !old || old.deleted, "CONTACT_EXISTS", "该邮箱已有联系人，请编辑已有记录。");
      value = { ...(!value.id ? old : {}), ...value, email: list[0].address, deleted: false };
    }
    if (value.sourceMessageId) this.message(value.sourceMessageId);
    const { workbench, ...resource } = value;
    return this.store.put(kind, resource, value.revision);
  }
  saveEvent(input) { const previous = input.id ? this.store.get("events", input.id) : null; const event = normalizeEvent({ timeZone: this.settings().eventTimeZone, reminderMinutes: this.settings().eventReminder, ...previous, ...input, uid: previous?.uid || input.uid, sequence: previous ? previous.sequence + 1 : 0 }); return this.store.put("events", event, input.revision); }
  inviteDraft(action, args) {
    const event = this.store.get("events", args.id); requireValue(event, "EVENT_NOT_FOUND", "事件不存在。"); const account = this.account(args.accountId);
    let content = { ...event }, method = "REQUEST", to;
    if (action === "events.rsvp") { requireValue(["ACCEPTED", "TENTATIVE", "DECLINED"].includes(args.response), "INVALID_RESPONSE", "请选择接受、暂定或拒绝。"); requireValue(event.organizer, "ORGANIZER_REQUIRED", "邀请缺少组织者。"); method = "REPLY"; to = event.organizer; content.attendees = [{ address: account.email, partstat: args.response }]; }
    else { content.organizer = account.email; content.attendees = args.attendees || event.attendees; to = content.attendees; }
    return this.saveDraft({ accountId: account.id, to, subject: `${method === "REPLY" ? "会议回复" : "会议邀请"}：${event.title}`, text: `${event.title}\n${event.start} — ${event.end}\n${event.location || ""}\n${event.description || ""}`, ical: exportEvents([content], method), icalMethod: method });
  }
  async tick() {
    if (this.stopped) return;
    this.expirePreviews();
    for (const account of this.store.list("accounts")) if (!account.local && account.enabled && !account.authFailed && (account.nextSyncAt || 0) <= this.clock()) this.scheduleSync(account);
    if (!this.sending) { this.sending = true; try { for (const draft of this.store.list("drafts")) if (!this.stopped && draft.status === "queued" && Date.parse(draft.sendAt) <= this.clock()) await this.deliver(draft); } finally { this.sending = false; } }
    if (this.stopped) return;
    if ((this.lastReminderCheck || 0) + 30000 <= this.clock()) { this.lastReminderCheck = this.clock(); this.reminders(); }
  }
  async deliver(draft) {
    let account = this.account(draft.accountId); if (!account.enabled) { this.store.put("drafts", { ...draft, status: "needs-confirmation", error: "账号已暂停，请启用后重新确认发送。" }); return; }
    if (this.clock() - Date.parse(draft.sendAt) > 60000 || draft.approvedAccount !== digest(sendIdentity(account))) { this.store.put("drafts", { ...draft, status: "needs-confirmation", error: "发送时间已错过或发件配置已改变，请重新预览确认。" }); return; }
    let compiled;
    try { compiled = await composeDraft(draft, account, (key) => this.ensureAttachment(key)); }
    catch (e) { const current = this.store.get("drafts", draft.id); if (current?.status === "queued" && current.revision === draft.revision) this.store.put("drafts", { ...draft, status: "failed", error: errorInfo(e) }); return; }
    const rawPath = join(this.directory, "raw", `${digest(compiled.raw)}.eml`); await mkdir(join(this.directory, "raw"), { recursive: true }); await writeFile(rawPath, compiled.raw);
    const latest = this.store.get("drafts", draft.id);
    if (this.stopped || latest?.status !== "queued" || latest.revision !== draft.revision) return;
    account = this.account(draft.accountId);
    if (!account.enabled || this.clock() - Date.parse(draft.sendAt) > 60000 || draft.approvedAccount !== digest(sendIdentity(account))) { this.store.put("drafts", { ...latest, status: "needs-confirmation", error: "准备投递期间时间或发件配置发生变化，请重新预览确认。" }); return; }
    const sending = this.store.put("drafts", { ...draft, status: "sending", messageId: compiled.messageId, rawPath });
    try {
      const result = await this.transport.send(account, compiled.raw, compiled.envelope);
      const accepted = (result.accepted || []).map((x) => typeof x === "string" ? x : x.address);
      requireValue(accepted.length > 0, "ALL_RECIPIENTS_REJECTED", "服务器拒绝所有收件人。");
      const sent = this.store.put("drafts", { ...sending, status: "sent", sentAt: now(), accepted, rejected: publicValue(result.rejected || []), sentCopyStatus: "pending" });
      this.supersedeSendPreviews(sent.id);
      this.collectOutgoingContacts(sent);
      this.store.log("sent", { draftId: sent.id, messageId: sent.messageId, accepted, rejected: sent.rejected });
      await this.saveSentCopy(sent, account, compiled.raw);
      // 发送成功后马上同步一次，让「已发送」里的新邮件不用等定时同步或手动点同步就出现。
      if (typeof this.transport.folders === "function" && typeof this.transport.scan === "function") this.scheduleSync(this.account(draft.accountId), true);
    } catch (error) {
      // SMTP acceptance may have happened before a disconnect. Never retry an ambiguous send.
      const current = this.store.get("drafts", draft.id); if (current.status === "sent") return;
      const definite = error.code === "EAUTH" || error.code === "ALL_RECIPIENTS_REJECTED" || (error.responseCode >= 400 && error.responseCode <= 599);
      this.store.put("drafts", { ...current, status: definite ? "failed" : "uncertain", error: errorInfo(error) });
    }
  }
  async saveSentCopy(sent, account, raw) {
    try {
      const folder = account.folders?.sent ? this.folder(account.folders.sent) : null;
      requireValue(folder, "SENT_FOLDER_REQUIRED", "邮件已发送，请在设置中映射已发送文件夹；本地副本已保留。");
      const found = await this.transport.findSent(account, folder, sent.messageId);
      if (!found?.length) requireValue(await this.transport.append(account, folder, raw, ["\\Seen"], sent.sentAt), "SENT_COPY_FAILED", "邮件已发送，但服务器未确认保存副本。");
      this.store.put("drafts", { ...this.store.get("drafts", sent.id), sentCopyStatus: "saved" });
    } catch (error) { this.store.put("drafts", { ...this.store.get("drafts", sent.id), sentCopyStatus: "failed", sentCopyError: errorInfo(error) }); }
  }
  addNotification(kind, title, data) {
    let announcementIds = null;
    if (kind === "new-mail" && Array.isArray(data?.messageIds)) {
      announcementIds = data.messageIds;
      data = { ...data, messageIds: unannouncedMailIds(this, unreadReminderIds(this, data)) };
      if (!data.messageIds.length) { recordAnnouncedMailIds(this, announcementIds); return null; }
      title = `未读邮件 · ${data.messageIds.length} 封`;
    }
    const nativeNotification = notificationAllowed(this.settings(), kind, this.clock());
    const n = this.store.put("notifications", { kind, title, data, nativeNotification, createdAt: now() });
    if (announcementIds) recordAnnouncedMailIds(this, announcementIds);
    if (nativeNotification) {
      const work = Promise.resolve().then(() => { if (!this.store.get("notifications", n.id)?.dismissed) return this.notify({ ...publicValue(n), silent: !this.settings().notificationSound }); }).catch((error) => this.store.log("notification-error", { notificationId: n.id, ...errorInfo(error) })).finally(() => { this.notificationWork.delete(work); if (this.nativeNotifications.get(n.id) === work) this.nativeNotifications.delete(n.id); });
      this.notificationWork.add(work); this.nativeNotifications.set(n.id, work);
    }
    return n;
  }
  removeNativeNotification(id) {
    const notice = this.store.get("notifications", id);
    if (notice?.nativeDismissed || notice?.nativeNotification === false) return;
    if (notice) this.store.put("notifications", { ...notice, nativeDismissed: true });
    const pending = this.nativeNotifications.get(id);
    const work = Promise.resolve(pending).then(() => this.dismissNotify(id)).catch((error) => this.store.log("notification-error", { notificationId: id, ...errorInfo(error) })).finally(() => { this.notificationWork.delete(work); if (this.nativeNotifications.get(id) === work) this.nativeNotifications.delete(id); });
    this.nativeNotifications.set(id, work); this.notificationWork.add(work);
  }
  reminders() {
    const start = new Date(this.clock() - 7 * 86400000).toISOString(), end = new Date(this.clock() + 86400000).toISOString();
    for (const event of occurrences(this.store.list("events"), start, end)) { const when = Date.parse(event.start) - event.reminderMinutes * 60000; const key = `event:${event.id}`; if (when <= this.clock() && !this.store.get("reminder-deliveries", key)) { this.addNotification("event", event.title, { eventId: event.eventId, start: event.start }); this.store.put("reminder-deliveries", { id: key }); } }
    for (const task of this.store.list("tasks").filter((t) => !t.done && !t.deleted && t.due)) { const key = `task:${task.id}:${task.due}`; if (Date.parse(task.due) <= this.clock() && !this.store.get("reminder-deliveries", key)) { this.addNotification("task", task.title, { taskId: task.id }); this.store.put("reminder-deliveries", { id: key }); } }
    for (const draft of this.store.list("drafts")) if (draft.status === "sent" && draft.followUpAt && !draft.replyReceivedAt && Date.parse(draft.followUpAt) <= this.clock() && !draft.followUpNotified) { this.addNotification("follow-up", `尚未收到回复：${draft.subject}`, { draftId: draft.id }); this.store.put("drafts", { ...draft, followUpNotified: true }); }
  }
  async upload({ filename, contentType, base64 }) { const bytes = Buffer.from(base64 || "", "base64"); requireValue(bytes.length && bytes.length <= 50 * 1024 * 1024, "ATTACHMENT_SIZE", "附件必须为 1 字节至 50 MiB。"); const key = digest(bytes), path = join(this.directory, "blobs", key); await mkdir(join(this.directory, "blobs"), { recursive: true }); await writeFile(path, bytes); return publicValue(this.store.put("attachments", { id: key, filename: cleanFilename(filename), contentType: contentType || "application/octet-stream", size: bytes.length, path })); }
  async ensureAttachment(key) { let a = this.store.get("attachments", key); requireValue(a, "ATTACHMENT_NOT_FOUND", "附件不存在，请先同步或打开邮件。"); if (!a.path) { const m = this.message(a.messageId), bytes = await this.transport.attachment(this.account(m.accountId), this.folder(m.folderId), m, a.part), path = join(this.directory, "blobs", digest(bytes)); await mkdir(join(this.directory, "blobs"), { recursive: true }); await writeFile(path, bytes); a = this.store.put("attachments", { ...a, path, size: bytes.length }); } return a; }
  async ensureRaw(key) { const m = this.message(key); if (m.rawPath) return readFile(m.rawPath); const bytes = await this.transport.raw(this.account(m.accountId), this.folder(m.folderId), m), rawPath = join(this.directory, "raw", `${digest(bytes)}.eml`); await mkdir(join(this.directory, "raw"), { recursive: true }); await writeFile(rawPath, bytes); this.store.upsertMessage({ ...m, rawPath }); return bytes; }
  async attachmentDownload({ id: key }) { const a = await this.ensureAttachment(key); const bytes = await readFile(a.path); return { filename: a.filename, contentType: a.contentType, size: bytes.length, base64: bytes.toString("base64") }; }
  async download(filename, contentType, bytes, exportKind = "temporary") { const fileId = id(), dir = join(this.directory, "exports"); await mkdir(dir, { recursive: true }); const path = inside(dir, `${fileId}-${cleanFilename(filename)}`); await writeFile(path, bytes); this.store.put("exports", { id: fileId, filename: cleanFilename(filename), contentType, path, size: bytes.length, exportKind }); return { id: fileId, filename: cleanFilename(filename), contentType, size: bytes.length, base64: bytes.length <= 60 * 1024 * 1024 ? bytes.toString("base64") : undefined, localPath: path }; }
  async saveFile({ id: key, directory, attachment }) { requireValue(typeof directory === "string" && resolve(directory) === directory, "ABSOLUTE_PATH_REQUIRED", "请选择绝对目录路径。"); const file = this.store.get(attachment ? "attachments" : "exports", key); requireValue(file, "FILE_NOT_FOUND", "文件不存在。"); await mkdir(directory, { recursive: true }); const target = inside(directory, cleanFilename(file.filename)); await copyFile(file.path, target, 1); const metadata = await stat(target); return { path: target, size: metadata.size }; }
  async exportMail({ ids, folderId, format = "eml" }) {
    const keys = ids || this.store.folderMessages(folderId).map((m) => m.id); requireValue(keys.length, "NO_MESSAGES", "没有可导出的邮件。"); const entries = [];
    for (const key of keys) { const m = await this.loadMessage(key); entries.push({ message: m, raw: await this.ensureRaw(m.id) }); }
    if (format === "mbox") return this.download("mail.mbox", "application/mbox", Buffer.concat(entries.map(({ message, raw }) => Buffer.from(`From ${message.from[0]?.address || "unknown"} ${new Date(message.date).toUTCString()}\n${raw.toString("latin1").replace(/\r\n/g, "\n").replace(/^(>*From )/gm, ">$1")}\n\n`, "latin1"))));
    if (entries.length === 1) return this.download(cleanFilename(entries[0].message.subject) + ".eml", "message/rfc822", entries[0].raw);
    const zip = new JSZip(); entries.forEach(({ message, raw }, i) => zip.file(`${i + 1}-${cleanFilename(message.subject)}.eml`, raw)); return this.download("mail.zip", "application/zip", await zip.generateAsync({ type: "nodebuffer" }));
  }
  nextLocalUid(folderId) { return Number(this.store.db.prepare("SELECT coalesce(max(uid),0)+1 AS n FROM messages WHERE folder_id=?").get(folderId).n); }
  async importMail({ base64, format = "eml", folderName = "导入邮件" }) {
    if (!this.store.get("accounts", "local")) this.store.put("accounts", { id: "local", email: "local@localhost.invalid", name: "本地归档", local: true, enabled: true });
    let folder = this.store.list("folders").find((f) => f.accountId === "local" && f.path === folderName); if (!folder) folder = await this.folderOperation({ operation: "create", accountId: "local", path: folderName }, { kind: "human" });
    const bytes = Buffer.from(base64, "base64"); requireValue(bytes.length <= 100 * 1024 * 1024, "IMPORT_TOO_LARGE", "单次导入不超过 100 MiB。");
    const raws = format === "mbox" ? bytes.toString("latin1").split(/^From [^\n]*\n/gm).filter((x) => x.trim()).map((x) => Buffer.from(x.replace(/^>(>*From )/gm, "$1"), "latin1")) : [bytes];
    const imported = [];
    for (const raw of raws) { const parsed = await parseMessage(raw, join(this.directory, "blobs")), rawPath = join(this.directory, "raw", `${digest(raw)}.eml`); await mkdir(join(this.directory, "raw"), { recursive: true }); await writeFile(rawPath, raw); const m = this.store.upsertMessage({ ...parsed, accountId: "local", folderId: folder.id, uid: this.nextLocalUid(folder.id), uidValidity: "1", flags: [], size: raw.length, rawPath }); for (const a of m.attachments) this.store.put("attachments", { ...a, messageId: m.id }); imported.push(m.id); }
    return { folderId: folder.id, imported: imported.length, ids: imported };
  }
  importContacts({ text, format }) {
    const parsed = format === "vcard" ? ICAL.parse(text) : null;
    const records = parsed ? (typeof parsed[0] === "string" ? [parsed] : parsed).map((c) => new ICAL.Component(c)).map((c) => ({ name: c.getFirstPropertyValue("fn"), email: c.getFirstPropertyValue("email"), group: c.getFirstPropertyValue("categories") || "" })) : parseCsv(text, { columns: true, bom: true, skip_empty_lines: true });
    const outcomes = [];
    for (const record of records) { try { const email = validateAddresses(record.email || record.Email || record["邮箱"], true)[0].address, old = this.store.list("contacts").find((c) => c.email === email); outcomes.push({ status: "saved", contact: this.store.put("contacts", { ...old, name: record.name || record.Name || record["姓名"] || "", email, group: record.group || "" }) }); } catch (error) { outcomes.push({ status: "failed", error: errorInfo(error) }); } }
    return outcomes;
  }
  exportContacts(format = "csv") { const contacts = this.store.list("contacts").filter((c) => !c.deleted); if (format === "vcard") { const text = contacts.map((contact) => { const c = new ICAL.Component("vcard"); c.addPropertyWithValue("version", "4.0"); c.addPropertyWithValue("fn", contact.name || contact.email); c.addPropertyWithValue("email", contact.email); return c.toString(); }).join("\r\n"); return this.download("contacts.vcf", "text/vcard", Buffer.from(text)); } return this.download("contacts.csv", "text/csv", Buffer.from("\ufeff" + stringifyCsv(contacts.map(({ name, email, group }) => ({ name, email, group })), { header: true }))); }
  async backup() {
    const zip = new JSZip(), entities = this.store.db.prepare("SELECT kind,data FROM entities WHERE kind NOT IN ('credentials','previews','exports','jobs')").all().map((r) => ({ kind: r.kind, data: JSON.parse(r.data) }));
    const messages = this.store.db.prepare("SELECT data FROM messages").all().map((r) => JSON.parse(r.data));
    const paths = new Set([...messages.flatMap((m) => [m.rawPath, ...(m.attachments || []).map((a) => a.path)]), ...entities.filter((e) => e.kind === "attachments").map((e) => e.data.path), ...entities.filter((e) => e.kind === "drafts").map((e) => e.data.rawPath)].filter(Boolean));
    const mapping = new Map(); for (const path of paths) { const name = `files/${digest(path)}`; zip.file(name, await readFile(path)); mapping.set(path, name); }
    const snapshot = JSON.stringify({ version: 1, createdAt: now(), entities, messages }, function (key, value) { return (key === "rawPath" || (key === "path" && this.contentType)) && mapping.has(value) ? mapping.get(value) : value; });
    zip.file("snapshot.json", snapshot); return this.download("dsh-mail-backup.zip", "application/zip", await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), "backup");
  }
  async restore({ base64 }) {
    requireValue(this.store.db.prepare("SELECT count(*) AS n FROM messages").get().n === 0 && this.store.list("accounts").length === 0, "RESTORE_REQUIRES_EMPTY", "为防止覆盖现有邮箱，请在空数据配置中恢复备份。");
    const zip = await JSZip.loadAsync(Buffer.from(base64, "base64")); requireValue(zip.file("snapshot.json"), "INVALID_BACKUP", "缺少备份清单。");
    const snapshot = JSON.parse(await zip.file("snapshot.json").async("string")); requireValue(snapshot.version === 1 && Array.isArray(snapshot.entities) && Array.isArray(snapshot.messages), "INVALID_BACKUP", "备份版本或结构无效。");
    const allowedKinds = new Set([...SAFE_RESOURCES, "accounts", "folders", "attachments", "drafts", "rules", "events", "invitations", "settings", "notifications", "rule-runs", "reminder-deliveries", "mail-announcements"]);
    for (const entry of snapshot.entities) requireValue(allowedKinds.has(entry.kind) && typeof entry.data?.id === "string", "BACKUP_FORBIDDEN", "备份包含凭据或未知资源。");
    const validPath = (path) => requireValue(typeof path === "string" && /^files\/[a-f0-9]{64}$/.test(path) && zip.file(path), "INVALID_BACKUP_PATH", "备份文件引用必须来自备份包内部。");
    for (const entry of snapshot.entities) { if (entry.kind === "attachments" && entry.data.path) validPath(entry.data.path); if (entry.kind === "drafts" && entry.data.rawPath) validPath(entry.data.rawPath); }
    for (const message of snapshot.messages) { if (message.rawPath) validPath(message.rawPath); for (const a of message.attachments || []) if (a.path) validPath(a.path); }
    const dir = join(this.directory, "restored", id()); await mkdir(dir, { recursive: true }); let size = 0; const mapping = new Map();
    for (const file of Object.values(zip.files).filter((f) => !f.dir && f.name !== "snapshot.json")) { requireValue(/^files\/[a-f0-9]{64}$/.test(file.name), "INVALID_BACKUP_PATH", "备份包含非法路径。"); const bytes = await file.async("nodebuffer"); size += bytes.length; requireValue(size <= 1024 * 1024 * 1024, "BACKUP_TOO_LARGE", "恢复数据超过 1 GiB 限制。"); const path = inside(dir, file.name.slice(6)); await writeFile(path, bytes); mapping.set(file.name, path); }
    const restored = JSON.parse(JSON.stringify(snapshot), function (key, value) { return PRIVATE_FIELDS.has(key) && key !== "rawPath" ? undefined : (key === "rawPath" || (key === "path" && this.contentType)) ? mapping.get(value) : value; });
    for (const entry of restored.entities) if (entry.kind === "attachments") entry.data.path = mapping.get(snapshot.entities.find((e) => e.kind === "attachments" && e.data.id === entry.data.id).data.path);
    this.store.transaction(() => {
      for (const entry of restored.entities) { const value = entry.kind === "accounts" ? { ...entry.data, enabled: !!entry.data.local, disconnected: !entry.data.local, status: "disconnected" } : entry.kind === "drafts" ? { ...entry.data, status: entry.data.status === "sent" ? "sent" : "draft" } : entry.kind === "rules" ? { ...entry.data, enabled: false } : entry.data; this.store.put(entry.kind, value); }
      for (const m of restored.messages) this.store.upsertMessage(m);
    });
    return { restored: restored.messages.length, reconnectRequired: true };
  }
  collectOutgoingContacts(message) {
    try {
      if (message.status !== undefined ? message.status !== "sent" : !sentFolders(this.store.list("accounts"), this.store.list("folders")).some((f) => f.id === message.folderId) || !addresses(message.from).some((a) => a.address === String(this.account(message.accountId).email).toLowerCase())) return true;
      const record = message.status === undefined && message.messageId ? this.store.db.prepare("SELECT json_extract(data,'$.status') AS status,json_quote(json_extract(data,'$.accepted')) AS accepted FROM entities WHERE kind='drafts' AND json_extract(data,'$.accountId')=? AND json_extract(data,'$.messageId')=? LIMIT 1").get(message.accountId, message.messageId) : null;
      const delivery = message.status !== undefined ? message : record && { status: record.status, accepted: JSON.parse(record.accepted || "null") };
      if (delivery && delivery.status !== "sent") return true;
      const mine = new Set(this.store.list("accounts").map((a) => String(a.email || "").trim().toLowerCase()));
      const accepted = Array.isArray(delivery?.accepted) ? new Set(addresses(delivery.accepted).map((a) => a.address)) : null;
      const contacts = new Map(this.store.list("contacts").map((c) => [String(c.email || "").trim().toLowerCase(), c]));
      for (const person of addresses([message.to, message.cc, message.bcc])) {
        if (mine.has(person.address) || (accepted && !accepted.has(person.address))) continue;
        try { validateAddresses(person, true); } catch { continue; }
        const old = contacts.get(person.address);
        if (old?.deleted || (old && (old.name || !person.name))) continue;
        contacts.set(person.address, this.store.put("contacts", { ...old, email: person.address, name: old?.name || person.name, group: old?.group || "", source: old?.source || "outgoing" }));
      }
      return true;
    } catch (error) {
      // Contact storage must never change an already successful SMTP outcome.
      try { this.store.log("contact-collection-error", errorInfo(error)); } catch {}
      return false;
    }
  }
  async backfillContacts() {
    const fingerprint = digest([this.store.list("accounts").map((a) => [a.id, a.email]).sort(), sentFolders(this.store.list("accounts"), this.store.list("folders")).map((f) => f.id).sort()]);
    let progress = this.store.get("settings", "outgoing-contacts-v1");
    if (progress?.fingerprint !== fingerprint) progress = { id: "outgoing-contacts-v1", fingerprint, cursor: 0 };
    if (progress.complete) return;
    let rows;
    do {
      if (this.stopped) return;
      rows = this.store.db.prepare("SELECT rowid AS cursor,account_id AS accountId,folder_id AS folderId,message_id AS messageId,json_quote(json_extract(data,'$.from')) AS sender,json_quote(json_extract(data,'$.to')) AS recipients,json_quote(json_extract(data,'$.cc')) AS cc,json_quote(json_extract(data,'$.bcc')) AS bcc FROM messages WHERE rowid>? ORDER BY rowid LIMIT 200").all(progress.cursor);
      this.store.transaction(() => {
        for (const row of rows) requireValue(this.collectOutgoingContacts({ accountId: row.accountId, folderId: row.folderId, messageId: row.messageId, from: JSON.parse(row.sender || "[]"), to: JSON.parse(row.recipients || "[]"), cc: JSON.parse(row.cc || "[]"), bcc: JSON.parse(row.bcc || "[]") }), "CONTACT_BACKFILL_FAILED", "联系人历史整理失败，将在下次启动时重试。");
        progress = this.store.put("settings", { ...progress, cursor: rows.at(-1)?.cursor || progress.cursor });
      });
      await new Promise((r) => setImmediate(r));
    } while (rows.length === 200);
    do {
      if (this.stopped) return;
      rows = this.store.db.prepare("SELECT rowid AS cursor,json_quote(json_extract(data,'$.to')) AS recipients,json_quote(json_extract(data,'$.cc')) AS cc,json_quote(json_extract(data,'$.bcc')) AS bcc,json_quote(json_extract(data,'$.accepted')) AS accepted FROM entities WHERE kind='drafts' AND json_extract(data,'$.status')='sent' AND rowid>? ORDER BY rowid LIMIT 200").all(progress.draftCursor || 0);
      this.store.transaction(() => {
        for (const row of rows) requireValue(this.collectOutgoingContacts({ status: "sent", to: JSON.parse(row.recipients || "[]"), cc: JSON.parse(row.cc || "[]"), bcc: JSON.parse(row.bcc || "[]"), accepted: JSON.parse(row.accepted || "null") }), "CONTACT_BACKFILL_FAILED", "联系人历史整理失败。");
        progress = this.store.put("settings", { ...progress, draftCursor: rows.at(-1)?.cursor || progress.draftCursor || 0 });
      });
      await new Promise((r) => setImmediate(r));
    } while (rows.length === 200);
    if (!this.stopped) this.store.put("settings", { ...progress, complete: true });
  }
  async completeMailText(message) {
    requireValue(!message.bodyTruncated, "AI_SOURCE_TRUNCATED", "本机正文已截断，请取得完整正文后再交给 AI。");
    if (!message.html) return message.text || "";
    const parsed = await simpleParser(Buffer.from("Content-Type: text/html; charset=utf-8\r\n\r\n" + message.html), { skipImageLinks: true });
    const plain = message.text || "", htmlText = parsed.text || "";
    const normalized = (value) => value.replace(/\s+/g, "");
    if (normalized(htmlText).includes(normalized(plain))) return htmlText;
    if (normalized(plain).includes(normalized(htmlText))) return plain;
    return plain + "\n\n[HTML 正文与引用]\n" + htmlText;
  }
  async assistantSource(sessionId) {
    const quick = this.quickAi.active.get(sessionId);
    if (quick?.snapshot) return quick.snapshot;
    return this.contextSource(this.store.get("assistant-contexts", sessionId));
  }
  async contextSource(selection) {
    if (!selection) return { message: null, draft: null };
    const draft = selection.draftId ? this.store.get("drafts", selection.draftId) : null;
    const messageId = selection.messageId || draft?.sourceMessageId;
    const message = messageId ? await this.loadMessage(messageId) : null;
    return {
      bound: true,
      message: message ? { id: message.id, accountId: message.accountId, subject: message.subject, from: message.from, to: message.to, cc: message.cc, date: message.date, text: await this.completeMailText(message), attachments: downloadableAttachments(message).map(({ id, filename, size, contentType }) => ({ id, filename, size, contentType })) } : null,
      draft: draft ? { id: draft.id, revision: draft.revision, accountId: draft.accountId, subject: draft.subject, to: draft.to, cc: draft.cc, bcc: draft.bcc, text: draft.text, status: draft.status } : null
    };
  }
  async generateAi(args, context) {
    const signal = AbortSignal.any([this.abort.signal, ...(context.signal ? [context.signal] : []), AbortSignal.timeout(120000)]);
    signal.throwIfAborted();
    requireValue(this.ai, "AI_UNAVAILABLE", "AI 暂不可用，请先在 DSH 设置中配置可用的默认模型。");
    requireValue(["compose", "polish", "translateDraft", "translateMessage", "summary", "reply"].includes(args.task), "INVALID_AI_TASK", "请选择有效的 AI 操作。");
    requireValue(args.instruction === undefined || (typeof args.instruction === "string" && args.instruction.length <= 8000), "INVALID_AI_INPUT", "AI 要求不能超过 8000 字。");
    requireValue(args.language === undefined || (typeof args.language === "string" && args.language.trim() && args.language.length <= 80), "INVALID_AI_INPUT", "请填写有效的目标语言。");
    const drafting = ["compose", "polish", "translateDraft"].includes(args.task);
    const snapshot = context.quickRunId ? this.quickAi.read(context.quickRunId, context.sessionId).snapshot : null;
    const original = snapshot ? drafting ? snapshot.draft : snapshot.message : drafting ? this.store.get("drafts", args.draftId) : await this.loadMessage(args.messageId);
    requireValue(original && (!drafting || ["draft", "failed", "needs-confirmation"].includes(original.status)), "DRAFT_LOCKED", "当前草稿不可编辑。");
    if (drafting && args.revision !== undefined) requireValue(original.revision === args.revision, "CONFLICT", "草稿已经改变，请重新生成。");
    requireValue(!original.bodyTruncated, "AI_SOURCE_TRUNCATED", "本机正文已截断，无法生成完整结果；请取得完整正文后重试。");
    const source = { subject: original.subject || "", text: drafting ? draftTextParts(original).current : await this.completeMailText(original), from: original.from, to: original.to, cc: original.cc, date: original.date };
    requireValue(source.text.trim() || !original.html, "AI_TEXT_UNAVAILABLE", "此邮件只有 HTML 正文，请取得纯文本正文后再使用 AI。");
    requireValue(args.task === "compose" || source.text.trim(), "AI_TEXT_REQUIRED", "当前正文为空。");
    const language = args.language || (args.task === "polish" ? "preserve" : args.task === "reply" ? "original" : this.settings().aiLanguage);
    const input = { task: args.task, language, instruction: args.instruction || "", style: this.settings().aiStyle, source };
    requireValue(context.quickRunId || Buffer.byteLength(JSON.stringify(input), "utf8") <= 96 * 1024, "AI_INPUT_TOO_LONG", "当前邮件过长，超过内置 AI 的 96 KiB 输入限制；请缩短草稿或处理较短邮件。");
    signal.throwIfAborted();
    const result = await this.ai({ ...input, context, signal }); signal.throwIfAborted();
    requireValue(result && typeof result.text === "string" && result.text.trim() && (result.subject === undefined || typeof result.subject === "string"), "AI_INVALID_RESULT", "AI 没有返回有效内容，请重试。");
    return { task: args.task, text: result.text, ...(result.subject === undefined ? {} : { subject: result.subject }), model: result.model, sourceId: original.id, sourceRevision: original.revision || null, language };
  }
  async close() { this.stopped = true; clearInterval(this.timer); this.abort.abort(); await this.transport.close(); await Promise.allSettled([...this.syncing.values(), ...this.work.values(), this.ticking, this.contactBackfill, ...this.aiWork]); await Promise.allSettled([...this.notificationWork]); this.store.close(); }
}
