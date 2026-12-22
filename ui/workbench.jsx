import React, { createContext, useContext, useState, useEffect, useLayoutEffect, useReducer, useRef, useCallback, useId, useMemo } from "react";
import DOMPurify from "dompurify";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextStyleKit } from "@tiptap/extension-text-style";
import Image from "@tiptap/extension-image";
import { Calendar } from "@fullcalendar/core";
import dayGridPlugin from "@fullcalendar/daygrid";
import timeGridPlugin from "@fullcalendar/timegrid";
import listPlugin from "@fullcalendar/list";
import interactionPlugin from "@fullcalendar/interaction";
import luxonPlugin from "@fullcalendar/luxon3";
import zhLocale from "@fullcalendar/core/locales/zh-cn";
import { DateTime } from "luxon";
import css from "./styles.css";
import { EVENT_COLORS, eventAppearance, eventColor, eventHasEnded } from "./event-color.mjs";
import { DEFAULT_SETTINGS, CALENDAR_VIEWS, preferredAccount } from "../src/settings.mjs";
import { FOLDER_SORTS, visibleFolders, sentFolders, isInboxFolder } from "../src/folders.mjs";
import { FOLDER_COLORS, folderAppearance, senderAppearance, messageFolderLocations } from "./folder-appearance.mjs";
import { Icon } from "./icons.jsx";
import { SettingsCenter } from "./settings-center.jsx";
import { listActive } from "./editor-state.mjs";
import { experienceStyle } from "./experience.mjs";
import { reconcileState } from "./state.mjs";
import { mailPaneSizes, assistantPaneSizes, DEFAULT_ASSISTANT_WIDTH } from "./mail-layout.mjs";
import { downloadableAttachments, draftAttachments } from "../src/attachments.mjs";
import { addressPeople, displayName, personLabel, quotedTextSections, draftTextParts, textHtml, lineBlocks, lineBlocksAll, isWordHtml, expandTrailingBreaks, pendingDrafts, quoteBoundaryInfo, quoteTextEnvelope } from "../src/message-format.mjs";
import { decorateHtmlQuotes, splitReplyHtml, QUOTE_FRAME_CSS, quoteSourceLabel } from "./mail-quotes.mjs";
import { scheduledInstant, sendTimeLabel } from "../src/send-options.mjs";
import { initialSendFeedback, sendFeedback } from "./send-feedback.mjs";

const Ctx = createContext(null);
export const useMail = () => useContext(Ctx);
const dateFormatter = new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Hong_Kong" });
const date = (v) => v ? dateFormatter.format(new Date(v)) : "—";
const addr = (v) => Array.isArray(v) ? addressPeople(v).map((a) => a.name ? `"${a.name.replace(/"/g, '\\"')}" <${a.address}>` : a.address).join(", ") : v || "";
const people = (value) => addressPeople(value).filter((p) => /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(p?.address));
// ProseMirror 会给以硬换行结尾的段落补一行光标占位，同一份内容在预览和发出的邮件里只占一行；
// 载入编辑器前去掉块末尾的硬换行，空行就只占一行。
function editorContent(html) {
  const doc = new DOMParser().parseFromString(DOMPurify.sanitize(expandTrailingBreaks(html || "")), "text/html");
  for (const block of doc.body.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li")) { let last = block.lastElementChild; while (last?.tagName === "BR") { last.remove(); last = block.lastElementChild; } }
  return doc.body.innerHTML;
}
// 纯文本按屏幕上的行生成：每个段落一行、空段落为空行、段内硬换行保留为换行，和正文显示一致。
const inlineEditorText = (node) => { let out = ""; node.forEach((child) => { if (child.isText) out += child.text; else if (child.type.name === "hardBreak") out += "\n"; else if (child.isBlock) out += inlineEditorText(child); }); return out; };
function editorText(doc) { const lines = []; doc.forEach((block) => { if (block.type.name === "bulletList" || block.type.name === "orderedList") { let index = 0; block.forEach((item) => { index++; lines.push(`${block.type.name === "orderedList" ? `${index}.` : "•"} ${inlineEditorText(item)}`); }); } else lines.push(inlineEditorText(block)); }); return lines.join("\n"); }
const MAIL_FONTS = { "": "默认字体", Arial: "Arial", Calibri: "Calibri", "Microsoft YaHei": "微软雅黑", SimSun: "宋体", SimHei: "黑体", KaiTi: "楷体", FangSong: "仿宋", DengXian: "等线", Georgia: "Georgia", "Times New Roman": "Times New Roman", "Courier New": "等宽字体", "Yu Gothic": "游ゴシック", "Yu Mincho": "游明朝", Meiryo: "メイリオ", "MS Gothic": "ＭＳ ゴシック", "MS Mincho": "ＭＳ 明朝", "Noto Sans JP": "Noto Sans JP", "Noto Serif JP": "Noto Serif JP" };
const MAIL_FONT_GROUPS = [["通用", ["Arial", "Calibri", "Georgia", "Times New Roman", "Courier New"]], ["简体中文", ["Microsoft YaHei", "SimSun", "SimHei", "KaiTi", "FangSong", "DengXian"]], ["日本語", ["Yu Gothic", "Yu Mincho", "Meiryo", "MS Gothic", "MS Mincho", "Noto Sans JP", "Noto Serif JP"]]];
const TEXT_COLORS = [["黑色", "#1f2937"], ["灰色", "#64748b"], ["红色", "#b91c1c"], ["橙色", "#c2410c"], ["黄色", "#fff2a8"], ["绿色", "#15803d"], ["青色", "#0891b2"], ["蓝色", "#2563eb"], ["紫色", "#7c3aed"], ["粉色", "#db2777"], ["浅灰色", "#e2e8f0"], ["白色", "#ffffff"]];
const colorInputValue = (value, fallback) => { if (/^#[0-9a-f]{6}$/i.test(value || "")) return value; const rgb = (value || "").match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/); return rgb ? "#" + rgb.slice(1).map((n) => Number(n).toString(16).padStart(2, "0")).join("") : fallback; };
const editableEvent = (event) => event.rrule ? { ...event, seriesId: event.eventId, id: undefined, revision: undefined, recurrenceId: event.start, rrule: "" } : { ...event, id: event.eventId };
const statusText = { draft: "草稿", queued: "等待发送", sending: "正在发送", sent: "已发送", uncertain: "发送结果未知", failed: "发送失败", "needs-confirmation": "待重新确认", connected: "已连接", syncing: "同步中", error: "连接异常", disconnected: "待连接" };
const EMPTY = { accounts: [], folders: [], drafts: [], rules: [], events: [], previews: [], jobs: [], tasks: [], contacts: [], calendars: [], signatures: [], templates: [], notifications: [], labels: [], "saved-searches": [], logs: [] };
export function Button({ children, primary, danger, className = "", ...props }) { return <button type="button" className={`${primary ? "primary" : ""} ${danger ? "danger" : ""} ${className}`} title={typeof children === "string" ? children : props["aria-label"]} {...props}>{children}</button>; }
function PresentationToggle({ presentation, assistant = false }) {
  if (!presentation) return null;
  const label = presentation.fullscreen ? assistant ? "收回邮件与助手" : presentation.origin === "sidebar" ? "收回侧栏" : "退出邮件全屏" : assistant ? "全屏显示邮件与助手" : "全屏显示邮件";
  return <Button className="dm-presentation-toggle" aria-label={label} aria-pressed={presentation.fullscreen} aria-disabled={presentation.transitioning || undefined} onMouseDown={(event) => event.preventDefault()} onClick={presentation.toggle}><Icon name={presentation.fullscreen ? "collapse" : "expand"} size={17} />{presentation.fullscreen && !assistant && <span className="dm-presentation-label">{presentation.origin === "sidebar" ? "收回侧栏" : "退出全屏"}</span>}</Button>;
}
export function Field({ label, children, ...props }) { return <label className="dm-field"><span>{label}</span>{children ? React.isValidElement(children) && ["input", "select", "textarea"].includes(children.type) ? React.cloneElement(children, { "aria-label": children.props["aria-label"] || label }) : children : <input aria-label={label} {...props} />}</label>; }
const COMMON_ZONES = { "Asia/Shanghai": "北京", "Asia/Hong_Kong": "香港", "Asia/Tokyo": "东京", "Asia/Singapore": "新加坡", "Europe/London": "伦敦", "America/New_York": "纽约", "America/Los_Angeles": "洛杉矶", UTC: "协调世界时" };
const TIME_ZONES = [...new Set([...Object.keys(COMMON_ZONES), ...Intl.supportedValuesOf("timeZone")])];
export function TimeZoneField({ label, value, onChange }) { return <Field label={label}><select value={value} onChange={(e) => onChange(e.target.value)}>{[...new Set([value, ...TIME_ZONES])].filter(Boolean).map((zone) => <option key={zone} value={zone}>{COMMON_ZONES[zone] ? `${COMMON_ZONES[zone]} · ${zone}` : zone}</option>)}</select></Field>; }
function Empty({ icon = "✉", title, children }) { return <div className="dm-empty"><span className="dm-empty-icon"><Icon name={({ "✉": "mail", "✧": "sparkle", "▦": "calendar", "✓": "task", "♙": "contacts", "☷": "rules" })[icon] || "mail"} size={32} /></span><h2>{title}</h2><p>{children}</p></div>; }
function Modal({ title, children, close }) {
  const { error } = useMail();
  const ref = useRef(null), titleId = useId();
  useEffect(() => { ref.current.showModal(); const el = ref.current; const cancel = (e) => { e.preventDefault(); close(); }; el.addEventListener("cancel", cancel); return () => { el.removeEventListener("cancel", cancel); el.close(); }; }, []);
  return <dialog ref={ref} className="dm-dialog" aria-labelledby={titleId}><header><h2 id={titleId}>{title}</h2><Button aria-label="关闭" onClick={close}>×</Button></header>{error && <div className="dm-alert" role="alert">{error}</div>}{children}</dialog>;
}
export async function fileData(file) { const bytes = new Uint8Array(await file.arrayBuffer()); let binary = ""; for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768)); return { filename: file.name, contentType: file.type, base64: btoa(binary) }; }
function deliverFile(result) { if (!result.base64) throw new Error(`文件较大，已保存到：${result.localPath}`); const bytes = Uint8Array.from(atob(result.base64), (c) => c.charCodeAt(0)), blob = new Blob([bytes], { type: result.contentType }); const url = URL.createObjectURL(blob), link = document.createElement("a"); link.href = url; link.download = result.filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 30000); }

export function App({ sessionId: ownerSessionId, call, assistantHost, SessionProvider, renderSlot, conversationSlot, visible = true, presentation }) {
  const [appearancePreview, setAppearancePreview] = useState(null);
  const [assistantOpen, setAssistantOpen] = useState(false), [assistantBinding, setAssistantBinding] = useState(null), [contextReady, setContextReady] = useState("");
  const [assistantError, setAssistantError] = useState(""), [assistantSubject, setAssistantSubject] = useState("");
  const assistantLayout = useRef(null), assistantId = useId(), quickCandidates = useRef(new Map());
  const [assistantWidth, setAssistantWidth] = useState(() => { try { const value = localStorage.getItem("dsh-mail.assistant-width"); return value === null ? DEFAULT_ASSISTANT_WIDTH : Number(value); } catch { return DEFAULT_ASSISTANT_WIDTH; } });
  const [appWidth, setAppWidth] = useState(0), [assistantResizing, setAssistantResizing] = useState(false);
  useEffect(() => { const element = assistantLayout.current, observer = new ResizeObserver(() => setAppWidth(element.clientWidth)); observer.observe(element); setAppWidth(element.clientWidth); return () => observer.disconnect(); }, []);
  const assistantSizes = assistantPaneSizes(assistantWidth, appWidth);
  const saveAssistantWidth = (width) => { setAssistantWidth(width); try { localStorage.setItem("dsh-mail.assistant-width", String(width)); } catch {} };
  const sessionId = assistantBinding?.sessionId || ownerSessionId;
  const assistantConnection = useRef(null), assistantMounted = useRef(true);
  const ensureAssistant = useCallback(async () => {
    if (!assistantHost) throw new Error("邮箱助手需要 DSH 会话服务。");
    if (!assistantConnection.current) assistantConnection.current = assistantHost.connect(ownerSessionId).then((binding) => {
      if (!assistantMounted.current) { binding.reference.release(); throw new Error("邮箱工作台已关闭。"); }
      setAssistantBinding(binding); return binding;
    }).catch((error) => { assistantConnection.current = null; throw error; });
    return assistantConnection.current;
  }, [assistantHost, ownerSessionId]);
  const [state, setState] = useState(EMPTY), [tab, setTab] = useState("邮件"), [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState(0), [modal, setModal] = useState(null), [selected, setSelected] = useState(null), [compose, setCompose] = useState(null), [query, setQuery] = useState({ inbox: true });
  const contextKey = JSON.stringify([sessionId, tab === "邮件" ? (compose ? compose.sourceMessageId || null : selected) : null, tab === "邮件" ? compose?.id : null]);
  useEffect(() => {
    if (!assistantOpen || !assistantHost || assistantBinding) return;
    setAssistantError("");
    let cancelled = false;
    ensureAssistant().catch((e) => { if (!cancelled) setAssistantError(e.message); });
    return () => { cancelled = true; };
  }, [assistantOpen, assistantHost, ensureAssistant, assistantBinding]);
  useEffect(() => {
    if (!assistantBinding) return;
    let cancelled = false;
    const [id, messageId, draftId] = JSON.parse(contextKey);
    setAssistantError("");
    call(id, { action: "assistant.context", messageId, draftId }).then((value) => { if (!cancelled) { setAssistantSubject(value.subject); setContextReady(contextKey); } }).catch((e) => { if (!cancelled) setAssistantError(e.message); });
    return () => { cancelled = true; };
  }, [contextKey, assistantOpen, assistantBinding, call]);
  const root = useRef(null), live = useRef(true), tick = useRef(false), [settingsSection, setSettingsSection] = useState("邮箱账号");
  const [folderMenu, setFolderMenu] = useState(false), [drafts, setDrafts] = useState(false), folderTrigger = useRef(null), folderId = useId();
  useEffect(() => { if (tab !== "邮件") setFolderMenu(false); }, [tab]);
  const appliedView = useRef({ epoch: null, sequence: 0 }), [navigation, setNavigation] = useState(null), [draftTouched, setDraftTouched] = useState(false);
  const request = useCallback((operation, signal) => call(sessionId, operation, signal), [sessionId, call]);
  const versions = useRef({}), epoch = useRef(null), refreshing = useRef(null), refreshAgain = useRef(false);
  const [foreground, setForeground] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => { const changed = () => setForeground(document.visibilityState !== "hidden"); document.addEventListener("visibilitychange", changed); return () => document.removeEventListener("visibilitychange", changed); }, []);
  const resources = ["accounts", "folders", "settings", "drafts", "previews", "notifications", "labels", "saved-searches", "calendars", ...(tab === "日历" ? ["events"] : []), ...(tab === "待办" ? ["tasks"] : []), ...(tab === "规则" || modal?.type === "rule" ? ["rules"] : []), ...(tab === "设置" || compose ? ["signatures", "templates"] : []), ...(["activity", "transfer"].includes(modal?.type) ? ["jobs"] : []), ...(modal?.type === "activity" ? ["logs"] : [])];
  const resourcesKey = JSON.stringify(resources);
  const latestRefresh = useRef(null); latestRefresh.current = { request, resourcesKey };
  const refresh = useCallback(() => {
    refreshAgain.current = true;
    if (refreshing.current) return refreshing.current;
    const work = (async () => { let result; do {
      refreshAgain.current = false;
      const latest = latestRefresh.current;
      result = await latest.request({ action: "ui.state", resources: JSON.parse(latest.resourcesKey), epoch: epoch.current, versions: versions.current });
      if (latest.request !== latestRefresh.current.request) { refreshAgain.current = true; continue; }
      if (epoch.current !== result.epoch) versions.current = {};
      epoch.current = result.epoch; Object.assign(versions.current, result.versions);
      if (live.current) setState((previous) => reconcileState(previous, { ...previous, ...result.changes, summary: result.summary, version: result.version, mailVersion: result.mailVersion, workbench: result.workbench, contactVersion: result.contactVersion }));
    } while (refreshAgain.current); return result; })();
    refreshing.current = work.finally(() => { refreshing.current = null; }); return refreshing.current;
  }, [request, resourcesKey]);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const sendingSoon = state.drafts.some((draft) => draft.status === "sending" || (draft.status === "queued" && Date.parse(draft.sendAt) <= Date.now() + 60000));
  // 批量标为已读等后台任务进行时，短暂提高刷新频率，让列表尽快显示最新已读状态。
  const [rushRefresh, setRushRefresh] = useState(false), rushTimer = useRef(0);
  const requestRushRefresh = useCallback(() => { setRushRefresh(true); clearTimeout(rushTimer.current); rushTimer.current = setTimeout(() => setRushRefresh(false), 20000); }, []);
  useEffect(() => () => clearTimeout(rushTimer.current), []);
  useEffect(() => { if (!visible) return; const run = async () => { if (tick.current) return; tick.current = true; try { await refresh(); } catch (e) { if (live.current) setError(e.message); } finally { tick.current = false; } }; run(); const timer = setInterval(run, sendingSoon || rushRefresh ? 1000 : 5000); return () => { clearInterval(timer); }; }, [refresh, visible, sendingSoon, rushRefresh]);
  useEffect(() => { const update = (event) => { if (visible && foreground && event.detail?.sessionId === sessionId) refresh().catch((e) => setError(e.message)); }; window.addEventListener("dsh-mail:workbench", update); return () => window.removeEventListener("dsh-mail:workbench", update); }, [refresh, visible, foreground, sessionId]);
  useEffect(() => {
    const view = state.workbench;
    if (!visible || !sessionId || !view || view.sessionId !== sessionId || view.expiresAt <= Date.now() || (appliedView.current.epoch === view.epoch && appliedView.current.sequence >= view.sequence)) return;
    if ((compose && draftTouched) || modal) { setNotice("助手已准备工作台结果；关闭当前编辑或弹窗后显示。"); return; }
    let cancelled = false;
    (async () => {
      const attachment = view.attachmentId ? await request({ action: "attachments.read", id: view.attachmentId }) : null, exported = view.exportId ? await request({ action: "exports.read", id: view.exportId }) : null;
      if (cancelled) return;
      appliedView.current = { epoch: view.epoch, sequence: view.sequence };
      setNavigation(view); setTab(({ mail: "邮件", calendar: "日历", tasks: "待办", contacts: "联系人", rules: "规则", settings: "设置" })[view.page] || "邮件");
      if (view.query) setQuery({ ...view.query }); setSelected(view.messageId || null); setCompose(view.draftId ? await request({ action: "drafts.read", id: view.draftId }) : null);
      if (view.settingsSection) setSettingsSection(({ "签名与模板": "写信、签名与模板", "数据管理": "存储与备份" })[view.settingsSection] || view.settingsSection);
      if (view.previewId) { const preview = state.previews.find((item) => item.id === view.previewId); if (preview) setModal({ type: "preview", value: preview }); }
      else if (view.rulePreview) setModal({ type: "rule", value: view.rule, preview: view.rulePreview });
      else if (attachment) setModal({ type: "attachment", value: attachment });
      else if (view.resourceId) { const value = state[view.resourceKind]?.find((item) => item.id === view.resourceId); if (value) setModal({ type: "resource", kind: view.resourceKind, value }); }
      else if (view.activity) setModal({ type: "activity" });
      if (exported) deliverFile(exported);
      setNotice(exported ? "助手已准备文件下载" : "助手已更新工作台");
      await request({ action: "workbench.ack", id: view.id });
    })().catch((e) => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [state.workbench, visible, sessionId, compose, draftTouched, modal, request]);
  useEffect(() => { setDraftTouched(false); }, [compose?.id]);
  useEffect(() => { if (compose && state.drafts.find((d) => d.id === compose.id)?.status === "sent") setCompose(null); }, [state.drafts, compose?.id]);
  useEffect(() => { if (!navigation?.entityId) return; const frame = requestAnimationFrame(() => { for (const item of root.current?.querySelectorAll("[data-mail-entity]") || []) item.dataset.agentSelected = String(item.dataset.mailEntity === navigation.entityId); root.current?.querySelector(`[data-mail-entity="${CSS.escape(navigation.entityId)}"]`)?.scrollIntoView({ block: "nearest" }); }); return () => cancelAnimationFrame(frame); }, [navigation, tab, state.tasks, state.contacts, state.rules, state.signatures, state.templates, state.labels, state["saved-searches"]]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(""), 4500); return () => clearTimeout(timer); }, [notice]);
  const act = async (operation, success) => { setError(""); setBusy((n) => n + 1); try { const value = await request(operation); await refresh(); if (success) setNotice(success); return value; } catch (e) { setError(e.message); throw e; } finally { setBusy((n) => n - 1); } };
  const run = (fn) => Promise.resolve().then(fn).catch((e) => setError(e.message));
  const openMessage = (id) => { setTab("邮件"); setCompose(null); setSelected(id); };
  const newDraft = (person) => run(async () => { const account = preferredAccount(state.accounts, state.settings || DEFAULT_SETTINGS); if (!account) { setTab("设置"); setModal({ type: "account" }); return; } const d = await act({ action: "drafts.save", draft: { accountId: account.id, subject: "", to: person?.address ? [person] : "", attachments: [] } }); setCompose(d); setTab("邮件"); });
  const showParticipant = (email) => { setTab("邮件"); setDrafts(false); setCompose(null); setSelected(null); setQuery({ participant: email }); setFolderMenu(false); setModal(null); };
  const mailbox = (next, showDrafts = false) => { setTab("邮件"); setDrafts(showDrafts); setQuery(next); setSelected(null); setCompose(null); setFolderMenu(false); };
  const value = useMemo(() => ({ quickCandidates: quickCandidates.current, state, error, request, act, run, refresh, setModal, openMessage, setCompose, setTab, setQuery, query, selected, setSelected, compose, busy, settingsSection, setSettingsSection, navigation, setDraftTouched, folderMenu, setFolderMenu, drafts, setDrafts, folderTrigger, folderId, showParticipant, newDraft, download: (operation) => run(async () => deliverFile(await act(operation))), setNotice, setAppearancePreview, ensureAssistant: assistantHost ? ensureAssistant : null, setAssistantOpen, call, assistantBinding, requestRushRefresh }), [state, error, request, refresh, query, selected, compose, busy, settingsSection, navigation, folderMenu, drafts, assistantBinding, requestRushRefresh]);
  const actionableNotifications = state.previews.length + state.notifications.filter((n) => n.kind !== "new-mail").length;
  const experience = { ...DEFAULT_SETTINGS, ...state.settings, ...appearancePreview };
  const restoredAssistant = useRef(false);
  useEffect(() => { if (!state.settings) return; if (!restoredAssistant.current) { restoredAssistant.current = true; if (state.settings.rememberAssistant && localStorage.getItem("dsh-mail.assistant-open") === "true") setAssistantOpen(true); } }, [state.settings]);
  useEffect(() => { if (state.settings?.rememberAssistant && restoredAssistant.current) localStorage.setItem("dsh-mail.assistant-open", String(assistantOpen)); }, [assistantOpen, state.settings?.rememberAssistant]);
  useEffect(() => { assistantMounted.current = true; return () => { assistantMounted.current = false; assistantConnection.current?.then((binding) => binding.reference.release()).catch(() => {}); assistantConnection.current = null; }; }, [assistantHost, ownerSessionId]);
  return <Ctx.Provider value={value}><div ref={assistantLayout} data-theme={experience.theme} data-density={experience.density} data-font={experience.interfaceSize} data-motion={experience.motion} className={`dm-app ${assistantOpen ? "has-assistant" : ""} ${assistantResizing ? "dm-resizing" : ""} ${presentation?.fullscreen ? "is-workspace-fullscreen" : ""}`} data-mail-fullscreen={presentation?.fullscreen || undefined} data-mail-transitioning={presentation?.transitioning || undefined} style={{ ...experienceStyle(experience), "--dm-assistant-width": `${assistantSizes.width}px` }}><main ref={root} className="dsh-mail" aria-label="DSH Mail"><style>{css}</style>
    <nav className="dm-rail" aria-label="功能导航"><span className="dm-rail-brand" title="DSH Mail"><Icon name="mail" size={24} /></span><div className="dm-rail-pages dm-rail-mail">{[["邮件", "收件箱", "inbox", { inbox: true }, false], ["已发送", "已发送", "sent", { sent: true }, false], ["星标邮件", "星标", "star", { starred: true }, false], ["草稿与发件箱", "草稿", "draft", {}, true]].map(([name, caption, icon, next, showDrafts]) => <button type="button" key={name} aria-label={name} title={name === "邮件" ? (state.summary?.unread || 0) > 0 ? `统一收件箱 · ${state.summary.unread} 封未读` : "统一收件箱" : name} aria-current={tab === "邮件" && (showDrafts ? drafts : !drafts && query[Object.keys(next)[0]]) ? "page" : undefined} onClick={() => mailbox(next, showDrafts)}><Icon name={icon} size={21} /><span className="dm-rail-caption">{caption}</span>{name === "邮件" && (state.summary?.unread || 0) > 0 && <i className="dm-rail-badge">{state.summary.unread}</i>}{showDrafts && pendingDrafts(state.drafts).length > 0 && <i className="dm-rail-badge">{pendingDrafts(state.drafts).length}</i>}</button>)}<button type="button" ref={folderTrigger} aria-label="邮箱与文件夹" title="邮箱与文件夹" aria-expanded={folderMenu} aria-controls={folderId} aria-haspopup="dialog" aria-current={tab === "邮件" && query.folderId ? "page" : undefined} onClick={() => { setTab("邮件"); setFolderMenu(!folderMenu); }}><Icon name="folder" size={21} /><span className="dm-rail-caption">文件夹</span></button></div><div className="dm-rail-pages">{[["日历", "calendar"], ["待办", "task"], ["联系人", "contacts"], ["规则", "rules"]].map(([name, icon]) => <button type="button" key={name} aria-label={name} title={name === "日历" && (state.summary?.eventsToday || 0) > 0 ? `日历 · 今天有 ${state.summary.eventsToday} 个日程` : name} aria-current={tab === name ? "page" : undefined} onClick={() => setTab(name)}><Icon name={icon} size={21} /><span className="dm-rail-caption">{name}</span>{name === "日历" && (state.summary?.eventsToday || 0) > 0 && <i className="dm-rail-dot" aria-hidden="true" />}{name === "待办" && (state.summary?.tasks ?? state.tasks.filter((t) => !t.done).length) > 0 && <i className="dm-rail-badge">{(state.summary?.tasks ?? state.tasks.filter((t) => !t.done).length)}</i>}</button>)}</div><div className="dm-rail-bottom"><Button aria-label="通知与任务" title={actionableNotifications ? `通知与任务 · ${actionableNotifications} 项待处理` : "通知与任务"} onClick={() => { setFolderMenu(false); setModal({ type: "activity" }); }}><Icon name="bell" size={21} />{actionableNotifications > 0 && <i className="dm-rail-dot is-alert" aria-hidden="true" />}</Button><button type="button" aria-label="设置" title="设置" aria-current={tab === "设置" ? "page" : undefined} onClick={() => setTab("设置")}><Icon name="settings" size={21} /><span className="dm-rail-caption">设置</span></button></div></nav>
    <div className="dm-workspace"><header className="dm-workspace-header" hidden={tab === "日历"}><div><span className="dm-eyebrow">DSH MAIL</span><h1>{tab === "邮件" ? "你的邮件工作台" : tab}</h1></div><div className="dm-top-actions"><span className="dm-connection"><span className={`dm-dot ${state.accounts.some((a) => a.error) ? "bad" : ""}`} />{state.accounts.filter((a) => a.enabled && !a.local).length} 个邮箱 · {state.drafts.some((d) => d.status === "sending") ? "正在发送" : busy > 0 ? "处理中" : "本机存储"}</span><PresentationToggle presentation={presentation} /><Button className={`dm-sync ${busy > 0 ? "is-busy" : ""}`} aria-label="同步邮箱" onClick={() => run(() => act({ action: "sync" }, "已安排同步"))}><Icon name="sync" /></Button><Button className="dm-ai-button" aria-label="邮箱 AI 助手" aria-expanded={assistantOpen} onClick={() => setAssistantOpen(!assistantOpen)}><Icon name="sparkle" size={16} /><span>AI 助手</span></Button><Button primary aria-label="写邮件" onClick={newDraft}><Icon name="plus" size={16} /><span>写邮件</span></Button></div></header>
    {error && <div className="dm-alert" role="alert"><span>{error}</span><Button onClick={() => setError("")}>关闭</Button></div>}
    {notice && <div className="dm-notice" role="status"><span>{notice}</span><Button onClick={() => setNotice("")}>×</Button></div>}
    {state.previews.length > 0 && <div className="dm-approval-bar"><span>有 {state.previews.length} 项操作等待你核对</span><Button onClick={() => setModal({ type: "preview", value: state.previews[0] })}>查看预览</Button></div>}
    <div className="dm-content"><div hidden={tab !== "邮件"} style={{ height: "100%" }}><StableMailView active={visible && tab === "邮件"} navigation={navigation} /></div>{tab === "邮件" ? null : tab === "日历" ? <CalendarView /> : tab === "待办" ? <TasksView /> : tab === "联系人" ? <ContactsView /> : tab === "规则" ? <RulesView /> : <SettingsCenter />}</div>
    <SendFeedback />
    </div>
    {modal && <Modal title={modal.title || (modal.type === "preview" ? (modal.value?.kind === "send" ? "发送预览" : "核对操作") : { account: "连接邮箱", folder: "管理文件夹", transfer: "整理邮件到文件夹", preview: "核对操作", event: "日历事件", task: "待办事项", contact: "联系人", person: "联系人与邮件", rule: "邮件规则", activity: "通知", resource: "编辑内容", attachment: "附件预览", "read-all": "全部标为已读" }[modal.type])} close={() => setModal(null)}>{modal.type === "account" ? <AccountForm value={modal.value} /> : modal.type === "folder" ? <FolderForm value={modal.value} /> : modal.type === "transfer" ? <TransferForm message={modal.value} /> : modal.type === "preview" ? <Preview value={modal.value} /> : modal.type === "event" ? <EventForm value={modal.value} /> : modal.type === "task" ? <TaskForm value={modal.value} /> : modal.type === "person" ? <ContactCard person={modal.value} /> : modal.type === "contact" ? <ContactForm value={modal.value} /> : modal.type === "rule" ? <RuleForm value={modal.value} initialPreview={modal.preview} /> : modal.type === "resource" ? <ResourceForm {...modal} /> : modal.type === "attachment" ? <AttachmentPreview value={modal.value} /> : modal.type === "read-all" ? <ReadAllForm value={modal.value} /> : <Activity />}</Modal>}
  </main>{assistantOpen && <aside id={assistantId} className="dm-agent-panel" aria-label="邮箱 AI 对话"><PaneDivider key={assistantSizes.overlay ? "overlay" : "split"} name="调整 AI 助手宽度" width={assistantSizes.width} min={assistantSizes.min} max={assistantSizes.max} direction={-1} paneId={assistantId} kind="agent" setResizing={setAssistantResizing} onChange={setAssistantWidth} onSave={saveAssistantWidth} onReset={() => saveAssistantWidth(assistantPaneSizes(DEFAULT_ASSISTANT_WIDTH, appWidth).width)} /><header><strong><Icon name="sparkle" size={17} />邮箱助手</strong><div className="dm-agent-header-actions"><PresentationToggle presentation={presentation} assistant /><button type="button" aria-label="关闭邮箱助手" onClick={() => setAssistantOpen(false)}><Icon name="close" size={18} /></button></div></header><div className="dm-agent-context"><span>当前上下文</span><strong>{tab === "邮件" ? compose ? compose.subject || "新邮件草稿" : assistantSubject || (selected ? "当前打开的邮件" : "邮箱工作台") : tab}</strong><small>每轮读取当前邮件正文、完整引用及已保存草稿</small></div><div className="dm-agent-conversation">{assistantError ? <p role="alert">{assistantError} 关闭侧栏后可重新连接。</p> : !assistantHost ? <p>邮箱助手需要 DSH 会话服务。</p> : assistantBinding && contextReady === contextKey ? <SessionProvider session={assistantBinding.reference}>{renderSlot(conversationSlot, {})}</SessionProvider> : <p>正在连接邮件上下文…</p>}</div></aside>}</div></Ctx.Provider>;
}

