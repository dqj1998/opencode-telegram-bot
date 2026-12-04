const en = {
  help: "AutoCal opt-in: /projects [alias], /sessions <existing ID>, /status, /history, /abort. Text requires explicit supervised continuation mode. No new sessions, model changes, results stream or unlock. Never resend an uncertain submission.",
  readOnly:
    "Model submissions are disabled in this M0 inspection/stop instance. No task was submitted.",
  notPermitted:
    "Only the exact approved one-shot task in its original project/session is allowed. Other text or a consumed permit cannot submit a task.",
  history: "Recent assistant text (bounded snapshot, not completion or stop proof):",
  emptyHistory: "No assistant text in the latest ten timeline entries.",
  invalidProject: "Unknown registered project.",
  selected: "Project selected; attach an existing session:",
  attached: "Attached original session:",
  sessionRequired: "Attach an existing session with /sessions <ID>.",
  sessionNotInProject:
    "That session belongs to another project or a per-run sandbox. Attach a session created in the selected project's workspace.",
  sessionNotFound: "No such session in the selected project.",
  readFailed: "Could not verify coordinator/session state. No direct fallback.",
  blocked:
    "Execution blocked or clock needs review. Only verified supervisor lifecycle evidence can release.",
  available: "No retained repository lease. This is not proof of executor readiness.",
  deliveryUnknown:
    "Request rejected or delivery uncertain. Do not resend. Inspect /status; no execution retry or unverified unlock.",
  interrupt: "Interrupt acknowledged. Stop is NOT verified; repository remains blocked.",
  submitted: "Submission acknowledged. Completion is NOT verified; repository remains blocked.",
  failure: "Operation failed. Do not resend execution requests; inspect /status.",
};

const zh: typeof en = {
  help: "AutoCal 独立模式：/projects [别名]、/sessions <原会话ID>、/status、/history、/abort。文本仅在显式监督续接模式可提交。不支持新建会话、切换模型、结果流或解锁。投递不明时切勿重发。",
  readOnly: "此 M0 检查/中止实例禁用模型提交，未提交任务。",
  notPermitted:
    "仅允许在指定项目和原会话提交一次已确认的精确任务。其他文本或已使用的许可不会提交任务。",
  history: "近期助手文本（有界快照，不证明完成或已停止）：",
  emptyHistory: "最近十条会话记录没有助手文本。",
  invalidProject: "未登记的项目。",
  selected: "已选择项目，请连接原会话：",
  attached: "已连接原会话：",
  sessionRequired: "请用 /sessions <ID> 连接已有会话。",
  sessionNotInProject:
    "该会话属于其它项目或运行沙盒，无法挂到当前项目。请连接在所选项目工作区中创建的会话。",
  sessionNotFound: "所选项目中没有这个会话。",
  readFailed: "无法核对协调器或会话状态，不会直连执行器。",
  blocked: "执行被阻塞或时钟需核对；仅监督器核验生命周期证据后可释放。",
  available: "没有保留的仓库锁；这不证明执行器已就绪。",
  deliveryUnknown: "请求被拒绝或投递不明。不要重发，请检查 /status；不会重试执行或未经核验解锁。",
  interrupt: "中止请求已确认，但尚未证明全部停止，仓库仍被阻塞。",
  submitted: "提交已确认，但尚未验证完成，仓库仍被阻塞。",
  failure: "操作失败。不要重发执行请求，请检查 /status。",
};

export type AutoCalLocale = "en" | "zh";

export function autoCalText(locale: AutoCalLocale, key: keyof typeof en): string {
  return (locale === "zh" ? zh : en)[key];
}
