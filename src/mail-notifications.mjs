const unreadInbox = `m.seen=0 AND m.account_id=? AND m.folder_id IN (SELECT id FROM entities WHERE kind='folders'
  AND (json_extract(data,'$.role')='\\Inbox' OR upper(json_extract(data,'$.path'))='INBOX')
  AND coalesce(json_extract(data,'$.missing'),0)=0 AND coalesce(json_extract(data,'$.deleted'),0)=0)`;

// 通知去重台账：同一账号的同一封邮件只提醒一次。即使同步把同一封邮件重新导入为新行
//（UIDVALIDITY 重建、服务器 UID 抖动、文件夹副本等），也不会再次弹「收到邮件」。
const ANNOUNCEMENTS = "mail-announcements", ANNOUNCEMENTS_ID = "new-mail", ANNOUNCEMENT_LIMIT = 4000;
const announcementKey = (message) => `${message.accountId}:${message.messageId || message.id}`;
export function unannouncedMailIds(service, messageIds) {
  const announced = new Set(service.store.get(ANNOUNCEMENTS, ANNOUNCEMENTS_ID)?.keys || []);
  return messageIds.filter((id) => { const message = service.store.message(id); return message && !announced.has(announcementKey(message)); });
}
export function recordAnnouncedMailIds(service, messageIds) {
  const existing = service.store.get(ANNOUNCEMENTS, ANNOUNCEMENTS_ID)?.keys || [], known = new Set(existing), next = [...existing];
  for (const id of messageIds) { const message = service.store.message(id), key = message && announcementKey(message); if (key && !known.has(key)) { known.add(key); next.push(key); } }
  if (next.length > existing.length) service.store.put(ANNOUNCEMENTS, { id: ANNOUNCEMENTS_ID, keys: next.slice(-ANNOUNCEMENT_LIMIT) });
}

export function unreadReminderIds(service, data, createdAt) {
  const rows = Array.isArray(data.messageIds)
    ? service.store.db.prepare(`SELECT m.id FROM json_each(?) ids CROSS JOIN messages m ON m.id=ids.value WHERE ${unreadInbox} ORDER BY ids.key`).all(JSON.stringify(data.messageIds), data.accountId)
    : service.store.db.prepare(`SELECT m.id FROM messages m WHERE ${unreadInbox} AND m.date<=?`).all(data.accountId, createdAt);
  return rows.map((row) => row.id).filter((id) => !service.openedNotificationMails?.has(id));
}

// Reading a mail acknowledges its reminder independently of the automatic read-flag preference.
export function acknowledgeMail(service, message) {
  service.openedNotificationMails ||= new Set(); service.openedNotificationMails.add(message.id);
  if (service.openedNotificationMails.size > 2000) service.openedNotificationMails.delete(service.openedNotificationMails.values().next().value);
  return updateMailReminders(service, message);
}

function updateMailReminders(service, message) {
  let changed = 0, retainedLegacy = false;
  const active = service.store.db.prepare("SELECT data FROM entities WHERE kind='notifications' AND json_extract(data,'$.kind')='new-mail' AND NOT coalesce(json_extract(data,'$.dismissed'),0) AND NOT coalesce(json_extract(data,'$.deleted'),0) ORDER BY updated DESC").all();
  for (const row of active) {
    const notice = JSON.parse(row.data), ids = notice.data?.messageIds, tracked = Array.isArray(ids);
    if (!notice.data?.accountId || (message && (tracked ? !ids.includes(message.id) : notice.data.accountId !== message.accountId))) continue;
    const remaining = !tracked && retainedLegacy ? [] : unreadReminderIds(service, notice.data, notice.createdAt);
    if (!message && remaining.length && (!tracked || remaining.length === ids.length)) continue;
    if (message && !tracked) retainedLegacy = true;
    service.store.put("notifications", { ...notice, dismissed: !remaining.length, title: `未读邮件 · ${remaining.length} 封`, data: { ...notice.data, messageIds: remaining } });
    service.removeNativeNotification(notice.id); changed++;
  }
  return changed;
}

export function reconcileMailReminders(service, versions = service.store.resourceVersions()) {
  const key = () => `${versions.messages || 0}:${versions.folders || 0}:${versions.notifications || 0}`;
  if (service.mailReminderVersion === key()) return;
  if (updateMailReminders(service)) versions.notifications = service.store.resourceVersions().notifications;
  service.mailReminderVersion = key();
}