function SendFeedback() {
  const { state, act, run, request, setCompose, setTab, setDrafts, setModal, busy } = useMail();
  const [feedback, dispatch] = useReducer(sendFeedback, initialSendFeedback);
  useEffect(() => { if (state.settings) dispatch({ type: "sync", drafts: state.drafts, now: Date.now() }); }, [state.drafts, state.settings]);
  useEffect(() => {
    const deadlines = feedback.toasts.map((item) => item.expiresAt).filter(Boolean);
    if (!deadlines.length) return;
    const timer = setTimeout(() => dispatch({ type: "expire", now: Date.now() }), Math.max(0, Math.min(...deadlines) - Date.now()));
    return () => clearTimeout(timer);
  }, [feedback.toasts]);
  return <div className="dm-send-toasts" aria-label="邮件发送进度">{feedback.toasts.map(({ id, draft, status }) => {
    const warning = ["failed", "uncertain", "needs-confirmation"].includes(status) || draft.rejected?.length > 0 || draft.sentCopyStatus === "failed";
    const detail = status === "queued" ? `${draft.scheduledAt ? "计划发送：" : "发送时间："}${sendTimeLabel(draft.sendAt, draft.sendTimeZone)}` : status === "sending" ? "正在提交到邮件服务器…" : status === "cancelled" ? "邮件已保留为草稿" : status === "sent" ? draft.rejected?.length ? `有 ${draft.rejected.length} 位收件人未被服务器接受，请查看详情。` : draft.sentCopyStatus === "failed" ? "邮件已发送，但保存已发送副本失败，请查看详情。" : "邮件服务器已接受发送" : (draft.error?.message || draft.error || "请查看邮件详情后再处理。");
    return <div key={id} className={`dm-send-toast ${warning ? "is-warning" : ""}`} data-status={status}>
      <span className={`dm-send-toast-icon ${status === "sending" ? "is-sending" : ""}`}><Icon name={warning ? "activity" : status === "sending" ? "sync" : status === "queued" ? "sent" : "check"} size={20} /></span>
      <div className="dm-send-toast-content"><div role={warning ? "alert" : "status"} aria-atomic="true"><strong>{status === "cancelled" ? "已取消发送" : statusText[status]}</strong><p title={draft.subject}>{draft.subject || "（无主题）"}</p><small>{detail}</small></div><div className="dm-send-toast-actions">{status === "queued" && <Button disabled={busy > 0} onClick={() => run(() => act({ action: "drafts.cancel", id }))}>取消发送</Button>}<Button onClick={() => run(async () => { if (status === "sent") setModal({ type: "activity" }); else { const value = await request({ action: "drafts.read", id }); setTab("邮件"); setDrafts(true); setCompose(value); } })}>查看详情</Button></div></div>
      <Button className="dm-send-toast-close" aria-label={`关闭发送提示 ${draft.subject || "（无主题）"}`} onClick={() => dispatch({ type: "dismiss", id })}><Icon name="close" size={15} /></Button>
    </div>;
  })}</div>;
}

function MessageContextMenu({ target, message, close }) {
  const { act, run, setSelected, setCompose, setModal } = useMail(), ref = useRef(null);
  const dismiss = (restore = false) => { if (restore && target.anchor.isConnected) target.anchor.focus({ preventScroll: true }); close(); };
  useLayoutEffect(() => {
    const menu = ref.current, bounds = menu.closest(".dsh-mail").getBoundingClientRect();
    const left = Math.max(0, bounds.left) + 8, top = Math.max(0, bounds.top) + 8;
    const right = Math.min(innerWidth, bounds.right) - 8, bottom = Math.min(innerHeight, bounds.bottom) - 8;
    menu.style.width = `${Math.min(236, right - left)}px`; menu.style.maxHeight = `${bottom - top}px`;
    menu.showPopover();
    const box = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(left, Math.min(target.x, right - box.width))}px`; menu.style.top = `${Math.max(top, Math.min(target.y, bottom - box.height))}px`;
    menu.querySelector('[role="menuitem"]')?.focus({ preventScroll: true });
    const anchorBounds = target.anchor.getBoundingClientRect();
    const outside = (event) => { if (menu.contains(event.target)) return; if (event.type === "scroll") { const current = target.anchor.getBoundingClientRect(); if (current.x === anchorBounds.x && current.y === anchorBounds.y) return; } dismiss(); };
    const resize = () => dismiss();
    const keydown = (event) => {
      if (event.key === "Escape" || event.key === "Tab") { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); } dismiss(true); return; }
      const items = [...menu.querySelectorAll('[role="menuitem"]')], index = items.indexOf(document.activeElement);
      const next = ({ ArrowDown: (index + 1) % items.length, ArrowUp: (index - 1 + items.length) % items.length, Home: 0, End: items.length - 1 })[event.key];
      if (next !== undefined) { event.preventDefault(); items[next]?.focus(); }
    };
    document.addEventListener("pointerdown", outside, true); document.addEventListener("scroll", outside, true); document.addEventListener("keydown", keydown, true); window.addEventListener("resize", resize); window.addEventListener("blur", resize);
    return () => { document.removeEventListener("pointerdown", outside, true); document.removeEventListener("scroll", outside, true); document.removeEventListener("keydown", keydown, true); window.removeEventListener("resize", resize); window.removeEventListener("blur", resize); if (menu.matches(":popover-open")) menu.hidePopover(); };
  }, [target]);
  const choose = (fn) => { dismiss(true); run(fn); };
  const operation = (name, value) => choose(() => act({ action: "messages.action", ids: [message.id], operation: name, value }));
  return <div ref={ref} popover="manual" role="menu" aria-label="邮件操作" className="dm-message-context" onContextMenu={(event) => event.preventDefault()}>
    <div className="dm-context-subject" title={message.subject}>{message.subject || "（无主题）"}</div>
    <Button role="menuitem" onClick={() => choose(() => { setSelected(message.id); setCompose(null); })}><Icon name="mail" size={16} />打开邮件</Button>
    {[["reply", "回复"], ["replyAll", "回复全部"], ["forward", "转发"]].map(([mode, label]) => <Button key={mode} role="menuitem" onClick={() => choose(async () => setCompose(await act({ action: "drafts.reply", id: message.id, mode })))}><Icon name={mode} size={16} />{label}</Button>)}
    <div role="separator" />
    <Button role="menuitem" onClick={() => operation("read", !message.seen)}><Icon name={message.seen ? "mail" : "read"} size={16} />{message.seen ? "标为未读" : "标为已读"}</Button>
    <Button role="menuitem" onClick={() => operation("star", !message.starred)}><Icon name="star" size={16} />{message.starred ? "取消星标" : "添加星标"}</Button>
    <Button role="menuitem" onClick={() => operation("archive")}><Icon name="archive" size={16} />归档</Button>
    <Button role="menuitem" onClick={() => choose(() => setModal({ type: "transfer", value: message }))}><Icon name="folder" size={16} />移动／复制到文件夹…</Button>
    <div role="separator" />
    <Button role="menuitem" onClick={() => operation("junk")}><Icon name="archive" size={16} />移到垃圾邮件</Button>
    <Button role="menuitem" danger onClick={() => operation("trash")}><Icon name="trash" size={16} />删除</Button>
  </div>;
}

function Menu({ label, children, className = "", icon = "more", caption, closeOnAction = false, style }) {
  const ref = useRef(null);
  useEffect(() => { const close = (e) => { if (!ref.current?.open) return; if (e.type === "keydown" && e.key === "Escape") { ref.current.open = false; ref.current.querySelector("summary").focus(); e.preventDefault(); e.stopPropagation(); } else if (e.type === "pointerdown" && !ref.current.contains(e.target)) ref.current.open = false; }; document.addEventListener("pointerdown", close); document.addEventListener("keydown", close); return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", close); }; }, []);
  return <details ref={ref} className={`dm-menu ${className}`} style={style}><summary aria-label={label} title={label}><Icon name={icon} />{caption}</summary><div className="dm-menu-panel" onClick={(event) => { if (closeOnAction && event.target.closest("button")) ref.current.open = false; }}>{children}</div></details>;
}
function FolderColorMenu({ folder }) {
  const { act, run, setModal, busy } = useMail(), [custom, setCustom] = useState(folder.color || folderAppearance(folder).color);
  useEffect(() => setCustom(folder.color || folderAppearance(folder).color), [folder.color, folder.role]);
  const save = (color) => run(() => act({ action: "folders.color", id: folder.id, color }));
  return <Menu label={`管理文件夹 ${folder.path}`} className="dm-folder-actions"><Button onClick={(e) => { e.currentTarget.closest("details").open = false; setModal({ type: "folder", value: folder }); }}><Icon name="folder" size={16} />管理文件夹</Button><fieldset className="dm-folder-colors"><legend>文件夹颜色</legend><div className="dm-color-options">{FOLDER_COLORS.map(([name, color]) => <button key={color} type="button" className="dm-color-swatch" aria-label={`文件夹颜色：${name}`} title={name} aria-pressed={folder.color === color} style={{ background: color, color: eventAppearance({ color }, []).textColor }} disabled={busy > 0} onClick={() => save(color)}>{folder.color === color ? "✓" : ""}</button>)}</div><label className="dm-custom-color">自定义<input aria-label={`自定义文件夹颜色 ${folder.path}`} type="color" value={custom} onChange={(e) => setCustom(e.target.value)} /></label><div className="dm-inline"><Button disabled={busy > 0} onClick={() => save(custom)}>应用颜色</Button><Button disabled={busy > 0 || !folder.color} onClick={() => save("")}>恢复默认</Button></div><p className="dm-muted">仅在本机显示，包含在备份中。</p></fieldset></Menu>;
}
function PaneDivider({ name, width, min, max, onChange, onSave, onReset, setResizing, paneId, kind, direction = 1 }) {
  const drag = useRef(null), dragFrame = useRef(0);
  useEffect(() => () => { if (drag.current) setResizing(false); }, [setResizing]);
  const finish = (event, cancel = false) => {
    const current = drag.current; if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null; cancelAnimationFrame(dragFrame.current); setResizing(false);
    if (cancel) { current.target?.style.setProperty(current.property, `${current.width}px`); onChange(current.width); } else { onChange(current.value); onSave(current.value); }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  return <div role="separator" tabIndex={0} aria-label={name} aria-orientation="vertical" aria-controls={paneId} aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} aria-valuetext={`${width} 像素`} title="拖动调整宽度；双击恢复默认；方向键微调" className={`dm-pane-divider dm-${kind}-divider`}
    onPointerDown={(event) => { if (event.button !== 0 || drag.current) return; event.preventDefault(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId); drag.current = { pointerId: event.pointerId, x: event.clientX, width, value: width, target: event.currentTarget.closest(kind === "agent" ? ".dm-app" : ".dm-mail-layout"), property: kind === "agent" ? "--dm-assistant-width" : "--dm-list-width" }; setResizing(true); }}
    onPointerMove={(event) => { const current = drag.current; if (!current || current.pointerId !== event.pointerId) return; current.value = Math.round(Math.max(min, Math.min(max, current.width + direction * (event.clientX - current.x)))); cancelAnimationFrame(dragFrame.current); dragFrame.current = requestAnimationFrame(() => current.target?.style.setProperty(current.property, `${current.value}px`)); }}
    onPointerUp={(event) => finish(event)} onPointerCancel={(event) => finish(event, true)} onLostPointerCapture={(event) => finish(event, true)}
    onDoubleClick={onReset} onKeyDown={(event) => { const step = event.shiftKey ? 50 : 10, next = ({ ArrowLeft: width - step * direction, ArrowRight: width + step * direction, Home: min, End: max })[event.key]; if (next === undefined) return; event.preventDefault(); const value = Math.max(min, Math.min(max, next)); onChange(value); onSave(value); }} />;
}
const StableMailView = React.memo(MailView);
function MailView({ active, navigation }) {
  const bodyCache = useRef(new Map());
  const { state, query, setQuery, selected, setSelected, compose, setCompose, setModal, act, run, request, download, setTab, setSettingsSection, folderMenu, setFolderMenu, drafts, setDrafts, folderTrigger, folderId, requestRushRefresh } = useMail();
  const [result, setResult] = useState({ items: [], total: 0 }), [checked, setChecked] = useState([]), [q, setQ] = useState(""), [advanced, setAdvanced] = useState(false), [destination, setDestination] = useState(""), [groupThreads, setGroupThreads] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false), [searchError, setSearchError] = useState(""), [searchRetry, setSearchRetry] = useState(0);
  // 点击后立即按已读渲染，等服务器确认或超时后再交回真实状态，避免每次都要等一圈网络往返。
  const [localRead, setLocalRead] = useState(() => new Map());
  const markReadLocally = useCallback((ids, ttl = 60000) => { if (!ids?.length) return; const until = Date.now() + ttl; setLocalRead((old) => { const next = new Map(old); for (const id of ids) next.set(id, until); return next; }); }, []);
  const forgetLocalRead = useCallback((id) => setLocalRead((old) => { if (!old.has(id)) return old; const next = new Map(old); next.delete(id); return next; }), []);
  const [contextMenu, setContextMenu] = useState(null);
  const openContextMenu = (event, message) => { event.preventDefault(); event.stopPropagation(); const anchor = event.currentTarget.querySelector("button.dm-message"), box = anchor.getBoundingClientRect(); setContextMenu({ id: message.id, anchor, x: event.type === "keydown" ? box.left + 20 : event.clientX, y: event.type === "keydown" ? box.top + 20 : event.clientY }); };
  const pageSize = state.settings?.pageSize || 50;
  useEffect(() => setGroupThreads(state.settings?.groupThreads ?? false), [state.settings?.groupThreads]);
  const activeQuery = JSON.stringify(query), folderScope = JSON.stringify(state.folders.map(({ id, path, role, missing, deleted }) => [id, path, role, missing, deleted]));
  useEffect(() => { setContextMenu(null); }, [active, activeQuery, drafts, selected, compose?.id, folderMenu]);
  const [folderQuery, setFolderQuery] = useState(""), [folderSort, setFolderSort] = useState(state.settings?.folderSort || DEFAULT_SETTINGS.folderSort), [sorting, setSorting] = useState(false);
  const folderPanel = useRef(null), folderSearch = useRef(null);
  const layout = useRef(null), layoutId = useId(), [dimensions, setDimensions] = useState({ width: 1000, root: 1064 }), [paneWidths, setPaneWidths] = useState(DEFAULT_SETTINGS), [resizing, setResizing] = useState(false);
  useEffect(() => { const element = layout.current, root = element.closest(".dsh-mail"), observer = new ResizeObserver(() => { if (element.clientWidth) setDimensions((old) => old.width === element.clientWidth && old.root === root.clientWidth ? old : { width: element.clientWidth, root: root.clientWidth }); }); observer.observe(element); observer.observe(root); return () => observer.disconnect(); }, []);
  useEffect(() => setPaneWidths({ mailFolderWidth: state.settings?.mailFolderWidth ?? DEFAULT_SETTINGS.mailFolderWidth, mailListWidth: state.settings?.mailListWidth ?? DEFAULT_SETTINGS.mailListWidth }), [state.settings?.mailFolderWidth, state.settings?.mailListWidth]);
  const sizes = mailPaneSizes(dimensions.width, dimensions.root, paneWidths);
  const saveWidth = (key, width) => run(async () => { try { await act({ action: "settings.save", value: { [key]: width } }); } catch (error) { setPaneWidths((current) => ({ ...current, [key]: state.settings?.[key] ?? DEFAULT_SETTINGS[key] })); throw error; } });
  const divider = (key, name, width, min, max, kind) => <PaneDivider name={name} width={width} min={min} max={max} paneId={`${layoutId}-${kind}`} kind={kind} setResizing={setResizing} onChange={(value) => setPaneWidths((current) => ({ ...current, [key]: value }))} onSave={(value) => saveWidth(key, value)} onReset={() => { setPaneWidths((current) => ({ ...current, [key]: DEFAULT_SETTINGS[key] })); saveWidth(key, DEFAULT_SETTINGS[key]); }} />;
  const closeFolders = () => { setFolderMenu(false); folderTrigger.current?.focus(); };
  useEffect(() => { if (navigation?.page !== "mail") return; setDrafts(navigation.section === "drafts"); setQ(query.q || ""); setChecked(navigation.selectedIds || []); setAdvanced(!!(query.from || query.after || query.before || query.seen === false || query.hasAttachment)); setFolderMenu(false); }, [navigation?.id]);
  useEffect(() => setFolderSort(state.settings?.folderSort || DEFAULT_SETTINGS.folderSort), [state.settings?.folderSort]);
  useEffect(() => { if (!active) setFolderMenu(false); }, [active]);
  useEffect(() => { if (!folderMenu) return; folderSearch.current?.focus(); const keydown = (e) => { if (e.defaultPrevented) return; if (e.key === "Escape" && !folderPanel.current?.querySelector("details.dm-menu[open]")) { e.preventDefault(); closeFolders(); } if (e.key === "Tab") { const items = [...folderPanel.current.querySelectorAll("button:not(:disabled), input, select, summary")].filter((el) => el.getClientRects().length); if (e.shiftKey && document.activeElement === items[0]) { e.preventDefault(); items.at(-1)?.focus(); } else if (!e.shiftKey && document.activeElement === items.at(-1)) { e.preventDefault(); items[0]?.focus(); } } }; document.addEventListener("keydown", keydown); return () => { document.removeEventListener("keydown", keydown); }; }, [folderMenu]);
  const changeSort = (sort) => { const previous = folderSort; setFolderSort(sort); setSorting(true); run(async () => { try { await act({ action: "settings.save", value: { folderSort: sort } }); } catch (e) { setFolderSort(previous); throw e; } finally { setSorting(false); } }); };
  const folders = visibleFolders(state.folders, folderSort, folderQuery).filter((folder) => !isInboxFolder(folder)), missingSent = state.accounts.filter((a) => !a.local && !sentFolders([a], state.folders).length);
  useEffect(() => { if (!active || drafts) return; const controller = new AbortController(); setSearchLoading(true); setSearchError(""); request({ action: "search", ...query, limit: pageSize, groupThreads }, controller.signal).then((r) => { if (!controller.signal.aborted) setResult(r); }).catch((e) => { if (!controller.signal.aborted) setSearchError(e.message); }).finally(() => { if (!controller.signal.aborted) setSearchLoading(false); }); return () => controller.abort(); }, [activeQuery, folderScope, active, drafts, groupThreads, pageSize, state.mailVersion, request, searchRetry]);
  useEffect(() => { setChecked([]); setQ(query.q || ""); }, [activeQuery]);
  const filter = (next) => { setDrafts(false); setCompose(null); setSelected(null); setQuery(next); setQ(next.q || ""); if (folderMenu) closeFolders(); };
  const operate = (operation, value) => run(async () => { const r = await act({ action: "messages.action", ids: checked, operation, value, destinationId: destination || undefined }); if (r.kind === "purge") setModal({ type: "preview", value: r }); setChecked([]); });
  const shown = useMemo(() => groupThreads ? result.items.filter((m, i, all) => all.findIndex((x) => x.accountId === m.accountId && x.threadId === m.threadId) === i) : result.items, [groupThreads, result.items]);
  useEffect(() => {
    if (!localRead.size) return;
    const confirmed = new Set(result.items.filter((m) => m.seen).map((m) => m.id)), now = Date.now();
    setLocalRead((old) => { let changed = false; const next = new Map(); for (const [key, until] of old) { if (confirmed.has(key) || until <= now) changed = true; else next.set(key, until); } return changed ? next : old; });
  }, [result.items, localRead]);
  // 点击未读邮件的那一刻就按已读显示并立即提交已读，不再只依赖阅读区挂载后的副作用。
  // 用户关闭「打开自动已读」或设置了延迟时，仍交给阅读区按设置处理。
  const autoReadOnClick = (state.settings?.markReadOnOpen ?? true) && !(state.settings?.markReadDelay > 0);
  const markReadOnOpen = (id) => { markReadLocally([id], 15000); requestRushRefresh(); run(async () => { try { await act({ action: "messages.action", ids: [id], operation: "read", value: true }); } catch (error) { forgetLocalRead(id); throw error; } }); };
  const messageRows = useMemo(() => shown.map((m) => { const avatar = senderAppearance(m), positions = messageFolderLocations(m, state.folders), attachments = downloadableAttachments(m), seen = m.seen || (localRead.get(m.id) || 0) > Date.now(), toggleRead = () => { if (seen) forgetLocalRead(m.id); else markReadLocally([m.id]); run(async () => { try { await act({ action: "messages.action", ids: [m.id], operation: "read", value: !seen }); } catch (error) { if (!seen) forgetLocalRead(m.id); throw error; } }); }; return <div key={m.id} onContextMenu={(event) => openContextMenu(event, m)} onKeyDown={(event) => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) openContextMenu(event, m); }} className={`dm-message-row ${selected === m.id ? "selected" : ""} ${seen ? "" : "unread"}`}>{positions.length > 0 && <span className="dm-folder-corner" role="img" aria-label={`所在文件夹：${positions.map(({ folder }) => folder.path).join("、")}`} title={`${state.accounts.find((a) => a.id === m.accountId)?.name || ""} / ${positions.map(({ folder }) => folder.path).join("、")}`} style={{ "--folder-color": `linear-gradient(135deg, ${positions.map(({ folder }, i) => `${folderAppearance(folder).color} ${i / positions.length * 100}% ${(i + 1) / positions.length * 100}%`).join(", ")})` }} />}<input type="checkbox" aria-label={`选择 ${m.subject}`} checked={checked.includes(m.id)} onChange={(e) => setChecked(e.target.checked ? [...checked, m.id] : checked.filter((k) => k !== m.id))} /><span className="dm-sender-avatar" style={{ "--avatar-color": avatar.color }} aria-hidden="true">{avatar.text}</span><button className="dm-message" onClick={() => { setSelected(m.id); setCompose(null); if (!m.seen && autoReadOnClick) markReadOnOpen(m.id); }}><div className="dm-message-top"><strong>{personLabel(m.from?.[0])}</strong><span className="dm-message-meta">{!seen && <span className="dm-unread-tag">未读</span>}<small>{date(m.date)}</small></span></div><h3>{m.subject || "（无主题）"}</h3><p>{m.snippet || (m.bodyLoaded ? "无纯文本正文" : "正文等待同步")}</p><div className="dm-message-bottom"><span>{state.accounts.find((a) => a.id === m.accountId)?.name}</span>{!!m.threadCount && m.threadCount > 1 && <span className="dm-thread-count" title="按会话合并，显示该会话最新回复"><Icon name="replyAll" size={12} />会话 {m.threadCount} 封</span>}{!!attachments.length && <span><Icon name="attachment" size={12} /> {attachments.length}</span>}{m.labels?.map((x) => <span key={x} style={{color:state.labels.find((label) => label.name === x)?.color || "var(--dm-accent)",border:"1px solid currentColor",padding:"0 4px",borderRadius:3}}>{x}</span>)}</div></button><div className="dm-row-actions"><Button className={`dm-star ${m.starred ? "is-starred" : ""}`} aria-label={`${m.starred ? "取消星标" : "添加星标"} ${m.subject}`} onClick={() => run(() => act({ action: "messages.action", ids: [m.id], operation: "star", value: !m.starred }))}><Icon name="star" size={16} /></Button><div className="dm-row-quick"><Button aria-label={`${seen ? "标为未读" : "标为已读"} ${m.subject}`} onClick={toggleRead}><Icon name={seen ? "mail" : "read"} size={16} /></Button><Button aria-label={`归档 ${m.subject}`} onClick={() => run(() => act({ action: "messages.action", ids: [m.id], operation: "archive" }))}><Icon name="archive" size={16} /></Button></div></div></div>; }), [shown, checked, selected, state.folders, state.accounts, state.labels, localRead, request, act, run, markReadLocally, forgetLocalRead, markReadOnOpen, autoReadOnClick, requestRushRefresh]);
  const source = query.folderId ? state.folders.find((f) => f.id === query.folderId)?.path : query.sent ? "已发送" : query.starred ? "星标邮件" : query.inbox ? "统一收件箱" : "搜索结果";
  const readAllAccountId = query.folderId ? state.folders.find((f) => f.id === query.folderId)?.accountId : query.accountId || (state.accounts.length === 1 ? state.accounts[0].id : null);
  const openReadAll = () => setModal({ type: "read-all", value: { query, accountId: readAllAccountId, label: source, onStarted: () => { requestRushRefresh(); markReadLocally(shown.filter((m) => !m.seen).map((m) => m.id), 120000); } } });
  return <div ref={layout} style={{ "--dm-folder-width": `${sizes.folder}px`, "--dm-list-width": `${sizes.list}px` }} className={`dm-mail-layout ${selected || compose ? "has-detail" : ""} ${folderMenu ? "show-folders" : ""} ${resizing ? "dm-resizing" : ""}`}>
    {contextMenu && active && !drafts && shown.some((message) => message.id === contextMenu.id) && <MessageContextMenu target={contextMenu} message={shown.find((message) => message.id === contextMenu.id)} close={() => setContextMenu(null)} />}
    {folderMenu && <button type="button" className="dm-folder-backdrop" aria-label="关闭文件夹列表" tabIndex={-1} onClick={closeFolders} />}
    <aside id={folderId} ref={folderPanel} className="dm-folders" aria-label="邮箱与文件夹" role={folderMenu ? "dialog" : undefined} aria-modal={folderMenu || undefined} inert={!folderMenu}><div className="dm-section-label">邮箱与文件夹<Button className="dm-folder-close" aria-label="关闭文件夹面板" onClick={closeFolders}><Icon name="close" size={16} /></Button></div>
      <div className="dm-section-label">管理文件夹<Button aria-label="新建文件夹" onClick={() => setModal({ type: "folder" })}>＋</Button></div>
      <div className="dm-folder-search"><Icon name="search" size={15} /><input ref={folderSearch} aria-label="查找文件夹" placeholder="查找文件夹…" value={folderQuery} onChange={(e) => setFolderQuery(e.target.value)} />{folderQuery && <Button aria-label="清空文件夹查找" onClick={() => { setFolderQuery(""); folderSearch.current.focus(); }}><Icon name="close" size={14} /></Button>}</div><select className="dm-folder-sort" aria-label="文件夹排序" value={folderSort} disabled={sorting} onChange={(e) => changeSort(e.target.value)}>{FOLDER_SORTS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>
      {folderQuery.trim() && <p className="dm-folder-matches" role="status">{folders.length ? `找到 ${folders.length} 个文件夹` : "没有匹配的文件夹"}</p>}
      {state.accounts.filter((account) => !folderQuery.trim() || folders.some((f) => f.accountId === account.id)).map((account) => <details className="dm-account-folders" key={account.id} open><summary title={account.email}><span>{account.name}</span><span className={`dm-dot ${account.error ? "bad" : ""}`} /></summary>{folders.filter((f) => f.accountId === account.id).map((f) => { const appearance = folderAppearance(f); return <div className="dm-folder-row" key={f.id} style={{ "--folder-color": appearance.color }}><button type="button" title={f.path} className={query.folderId === f.id ? "selected" : ""} aria-current={query.folderId === f.id ? "page" : undefined} onClick={() => filter({ accountId: account.id, folderId: f.id })}><Icon name={appearance.icon} size={17} /><span>{f.name || f.path}</span><small title={f.count == null ? "尚未同步数量" : `${f.count} 封邮件`}>{f.count ?? "—"}</small></button><FolderColorMenu folder={f} /></div>; })}</details>)}
      {state["saved-searches"].length > 0 && <><div className="dm-section-label">保存的搜索</div>{state["saved-searches"].map((s) => <button key={s.id} onClick={() => filter(s.query)}>⌕ {s.name}</button>)}</>}
      <Button onClick={() => setModal({ type: "account" })}>＋ 添加邮箱</Button>
    </aside>
    <section id={`${layoutId}-list`} className="dm-list-pane"><div className="dm-list-heading"><h2 title={drafts ? "草稿与发件箱" : source}>{drafts ? "草稿与发件箱" : source}</h2>{!drafts && <Button className="dm-unread-filter" aria-pressed={query.seen === false} title={query.seen === false ? "显示当前视图的全部邮件" : "只看当前视图里的未读邮件"} onClick={() => setQuery({ ...query, seen: query.seen === false ? undefined : false, offset: 0 })}>{query.seen === false ? "显示全部" : "只看未读"}</Button>}<span className="dm-count">{drafts ? pendingDrafts(state.drafts).length : result.total}</span></div>
      {query.sent && !drafts && missingSent.length > 0 && <div className="dm-sent-warning" role="status"><span>{missingSent.map((a) => a.name).join("、")}尚未映射有效的已发送文件夹。</span><Button onClick={() => { setSettingsSection("邮箱账号"); setTab("设置"); }}>配置</Button></div>}
      {drafts ? <div className="dm-message-list">{pendingDrafts(state.drafts).length === 0 && <Empty title="还没有草稿">新建一封邮件，或让 AI 为你准备回复。</Empty>}{pendingDrafts(state.drafts).map((d) => <button className="dm-message" key={d.id} onClick={() => run(async () => setCompose(await request({ action: "drafts.read", id: d.id })))}><div className="dm-message-top"><strong>{d.subject || "（无主题）"}</strong><small>{statusText[d.status]}{d.status === "queued" && d.sendAt ? ` · ${sendTimeLabel(d.sendAt, d.sendTimeZone)}` : ""}</small></div><p>{addr(d.to) || "尚未填写收件人"}</p>{d.receipt && <small>收到回执 · {d.receipt.disposition}</small>}{d.replyReceivedAt && <small>已收到回复</small>}</button>)}</div> : <>
      <form className="dm-search" onSubmit={(e) => { e.preventDefault(); setQuery({ ...query, q, offset: 0 }); }}><Icon name="search" size={16} /><input aria-label="搜索邮件" placeholder="搜索主题、正文、联系人…" value={q} onChange={(e) => setQ(e.target.value)} /><button type="submit">搜索</button><button type="button" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>筛选</button></form>
      {advanced && <div className="dm-advanced"><Field label="发件人" value={query.from || ""} onChange={(e) => setQuery({ ...query, from: e.target.value, offset: 0 })} /><Field label="开始日期" type="date" value={query.after || ""} onChange={(e) => setQuery({ ...query, after: e.target.value, offset: 0 })} /><Field label="结束日期（不含）" type="date" value={query.before || ""} onChange={(e) => setQuery({ ...query, before: e.target.value, offset: 0 })} /><label><input type="checkbox" checked={query.seen === false} onChange={(e) => setQuery({ ...query, seen: e.target.checked ? false : undefined, offset: 0 })} />只看未读</label><label><input type="checkbox" checked={!!query.hasAttachment} onChange={(e) => setQuery({ ...query, hasAttachment: e.target.checked ? true : undefined, offset: 0 })} />包含附件</label><label><input type="checkbox" checked={groupThreads} onChange={(e) => setGroupThreads(e.target.checked)} />按会话合并（显示最新回复）</label><Button onClick={() => setModal({ type: "resource", kind: "saved-searches", value: { name: q || "我的搜索", query } })}>保存搜索</Button></div>}
      <div className="dm-bulk"><label title="选择当前页"><input type="checkbox" aria-label="选择当前页" checked={result.items.length > 0 && checked.length === result.items.length} onChange={(e) => setChecked(e.target.checked ? result.items.map((m) => m.id) : [])} /></label><span>{checked.length ? `已选 ${checked.length}` : "选择邮件以批量整理"}</span>{checked.length > 0 && <><Button onClick={() => operate("star", true)}>加星</Button><Button onClick={() => operate("read", true)}>已读</Button><Button onClick={() => operate("trash")}>删除</Button><Button onClick={() => download({ action: "mail.export", ids: checked, format: "eml" })}>导出</Button></>}<Button className="dm-read-all" style={{ marginLeft: "auto" }} aria-label="全部标为已读" onClick={openReadAll}>全部标为已读…</Button></div>
      {checked.length > 0 && <div className="dm-bulk"><select aria-label="目标文件夹" value={destination} onChange={(e) => setDestination(e.target.value)}><option value="">选择目标文件夹</option>{state.folders.filter((f) => !f.missing).map((f) => <option value={f.id} key={f.id}>{state.accounts.find((a) => a.id === f.accountId)?.name} / {f.path}</option>)}</select><Button disabled={!destination} onClick={() => operate("move")}>移动</Button><Button disabled={!destination} onClick={() => operate("copy")}>复制</Button><Button danger onClick={() => operate("purge")}>永久删除…</Button></div>}
      <div className="dm-message-list" aria-busy={searchLoading} data-avatars={state.settings?.showAvatars !== false} data-snippet={state.settings?.snippetLines ?? 1}>{searchError && <div className="dm-warning" role="alert">{searchError}<Button onClick={() => setSearchRetry((n) => n + 1)}>重试搜索</Button></div>}{searchLoading && !shown.length && <div className="dm-skeleton" role="status">正在加载邮件…</div>}{!searchLoading && !searchError && !shown.length && <Empty title={state.accounts.length ? "这里还没有邮件" : "把邮箱带进你的工作台"}>{state.accounts.length ? "可调整筛选条件，或查看设置中的同步状态。" : <>连接网易 163 或其他 IMAP 邮箱，在这里阅读、整理，并与 AI 一起处理邮件。<br /><Button primary onClick={() => setModal({ type: "account" })}>连接第一个邮箱</Button></>}</Empty>}{messageRows}</div>
      <footer className="dm-pagination"><Button disabled={!query.offset} onClick={() => setQuery({ ...query, offset: Math.max(0, (query.offset || 0) - pageSize) })}>上一页</Button><span>{result.total ? (query.offset || 0) + 1 : 0}–{Math.min((query.offset || 0) + pageSize, result.total)} / {result.total}{groupThreads ? " · 按会话合并" : ""}</span><Button disabled={!result.nextOffset} onClick={() => setQuery({ ...query, offset: result.nextOffset })}>下一页</Button></footer>{result.coverage && result.coverage.indexed < result.coverage.total && <div className="dm-index-status">正文索引 {result.coverage.indexed} / {result.coverage.total} · 未完成部分不在正文搜索结果中</div>}
      </>}
    </section>
    {sizes.handles > 0 && divider("mailListWidth", "调整邮件列表宽度", sizes.list, 260, sizes.listMax, "list")}
    <section className="dm-detail-pane">{compose ? <Composer key={`${compose.id}:${["queued", "sending"].includes(compose.status) ? state.drafts.find((d) => d.id === compose.id)?.status || compose.status : compose.status}`} initial={["queued", "sending"].includes(compose.status) ? { ...compose, ...state.drafts.find((d) => d.id === compose.id) } : compose} active={active} /> : selected ? <Reader key={selected} id={selected} active={active} cache={bodyCache.current} initialSeen={shown.find((m) => m.id === selected)?.seen || (localRead.get(selected) || 0) > Date.now() || undefined} onReadStart={(mailId) => markReadLocally([mailId], 15000)} onReadFail={forgetLocalRead} /> : <MailboxOverview />}</section>
  </div>;
}

function AddressButtons({ value }) {
  const { setModal, state } = useMail();
  return <span className="dm-addresses">{people(value).map((person, i) => { const contact = state.contacts.find((c) => c.email.toLowerCase() === person.address.toLowerCase()); return <React.Fragment key={`${person.address}:${i}`}>{i > 0 && <span>，</span>}<button type="button" className="dm-person" title={`${person.address} · 联系人操作`} onClick={() => setModal({ type: "person", value: person })}>{displayName(contact?.name) || personLabel(person)}</button></React.Fragment>; })}</span>;
}

function ContactCard({ person }) {
  const { run, request, setNotice, setModal, newDraft, showParticipant } = useMail(), [contact, setContact] = useState(undefined), [error, setError] = useState("");
  useEffect(() => { let live = true; request({ action: "contacts.lookup", email: person.address }).then((value) => { if (live) setContact(value); }).catch((e) => { if (live) setError(e.message); }); return () => { live = false; }; }, [person.address, request]);
  return <div className="dm-person-card"><p className="dm-muted">{person.address} · {contact ? "已在联系人中" : contact === undefined ? "正在查询联系人…" : "尚未添加到联系人"}</p><div className="dm-person-actions"><Button onClick={() => run(async () => { await navigator.clipboard.writeText(person.address); setNotice("邮箱地址已复制"); })}>复制邮箱</Button><Button onClick={() => { setModal(null); newDraft(person); }}>给他写信</Button><Button onClick={() => showParticipant(person.address)}>往来邮件</Button></div>{error && <p role="alert">{error}</p>}{contact !== undefined && <ContactForm value={contact || { name: person.name, email: person.address, group: "" }} />}</div>;
}

const AI_LABELS = { compose: "AI 写信", polish: "润色", translateDraft: "翻译草稿", translateMessage: "翻译本邮件", summary: "总结邮件", reply: "AI 回复" };
const aiLanguage = (task) => task === "polish" ? "preserve" : task === "reply" ? "original" : "简体中文";
function AiToolbar({ task: initialTask, messageId, sourceId, replySource, replyScope, prepare, apply, onResult, close, active = true }) {
  const { request, state, ensureAssistant, call, setAssistantOpen, quickCandidates } = useMail();
  const [progress, setProgress] = useState([]);
  const currentRun = useRef(null), callbacks = useRef({ apply, onResult });
  callbacks.current = { apply, onResult };
  const [task, setTask] = useState(initialTask), [language, setLanguage] = useState(["polish", "reply"].includes(initialTask) ? aiLanguage(initialTask) : ["简体中文", "英语", "日语"].includes(state.settings?.aiLanguage || "简体中文") ? state.settings?.aiLanguage || "简体中文" : "custom"), [custom, setCustom] = useState(state.settings?.aiLanguage || ""), [instruction, setInstruction] = useState(""), [result, setResult] = useState(null), [loading, setLoading] = useState(false), [error, setError] = useState(""), [note, setNote] = useState("");
  const pending = useRef(null), sequence = useRef(0);
  const candidateKey = `${sourceId || messageId}:${task}`;
  const cancel = () => { quickCandidates.delete(candidateKey); sequence.current++; pending.current?.abort(); pending.current = null; const run = currentRun.current; currentRun.current = null; if (run) call(run.sessionId, { action: "assistant.quick.cancel", id: run.id }).catch(() => {}); setLoading(false); };
  const present = async (candidate, saved) => {
    setResult(candidate);
    if (messageId) { callbacks.current.onResult(candidate); return; }
    if (!saved?.applied) {
      await callbacks.current.apply(candidate);
      quickCandidates.set(candidateKey, { ...quickCandidates.get(candidateKey), result: candidate, applied: true });
    }
    setNote("已写入邮件正文，可直接编辑。");
  };
  const generate = async (resume) => {
    cancel(); const seq = sequence.current, controller = new AbortController(); pending.current = controller;
    setLoading(true); setError(""); setNote(""); setResult(null); setProgress([]);
    try {
      const prepared = resume?.prepared || (prepare ? await prepare(task) : { args: { messageId } });
      if (seq !== sequence.current) return;
      const args = { task, language: language === "custom" ? custom.trim() : language, instruction, ...prepared.args };
      let response;
      // Isolated App fixtures inject a local runner; production always connects the native Mail Agent.
      if (!ensureAssistant) response = await request({ action: "ai.generate", ...args }, controller.signal);
      else {
        const binding = await ensureAssistant(); controller.signal.throwIfAborted();
        const started = resume?.run ? await call(binding.sessionId, { action: "assistant.quick.read", id: resume.run.id }, controller.signal) : await call(binding.sessionId, { action: "assistant.quick.start", ...args });
        quickCandidates.set(candidateKey, { prepared, run: { id: started.id, sessionId: binding.sessionId } });
        currentRun.current = { id: started.id, sessionId: binding.sessionId };
        if (controller.signal.aborted) { if (!controller.keepRunning) await call(binding.sessionId, { action: "assistant.quick.cancel", id: started.id }); controller.signal.throwIfAborted(); }
        let run = started;
        while (["preparing", "running"].includes(run.status)) {
          setProgress(run.progress || []);
          await new Promise((resolve, reject) => { const abort = () => { clearTimeout(timer); reject(controller.signal.reason); }; const timer = setTimeout(() => { controller.signal.removeEventListener("abort", abort); resolve(); }, 350); controller.signal.addEventListener("abort", abort, { once: true }); });
          controller.signal.throwIfAborted(); run = await call(binding.sessionId, { action: "assistant.quick.read", id: started.id }, controller.signal);
        }
        currentRun.current = null; setProgress(run.progress || []);
        if (run.status !== "completed") throw new Error(run.error || "助手未完成本次任务");
        response = run.result;
      }
      const candidate = { ...response, clientToken: prepared.token, clientRevision: prepared.revision }; quickCandidates.set(candidateKey, { prepared, result: candidate });
      if (quickCandidates.size > 40) quickCandidates.delete(quickCandidates.keys().next().value);
      if (seq === sequence.current) await present(candidate);
    } catch (e) { if (seq === sequence.current) setError(e.message); }
    finally { if (seq === sequence.current) { pending.current = null; setLoading(false); } }
  };
  useEffect(() => { const saved = quickCandidates.get(candidateKey); if (saved?.result) present(saved.result, saved).catch((e) => setError(e.message)); else if (saved?.run || ["translateMessage", "summary"].includes(initialTask)) generate(saved); return () => { sequence.current++; if (pending.current) { pending.current.keepRunning = true; pending.current.abort(); } currentRun.current = null; }; }, []);
  const tasks = messageId ? ["translateMessage", "summary"] : [...(replySource ? ["reply"] : []), "compose", "polish", "translateDraft"];
  return <div className="dm-ai-toolbar" role="region" aria-label="正文 AI 工具" aria-busy={loading}>
    <div className="dm-ai-controls">
      {messageId ? <strong><Icon name="sparkle" size={14} />{task === "summary" ? "摘要" : "译文"}</strong> : <select aria-label="AI 操作" value={task} disabled={loading} onChange={(e) => { cancel(); setTask(e.target.value); setLanguage(aiLanguage(e.target.value)); setResult(null); setError(""); setNote(""); }}>{tasks.map((t) => <option key={t} value={t}>{AI_LABELS[t]}</option>)}</select>}
      {task !== "summary" && <select aria-label="输出语言" value={language} disabled={loading} onChange={(e) => setLanguage(e.target.value)}>{task === "polish" && <option value="preserve">保留草稿语言</option>}{task === "reply" && <option value="original">跟随原信语言</option>}{["简体中文", "英语", "日语"].map((l) => <option key={l}>{l}</option>)}<option value="custom">自定义语言</option></select>}
      {language === "custom" && task !== "summary" && <input className="dm-ai-language" aria-label="目标语言" placeholder="目标语言" value={custom} disabled={loading} onChange={(e) => setCustom(e.target.value)} />}
      {task === "reply" && replyScope && <div className="dm-ai-scope" role="group" aria-label="回复范围"><span>回复范围</span><Button disabled={loading} aria-pressed={replyScope.mode === "replyAll"} title="回复发件人，并抄送原收件人和抄送" onClick={() => replyScope.onChange("replyAll")}>回复全部</Button><Button disabled={loading} aria-pressed={replyScope.mode !== "replyAll"} title="只回复原发件人" onClick={() => replyScope.onChange("reply")}>仅回复发件人</Button></div>}
      <input className="dm-ai-instruction" aria-label={task === "reply" ? "回复要求（可选）" : "写作或处理要求（可选）"} value={instruction} disabled={loading} onChange={(e) => setInstruction(e.target.value)} placeholder={task === "compose" ? "写信要求，例如：请客户周五前确认交付" : "补充要求（可选）"} />
      <Button className="dm-ai-button" disabled={!active || loading || (task !== "summary" && language === "custom" && !custom.trim())} onClick={() => generate()}>{loading ? "正在生成…" : result ? "重新生成" : "生成"}</Button>
      {loading && <Button onClick={() => { cancel(); setNote("已取消生成"); }}>取消生成</Button>}
      <Button aria-label="在助手中查看" onClick={() => setAssistantOpen(true)}><Icon name="sparkle" size={14} /></Button>
      {!messageId && <Button aria-label="关闭正文 AI 工具" onClick={() => { cancel(); close(); }}><Icon name="close" size={14} /></Button>}
    </div>
    {loading && progress.length > 0 && <div className="dm-tool-progress" aria-label="快捷 AI 工具进度">{progress.slice(-1).map((item, i) => <div key={i}><Icon name={item.status === "completed" ? "check" : item.status === "failed" ? "close" : "activity"} size={14} /><span>{({ "thread.read": "查找往来邮件", "message.read": "读取邮件", search: "搜索邮件", "resources.save": "保存待办或资源", "send.preview": "准备发送预览", "drafts.save": "保存草稿", "drafts.reply": "准备回复草稿", "assistant.read": "读取任务上下文" })[item.action] || "处理邮件操作"}</span><small>{({ running: "执行中", completed: "已完成", failed: "失败" })[item.status]}</small></div>)}</div>}
    {error && <div role="alert" className="dm-warning">{error}{result && !messageId && <Button onClick={async () => { try { await navigator.clipboard.writeText([result.subject, result.text].filter(Boolean).join("\n\n")); setNote("AI 结果已复制"); } catch (e) { setError(e.message); } }}>复制生成内容</Button>}</div>}
    {note && <p role="status" className="dm-muted">{note}</p>}
  </div>;
}

function mailtoRecipient(href) {
  if (!/^mailto:/i.test(href)) return "";
  try {
    const address = decodeURIComponent(href.slice(7).split(/[?#]/, 1)[0]);
    return /^[^\s\x00-\x1f\x7f<>"@,;:/\\]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(address) ? address : "";
  } catch { return ""; }
}

function Reader({ id, active, cache, initialSeen, onReadStart, onReadFail }) {
  const { request, act, run, refresh, state, setSelected, setCompose, setModal, download, setQuery, busy, newDraft, requestRushRefresh } = useMail();
  const [message, setMessage] = useState(null), [plain, setPlain] = useState(false), [remoteOverride, setRemote] = useState(null), [headers, setHeaders] = useState(false), [html, setHtml] = useState(""), [localError, setLocalError] = useState(""), [thread, setThread] = useState({ items: [], total: 0 });
  const [readRetry, setReadRetry] = useState(0), [threadError, setThreadError] = useState("");
  const reader = useRef(null), readScheduled = useRef(null);
  const [attachmentsOpen, setAttachmentsOpen] = useState(true), attachmentsId = useId(), [aiTask, setAiTask] = useState(null), [aiView, setAiView] = useState("original"), [aiResults, setAiResults] = useState({}), [conversationOpen, setConversationOpen] = useState(false);
  const remote = remoteOverride ?? state.settings?.loadRemoteImages ?? DEFAULT_SETTINGS.loadRemoteImages;
  const imageAttachments = JSON.stringify(message?.attachments?.map(({ id, cid, size, contentType }) => ({ id, cid, size, contentType })) || []);
  // 本机写并发出的邮件（含「已发送」副本）：显示时沿用写信界面的逐行排版，旧版本发出的邮件也保持空一行、行距一致。
  const locallyComposed = !!message?.messageId && state.drafts.some((draft) => draft.status === "sent" && draft.messageId === message.messageId);
  // Outlook/Word 生成的邮件依赖自带样式把段落边距设为 0；阅读界面的片段渲染拿不到那段样式，这里按同样效果逐行显示（含引用历史）。
  const wordHtml = isWordHtml(message?.html);
  useEffect(() => { if (!active || message?.id !== id) return; let cancelled = false; setThreadError(""); request({ action: "thread.read", id }).then((r) => { if (!cancelled) setThread(r); }).catch((e) => { if (!cancelled) setThreadError(e.message); }); return () => { cancelled = true; }; }, [id, message?.id, active, state.mailVersion, request, readRetry]);
  useEffect(() => { if (!active) return; let cancelled = false; setLocalError(""); request({ action: "message.read", id, acknowledge: true }).then(async (m) => { if (cancelled) return; if (m.notificationsChanged) run(refresh); setMessage((previous) => JSON.stringify(previous) === JSON.stringify(m) ? previous : m);  }).catch((e) => { if (!cancelled) setLocalError(e.message); }); return () => { cancelled = true; }; }, [id, active, state.mailVersion, request, readRetry]);
  // 打开邮件就立即标记已读（仍遵守自动已读延迟），不再等正文下载完成；列表先乐观显示已读。
  useEffect(() => { if (!active) readScheduled.current = null; }, [active]);
  useEffect(() => {
    if (!active || !id || initialSeen === true || readScheduled.current === id || !(state.settings?.markReadOnOpen ?? true)) return;
    readScheduled.current = id;
    const timer = setTimeout(() => run(async () => { onReadStart?.(id); try { await act({ action: "messages.action", ids: [id], operation: "read", value: true }); requestRushRefresh(); } catch (error) { onReadFail?.(id); throw error; } }), (state.settings?.markReadDelay || 0) * 1000);
    return () => clearTimeout(timer);
  }, [id, active, initialSeen, state.settings?.markReadOnOpen, state.settings?.markReadDelay, requestRushRefresh]);
  useEffect(() => { if (!message || !active) return; let cancelled = false; const cacheKey = JSON.stringify([id, message.html, imageAttachments, remote, locallyComposed]); if (cache.has(cacheKey)) { setHtml(cache.get(cacheKey)); return; } (async () => {
    const sanitized = DOMPurify.sanitize(message.html || "", { FORBID_TAGS: ["script", "form", "input", "button", "iframe", "object", "embed", "video", "audio", "svg", "math"], FORBID_ATTR: ["srcset", "background", "ping", "data-mail-recipient"] });
    const doc = new DOMParser().parseFromString(wordHtml ? lineBlocksAll(sanitized) : locallyComposed ? lineBlocks(sanitized) : sanitized, "text/html");
    decorateHtmlQuotes(doc);
    for (const element of doc.querySelectorAll("[style]")) if (/url\s*\(|@import/i.test(element.getAttribute("style"))) element.removeAttribute("style");
    for (const anchor of doc.querySelectorAll("a")) {
      const href = (anchor.getAttribute("href") || "").trim();
      if (/^https?:\/\//i.test(href) && URL.canParse(href)) {
        anchor.setAttribute("href", href); anchor.setAttribute("target", "_blank"); anchor.setAttribute("rel", "noopener noreferrer");
        continue;
      }
      const address = mailtoRecipient(href);
      if (!address) { anchor.removeAttribute("href"); continue; }
      const button = doc.createElement("button");
      button.type = "button";
      button.title = address;
      button.dataset.mailRecipient = address;
      button.append(...anchor.childNodes);
      anchor.replaceWith(button);
    }
    for (const image of doc.querySelectorAll("img")) { const src = image.getAttribute("src") || ""; if (src.startsWith("cid:")) { const a = message.attachments.find((x) => x.cid === src.slice(4)); if (a && a.size < 8 * 1024 * 1024 && /^image\/(png|jpeg|gif|webp)$/.test(a.contentType)) { const data = await request({ action: "attachments.read", id: a.id }); image.src = `data:${data.contentType};base64,${data.base64}`; } else image.removeAttribute("src"); } else if (!remote || !/^https:\/\//i.test(src)) image.removeAttribute("src"); }
    const csp = `default-src 'none'; script-src 'none'; img-src data: ${remote ? "https:" : ""}; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'`;
    const safeHtml = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><style>body{font:15px/1.65 system-ui;margin:18px;overflow-wrap:anywhere;background:white;color:#17212b}img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}button[data-mail-recipient]{display:inline;padding:0;border:0;background:none;color:#0645ad;font:inherit;text-decoration:underline;cursor:pointer}${QUOTE_FRAME_CSS}</style></head><body>${doc.body.innerHTML}</body></html>`;
    if (!cancelled) { if (safeHtml.length + cacheKey.length < 500000) { cache.set(cacheKey, safeHtml); if (cache.size > 12) cache.delete(cache.keys().next().value); } setHtml(safeHtml); }
  })().catch((e) => { if (!cancelled) setLocalError(e.message); }); return () => { cancelled = true; }; }, [message?.html, imageAttachments, remote, active, request, locallyComposed]);
  if (localError) return <Empty title="邮件暂时无法打开">{localError}<br /><Button onClick={() => setReadRetry((n) => n + 1)}>重试打开</Button><Button onClick={() => setSelected(null)}>返回列表</Button></Empty>;
  if (!message) return <Empty title="正在读取邮件…">从本机缓存或邮箱服务器读取。</Empty>;
  const attachments = downloadableAttachments(message);
  const action = (operation, value) => run(() => act({ action: "messages.action", ids: [id], operation, value }));
  const reply = (mode, ai = false) => run(async () => setCompose({ ...await act({ action: "drafts.reply", id, mode }), ...(ai ? { aiStart: "reply" } : {}) }));
  const showAi = (task) => {
    setAiTask(task); setAiView(task);
    requestAnimationFrame(() => {
      const pane = reader.current?.closest(".dm-detail-pane"), panel = reader.current?.querySelector(".dm-mail-body"), header = reader.current?.querySelector(".dm-reader-sticky");
      if (!pane || !panel || !header) return;
      pane.scrollTop += panel.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 12;
      reader.current?.querySelector(`.dm-body-views [data-view="${task}"]`)?.focus({ preventScroll: true });
    });
  };
  const aiResult = aiResults[aiView];
  const threadItems = [...new Map([...thread.items, ...(thread.current ? [thread.current] : [])].map((m) => [m.id, m])).values()].sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || a.id.localeCompare(b.id));
  return <article ref={reader} className="dm-reader"><header className="dm-reader-sticky"><div className="dm-reader-heading"><div className="dm-reader-topline"><Button aria-label="返回邮件列表" onClick={() => setSelected(null)}><Icon name="back" size={16} /></Button><div className="dm-reader-title"><h2>{aiView === "translateMessage" && aiResult?.subject || message.subject || "（无主题）"}</h2><div className="dm-location-tags" aria-label="邮件所在文件夹">{messageFolderLocations(message, state.folders).map((location) => { const folder = location.folder; return <Button key={folder.id} className="dm-location-chip" title={folder.path} style={{ "--folder-color": folderAppearance(folder).color }} onClick={() => { setQuery({ accountId: message.accountId, folderId: folder.id }); setSelected(location.id); }}><Icon name="folder" size={13} />{folder.name || folder.path}</Button>; })}<Button className="dm-add-location" aria-label="添加或移动到文件夹" onClick={() => setModal({ type: "transfer", value: message })}><Icon name="folder" size={16} /><Icon name="plus" size={12} /></Button></div></div><div className="dm-reader-actions" role="group" aria-label="邮件操作"><Button aria-label="回复" onClick={() => reply("reply")}><Icon name="reply" size={16} /></Button><Button aria-label="回复全部" onClick={() => reply("replyAll")}><Icon name="replyAll" size={16} /></Button><Button aria-label="转发" onClick={() => reply("forward")}><Icon name="forward" size={16} /></Button><Button aria-label="归档邮件" onClick={() => action("archive")}><Icon name="archive" size={16} /></Button><Button danger aria-label="删除邮件" onClick={() => action("trash")}><Icon name="trash" size={16} /></Button><Menu label="邮件 AI 工具" className="dm-reader-ai" icon="sparkle" caption="AI" closeOnAction>{[["translateMessage", "翻译本邮件"], ["summary", "总结邮件"], ["reply", "AI 回复"]].map(([task, label]) => <Button key={task} className="dm-ai-button" onClick={() => task === "reply" ? reply("replyAll", true) : showAi(task)}><Icon name="sparkle" size={14} />{label}</Button>)}</Menu><Menu label="更多邮件操作" className="dm-reader-more" closeOnAction><Button onClick={() => download({ action: "mail.export", ids: [id] })}>导出邮件</Button><Button onClick={() => setPlain(!plain)}>{plain ? "显示 HTML" : "显示纯文本"}</Button><Button onClick={() => setHeaders(!headers)}>{headers ? "隐藏邮件头" : "显示邮件头"}</Button><Button onClick={() => action("read", false)}>标为未读</Button><Button onClick={() => action("star", !message.starred)}>{message.starred ? "取消星标" : "添加星标"}</Button><Button onClick={() => action("junk")}>移到垃圾邮件</Button>{message.previousFolderId && <Button onClick={() => action("restore")}>恢复到原文件夹</Button>}<Button onClick={() => setModal({ type: "task", value: { title: message.subject, sourceMessageId: id, evidence: message.text.slice(0, 500) } })}><Icon name="task" size={14} />待办</Button><Button onClick={() => setModal({ type: "event", value: { title: message.subject, sourceMessageId: id, description: message.text.slice(0, 500) } })}><Icon name="calendar" size={14} />日历</Button><Button onClick={() => setModal({ type: "resource", kind: "labels", value: { name: "", messageId: id }, title: "设置邮件本地标签" })}>标签</Button><label className="dm-snooze-label">延后至<input type="datetime-local" aria-label="延后处理至" onChange={(e) => e.target.value && action("snooze", new Date(e.target.value).toISOString())} /></label></Menu></div></div><div className="dm-reader-person"><span className="dm-sender-avatar" style={{ "--avatar-color": senderAppearance(message).color }} aria-hidden="true">{senderAppearance(message).text}</span><div><div className="dm-reader-from"><strong><AddressButtons value={message.from} /></strong><time className="dm-muted" dateTime={message.date}>{date(message.date)} · 北京时间</time></div><div className="dm-muted dm-address-line">收件人：<AddressButtons value={message.to} />{message.cc?.length > 0 && <> · 抄送：<AddressButtons value={message.cc} /></>}</div></div></div></div>{aiTask && <div className="dm-body-views" role="group" aria-label="邮件正文视图">{[["original", "原文"], ["translateMessage", "译文"], ["summary", "摘要"]].map(([view, label]) => <Button key={view} data-view={view} aria-pressed={aiView === view} onClick={() => view === "original" ? setAiView(view) : showAi(view)}>{label}</Button>)}</div>}</header>
    {headers && <pre className="dm-raw-headers">{message.rawHeaders}</pre>}
    {message.bodyTruncated && <div className="dm-warning">正文超过 2 MiB，缓存内容已截断。导出 EML 可取得完整原件。</div>}
    {threadError && <div className="dm-warning" role="alert">往来邮件加载失败：{threadError}<Button onClick={() => setReadRetry((n) => n + 1)}>重试往来</Button></div>}
    {thread.total > 1 && <details className="dm-conversation" open={conversationOpen} onToggle={(e) => setConversationOpen(e.currentTarget.open)}><summary>邮件往来 · 共 {thread.total} 封<span>含当前邮件，文件夹副本已合并</span></summary><div className="dm-conversation-items">{threadItems.map((m) => <Button key={m.id} aria-current={m.id === id ? "true" : undefined} onClick={() => m.id !== id && setSelected(m.id)}><span className="dm-conversation-sender">{personLabel(m.from?.[0])}</span><span className="dm-conversation-subject" title={m.subject}>{m.subject}</span><time dateTime={m.date}>{date(m.date)}</time>{m.id === id && <small>当前邮件</small>}</Button>)}</div>{thread.nextOffset !== null && <Button disabled={busy > 0} onClick={() => run(async () => { const more = await act({ action: "thread.read", id, offset: thread.nextOffset }); setThread((previous) => ({ ...more, items: [...previous.items, ...more.items] })); })}>加载更早的邮件</Button>}</details>}
    {!aiResult && !plain && message.html && <div className="dm-image-notice">{remote ? "已允许本封邮件加载 HTTPS 远程图片" : "远程图片已阻止"}<Button onClick={() => setRemote(!remote)}>{remote ? "阻止图片" : "加载图片"}</Button></div>}
    <div className="dm-mail-body">
      {aiTask && <div hidden={aiView === "original"}><AiToolbar key={`${id}:${aiTask}`} task={aiTask} messageId={id} active={active} onResult={(result) => setAiResults((previous) => ({ ...previous, [aiTask]: result }))} /></div>}
      {aiResult ? <div className="dm-ai-reading" aria-label={aiView === "summary" ? "邮件摘要" : "邮件译文"}><pre>{aiResult.text}</pre></div> : <>
        <div className="dm-body-label">当前邮件正文</div>{!plain && message.html ? html ? <MailBodyFrame key={`${id}:${remote}`} html={html} onMailLink={newDraft} /> : <p>正在整理邮件正文…</p> : <PlainMail text={message.text || "（无纯文本正文）"} />}
      </>}
    </div>
    {attachments.length > 0 && <section className={`dm-attachments ${attachmentsOpen ? "" : "is-collapsed"}`} aria-label="邮件附件"><div className="dm-attachment-heading"><h3><Button className="dm-attachment-toggle" aria-label={attachmentsOpen ? "收起附件" : "展开附件"} aria-expanded={attachmentsOpen} aria-controls={attachmentsId} onClick={() => setAttachmentsOpen(!attachmentsOpen)}><Icon name="next" size={14} />附件 · {attachments.length}</Button></h3><Button onClick={() => download({ action: "attachments.export", ids: attachments.map((a) => a.id) })}><Icon name="export" size={14} />打包下载全部附件</Button></div><div id={attachmentsId} className="dm-attachment-grid" hidden={!attachmentsOpen}>{attachments.map((a) => <AttachmentCard key={a.id || a.part} attachment={a} messageId={id} />)}</div></section>}
  </article>;
}

function MailBodyFrame({ html, onMailLink }) {
  const { state } = useMail(), bodyFrame = useRef(null), [ready, setReady] = useState(false);
  const cleanup = useRef(null), openDraft = useRef(onMailLink), readingSize = useRef(state.settings?.readingSize || 14);
  readingSize.current = state.settings?.readingSize || 14;
  useEffect(() => { openDraft.current = onMailLink; }, [onMailLink]);
  useEffect(() => { if (bodyFrame.current?.contentDocument?.body) bodyFrame.current.contentDocument.body.style.fontSize = `${readingSize.current}px`; }, [state.settings?.readingSize]);
  // Same-origin access lets the parent measure static content before the
  // frame's load event, which waits for remote images and tracking pixels.
  // Email scripts remain disabled by both sandbox and CSP; never add allow-scripts here.
  useEffect(() => {
    const frame = bodyFrame.current;
    if (!frame) return;
    let poll = 0, polls = 0, bound = null;
    const bind = () => {
      const doc = frame.contentDocument;
      if (!doc?.body) return false;
      if (doc === bound) return true;
      if (doc.URL !== "about:srcdoc") return false;
      cleanup.current?.();
      bound = doc;
      doc.body.style.fontSize = `${readingSize.current}px`;
      let raf = 0;
      // 以文档完整滚动高度贴合，避免 iframe 内部残留几点像素的滚动区域：鼠标在正文上滚动时会先被这段内部滚动截住，产生“滚不动、卡住”的感觉。
      const measure = () => { raf = 0; const style = getComputedStyle(doc.body), margins = parseFloat(style.marginTop) + parseFloat(style.marginBottom), contentHeight = () => Math.max(doc.body.scrollHeight + margins, doc.documentElement.scrollHeight); let height = contentHeight(); for (let i = 0; i < 3 && height > frame.clientHeight; i++) { frame.style.height = `${Math.min(100000, Math.max(180, Math.ceil(height)))}px`; height = contentHeight(); } const next = `${Math.min(100000, Math.max(180, Math.ceil(height)))}px`; if (frame.style.height !== next) frame.style.height = next; setReady(true); };
      const resize = () => { if (!raf) raf = requestAnimationFrame(measure); };
      const click = (event) => {
        const address = event.target.closest?.("button[data-mail-recipient]")?.dataset.mailRecipient;
        if (address) openDraft.current({ address });
      };
      const observer = new ResizeObserver(resize); observer.observe(doc.body);
      doc.addEventListener("load", resize, true);
      doc.addEventListener("click", click);
      cleanup.current = () => { cancelAnimationFrame(raf); observer.disconnect(); doc.removeEventListener("load", resize, true); doc.removeEventListener("click", click); };
      resize();
      return true;
    };
    const start = () => { poll = 0; if (!bind() && ++polls < 120) poll = requestAnimationFrame(start); };
    frame.addEventListener("load", bind);
    start();
    return () => { cancelAnimationFrame(poll); frame.removeEventListener("load", bind); cleanup.current?.(); cleanup.current = null; };
  }, []);
  return <iframe ref={bodyFrame} title="邮件正文" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={html} style={{ visibility: ready ? "visible" : "hidden" }} />;
}

function safeQuoteDocument(html) {
  const doc = new DOMParser().parseFromString(DOMPurify.sanitize(html, { FORBID_TAGS: ["script", "form", "iframe", "object", "embed", "svg", "math", "input", "button"] }), "text/html");
  decorateHtmlQuotes(doc);
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><style>body{font:14px/1.7 system-ui;color:#485166;background:#f5f6fa;overflow-wrap:anywhere;margin:12px}img{max-width:100%}pre{white-space:pre-wrap}${QUOTE_FRAME_CSS}</style>${doc.body.innerHTML}`;
}
const INLINE_IMAGE_TYPE = /^image\/(png|jpeg|gif|webp)$/i;
// 原文用 cid: 指向随信的内嵌图片，浏览器不能直接显示。预览前换成数据地址；仅用于显示，不改草稿和发出的邮件。
function inlineImageHtml(html, sources) {
  if (!html || !/cid:/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const image of doc.querySelectorAll("img")) {
    const src = image.getAttribute("src") || "";
    if (!src.startsWith("cid:")) continue;
    const data = sources[src.slice(4)];
    if (data) image.setAttribute("src", data); else image.removeAttribute("src");
  }
  return doc.body.innerHTML;
}
function useInlineImageSources(attachments, request) {
  const key = JSON.stringify((attachments || []).filter((a) => a.cid && INLINE_IMAGE_TYPE.test(a.contentType || "") && (a.size || 0) < 8 * 1024 * 1024).map(({ id, cid, contentType, size }) => [id, cid, contentType, size]));
  const [loaded, setLoaded] = useState({ key: "", sources: {} });
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const found = {};
      await Promise.all(JSON.parse(key).map(async ([id, cid]) => {
        try { const data = await request({ action: "attachments.read", id }); if (INLINE_IMAGE_TYPE.test(data.contentType || "") && data.base64) found[cid] = `data:${data.contentType};base64,${data.base64}`; } catch {}
      }));
      if (!cancelled) setLoaded({ key, sources: found });
    })();
    return () => { cancelled = true; };
  }, [key, request]);
  return loaded.key === key ? loaded.sources : {};
}
function LinkedText({ text }) { return text.split(/(https?:\/\/[^\s<>]+)/gi).map((part, i) => /^https?:\/\//i.test(part) && URL.canParse(part) ? <a key={i} href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part); }
function PlainMail({ text }) {
  let number = 0, opened = 0;
  return <>{quotedTextSections(text).map((part, i) => {
    if (!part.quoted) return <pre key={i}><LinkedText text={part.text} /></pre>;
    const boundary = part.text.match(/^[^\n]*/)?.[0] || "", info = quoteBoundaryInfo(boundary);
    let body = info ? part.text.slice(boundary.length).replace(/^\r?\n/, "") : part.text, source = info ? quoteSourceLabel(info, boundary) : "";
    // 163 网页版引用的纯文本版本把邮件头退化成「| 发件人 | … |」表格；头部信息移到卡片标题。
    if (info?.kind === "label") { const envelope = quoteTextEnvelope(body); if (envelope) { body = envelope.rest; source = quoteSourceLabel({ kind: "separator", ...envelope }, ""); } }
    // 第一层引用保持展开，更早的历史默认收起，与 HTML 阅读区一致。
    return <details className="dm-quoted dm-quoted-message" key={i} open={opened++ === 0}><summary>引用邮件 · {++number}<span>{source || "原文保留"}</span></summary><pre><LinkedText text={body} /></pre></details>;
  })}</>;
}

function AttachmentCard({ attachment: a, messageId }) {
  const { request, run, setModal, download, act } = useMail(), ref = useRef(null), [thumbnail, setThumbnail] = useState(null), [failed, setFailed] = useState(false);
  const image = /^image\/(png|jpeg|gif|webp|avif|bmp)$/i.test(a.contentType || "");
  const extension = a.filename?.includes(".") ? a.filename.split(".").pop().toLowerCase() : "";
  const [label, mark, color] = a.contentType === "application/pdf" || extension === "pdf" ? ["PDF", "PDF", "#dc2626"] : /word/i.test(a.contentType) || ["doc", "docx", "rtf"].includes(extension) ? ["Word", "W", "#2563eb"] : /spreadsheet|excel/i.test(a.contentType) || ["xls", "xlsx", "csv"].includes(extension) ? ["Excel", "X", "#15803d"] : /presentation|powerpoint/i.test(a.contentType) || ["ppt", "pptx"].includes(extension) ? ["PowerPoint", "P", "#c2410c"] : /zip|compressed/i.test(a.contentType) || ["zip", "rar", "7z"].includes(extension) ? ["压缩文件", "ZIP", "#a16207"] : image ? ["图片", "IMG", "#7c3aed"] : [extension && extension.length <= 8 ? extension.toUpperCase() : "文件", "FILE", "#64748b"];
  useEffect(() => {
    if (!image) return;
    let cancelled = false;
    const observer = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) return; observer.disconnect(); request({ action: "attachments.read", id: a.id }).then((value) => { if (!cancelled && /^image\/(png|jpeg|gif|webp|avif|bmp)$/i.test(value.contentType) && value.base64) setThumbnail(value); else if (!cancelled) setFailed(true); }).catch(() => { if (!cancelled) setFailed(true); }); });
    observer.observe(ref.current); return () => { cancelled = true; observer.disconnect(); };
  }, [a.id, image, request]);
  const preview = () => run(async () => setModal({ type: "attachment", value: thumbnail || await request({ action: "attachments.read", id: a.id }) }));
  return <div ref={ref} className="dm-attachment" style={{ "--file-color": color }}><div className={`dm-attachment-art ${thumbnail ? "has-image" : ""}`}>{thumbnail ? <img src={`data:${thumbnail.contentType};base64,${thumbnail.base64}`} alt={`${a.filename} 缩略图`} loading="lazy" onError={() => { setThumbnail(null); setFailed(true); }} /> : <><span className="dm-file-mark" aria-hidden="true"><Icon name="draft" size={32} /><b>{mark}</b></span></>}</div><div className="dm-attachment-info"><strong title={a.filename}>{a.filename}</strong><small className="dm-file-type">{label} · {(a.size / 1024).toFixed(1)} KB</small>{failed && <small>缩略图未加载，可尝试预览或下载</small>}</div><div className="dm-attachment-actions"><Button onClick={preview}>预览</Button><Button onClick={() => download({ action: "attachments.read", id: a.id })}><Icon name="export" size={13} />下载</Button>{a.contentType === "text/calendar" && <Button onClick={() => run(async () => { const data = await request({ action: "attachments.read", id: a.id }); await act({ action: "events.import", ics: new TextDecoder().decode(Uint8Array.from(atob(data.base64), (c) => c.charCodeAt(0))), sourceMessageId: messageId }, "会议已导入本地日历"); })}>加入日历</Button>}</div></div>;
}

function Composer({ initial, active }) {
  const { state, act, run, request, refresh, setCompose, setModal, setDraftTouched } = useMail();
  const [draft, setDraft] = useState(initial), [saving, setSaving] = useState("已保存"), [rich, setRich] = useState(initial.editorMode !== "plain"), [scheduleError, setScheduleError] = useState(""), [sendMode, setSendMode] = useState(initial.scheduledAt ? "scheduled" : "now"), [sendAt, setSendAt] = useState(initial.scheduledAt ? DateTime.fromISO(initial.scheduledAt, { zone: initial.sendTimeZone || "Asia/Shanghai" }).toFormat("yyyy-MM-dd'T'HH:mm") : ""), [sendZone, setSendZone] = useState(initial.sendTimeZone || "Asia/Shanghai"), [dirty, setDirty] = useState(false), [aiOpen, setAiOpen] = useState(!!initial.aiStart);
  const [extraRecipients, setExtraRecipients] = useState(!!(addr(initial.cc) || addr(initial.bcc) || state.settings?.expandRecipients));
  const [format, setFormat] = useState({}), [recipientQuery, setRecipientQuery] = useState(""), [recipientOptions, setRecipientOptions] = useState([]);
  useEffect(() => { const controller = new AbortController(); const timer = setTimeout(() => request({ action: "resources.list", kind: "contacts", q: recipientQuery.slice(-80), limit: 50 }, controller.signal).then((r) => { if (!controller.signal.aborted) setRecipientOptions(r.items); }).catch(() => {}), 150); return () => { clearTimeout(timer); controller.abort(); }; }, [recipientQuery, state.contactVersion, request]);
  const scroll = useRef(null);
  useEffect(() => { if (aiOpen) scroll.current?.querySelector(".dm-ai-toolbar")?.scrollIntoView({ block: "nearest" }); }, [aiOpen]);
  const element = useRef(null), editor = useRef(null), current = useRef(initial), generation = useRef(0), savedGeneration = useRef(0), chain = useRef(Promise.resolve()), mounted = useRef(true);
  const quoted = useRef(draftTextParts(initial).quoted);
  const editableText = () => quoted.current ? draftTextParts({ ...current.current, quotedText: quoted.current }).current.replace(/\n\n$/, "") : current.current.text || "";
  const originalDoc = useRef(null);
  if (!originalDoc.current) {
    const doc = new DOMParser().parseFromString(DOMPurify.sanitize(initial.html || ""), "text/html"), q = initial.sourceMessageId ? doc.querySelector("[data-mail-quote]") : null;
    if (q) { const quote = q.outerHTML; q.remove(); originalDoc.current = { current: doc.body.innerHTML, quote }; }
    else if (quoted.current && initial.html) {
      const parts = splitReplyHtml(doc);
      if (parts) originalDoc.current = { current: parts.current, quote: `<blockquote data-mail-quote="true">${parts.quoted}</blockquote>` };
      else { quoted.current = ""; originalDoc.current = { current: doc.body.innerHTML, quote: "" }; }
    } else originalDoc.current = { current: doc.body.innerHTML, quote: quoted.current ? `<blockquote data-mail-quote="true">${textHtml(quoted.current)}</blockquote>` : "" };
    if (initial.sourceMessageId) current.current = { ...current.current, quotedText: quoted.current };
  }
  const editable = ["draft", "failed", "needs-confirmation"].includes(initial.status);
  const inlineImages = useInlineImageSources(draft.attachments, request), listedAttachments = draftAttachments(draft);
  const change = (fields) => { if (fields.text !== undefined && quoted.current) fields = { ...fields, text: fields.text + "\n\n" + quoted.current }; if (fields.html) fields = { ...fields, html: fields.html + originalDoc.current.quote }; const next = { ...current.current, ...fields }; current.current = next; generation.current++; setDraft(next); setDirty(true); setDraftTouched(true); setSaving("待保存"); };
  const updateSchedule = (value, zone) => { setSendAt(value); setSendZone(zone); try { const scheduledAt = value ? scheduledInstant(value, zone) : null; setScheduleError(""); change({ scheduledAt, sendTimeZone: zone }); } catch (e) { setScheduleError(e.message); change({ scheduledAt: null, sendTimeZone: zone }); } };
  useEffect(() => {
    if (!element.current || !editable) return;
    const selection = ({ editor: e }) => queueMicrotask(() => { if (editor.current !== e) return; setFormat({ ...e.getAttributes("textStyle"), ...Object.fromEntries(["bold", "italic", "underline", "strike", "bulletList", "orderedList"].map((key) => [key, ["bulletList", "orderedList"].includes(key) ? listActive(e, key) : e.isActive(key)])), undo: e.can().undo(), redo: e.can().redo() }); });
    editor.current = new Editor({ element: element.current, extensions: [StarterKit, TextStyleKit, Image.configure({ allowBase64: true })], content: editorContent(originalDoc.current.current || textHtml(draftTextParts(initial).current)), onTransaction: selection, onUpdate: ({ editor: e }) => change({ html: e.getHTML(), text: editorText(e.state.doc) }) });
    selection({ editor: editor.current });
    return () => { editor.current?.destroy(); editor.current = null; };
  }, []);
  const save = async () => { const revisionAtStart = generation.current, snapshot = { ...current.current }; const result = await request({ action: "drafts.save", draft: snapshot }); current.current = { ...current.current, revision: result.revision }; savedGeneration.current = revisionAtStart; if (mounted.current) { setDraft(current.current); if (generation.current === revisionAtStart) { setDirty(false); setSaving("已保存到本机"); } } await refresh(); return result; };
  const queueSave = () => { const next = chain.current.catch(() => {}).then(save); chain.current = next; return next; };
  // AI 回复默认回复全部；工具条里可在「回复全部／仅回复发件人」之间切换，只更新收件范围，不丢已写正文。
  const replyScopeMode = () => draft.replyMode === "replyAll" || (!draft.replyMode && addr(draft.cc)) ? "replyAll" : "reply";
  const changeReplyScope = (mode) => run(async () => { if (!initial.sourceMessageId || mode === replyScopeMode()) return; await queueSave(); const updated = await act({ action: "drafts.reply", id: initial.sourceMessageId, mode, draftId: draft.id }); current.current = { ...current.current, to: updated.to, cc: updated.cc, replyMode: updated.replyMode, revision: updated.revision }; setDraft(current.current); setDirty(false); });
  useEffect(() => { if (!dirty || !editable) return; const timer = setTimeout(() => { queueSave().catch((e) => setSaving(`保存失败：${e.message}`)); }, 800); return () => clearTimeout(timer); }, [draft, dirty]);
  useEffect(() => { mounted.current = true; return () => { if (editable && generation.current !== savedGeneration.current) queueSave().catch((e) => run(() => { throw e; })); mounted.current = false; }; }, []);
  const preview = () => run(async () => { const saved = await queueSave(); const p = await act({ action: "send.preview", id: saved.id, scheduledAt: sendMode === "scheduled" ? scheduledInstant(sendAt, sendZone) : undefined }); setModal({ type: "preview", value: p }); });
  const attach = (files, inline = false) => run(async () => { setDraftTouched(true); for (const file of files) { const a = await act({ action: "attachments.upload", ...await fileData(file) }); const cid = inline ? `${a.id}@dsh-mail` : undefined; change({ attachments: [...(current.current.attachments || []), { ...a, cid }] }); if (inline) editor.current?.chain().focus().setImage({ src: `data:${a.contentType};base64,${(await fileData(file)).base64}`, alt: `cid:${cid}` }).run(); } });
  return <div className="dm-composer"><div className="dm-compose-toolbar"><div className="dm-compose-status"><Button aria-label="← 关闭" onClick={() => run(async () => { if (editable && dirty) await queueSave(); setCompose(null); })}><Icon name="back" size={15} />关闭</Button><strong>{initial.sourceMessageId ? "回复邮件" : "写邮件"}</strong><span className="dm-muted">{editable ? saving : statusText[draft.status] || saving}</span></div><div className="dm-compose-actions" role="group" aria-label="草稿操作">{editable ? <><Button aria-label="保存草稿" onClick={() => run(queueSave)}>保存</Button><Button danger aria-label="丢弃草稿" onClick={() => run(async () => { await act({ action: "drafts.delete", id: draft.id }); setCompose(null); })}><Icon name="trash" size={15} /></Button></> : draft.status === "queued" ? <Button danger onClick={() => run(async () => { const d = await act({ action: "drafts.cancel", id: draft.id }); setCompose(null); queueMicrotask(() => setCompose(d)); })}>取消发送</Button> : null}</div></div>
    <div className="dm-compose-scroll" ref={scroll}>
    <div className="dm-compose-fields">
      <Field label="发件人"><select disabled={!editable} value={draft.accountId} onChange={(e) => change({ accountId: e.target.value })}>{state.accounts.filter((a) => !a.local).map((a) => <option key={a.id} value={a.id}>{a.name && a.name !== a.email ? `${a.name} <${a.email}>` : a.email}</option>)}</select></Field>
      <datalist id="dm-contacts">{recipientOptions.map((c) => <option key={c.id} value={c.email}>{c.name}</option>)}</datalist>
      <div className="dm-compose-recipient-row"><Field label="收件人" value={addr(draft.to)} list="dm-contacts" disabled={!editable} onChange={(e) => { setRecipientQuery(e.target.value.split(/[,，;]/).at(-1).trim()); change({ to: e.target.value }); }} placeholder="填写邮箱地址" /><Button aria-expanded={extraRecipients} onClick={() => setExtraRecipients(!extraRecipients)}>抄送 / 密送</Button></div>
      {extraRecipients && [["cc", "抄送"], ["bcc", "密送"]].map(([key, label]) => <Field key={key} label={label} value={addr(draft[key])} list="dm-contacts" disabled={!editable} onChange={(e) => { setRecipientQuery(e.target.value.split(/[,，;]/).at(-1).trim()); change({ [key]: e.target.value }); }} placeholder="多个地址用逗号分隔" />)}
      <Field label="主题" value={draft.subject || ""} disabled={!editable} onChange={(e) => change({ subject: e.target.value })} placeholder="添加邮件主题" />
    </div>
    {editable && people([draft.to, draft.cc, draft.bcc]).length > 0 && <details className="dm-compose-people"><summary>联系人操作</summary><div aria-label="收件地址快捷操作"><AddressButtons value={[...people(draft.to), ...people(draft.cc), ...people(draft.bcc)]} /></div></details>}
    {editable && aiOpen && <AiToolbar sourceId={initial.id} task={initial.aiStart || "compose"} replySource={initial.sourceMessageId} replyScope={initial.sourceMessageId && initial.replyMode !== "forward" ? { mode: replyScopeMode(), onChange: changeReplyScope } : null} active={active} close={() => setAiOpen(false)} prepare={async (task) => { const saved = await queueSave(); return { args: { draftId: saved.id, revision: saved.revision, ...(task === "reply" ? { messageId: initial.sourceMessageId } : {}) }, token: savedGeneration.current, revision: saved.revision }; }} apply={(result) => { if (result.clientToken !== generation.current || result.clientRevision !== current.current.revision) throw new Error("草稿已经改变，未写入生成内容。请重新生成或复制生成内容；较新的内容已保留。"); const html = rich ? textHtml(result.text) : ""; if (rich) editor.current?.commands.setContent(editorContent(html), { emitUpdate: false }); change({ text: result.text, html, ...(result.subject !== undefined ? { subject: result.subject } : {}) }); }} />}
    {editable && <div className="dm-editor-toolbar" role="toolbar" aria-label="正文格式">
      <select className="dm-font-family" aria-label="字体" title="字体" disabled={!rich} value={format.fontFamily || ""} onChange={(e) => e.target.value ? editor.current?.chain().focus().setFontFamily(e.target.value).run() : editor.current?.chain().focus().unsetFontFamily().run()}><option value="">默认字体</option>{MAIL_FONT_GROUPS.map(([label, fonts]) => <optgroup key={label} label={label}>{fonts.map((font) => <option key={font} value={font}>{MAIL_FONTS[font]}</option>)}</optgroup>)}{format.fontFamily && !MAIL_FONTS[format.fontFamily] && <option value={format.fontFamily}>{format.fontFamily}</option>}</select>
      <select className="dm-font-size" aria-label="字号" title="字号" disabled={!rich} value={format.fontSize || ""} onChange={(e) => e.target.value ? editor.current?.chain().focus().setFontSize(e.target.value).run() : editor.current?.chain().focus().unsetFontSize().run()}><option value="">字号</option>{[...new Set(["12px", "14px", "16px", "18px", "20px", "24px", "32px", ...(format.fontSize ? [format.fontSize] : [])])].map((size) => <option key={size} value={size}>{size.replace("px", "")}</option>)}</select>
      {rich && [["文字颜色", "textColor", "color", "#1f2937", "setColor", "unsetColor"], ["背景高亮", "highlight", "backgroundColor", "#fff2a8", "setBackgroundColor", "unsetBackgroundColor"]].map(([label, icon, key, fallback, command, reset]) => <Menu key={key} label={label} icon={icon} className="dm-format-palette" closeOnAction style={{ "--format-color": format[key] || fallback }}><strong>{label}</strong><div className="dm-format-swatches">{TEXT_COLORS.map(([name, color]) => <button type="button" key={color} aria-label={`${label}：${name}`} title={name} style={{ background: color }} onClick={() => editor.current?.chain().focus()[command](color).run()} />)}</div><label className="dm-custom-color">自定义<input type="color" aria-label={`自定义${label}`} value={colorInputValue(format[key], fallback)} onChange={(e) => editor.current?.chain().focus()[command](e.target.value).run()} /></label><Button onClick={() => editor.current?.chain().focus()[reset]().run()}>{key === "color" ? "恢复默认颜色" : "清除高亮"}</Button></Menu>)}
      {[["粗体", "bold", "toggleBold"], ["斜体", "italic", "toggleItalic"], ["下划线", "underline", "toggleUnderline"], ["删除线", "strike", "toggleStrike"], ["无序列表", "bulletList", "toggleBulletList"], ["有序列表", "orderedList", "toggleOrderedList"]].map(([label, icon, command]) => <Button key={icon} className="dm-format-button" aria-label={label} title={label} aria-pressed={!!format[icon]} disabled={!rich} onMouseDown={(e) => e.preventDefault()} onClick={() => editor.current?.chain().focus()[command]().run()}><Icon name={icon} size={17} /></Button>)}
      <span className="dm-format-divider" />
      {[["撤销", "undo"], ["重做", "redo"]].map(([label, command]) => <Button key={command} className="dm-format-button" aria-label={label} title={label} disabled={!rich || !format[command]} onMouseDown={(e) => e.preventDefault()} onClick={() => editor.current?.chain().focus()[command]().run()}><Icon name={command} size={17} /></Button>)}
      <Button className="dm-format-button" aria-label="清除格式" title="清除格式" disabled={!rich} onMouseDown={(e) => e.preventDefault()} onClick={() => editor.current?.chain().focus().unsetAllMarks().clearNodes().run()}><Icon name="clearFormat" size={17} /></Button>
      <Button className="dm-format-button" aria-label={rich ? "纯文本" : "富文本"} title={rich ? "切换到纯文本（移除正文格式）" : "切换到富文本"} onClick={() => { if (rich) change({ text: editor.current ? editorText(editor.current.state.doc) : editableText(), html: "" }); else { const html = textHtml(editableText()); editor.current?.commands.setContent(editorContent(html), { emitUpdate: false }); change({ html }); } change({ editorMode: rich ? "plain" : "rich" }); setRich(!rich); }}><Icon name={rich ? "code" : "richText"} size={17} /></Button>
      <Menu label="模板与签名" icon="template" className="dm-format-insert"><select aria-label="插入模板" onChange={(e) => { const t = state.templates.find((t) => t.id === e.target.value); if (t) { const html = t.html || textHtml(t.text); editor.current?.commands.setContent(editorContent(html), { emitUpdate: false }); change({ subject: t.subject || draft.subject, text: t.text || (editor.current ? editorText(editor.current.state.doc) : ""), html: rich ? html : "" }); } }}><option value="">插入模板</option>{state.templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select><select aria-label="插入签名" onChange={(e) => { const s = state.signatures.find((s) => s.id === e.target.value); if (s) { if (rich) editor.current?.commands.insertContent(editorContent(s.html || textHtml(s.text))); else change({ text: `${editableText()}\n${s.text || ""}`, html: "" }); } }}><option value="">签名</option>{state.signatures.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Menu>
    </div>}
    <div className="dm-compose-body">{editable ? <><div className="dm-editor" ref={element} hidden={!rich} /><textarea className="dm-plain-editor" aria-label="邮件纯文本正文" hidden={rich} value={editableText()} onChange={(e) => change({ text: e.target.value, html: "" })} /></> : <pre className="dm-sent-body">{draft.text}</pre>}</div>
    {quoted.current && <details className="dm-quoted"><summary>引用往来 · 随此邮件发送（原文保留）</summary>{originalDoc.current.quote && rich ? <iframe title="回复引用原文" sandbox="" srcDoc={safeQuoteDocument(inlineImageHtml(originalDoc.current.quote, inlineImages))} /> : <pre>{quoted.current}</pre>}</details>}
    {draft.status === "queued" && <div className="dm-notice" role="status">已排队：{sendTimeLabel(draft.sendAt, draft.sendTimeZone)}。投递开始前可取消；开始后不能撤回。</div>}
    {draft.error && <div className="dm-alert">{typeof draft.error === "string" ? draft.error : draft.error.message}</div>}
    {draft.status === "sent" && <div className="dm-notice">{draft.receipt ? `收到回执：${draft.receipt.disposition}` : "阅读状态未知：尚未收到回执"}{draft.sentCopyError && <p>{draft.sentCopyError.message}</p>}</div>}
    </div>
    <footer className="dm-compose-footer">
      {!!listedAttachments.length && <div className="dm-compose-attachments">{listedAttachments.map((a) => <span key={a.id} className="dm-chip"><Icon name="attachment" size={13} />{a.filename}{editable && <button aria-label={`移除 ${a.filename}`} onClick={() => change({ attachments: draft.attachments.filter((x) => x.id !== a.id) })}>×</button>}</span>)}</div>}
      {editable && <div className="dm-compose-dock"><div className="dm-compose-tools">
        <label className="dm-file-button" title="添加附件"><Icon name="attachment" size={17} /><span>附件</span><input aria-label="添加附件" type="file" multiple onChange={(e) => { attach([...e.target.files]); e.target.value = ""; }} /></label>
        <label className="dm-file-button" title="插入图片"><Icon name="image" size={17} /><span>图片</span><input aria-label="插入图片" type="file" accept="image/png,image/jpeg,image/gif,image/webp" onChange={(e) => { attach([...e.target.files], true); e.target.value = ""; }} /></label>
        <Button className="dm-ai-button" aria-label="AI 写信" onClick={() => setAiOpen(!aiOpen)} aria-expanded={aiOpen}><Icon name="sparkle" size={17} /><span>AI 写信</span></Button>
        <Menu label="发送选项" icon="calendar" caption={sendMode === "scheduled" ? "定时发送" : "发送选项"} className={`dm-compose-options ${sendMode === "scheduled" || draft.requestReceipt || draft.followUpAt ? "is-active" : ""}`}>
          <strong>发送选项</strong>
    <div className="dm-send-options"><label><input type="checkbox" checked={!!draft.requestReceipt} onChange={(e) => change({ requestReceipt: e.target.checked })} />请求已读回执</label><Field label="发送方式"><select value={sendMode} onChange={(e) => { setSendMode(e.target.value); change({ scheduledAt: null, sendTimeZone: sendZone }); }}><option value="now">立即发送（确认后 10 秒）</option><option value="scheduled">定时发送</option></select></Field>{sendMode === "scheduled" && <><Field label="计划发送时间" type="datetime-local" value={sendAt} onChange={(e) => { updateSchedule(e.target.value, sendZone); }} /><TimeZoneField label="发送时区" value={sendZone} onChange={(zone) => { updateSchedule(sendAt, zone); }} /></>}<Field label="未回复时提醒" type="datetime-local" value={draft.followUpAt ? DateTime.fromISO(draft.followUpAt).toFormat("yyyy-MM-dd'T'HH:mm") : ""} onChange={(e) => change({ followUpAt: e.target.value ? new Date(e.target.value).toISOString() : null })} /></div>
    {scheduleError && <p className="dm-warning" role="alert">{scheduleError}</p>}
    {editable && <p className="dm-send-limit" role="note">定时发送由本机 DSH Host 执行，必须保持应用运行及联网。退出或休眠错过时间后需重新确认；发送失败或结果未知不会自动重发。排队后可在草稿与发件箱取消。</p>}
        </Menu>
      </div><Button primary className="dm-compose-send" aria-label="预览并发送 →" onClick={preview}><Icon name="sent" size={16} />预览并发送</Button></div>}
    </footer>
  </div>;
}

function Preview({ value }) {
  const { act, run, setModal, setCompose, state } = useMail();
  const p = state.previews.find((p) => p.id === value.id) || value, detail = p.details, attachments = draftAttachments(detail);
  if (p.kind !== "send") return <div className="dm-form"><p className="dm-muted">请核对以下具体内容。确认仅对当前预览有效。</p><h3>{p.kind === "purge" ? "永久删除邮件" : p.kind === "folder-delete" ? "永久删除文件夹" : "对历史邮件应用规则"}</h3><p>{detail.folder || ""} · {detail.count} 封邮件</p>{detail.samples?.map((m) => <p key={m.id}>{m.subject}</p>)}{detail.rule && <p>规则：{detail.rule.name}</p>}<p className="dm-warning">{detail.warning || "操作将按以上目标执行，请核对账号与范围。"}</p><footer><Button primary danger={p.kind.includes("delete") || p.kind === "purge"} onClick={() => run(async () => { await act({ action: "preview.confirm", id: p.id }, "已开始执行"); setModal(null); setCompose(null); })}>确认执行</Button><Button onClick={() => run(async () => { await act({ action: "preview.reject", id: p.id }); setModal(null); })}>取消操作</Button></footer></div>;
  return <div className="dm-form dm-send-preview">
    <p className="dm-muted">请核对以下内容。确认仅对当前预览有效。</p>
    <article className="dm-send-card" aria-label="邮件发送预览">
      <header className="dm-send-card-head"><h3>{detail.subject || "（无主题）"}</h3><dl className="dm-send-meta"><div><dt>发件人</dt><dd>{detail.from}</dd></div><div><dt>收件人</dt><dd>{addr(detail.to) || "—"}</dd></div><div><dt>抄送 / 密送</dt><dd>{addr(detail.cc) || "—"} / {addr(detail.bcc) || "—"}</dd></div><div><dt>发送时间</dt><dd>{detail.scheduledAt ? sendTimeLabel(detail.scheduledAt, detail.sendTimeZone) : "确认后 10 秒"}</dd></div></dl></header>
      <div className="dm-send-body"><PreviewBody html={detail.html} text={detail.text} attachments={detail.attachments} /></div>
      {attachments.length > 0 && <div className="dm-send-files"><span className="dm-send-files-label"><Icon name="attachment" size={14} />附件 · {attachments.length}</span>{attachments.map((a) => <span className="dm-chip" key={a.id || a.filename}>{a.filename}</span>)}</div>}
    </article>
    {detail.calendarEvents?.map((event, i) => <div className="dm-warning" key={i}><div>会议：{event.title}<p>{event.start} — {event.end} · {event.timeZone}</p><p>组织者：{event.organizer} · 与会者：{addr(event.attendees)} · {event.method}</p></div></div>)}
    <p className="dm-warning">{detail.warning || "操作将按以上目标执行，请核对账号与范围。"}</p>
    <footer><Button primary onClick={() => run(async () => { await act({ action: "preview.confirm", id: p.id }); setModal(null); setCompose(null); })}>确认发送</Button><Button onClick={() => run(async () => { await act({ action: "preview.reject", id: p.id }); setModal(null); })}>取消操作</Button></footer>
  </div>;
}

function PreviewBody({ html, text, attachments }) {
  const { request } = useMail(), inlineImages = useInlineImageSources(attachments, request);
  const frame = useRef(null), fit = useCallback(() => { const doc = frame.current?.contentDocument; if (!doc?.body) return; frame.current.style.height = `${Math.min(420, Math.max(160, Math.ceil(doc.body.scrollHeight + 24)))}px`; }, []);
  useEffect(() => { const current = frame.current; if (!current) return; current.addEventListener("load", fit); fit(); const timer = setTimeout(fit, 300); return () => { current.removeEventListener("load", fit); clearTimeout(timer); }; }, [html, fit]);
  if (!html) return <pre className="dm-preview-body">{text || "（无正文）"}</pre>;
  return <iframe ref={frame} title="邮件正文预览" sandbox="allow-same-origin" srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><style>body{font:14px/1.7 system-ui;color:#17212b;background:#fff;overflow-wrap:anywhere;margin:18px 24px}img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}</style>${lineBlocks(DOMPurify.sanitize(inlineImageHtml(html, inlineImages), { FORBID_TAGS: ["script", "form", "iframe", "object", "embed", "svg", "math"] }))}`} />;
}

function ReadAllForm({ value }) {
  const { state, act, run, request, setModal, setNotice } = useMail();
  const account = value.accountId ? state.accounts.find((item) => item.id === value.accountId) : null;
  const [scope, setScope] = useState("view"), [preview, setPreview] = useState({ status: "loading" });
  useEffect(() => {
    let cancelled = false; setPreview({ status: "loading" });
    request({ action: "messages.readAll", preview: true, scope, query: value.query, accountId: value.accountId })
      .then((result) => { if (!cancelled) setPreview({ status: "ready", count: result.count }); })
      .catch((error) => { if (!cancelled) setPreview({ status: "error", message: error.message }); });
    return () => { cancelled = true; };
  }, [scope, value, request]);
  const submit = (event) => {
    event.preventDefault();
    if (preview.status !== "ready" || !preview.count) return;
    run(async () => {
      const result = await act({ action: "messages.readAll", scope, query: value.query, accountId: value.accountId });
      value.onStarted?.();
      setNotice(result.count ? "已开始将 " + result.count + " 封未读标为已读" + (result.batches > 1 ? "，分 " + result.batches + " 批处理" : "") : "当前范围没有未读邮件");
      setModal(null);
    });
  };
  return <form className="dm-form" onSubmit={submit}>
    <p className="dm-muted">只处理未读邮件，已读邮件不变；标记会同步到服务器。</p>
    <label style={{ display: "flex", gap: "8px", alignItems: "flex-start" }}><input type="radio" name="read-all-scope" checked={scope === "view"} onChange={() => setScope("view")} /><span>当前视图：<strong>{value.label}</strong><small className="dm-muted" style={{ display: "block" }}>只处理这个视图中的未读</small></span></label>
    {account ? <label style={{ display: "flex", gap: "8px", alignItems: "flex-start" }}><input type="radio" name="read-all-scope" checked={scope === "account"} onChange={() => setScope("account")} /><span>当前账号：<strong>{account.name}</strong><small className="dm-muted" style={{ display: "block" }}>处理该账号所有文件夹中的未读</small></span></label> : <p className="dm-muted">当前是跨账号视图，请先在左侧选择具体账号或文件夹，才能按“当前账号”处理。</p>}
    {preview.status === "loading" ? <p role="status">正在统计未读…</p> : preview.status === "error" ? <p role="alert">{preview.message}</p> : <div className="dm-notice"><p>{preview.count ? "将把 " + preview.count + " 封未读标为已读。" : "当前范围没有未读邮件。"}</p></div>}
    <footer><Button onClick={() => setModal(null)}>取消</Button><button className="primary" type="submit" disabled={preview.status !== "ready" || !preview.count}>标为已读</button></footer>
  </form>;
}

function AccountForm({ value }) {
  const { state, act, run, setModal } = useMail();
  const [form, setForm] = useState(value || { name: "", email: "", imapHost: "imap.163.com", imapPort: 993, imapSecure: true, smtpHost: "smtp.163.com", smtpPort: 465, smtpSecure: true, enabled: true, folders: {} }), [password, setPassword] = useState(""), [test, setTest] = useState("");
  const field = (name) => ({ value: form[name] ?? "", onChange: (e) => setForm({ ...form, [name]: ["imapPort", "smtpPort"].includes(name) ? Number(e.target.value) : e.target.value }) });
  return <form className="dm-form" onSubmit={(e) => { e.preventDefault(); run(async () => { await act({ action: "accounts.save", account: form, password }, "账号已保存，正在同步"); setPassword(""); setModal(null); }); }}>
    <p>网易邮箱请先开启 IMAP／SMTP，并生成客户端授权码。</p><div className="dm-form-grid"><Field label="邮箱地址" required type="email" {...field("email")} /><Field label="显示名称" {...field("name")} /><Field label="客户端授权码" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={value ? "留空保留原授权码" : "不是网页登录密码"} /><Field label="登录用户名（留空用邮箱地址）" {...field("username")} /><Field label="IMAP 服务器" required {...field("imapHost")} /><Field label="IMAP 端口" type="number" required {...field("imapPort")} /><Field label="SMTP 服务器" required {...field("smtpHost")} /><Field label="SMTP 端口" type="number" required {...field("smtpPort")} /></div><div className="dm-inline"><label><input type="checkbox" checked={form.imapSecure} onChange={(e) => setForm({ ...form, imapSecure: e.target.checked })} />IMAP 隐式 TLS</label><label><input type="checkbox" checked={form.smtpSecure} onChange={(e) => setForm({ ...form, smtpSecure: e.target.checked })} />SMTP 隐式 TLS</label><label><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />启用账号</label></div><p className="dm-muted">未选择隐式 TLS 时要求 STARTTLS；不会降级到明文连接。授权码使用 Windows DPAPI 保存在本机。请在网易网页将客户端收信范围设为“全部邮件”。</p>
    <Field label="默认签名"><select value={form.signatureId || ""} onChange={(e) => setForm({ ...form, signatureId: e.target.value })}><option value="">不使用签名</option>{state.signatures.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field><p className="dm-muted">新建邮件、回复和转发时插入此签名；已保存的草稿保持原内容。</p>
    {value && <details><summary>特殊文件夹映射</summary><div className="dm-form-grid">{[["sent", "已发送"], ["drafts", "草稿"], ["trash", "废纸篓"], ["junk", "垃圾邮件"], ["archive", "归档"]].map(([key, label]) => <Field label={label} key={key}><select value={form.folders?.[key] || ""} onChange={(e) => setForm({ ...form, folders: { ...form.folders, [key]: e.target.value } })}><option value="">请选择</option>{state.folders.filter((f) => f.accountId === form.id).map((f) => <option key={f.id} value={f.id}>{f.path}</option>)}</select></Field>)}</div></details>}
    <p role="status">{test}</p><footer><button className="primary" type="submit">保存并连接</button><Button onClick={() => run(async () => { setTest("正在测试 IMAP 与 SMTP…"); try { await act(password ? { action: "accounts.test", account: form, password } : { action: "accounts.test", accountId: form.id }); setTest("IMAP 与 SMTP 连接通过"); } catch (e) { setTest(e.message); } })}>测试连接</Button><a href="https://mail.163.com/" target="_blank" rel="noreferrer">打开网易邮箱 ↗</a></footer>
  </form>;
}

function TransferForm({ message }) {
  const { state, act, run, setModal, setNotice, busy } = useMail(), [operation, setOperation] = useState("copy"), [destinationId, setDestinationId] = useState(""), [search, setSearch] = useState(""), [jobId, setJobId] = useState("");
  const job = state.jobs.find((item) => item.id === jobId), item = job?.items[0], locations = new Set((message.locations || [{ folderId: message.folderId }]).map((location) => location.folderId));
  const folders = visibleFolders(state.folders, state.settings?.folderSort, search).filter((folder) => folder.selectable !== false), target = state.folders.find((folder) => folder.id === destinationId);
  const locked = !!jobId || busy > 0;
  const waiting = !!jobId && (!job || ["queued", "running"].includes(job.status));
  useEffect(() => { if (job?.status === "completed" && item?.status === "done" && !item.result?.unknown) { setNotice(operation === "copy" ? "邮件已复制到目标文件夹，原邮件保留" : "邮件已移动到目标文件夹"); setModal(null); } }, [job?.status, item?.status]);
  return <form className="dm-form dm-transfer" onSubmit={(e) => { e.preventDefault(); if (!target || locations.has(target.id) || locked) return; run(async () => { const job = await act({ action: "messages.action", ids: [message.id], operation, destinationId }); setJobId(job.id); }); }}><p><strong>{message.subject || "（无主题）"}</strong></p><p className="dm-muted">当前位置：{state.folders.find((folder) => folder.id === message.folderId)?.path || "待同步"}</p><fieldset className="dm-transfer-mode" disabled={locked}><legend>处理方式</legend>{[["copy", "复制，保留原邮件"], ["move", "移动，离开原位置"]].map(([key, label]) => <label key={key}><input type="radio" name="transfer-mode" value={key} checked={operation === key} onChange={() => setOperation(key)} />{label}</label>)}</fieldset><Field label="查找目标文件夹" value={search} disabled={locked} onChange={(e) => setSearch(e.target.value)} placeholder="输入名称或完整路径" /><Field label="目标文件夹"><select required value={destinationId} disabled={locked} onChange={(e) => setDestinationId(e.target.value)}><option value="">请选择目标文件夹</option>{state.accounts.map((account) => <optgroup key={account.id} label={account.name}>{folders.filter((folder) => folder.accountId === account.id).map((folder) => <option key={folder.id} value={folder.id} disabled={locations.has(folder.id)}>{folder.path}{locations.has(folder.id) ? "（已在此文件夹）" : ""}</option>)}</optgroup>)}</select></Field>{!folders.length && <p role="status">没有匹配的文件夹。</p>}{waiting && <p role="status">正在{operation === "copy" ? "复制" : "移动"}邮件，可在“通知与任务”中查看进度。</p>}{jobId && job && !waiting && job.status !== "completed" && <div className="dm-warning" role="alert">{item?.result?.message || item?.error?.message || job.error?.message || "操作尚未完成，请核查目标文件夹和任务记录后再处理。"}</div>}<footer><button type="submit" className="primary" disabled={locked || !target || locations.has(target.id)}>{operation === "copy" ? "复制邮件" : "移动邮件"}</button><Button onClick={() => setModal(null)}>{waiting ? "关闭，后台继续" : "取消"}</Button></footer></form>;
}
function FolderForm({ value }) {
  const { state, act, run, setModal, download } = useMail(); const [operation, setOperation] = useState(value ? "rename" : "create"), [path, setPath] = useState(value?.path || ""), [accountId, setAccountId] = useState(value?.accountId || state.accounts[0]?.id || ""), [structureOnly, setStructureOnly] = useState(false);
  return <form className="dm-form" onSubmit={(e) => { e.preventDefault(); run(async () => { const r = await act({ action: "folders.action", operation, id: value?.id, accountId, path, structureOnly }); setModal(r.kind === "folder-delete" ? { type: "preview", value: r } : null); }); }}><Field label="操作"><select value={operation} onChange={(e) => setOperation(e.target.value)}>{(value ? [["rename", "重命名 / 移动"], ["copy", "复制文件夹"], ["delete", "删除文件夹…"]] : [["create", "新建文件夹"]]).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field><Field label="目标账号"><select value={accountId} disabled={operation === "rename" || operation === "delete"} onChange={(e) => setAccountId(e.target.value)}>{state.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>{operation !== "delete" && <Field label="文件夹完整路径" required value={path} onChange={(e) => setPath(e.target.value)} placeholder="项目/客户 A" />}{operation === "copy" && <label><input type="checkbox" checked={structureOnly} onChange={(e) => setStructureOnly(e.target.checked)} />只复制结构，不复制邮件</label>}<p className="dm-muted">同名目标不会被覆盖。复制开始前会固定源文件夹和邮件范围。</p><footer><button type="submit" className="primary">{operation === "delete" ? "生成删除预览" : "执行"}</button>{value && <Button onClick={() => download({ action: "mail.export", folderId: value.id, format: "mbox" })}>导出 MBOX</Button>}</footer></form>;
}

function MiniCalendar({ value, firstDay, timeZone, onSelect, onMonth }) {
  const selected = DateTime.fromISO(value, { zone: timeZone }), month = selected.startOf("month"), start = month.minus({ days: (month.weekday % 7 - firstDay + 7) % 7 }), today = DateTime.now().setZone(timeZone).toISODate();
  return <div className="dm-mini-calendar"><header><strong>{month.toFormat("yyyy年M月")}</strong><Button aria-label="小月历上一月" onClick={() => onMonth(month.minus({ months: 1 }).toISODate())}><Icon name="back" size={15} /></Button><Button aria-label="小月历下一月" onClick={() => onMonth(month.plus({ months: 1 }).toISODate())}><Icon name="next" size={15} /></Button></header><div className="dm-mini-grid">{Array.from({ length: 7 }, (_, i) => <span className="dm-mini-weekday" key={`weekday-${i}`}>{["日", "一", "二", "三", "四", "五", "六"][(firstDay + i) % 7]}</span>)}{Array.from({ length: 42 }, (_, i) => { const day = start.plus({ days: i }), iso = day.toISODate(); return <button type="button" key={iso} aria-label={`跳转到 ${iso}`} aria-current={iso === today ? "date" : undefined} className={`${day.month !== month.month ? "outside" : ""} ${iso === value ? "chosen" : ""}`} onClick={() => onSelect(iso)}>{day.day}</button>; })}</div></div>;
}
function CalendarView() {
  const { state, request, setModal, act, run, download, setTab, setSettingsSection, navigation } = useMail();
  const settings = { ...DEFAULT_SETTINGS, ...state.settings }, ref = useRef(null), calendar = useRef(null), calendars = useRef(state.calendars), preferences = useRef(settings), navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  const [selectedIds, setSelectedIds] = useState(state.calendars.map((item) => item.id)), [calendarDate, setCalendarDate] = useState(DateTime.now().setZone(settings.calendarTimeZone).toISODate()), [panelOpen, setPanelOpen] = useState(false);
  const selected = useRef(selectedIds), selectionKey = JSON.stringify(selectedIds), lastData = useRef({ events: state.events, calendars: state.calendars, selectionKey }), panelTrigger = useRef(null), panel = useRef(null);
  calendars.current = state.calendars; preferences.current = settings; selected.current = selectedIds;
  const closePanel = () => { setPanelOpen(false); panelTrigger.current?.focus(); };
  const newEvent = () => { const calendarId = selectedIds[0] || state.calendars[0]?.id || "default"; if (!selectedIds.length) setSelectedIds([calendarId]); setModal({ type: "event", value: { calendarId } }); };
  useEffect(() => { if (panelOpen) panel.current?.querySelector("button")?.focus(); }, [panelOpen]);
  useEffect(() => { setSelectedIds((current) => { const known = lastData.current.calendars.map((item) => item.id); return [...current.filter((id) => state.calendars.some((item) => item.id === id)), ...state.calendars.filter((item) => !known.includes(item.id)).map((item) => item.id)]; }); }, [state.calendars]);
  useEffect(() => {
    const c = new Calendar(ref.current, {
      plugins: [dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin, luxonPlugin], locale: zhLocale, timeZone: settings.calendarTimeZone, initialView: settings.calendarView, initialDate: navigation?.page === "calendar" ? navigation.date : undefined, firstDay: settings.firstDay,
      height: "100%", expandRows: true, fixedWeekCount: false, dayMaxEvents: true, dayCellContent: (info) => info.dayNumberText.replace(/日$/, ""), headerToolbar: { left: "today prev,next title", center: "", right: "dayGridMonth,timeGridWeek,timeGridDay,listWeek" }, editable: true, selectable: true, eventDisplay: "block",
      datesSet: (info) => setCalendarDate(DateTime.fromJSDate(info.view.calendar.getDate(), { zone: preferences.current.calendarTimeZone }).toISODate()),
      select: (info) => setModal({ type: "event", value: { start: info.startStr, end: info.endStr, allDay: info.allDay, calendarId: selected.current[0] || "default" } }),
      eventDidMount: (info) => { info.el.dataset.mailEntity = info.event.extendedProps.source.eventId || info.event.id; info.el.dataset.agentSelected = String(info.el.dataset.mailEntity === navigationRef.current?.entityId); info.el.title = `${info.event.title} · ${info.event.startStr}${eventHasEnded(info.event.extendedProps.source, { timeZone: preferences.current.calendarTimeZone }) ? " · 已结束" : ""}`; },
      eventClick: (info) => setModal({ type: "event", value: info.event.extendedProps.original }),
      eventDrop: (info) => run(async () => { try { const e = info.event.extendedProps.original; await act({ action: "events.save", event: { ...e, start: info.event.startStr, end: info.event.endStr, ...(e.rrule ? { id: undefined, revision: undefined, recurrenceId: e.start, rrule: "" } : {}) } }); } catch { info.revert(); } }),
      eventResize: (info) => run(async () => { try { const e = info.event.extendedProps.original; await act({ action: "events.save", event: { ...e, start: info.event.startStr, end: info.event.endStr } }); } catch { info.revert(); } }),
      events: async (info, success, failure) => { if (!selected.current.length) return success([]); try { const events = await request({ action: "events.list", start: info.startStr, end: info.endStr, calendarId: selected.current.length === 1 ? selected.current[0] : undefined }); success(events.filter((event) => selected.current.includes(event.calendarId)).map((e) => ({ id: e.id, title: e.title, start: e.start, end: e.end, allDay: e.allDay, ...eventAppearance(e, calendars.current, { timeZone: preferences.current.calendarTimeZone }), extendedProps: { original: editableEvent(e), source: e } }))); } catch (e) { failure(e); } },
    });
    c.render(); calendar.current = c;
    let frame; const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => c.updateSize()); }); observer.observe(ref.current.parentElement);
    const timer = setInterval(() => c.batchRendering(() => { for (const event of c.getEvents()) { const appearance = eventAppearance(event.extendedProps.source, calendars.current, { timeZone: preferences.current.calendarTimeZone }); for (const [key, value] of Object.entries(appearance)) if (event[key] !== value) event.setProp(key, value); } }), 30000);
    return () => { clearInterval(timer); observer.disconnect(); cancelAnimationFrame(frame); c.destroy(); calendar.current = null; };
  }, []);
  useEffect(() => { calendar.current?.setOption("timeZone", settings.calendarTimeZone); calendar.current?.setOption("firstDay", settings.firstDay); }, [settings.calendarTimeZone, settings.firstDay]);
  useEffect(() => { calendar.current?.changeView(settings.calendarView); }, [settings.calendarView]);
  useEffect(() => { if (navigation?.page !== "calendar") return; if (navigation.calendarId && state.calendars.some((item) => item.id === navigation.calendarId)) setSelectedIds((ids) => ids.includes(navigation.calendarId) ? ids : [...ids, navigation.calendarId]); if (navigation.date) calendar.current?.gotoDate(navigation.date); }, [navigation?.id]);
  useEffect(() => { const previous = lastData.current; if (previous.events !== state.events || previous.calendars !== state.calendars || previous.selectionKey !== selectionKey) calendar.current?.refetchEvents(); lastData.current = { events: state.events, calendars: state.calendars, selectionKey }; }, [state.events, state.calendars, selectionKey]);
  return <section className={`dm-calendar-page ${panelOpen ? "calendar-panel-open" : ""}`} onKeyDown={(e) => { if (panelOpen && e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); closePanel(); } }}>
    {panelOpen && <button type="button" className="dm-calendar-backdrop" aria-label="关闭日历列表" tabIndex={-1} onClick={closePanel} />}
    <aside ref={panel} className="dm-calendar-sidebar" aria-label="日历列表"><div className="dm-calendar-sidebar-actions"><Button primary onClick={newEvent}><Icon name="plus" size={16} />新事件</Button><Button className="dm-calendar-panel-close" aria-label="收起日历列表" onClick={closePanel}><Icon name="close" size={16} /></Button></div><MiniCalendar value={calendarDate} firstDay={settings.firstDay} timeZone={settings.calendarTimeZone} onSelect={(date) => { calendar.current?.gotoDate(date); if (panelOpen) closePanel(); }} onMonth={(date) => calendar.current?.gotoDate(date)} /><div className="dm-section-label">我的日历<Button aria-label="新建日历" onClick={() => setModal({ type: "resource", kind: "calendars", value: { name: "", color: "#22dbf4" } })}><Icon name="plus" size={15} /></Button></div><div className="dm-calendar-list">{state.calendars.map((item) => <label key={item.id}><input type="checkbox" aria-label={`显示日历：${item.name}`} checked={selectedIds.includes(item.id)} onChange={(e) => setSelectedIds((ids) => e.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id))} /><span className="dm-calendar-color" style={{ background: item.color }} /><span>{item.name}</span></label>)}</div><p className="dm-calendar-legend">未结束使用正常色，已结束自动淡化。</p><footer className="dm-calendar-tools"><label className="dm-file-button">导入 ICS<input type="file" accept=".ics" onChange={(e) => run(async () => { if (e.target.files[0]) await act({ action: "events.import", ics: await e.target.files[0].text(), calendarId: selectedIds[0] || "default" }, "已导入日历"); })} /></label><Button onClick={() => download({ action: "events.export" })}>导出 ICS</Button><Button onClick={() => { setSettingsSection("日历与待办"); setTab("设置"); }}>日历偏好</Button><span className="dm-muted">显示时区 {settings.calendarTimeZone}</span></footer></aside>
    <div className="dm-calendar-main"><div className="dm-calendar-mobile-actions"><button ref={panelTrigger} type="button" aria-label="打开日历列表" aria-expanded={panelOpen} onClick={() => panelOpen ? closePanel() : setPanelOpen(true)}><Icon name="menu" size={17} />日历</button><Button primary onClick={newEvent}><Icon name="plus" size={16} />新事件</Button></div><div className="dm-calendar" ref={ref} /></div>
  </section>;
}

function EventForm({ value }) {
  const { state, act, run, setModal, setCompose, setTab, openMessage } = useMail();
  const zone = state.settings?.eventTimeZone || DEFAULT_SETTINGS.eventTimeZone;
  const defaults = { title: "", start: DateTime.now().setZone(zone).plus({ hours: 1 }).startOf("hour").toISO(), end: DateTime.now().setZone(zone).plus({ hours: 2 }).startOf("hour").toISO(), timeZone: zone, calendarId: "default", reminderMinutes: state.settings?.eventReminder ?? 15, description: "", location: "", rrule: "", color: value?.id || value?.recurrenceId ? undefined : "#22dbf4" };
  const [form, setForm] = useState({ ...defaults, ...value }), [attendees, setAttendees] = useState(addr(value?.attendees)), [accountId, setAccountId] = useState(state.accounts.find((a) => !a.local)?.id || "");
  const change = (key, v) => setForm({ ...form, [key]: v });
  const time = (key) => form.allDay ? form[key]?.slice(0, 10) : DateTime.fromISO(form[key], { zone: form.timeZone }).toFormat("yyyy-MM-dd'T'HH:mm");
  const save = () => act({ action: "events.save", event: form });
  return <form className="dm-form" onSubmit={(e) => { e.preventDefault(); run(async () => { await save(); setModal(null); }); }}>{form.recurrenceId && <div className="dm-notice">正在编辑本次重复事件，其他日期保持原安排。</div>}<Field label="事件名称" required value={form.title} onChange={(e) => change("title", e.target.value)} /><div className="dm-form-grid"><Field label="开始" type={form.allDay ? "date" : "datetime-local"} value={time("start")} onChange={(e) => change("start", e.target.value)} required /><Field label={form.allDay ? "结束（不包含当天）" : "结束"} type={form.allDay ? "date" : "datetime-local"} value={time("end")} onChange={(e) => change("end", e.target.value)} required /><TimeZoneField label="事件时区" value={form.timeZone} onChange={(zone) => change("timeZone", zone)} /><Field label="日历"><select value={form.calendarId} onChange={(e) => change("calendarId", e.target.value)}>{state.calendars.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field><Field label="提前提醒（分钟）" type="number" min="0" value={form.reminderMinutes} onChange={(e) => change("reminderMinutes", Number(e.target.value))} /><Field label="重复"><select value={["", "FREQ=DAILY", "FREQ=WEEKLY", "FREQ=MONTHLY", "FREQ=YEARLY"].includes(form.rrule) ? form.rrule : "custom"} onChange={(e) => change("rrule", e.target.value === "custom" ? "FREQ=WEEKLY;COUNT=10" : e.target.value)}>{[["", "不重复"], ["FREQ=DAILY", "每天"], ["FREQ=WEEKLY", "每周"], ["FREQ=MONTHLY", "每月"], ["FREQ=YEARLY", "每年"], ["custom", "自定义规则"]].map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field></div><fieldset className="dm-event-colors"><legend>事件颜色</legend><div className="dm-color-options"><Button aria-pressed={!form.color} onClick={() => change("color", "")}>跟随日历颜色</Button>{EVENT_COLORS.map(([name, color]) => <Button key={color} className="dm-color-swatch" aria-label={`事件颜色：${name}`} aria-pressed={form.color === color} title={name} style={{ backgroundColor: color, color: eventAppearance({ color }, []).textColor }} onClick={() => change("color", color)}>{form.color === color ? "✓" : ""}</Button>)}<Field label="自定义颜色" type="color" value={eventColor(form, state.calendars)} onInput={(e) => change("color", e.target.value)} onChange={(e) => change("color", e.target.value)} /></div><span className="dm-muted">{form.color ? `此事件使用 ${form.color}` : "使用所属日历的颜色"}</span></fieldset><label><input type="checkbox" checked={!!form.allDay} onChange={(e) => { const allDay = e.target.checked, start = DateTime.fromISO(form.start, { zone: form.timeZone }), end = DateTime.fromISO(form.end, { zone: form.timeZone }); setForm({ ...form, allDay, ...(allDay ? { start: start.toISODate(), end: (end.startOf("day") > start.startOf("day") ? end : start.plus({ days: 1 })).toISODate() } : {}) }); }} />全天事件</label>{form.rrule && <Field label="重复规则（RRULE）" value={form.rrule} onChange={(e) => change("rrule", e.target.value)} />}<Field label="地点" value={form.location} onChange={(e) => change("location", e.target.value)} /><Field label="备注"><textarea value={form.description} onChange={(e) => change("description", e.target.value)} /></Field>{form.sourceMessageId && <Button onClick={() => { openMessage(form.sourceMessageId); setModal(null); }}>查看来源邮件 ↗</Button>}
    <details><summary>会议邀请与回复</summary><Field label="发件账号"><select value={accountId} onChange={(e) => setAccountId(e.target.value)}>{state.accounts.filter((a) => !a.local).map((a) => <option key={a.id} value={a.id}>{a.email}</option>)}</select></Field><Field label="邀请对象" value={attendees} onChange={(e) => setAttendees(e.target.value)} placeholder="email@example.com" /><Button onClick={() => run(async () => { const event = await save(); const draft = await act({ action: "events.invite", id: event.id, accountId, attendees: attendees.split(/[,;]/).filter(Boolean).map((s) => ({ address: s.trim() })) }); setModal(null); setCompose(draft); setTab("邮件"); })}>准备邀请邮件</Button>{form.organizer && <div className="dm-inline">{[["ACCEPTED", "接受"], ["TENTATIVE", "暂定"], ["DECLINED", "拒绝"]].map(([response, label]) => <Button key={response} onClick={() => run(async () => { const draft = await act({ action: "events.rsvp", id: form.id, accountId, response }); setModal(null); setCompose(draft); setTab("邮件"); })}>{label}并准备回复</Button>)}</div>}</details><footer><button className="primary" type="submit">保存事件</button>{form.seriesId && <Button onClick={() => setForm(state.events.find((e) => e.id === form.seriesId))}>编辑整组重复事件</Button>}{(form.id || form.recurrenceId) && <Button danger onClick={() => run(async () => { await act(form.id ? { action: "events.delete", id: form.id } : { action: "events.save", event: { ...form, status: "CANCELLED" } }); setModal(null); })}>删除本地事件</Button>}</footer></form>;
}

function MailboxOverview() {
  const { state, newDraft, setTab, setAssistantOpen, setQuery } = useMail(), summary = state.summary || {};
  return <section className="dm-overview"><div className="dm-overview-art" aria-hidden="true"><svg viewBox="0 0 240 160"><rect x="42" y="20" width="146" height="112" rx="17" fill="var(--dm-soft)" stroke="var(--dm-border)" /><rect x="56" y="39" width="120" height="78" rx="12" fill="var(--dm-bg)" stroke="var(--dm-brand)" strokeWidth="2" /><path d="m58 46 58 42 58-42" fill="none" stroke="var(--dm-brand)" strokeWidth="3" strokeLinejoin="round" /><circle cx="185" cy="117" r="24" fill="var(--dm-brand)" /><path d="m174 117 8 8 14-17" fill="none" stroke="white" strokeWidth="3" /><circle cx="37" cy="58" r="8" fill="var(--dm-selected)" /><path d="m197 30 4-10 4 10 10 4-10 4-4 10-4-10-10-4Z" fill="var(--dm-ai-color,#7c3aed)" opacity=".6" /></svg></div><span className="dm-eyebrow">让重要的事，清晰可见</span><h2>邮件与下一步，都在这里</h2><p className="dm-muted">选择一封邮件开始阅读，或与助手一起安排今天。</p><div className="dm-overview-stats">{[["未读邮件", summary.unread ?? 0, "mail", () => setQuery({ inbox: true, seen: false })], ["星标邮件", summary.starred ?? 0, "star", () => setQuery({ starred: true })], ["待办事项", summary.tasks ?? 0, "task", () => setTab("待办")]].map(([label, count, icon, open]) => <button key={label} onClick={open}><Icon name={icon} size={20} /><strong>{count}</strong><span>{label}</span></button>)}</div><div className="dm-overview-actions"><Button primary onClick={newDraft}><Icon name="plus" size={16} />写一封邮件</Button><Button className="dm-ai-button" onClick={() => setAssistantOpen(true)}><Icon name="sparkle" size={16} />与邮箱助手聊聊</Button></div></section>;
}
function TaskStats({ tasks }) {
  const { state } = useMail(), today = DateTime.now().setZone(state.settings?.calendarTimeZone || DEFAULT_SETTINGS.calendarTimeZone).toISODate(), done = tasks.filter((t) => t.done).length;
  const counts = [["今日到期", tasks.filter((t) => !t.done && t.due && DateTime.fromISO(t.due).setZone(state.settings?.calendarTimeZone || DEFAULT_SETTINGS.calendarTimeZone).toISODate() === today).length, "calendar"], ["已经逾期", tasks.filter((t) => !t.done && t.due && Date.parse(t.due) < Date.now()).length, "activity"], ["已完成", done, "check"]];
  return <div className="dm-task-stats">{counts.map(([label, count, icon]) => <div key={label}><span className="dm-heading-icon"><Icon name={icon} size={20} /></span><div><strong>{count}</strong><span>{label}</span></div></div>)}<div className="dm-completion-stat"><svg viewBox="0 0 44 44" aria-label={`完成 ${done} / ${tasks.length}`} role="img"><circle cx="22" cy="22" r="17" fill="none" stroke="var(--dm-border)" strokeWidth="4" /><circle cx="22" cy="22" r="17" fill="none" stroke="var(--dm-brand)" strokeWidth="4" strokeDasharray={`${tasks.length ? done / tasks.length * 106.8 : 0} 106.8`} transform="rotate(-90 22 22)" /></svg><span>共 {tasks.length} 项</span></div></div>;
}
function TasksView() {
  const { state, act, run, setModal, openMessage, navigation } = useMail(), [filter, setFilter] = useState("open"), [taskPage, setTaskPage] = useState(0);
  const appliedNavigation = useRef(null);
  useEffect(() => { if (navigation?.page !== "tasks" || appliedNavigation.current === navigation.id) return; const all = state.tasks.toSorted((a, b) => (a.due || "9999").localeCompare(b.due || "9999")), index = all.findIndex((t) => t.id === navigation.entityId); if (navigation.entityId && index < 0) return; appliedNavigation.current = navigation.id; setFilter("all"); setTaskPage(Math.max(0, Math.floor(index / 50))); }, [navigation?.id, state.tasks]);
  const tasks = state.tasks.filter((t) => filter === "all" || (filter === "done" ? t.done : !t.done)).sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999"));
  return <section className="dm-page"><header className="dm-page-heading"><div><h2>待办</h2><p>记下下一步，让重要邮件有着落。</p></div><Button primary onClick={() => setModal({ type: "task" })}>＋ 新待办</Button></header><TaskStats tasks={state.tasks} /><div className="dm-tabs">{[["open", "未完成"], ["done", "已完成"], ["all", "全部"]].map(([key, label]) => <Button key={key} aria-pressed={filter === key} onClick={() => { setFilter(key); setTaskPage(0); }}>{label}</Button>)}</div>{!tasks.length && <Empty icon="✓" title="没有待办事项">从邮件提取任务，或添加自己的安排。</Empty>}{tasks.slice(taskPage * 50, (taskPage + 1) * 50).map((task) => <article key={task.id} data-mail-entity={task.id} data-agent-selected={navigation?.entityId === task.id} className={`dm-task-row ${task.done ? "is-done" : task.due && Date.parse(task.due) < Date.now() ? "is-overdue" : ""}`}><input type="checkbox" aria-label={`完成 ${task.title}`} checked={!!task.done} onChange={(e) => run(() => act({ action: "resources.save", kind: "tasks", value: { ...task, done: e.target.checked } }))} /><button className="dm-task-title" onClick={() => setModal({ type: "task", value: task })}><strong>{task.title}</strong><small>{task.due ? date(task.due) : "未设置截止日期"} · {({ high: "高优先级", normal: "普通", low: "低优先级" })[task.priority || "normal"]}</small></button>{task.sourceMessageId && <Button onClick={() => openMessage(task.sourceMessageId)}>来源邮件</Button>}<Button onClick={() => setModal({ type: "event", value: { title: task.title, sourceMessageId: task.sourceMessageId, description: task.evidence || "" } })}>安排时间</Button></article>)}{tasks.length > 50 && <footer className="dm-pagination"><Button disabled={!taskPage} onClick={() => setTaskPage((n) => n - 1)}>上一页</Button><span>{taskPage + 1} / {Math.ceil(tasks.length / 50)}</span><Button disabled={(taskPage + 1) * 50 >= tasks.length} onClick={() => setTaskPage((n) => n + 1)}>下一页</Button></footer>}</section>;
}
function TaskForm({ value }) {
  const { state, act, run, setModal } = useMail(), [form, setForm] = useState({ title: "", priority: state.settings?.taskPriority || "normal", evidence: "", ...value });
  return <form className="dm-form" onSubmit={(e) => { e.preventDefault(); run(async () => { await act({ action: "resources.save", kind: "tasks", value: form }); setModal(null); }); }}><Field label="事项" required value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /><div className="dm-form-grid"><Field label="截止日期" type="datetime-local" value={form.due ? DateTime.fromISO(form.due).toFormat("yyyy-MM-dd'T'HH:mm") : ""} onChange={(e) => setForm({ ...form, due: e.target.value ? new Date(e.target.value).toISOString() : null })} /><Field label="优先级"><select value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}><option value="high">高</option><option value="normal">普通</option><option value="low">低</option></select></Field></div><Field label="备注 / 邮件依据"><textarea value={form.evidence} onChange={(e) => setForm({ ...form, evidence: e.target.value })} /></Field><footer><button className="primary" type="submit">保存待办</button>{form.id && <Button danger onClick={() => run(async () => { await act({ action: "resources.delete", kind: "tasks", id: form.id }); setModal(null); })}>删除</Button>}</footer></form>;
}

function ContactsView() {
  const { state, setModal, showParticipant, run, download, navigation, request, act } = useMail(), [search, setSearch] = useState(""), [offset, setOffset] = useState(0), [targetId, setTargetId] = useState(undefined), [result, setResult] = useState({ items: [], total: 0 }), [loading, setLoading] = useState(false), [error, setError] = useState(""), [retry, setRetry] = useState(0);
  useEffect(() => { if (navigation?.page === "contacts") { setSearch(""); setOffset(0); setTargetId(navigation.entityId || undefined); } }, [navigation?.id]);
  useEffect(() => { const controller = new AbortController(); setLoading(true); const timer = setTimeout(() => request({ action: "resources.list", kind: "contacts", q: search, offset, limit: 50, targetId }, controller.signal).then((r) => { if (!controller.signal.aborted) { setResult(r); if (targetId) { setOffset(r.offset); setTargetId(undefined); } setError(""); } }).catch((e) => { if (!controller.signal.aborted) setError(e.message); }).finally(() => { if (!controller.signal.aborted) setLoading(false); }), search ? 180 : 0); return () => { clearTimeout(timer); controller.abort(); }; }, [search, offset, targetId, retry, state.contactVersion, request]);
  return <section className="dm-page"><header className="dm-page-heading"><div className="dm-heading-icon"><Icon name="contacts" size={26} /></div><div><h2>联系人 <span className="dm-count">{result.total}</span></h2><p>主动发信对象会自动加入；姓名与分组可随时编辑。</p></div><Button primary onClick={() => setModal({ type: "contact" })}><Icon name="plus" size={16} />联系人</Button></header><input className="dm-wide-search" aria-label="搜索联系人" placeholder="搜索姓名、邮箱或分组" value={search} onChange={(e) => { setSearch(e.target.value); setOffset(0); }} />{error && <p role="alert">{error}<Button onClick={() => setRetry((n) => n + 1)}>重试</Button></p>}{loading && <p role="status" className="dm-muted">正在查找联系人…</p>}{!loading && !result.total && <Empty icon="♙" title={search ? "没有匹配的联系人" : "通讯录还是空的"}>添加联系人，或导入 CSV / vCard。</Empty>}<div className="dm-contact-grid" aria-busy={loading}>{result.items.map((c) => <article className="dm-contact" key={c.id} data-mail-entity={c.id} data-agent-selected={navigation?.entityId === c.id}><span className="dm-avatar" style={{ "--avatar-color": senderAppearance({ from: [{ name: c.name, address: c.email }] }).color }}>{(c.name || c.email).slice(0, 1).toUpperCase()}</span><div><h3>{c.name || c.email}</h3><p>{c.email}</p><small className="dm-status-pill">{c.group || "未分组"}</small></div><footer><Button onClick={() => setModal({ type: "contact", value: c })}>编辑</Button><Button onClick={() => showParticipant(c.email)}><Icon name="mail" size={14} />往来邮件</Button></footer></article>)}</div><footer className="dm-pagination"><Button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 50))}>上一页</Button><span>{result.total ? offset + 1 : 0}–{Math.min(offset + 50, result.total)} / {result.total}</span><Button disabled={result.nextOffset == null} onClick={() => setOffset(result.nextOffset)}>下一页</Button></footer><footer className="dm-inline"><label className="dm-file-button">导入 CSV / vCard<input type="file" accept=".csv,.vcf" onChange={(e) => run(async () => { const f = e.target.files[0]; if (f) { await act({ action: "contacts.import", text: await f.text(), format: f.name.endsWith(".vcf") ? "vcard" : "csv" }, "联系人导入已完成"); setRetry((n) => n + 1); } })} /></label><Button onClick={() => download({ action: "contacts.export", format: "csv" })}>导出 CSV</Button><Button onClick={() => download({ action: "contacts.export", format: "vcard" })}>导出 vCard</Button></footer></section>;
}
function ContactForm({ value }) { const { act, run, setModal } = useMail(), [form, setForm] = useState({ name: "", email: "", group: "", ...value }); return <form className="dm-form" onSubmit={(e) => { e.preventDefault(); run(async () => { await act({ action: "resources.save", kind: "contacts", value: form }); setModal(null); }); }}>{[["name", "姓名"], ["email", "邮箱"], ["group", "分组"]].map(([key, label]) => <Field key={key} label={label} required={key === "email"} type={key === "email" ? "email" : "text"} value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />)}<footer><button className="primary" type="submit">保存联系人</button>{form.id && <Button danger onClick={() => run(async () => { await act({ action: "resources.delete", kind: "contacts", id: form.id }); setModal(null); })}>删除</Button>}</footer></form>; }

function RulesView() { const { state, act, run, setModal } = useMail(); return <section className="dm-page"><header className="dm-page-heading"><div><h2>规则与过滤器</h2><p>规则在本机运行，启用后应用于新同步的邮件。</p></div><Button primary onClick={() => setModal({ type: "rule" })}>＋ 新规则</Button></header>{!state.rules.length && <Empty icon="☷" title="把重复整理交给规则">按发件人、主题或正文匹配，自动加星、复制、移动和创建待办。也可以让 AI 帮你准备规则。</Empty>}{state.rules.toSorted((a, b) => a.priority - b.priority).map((rule) => <article className="dm-rule-row" key={rule.id} data-mail-entity={rule.id}><label><input type="checkbox" role="switch" aria-label={`启用 ${rule.name}`} checked={rule.enabled} onChange={(e) => run(() => act({ action: "rules.enable", id: rule.id, enabled: e.target.checked }))} /></label><div><h3>{rule.name}</h3><p className="dm-rule-flow"><span className="dm-status-pill"><Icon name="filter" size={14} />{rule.conditions.length} 个条件</span> <Icon name="next" size={15} /> · {rule.match === "any" ? "满足任一" : "全部满足"} · {rule.actions.map((a) => ({ star: "星标", read: "已读", label: "标签", move: "移动", copy: "复制", archive: "归档", task: "待办" })[a.action]).join(" → ")}</p><small>{rule.enabled ? "已启用" : "已停用"} · 优先级 {rule.priority}</small></div><Button onClick={() => setModal({ type: "rule", value: rule })}>编辑</Button><Button onClick={() => run(async () => setModal({ type: "preview", value: await act({ action: "rules.apply", id: rule.id }) }))}>应用于历史邮件…</Button></article>)}</section>; }
function RuleForm({ value, initialPreview }) {
  const { state, act, run, setModal } = useMail(), [form, setForm] = useState(value || { name: "", match: "all", conditions: [{ field: "from", operator: "contains", value: "" }], actions: [{ action: "star", value: true }], priority: 0 }), [preview, setPreview] = useState(initialPreview || null);
  const edit = (group, index, patch) => setForm({ ...form, [group]: form[group].map((x, i) => i === index ? { ...x, ...patch } : x) });
  return <form className="dm-form" onSubmit={(e) => { e.preventDefault(); run(async () => { await act({ action: "rules.save", rule: form }, "规则已保存为停用状态；核对后再启用"); setModal(null); }); }}><Field label="规则名称" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /><div className="dm-form-grid"><Field label="作用账号"><select value={form.accountId || ""} onChange={(e) => setForm({ ...form, accountId: e.target.value })}><option value="">全部账号</option>{state.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field><Field label="匹配条件"><select value={form.match} onChange={(e) => setForm({ ...form, match: e.target.value })}><option value="all">全部满足</option><option value="any">满足任一</option></select></Field></div><h3>如果邮件符合</h3>{form.conditions.map((c, i) => <div className="dm-rule-editor-row" key={i}><select aria-label={`条件 ${i + 1} 字段`} value={c.field} onChange={(e) => edit("conditions", i, { field: e.target.value })}>{[["from", "发件人"], ["to", "收件人"], ["subject", "主题"], ["text", "正文"], ["hasAttachment", "有附件"], ["seen", "已读"], ["starred", "星标"]].map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select><select aria-label={`条件 ${i + 1} 比较`} value={c.operator} onChange={(e) => edit("conditions", i, { operator: e.target.value })}>{[["contains", "包含"], ["equals", "等于"], ["notContains", "不包含"], ["endsWith", "结尾为"]].map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select><input aria-label={`条件 ${i + 1} 内容`} required value={c.value} onChange={(e) => edit("conditions", i, { value: e.target.value })} /><Button onClick={() => setForm({ ...form, conditions: form.conditions.filter((_, n) => n !== i) })}>×</Button></div>)}<Button onClick={() => setForm({ ...form, conditions: [...form.conditions, { field: "subject", operator: "contains", value: "" }] })}>＋ 条件</Button><h3>按顺序执行</h3>{form.actions.map((a, i) => <div className="dm-rule-editor-row" key={i}><select aria-label={`动作 ${i + 1}`} value={a.action} onChange={(e) => edit("actions", i, { action: e.target.value, value: e.target.value === "label" ? [] : true })}>{[["star", "添加星标"], ["read", "标为已读"], ["label", "本地标签"], ["move", "移动到文件夹"], ["copy", "复制到文件夹"], ["archive", "归档"], ["task", "创建本地待办"]].map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>{["move", "copy"].includes(a.action) ? <select aria-label="规则目标文件夹" value={a.destinationId || ""} onChange={(e) => edit("actions", i, { destinationId: e.target.value })}><option value="">请选择文件夹</option>{state.folders.map((f) => <option key={f.id} value={f.id}>{f.path}</option>)}</select> : a.action === "label" ? <input aria-label="规则标签" value={Array.isArray(a.value) ? a.value.join(",") : ""} onChange={(e) => edit("actions", i, { value: e.target.value.split(/[,，]/).filter(Boolean) })} /> : a.action === "task" ? <input aria-label="规则待办标题" placeholder="留空使用邮件主题" value={a.title || ""} onChange={(e) => edit("actions", i, { title: e.target.value })} /> : null}<Button onClick={() => setForm({ ...form, actions: form.actions.filter((_, n) => n !== i) })}>×</Button></div>)}<Button onClick={() => setForm({ ...form, actions: [...form.actions, { action: "read", value: true }] })}>＋ 动作</Button><Field label="优先级（越小越先执行）" type="number" value={form.priority} onChange={(e) => setForm({ ...form, priority: Number(e.target.value) })} /><label><input type="checkbox" checked={!!form.stop} onChange={(e) => setForm({ ...form, stop: e.target.checked })} />命中后停止其他规则</label>{preview && <div className="dm-notice"><p>当前命中 {preview.count} 封</p>{preview.samples.map((m) => <p key={m.id}>{m.subject}</p>)}</div>}<footer><Button onClick={() => run(async () => setPreview(await act({ action: "rules.preview", rule: form })))}>预览命中</Button><button className="primary" type="submit">保存规则</button></footer></form>;
}

function ResourceForm({ kind, value }) { const { act, run, setModal } = useMail(), [form, setForm] = useState(value); return <form className="dm-form" onSubmit={(e) => { e.preventDefault(); run(async () => { if (kind === "labels" && form.messageId) await act({ action: "messages.action", ids: [form.messageId], operation: "label", value: form.name.split(/[,，]/).filter(Boolean) }); else await act({ action: "resources.save", kind, value: form }); if (kind === "labels" && form.messageId) for (const name of form.name.split(/[,，]/).filter(Boolean)) await act({ action: "resources.save", kind: "labels", value: { name, color: form.color || "#155e75" } }); setModal(null); }); }}><Field label={kind === "labels" ? "本地标签（逗号分隔）" : "名称"} required value={form.name || ""} onChange={(e) => setForm({ ...form, name: e.target.value })} />{["calendars", "labels"].includes(kind) && <Field label="颜色" type="color" value={form.color || "#155e75"} onChange={(e) => setForm({ ...form, color: e.target.value })} />}{kind === "templates" && <Field label="邮件主题" value={form.subject || ""} onChange={(e) => setForm({ ...form, subject: e.target.value })} />}{["signatures", "templates"].includes(kind) && <Field label="内容"><textarea value={form.text || ""} onChange={(e) => setForm({ ...form, text: e.target.value })} /></Field>}<footer><button className="primary" type="submit">保存</button>{form.id && <Button danger onClick={() => run(async () => { await act({ action: "resources.delete", kind, id: form.id }); setModal(null); })}>删除</Button>}</footer></form>; }
function Activity() {
  const { state, act, run, setModal, openMessage, setQuery, setTab, setSelected, setCompose, request } = useMail();
  const sending = state.drafts.filter((d) => ["queued", "sending", "failed", "uncertain", "needs-confirmation"].includes(d.status)), sent = state.drafts.filter((d) => d.status === "sent");
  const openReminder = (n) => run(async () => { setModal(null); if (n.data?.messageId) await openMessage(n.data.messageId); else { setTab("邮件"); setCompose(null); setSelected(null); setQuery({ inbox: true, accountId: n.data?.accountId, seen: false }); } });
  return <div className="dm-form dm-notifications"><div className="dm-notification-counts">{[["mail", "未读邮件", state.summary?.unread || 0], ["read", "已读邮件", (state.summary?.total || 0) - (state.summary?.unread || 0)], ["sent", "正在发送", sending.filter((d) => d.status === "sending").length], ["check", "已发送邮件", sent.length]].map(([icon, label, count]) => <div key={label}><Icon name={icon} size={18} /><strong>{count}</strong><small>{label}</small></div>)}</div>
    {state.previews.length > 0 && <section><h3>待确认</h3>{state.previews.map((p) => <Button key={p.id} onClick={() => setModal({ type: "preview", value: p })}>{p.kind === "send" ? "确认发送" : "核对操作"} · {p.details.subject || `${p.details.count || 1} 项`}</Button>)}</section>}
    {!!state.notifications.length && <section><h3>提醒</h3>{state.notifications.map((n) => n.kind === "new-mail" ? <button className="dm-notification-row" key={n.id} onClick={() => openReminder(n)}><Icon name="mail" size={18} /><span><strong>{n.data?.count ? `未读邮件 · ${n.data.count} 封` : "未读邮件"}</strong><small>{date(n.createdAt)}</small></span><Icon name="next" size={15} /></button> : <div className="dm-notification-row" key={n.id}><Icon name={n.kind === "event" ? "calendar" : "task"} size={18} /><span><strong title={n.title}>{n.title}</strong><small>{date(n.createdAt)}</small></span><Button aria-label={`关闭提醒 ${n.title}`} onClick={() => run(() => act({ action: "notifications.dismiss", id: n.id }))}><Icon name="close" size={14} /></Button></div>)}</section>}
    {(sending.length > 0 || sent.length > 0) && <section><h3>发送状态</h3>{[...sending, ...sent.slice(0, 5)].map((d) => <button className="dm-notification-row" key={d.id} onClick={() => run(async () => { const draft = await request({ action: "drafts.read", id: d.id }); setModal(null); setTab("邮件"); setCompose(draft); })}><Icon name={d.status === "sent" ? "check" : d.status === "failed" || d.status === "uncertain" ? "activity" : "sent"} size={18} /><span><strong>{statusText[d.status]}</strong><small title={d.subject}>{d.subject || "（无主题）"}</small></span></button>)}</section>}
    {!state.notifications.length && !state.previews.length && !sending.length && <p className="dm-muted">没有需要处理的提醒</p>}
    <details className="dm-notification-history"><summary>后台任务与操作记录</summary>{state.jobs.map((j) => <details key={j.id}><summary><Icon name="activity" size={16} />{j.kind} · {j.status} · {j.completed}/{j.items.length}</summary><progress max={j.items.length || 1} value={j.completed || 0} aria-label="任务完成进度" />{j.items.filter((x) => x.error || x.result?.unknown || x.copies?.some((c) => c.status === "unknown")).map((x) => <div key={x.id}><p>{x.error?.message || x.result?.message || "存在结果待核查的复制"}</p>{x.copies?.filter((c) => c.status === "unknown").map((c) => <p key={c.id}>{c.id}：{c.error?.message || c.result?.message || "状态未知，请核查目标"}</p>)}</div>)}{["running", "queued"].includes(j.status) && <Button onClick={() => run(() => act({ action: "jobs.cancel", id: j.id }))}>取消</Button>}{["partial", "interrupted"].includes(j.status) && <Button onClick={() => run(() => act({ action: "jobs.retry", id: j.id }))}>重试安全的未完成项</Button>}</details>)}{state.logs.slice(0, 30).map((l) => <div className="dm-activity-row" key={l.id}><span>{l.kind}</span><small>{date(l.time)}</small>{l.data.message && <p>{l.data.message}</p>}</div>)}</details>
    {sent.length > 0 && <details className="dm-notification-history"><summary>发送记录与回执</summary><CompletedSends /></details>}
  </div>;
}
function CompletedSends() {
  const { state } = useMail();
  const sent = state.drafts.filter((d) => d.status === "sent");
  return <><h3>已完成发送</h3><p className="dm-muted">SMTP 已接受的邮件移出草稿箱。以下记录保留发送凭据，不提供再次发送入口。</p>{sent.map((d) => <details key={d.id}><summary>{d.subject || "（无主题）"} · {date(d.sentAt)}</summary><p>SMTP 已接受：{addr(d.accepted)}</p>{d.rejected?.length > 0 && <p className="dm-warning">未接受的收件人：{addr(d.rejected.map((a) => typeof a === "string" ? a : a.address))}。请核查后另建草稿，避免向已接受的收件人重复发送。</p>}{d.sentCopyError && <p className="dm-warning">已发送副本未保存：{d.sentCopyError.message}。本地发送凭据已保留，请勿重新发送。</p>}{d.receipt && <p>回执：{d.receipt.disposition}</p>}</details>)}</>;
}

function AttachmentPreview({ value }) { const supportedImage = /^image\/(png|jpeg|gif|webp|avif|bmp)$/i.test(value.contentType), isPdf = value.contentType === "application/pdf"; return <div className="dm-form"><p>{value.filename}</p>{supportedImage ? <img className="dm-image-preview" src={`data:${value.contentType};base64,${value.base64}`} alt={value.filename} /> : isPdf ? <iframe className="dm-pdf-preview" title={value.filename} sandbox="" src={`data:application/pdf;base64,${value.base64}`} /> : <p>此类型不在应用内预览，请保存后用对应应用打开。</p>}<Button primary onClick={() => deliverFile(value)}>下载文件</Button></div>; }
