import {
  activityFor, buildChanges, defaultIdentity, identityFor, makePr, mine, newReview, originOf, pending, replacePr, repoKey, reviewDecision,
  type Decision, type Provider, type PullRequest, type Repository, type Task, type Thread, type Workspace,
} from './domain'
import { initializeLocal, provision } from './local'
import { routeTask } from './routing'

const consoleWeb: Repository = { provider: 'GitHub', namespace: 'orbit-labs', repo: 'web-console' }
const design: Repository = { provider: 'GitHub', namespace: 'orbit-labs', repo: 'design-system' }
const identity: Repository = { provider: 'Azure DevOps', namespace: 'orbit/Platform', repo: 'auth-service' }
const gateway: Repository = { provider: 'Azure DevOps', namespace: 'orbit/Platform', repo: 'api-gateway' }
const infra: Repository = { provider: 'GitHub', namespace: 'orbit-ops', repo: 'infra-tools' }
const routes = {
  'orbit/Platform/Console': repoKey(consoleWeb),
  'orbit/Platform/Identity': repoKey(identity),
  'orbit/Platform/Components': repoKey(design),
  'orbit/Platform/Billing': '',
}

const invitationFix = {
  file: 'src/services/invite.ts:42',
  text: '批量邀请时，同一个邮箱可能出现多次。发送前能否先去重，避免重复发送邮件？',
  decision: 'fix' as Decision,
  reason: '当前直接遍历原始列表，重复地址会收到多封邮件。按规范化后的邮箱去重即可。',
  diff: ['const recipients = emails.map(normalize)', 'const recipients = [...new Set(emails.map(normalize))]'] as [string, string],
  suggestedReply: '已在规范化邮箱后去重，并补充了大小写不同的重复地址测试。',
}

const invitationReply = {
  file: 'src/components/InviteDialog.tsx:86',
  text: '这里应该再限制一次邀请人数，避免单次提交超过 50 个邮箱。',
  decision: 'reply' as Decision,
  reason: '表单和接口共用的 inviteSchema 已在提交前限制最多 50 人，组件内无需重复校验。',
  suggestedReply: '谢谢提醒！这里已通过 inviteSchema 校验，超过 50 个邮箱会在提交前显示错误。为了保持校验规则一致，就不在组件里重复判断了。',
}

function comment(author: Thread['author'], time: number, file: string, text: string, extra?: Partial<Thread>): Thread {
  return { id: `${author}-${time}`, author, time, file, text, outcome: 'resolved', ...extra }
}

function demoTasks(now: number): Task[] {
  const ago = (minutes: number) => now - minutes * 60000
  return [
    {
      ...consoleWeb, id: 'ado-2408', number: 2408, title: '支持将订单列表导出为 CSV', priority: 1, phase: 'question', updated: ago(8), areaPath: 'orbit/Platform/Console', assignedBy: 'rule',
      summary: '运营需要从订单页导出 CSV，用于对账。导出的列顺序应与列表一致。',
      criteria: ['保留当前列表列顺序', '中文内容使用 UTF-8 编码', '没有数据时禁用导出入口'],
      question: '导出当前页，还是导出筛选条件下的所有订单？', choices: ['导出所有筛选结果', '仅导出当前页'],
      file: 'src/orders/export.ts', branch: 'feat/export-orders', diff: ['exportCsv(rows)', 'exportCsv(await getOrdersForExport(filters, scope))'],
    },
    {
      ...gateway, id: 'ado-2396', number: 2396, title: '为网关请求补充关联 ID', priority: 2, phase: 'implementing', updated: ago(4), branchRepo: repoKey(gateway), assignedBy: 'branch',
      work: { ...newReview('running', now, '已分配独立工作树，正在实现关联 ID 透传'), elapsed: 122000, duration: 620000 },
      summary: '用同一关联 ID 串联网关和下游服务的日志，减少追踪请求时的人工排查。',
      criteria: ['保留已有的关联 ID', '未提供时生成新 ID 并透传到下游'],
      file: 'src/middleware/trace.ts', branch: 'feat/correlation-id', diff: ['const traceId = request.id', 'const traceId = request.correlationId ?? request.id'],
    },
    {
      ...identity, id: 'ado-2378', number: 2378, title: '避免重复刷新 Token', priority: 2, phase: 'linked', updated: ago(75),
      summary: '同一时刻的多个刷新请求应共用同一个任务，避免重复请求。',
      criteria: ['并发刷新只发起一次请求', '失败后可以正常重试'],
      file: 'src/session/Refresh.ts', branch: 'fix/token-refresh', diff: ['return refreshToken()', 'return pending ??= refreshToken().finally(clearPending)'],
      prId: `${repoKey(identity)}:842`, areaPath: 'orbit/Platform/Identity', assignedBy: 'pr',
    },
    {
      ...consoleWeb, id: 'ado-2355', number: 2355, title: '统一全局错误处理逻辑', priority: 3, phase: 'linked', updated: ago(135),
      summary: '在应用入口统一捕获和展示页面错误。', criteria: ['页面异常不会影响全局导航', '支持从错误页重试'],
      file: 'src/App.tsx', branch: 'refactor/error-boundary', diff: ['<Routes />', '<ErrorBoundary><Routes /></ErrorBoundary>'],
      prId: `${repoKey(consoleWeb)}:1271`, areaPath: 'orbit/Platform/Console', assignedBy: 'pr',
    },
    {
      ...consoleWeb, id: `${repoKey(consoleWeb)}:issue:621`, origin: 'GitHub', number: 621, title: '记住上次选择的工作区', priority: 2, phase: 'implementing', updated: ago(14), assignedBy: 'issue',
      work: { ...newReview('running', now, '已准备工作树，正在实现工作区偏好与回退逻辑'), elapsed: 155000, duration: 480000 },
      summary: '再次进入工作台时，优先打开上一次访问的工作区。若已无权访问该工作区，则回到默认工作区。',
      criteria: ['按用户保存最近访问的工作区', '目标不可用时回退到默认工作区'],
      file: 'src/workspaces/select.ts', branch: 'feat/last-workspace', diff: ['return defaultWorkspace', 'return findAvailable(lastWorkspace) ?? defaultWorkspace'],
    },
    {
      ...design, id: `${repoKey(design)}:issue:312`, origin: 'GitHub', number: 312, title: '日期选择器支持快捷日期范围', priority: 2, phase: 'linked', updated: ago(44), assignedBy: 'pr',
      summary: '在日期选择器中提供最近一周、本月和上月三个常用选项。',
      criteria: ['快捷选项与自定义日期保持一致', '支持从键盘进入预设日期范围'],
      file: 'src/DatePicker/Presets.tsx', branch: 'feat/date-presets', diff: ['<DatePicker />', '<DatePicker presets={presets} />'], prId: `${repoKey(design)}:356`,
    },
    {
      id: 'ado-2460', provider: 'Azure DevOps', namespace: '', repo: '', areaPath: 'orbit/Platform/Billing', number: 2460, title: '在账单列表显示开票状态', priority: 2, phase: 'routing', updated: ago(6),
      summary: '账单列表增加开票状态，让财务人员可以区分已开票和待开票的账单。', criteria: ['状态与账单详情保持一致', '没有发票记录时显示待开票'],
      file: 'src/billing/status.ts', branch: 'feat/invoice-status', diff: ['return invoice.status', "return invoice?.status ?? 'pending'"],
    },
    {
      ...design, id: 'ado-2417', number: 2417, title: '为搜索输入框增加一键清空操作', priority: 2, phase: 'ready', updated: now, areaPath: 'orbit/Platform/Components',
      summary: '输入内容后，搜索框右侧显示清空按钮。清空后焦点保留在输入框。',
      criteria: ['空输入框不显示清空按钮', '清空后触发一次变更回调', '支持键盘操作'],
      file: 'src/SearchInput/index.tsx', branch: 'feat/clear-search', diff: ['<Input value={query} />', '<Input value={query} allowClear onClear={resetSearch} />'],
    },
    {
      ...consoleWeb, id: 'ado-2421', number: 2421, title: '增加仪表盘日期筛选记忆', priority: 3, phase: 'ready', updated: now, areaPath: 'orbit/Platform/Console',
      summary: '返回仪表盘时还原上次选择的日期范围。', criteria: ['首次访问默认最近一周', '清空筛选后恢复默认日期'],
      question: '日期范围要在不同工作区间共享吗？', choices: ['按工作区独立保存', '跨工作区共享'],
      file: 'src/dashboard/filters.ts', branch: 'feat/save-date-filter', diff: ['const period = lastWeek()', 'const period = getSavedPeriod(key) ?? lastWeek()'],
    },
    {
      ...consoleWeb, id: 'ado-2473', number: 2473, title: '为账单增加开票日期筛选', priority: 2, phase: 'ready', updated: now, areaPath: 'orbit/Platform/Billing',
      summary: '支持按发票开具日期快速筛选账单。', criteria: ['包含开始和结束日期', '日期范围支持清空'],
      file: 'src/billing/filter.ts', branch: 'feat/invoice-date', diff: ['return rows', 'return rows.filter(inDateRange)'],
    },
    {
      ...design, id: `${repoKey(design)}:issue:364`, origin: 'GitHub', number: 364, title: '为折线图增加 PNG 导出功能', priority: 2, phase: 'ready', updated: now,
      summary: '图表右上角增加导出入口，便于将当前数据粘贴到汇报文档。', criteria: ['导出当前主题和数据', '文件名使用图表标题'],
      question: 'PNG 导出使用原始尺寸还是两倍分辨率？', choices: ['两倍分辨率', '原始尺寸'],
      file: 'src/Charts/export.ts', branch: 'feat/export-png', diff: ['chart.render()', 'chart.exportImage({ format: "png", scale })'],
    },
    {
      ...consoleWeb, id: `${repoKey(consoleWeb)}:issue:627`, origin: 'GitHub', number: 627, title: '空列表显示清除筛选入口', priority: 3, phase: 'ready', updated: now,
      summary: '筛选没有结果时直接展示清除筛选按钮。', criteria: ['清空所有筛选条件', '清空后列表回到第一页'],
      file: 'src/components/Empty.tsx', branch: 'feat/reset-filters', diff: ['<Empty />', '<Empty onReset={clearFilters} />'],
    },
  ]
}

export function pullNextTask(state: Workspace, now: number, origin: Provider = 'Azure DevOps') {
  const github = origin === 'GitHub'
  if (!state.rules.sources[origin] || !(github ? state.rules.pullIssues : state.rules.pullTasks)) return state
  const next = demoTasks(now).find(task => originOf(task) === origin && !state.tasks.some(item => item.id === task.id) && (!github || identityFor(state.connections, task)))
  if (!next || (!github && !defaultIdentity(state.connections, origin))) return state
  return routeTask(state, next, now)
}

export function demoWorkspace(now: number): Workspace {
  const ago = (minutes: number) => now - minutes * 60000
  const done = (minutes: number, result: string) => ({
    ...newReview('complete', ago(minutes + 3), '代码变更已通过自动评审规则'), result, duration: 180000, elapsed: 180000,
  })
  const prs = [
    makePr(consoleWeb, 1286, 'feat: 支持批量邀请团队成员', 'you', ago(3), {
      branch: 'feat/batch-invite', added: 186, removed: 42, files: 12, build: 'failed',
      approved: ['olivia', 'alex'], requested: ['ryan'],
      failure: 'invite.test.ts › 部分邀请失败时的处理方式\n\nExpected: partial_success\nReceived: rejected\n  at tests/invite.test.ts:68:12',
      threads: [
        comment('ryan', ago(6), invitationFix.file, invitationFix.text, { ...invitationFix, outcome: 'fixed', checked: true, replies: [{ text: invitationFix.suggestedReply, auto: true, time: ago(4) }] }),
        comment('olivia', ago(7), invitationReply.file, invitationReply.text, { ...invitationReply, outcome: 'replied', checked: true, replies: [{ text: invitationReply.suggestedReply, auto: true, time: ago(5) }] }),
        comment('alex', ago(15), 'src/components/InviteDialog.tsx:120', '部分成员邀请失败时，要保留成功的邀请吗？', {
          decision: 'confirm', checked: true, outcome: 'pending', reason: '接口允许部分成功。是否回滚整批邀请取决于产品策略，需要你确认。',
          suggestedReply: '保留成功的邀请，只展示未成功的邮箱，并允许针对失败项重试。',
        }),
        comment('ryan', ago(21), 'src/i18n/zh-CN.ts:320', '邀请成功的提示里最好能看到具体人数。', {
          outcome: 'fixed', replies: [{ text: '已将成功邀请人数添加到提示中。', time: ago(17), auto: true }],
        }),
        comment('olivia', ago(35), 'tests/invite.test.ts:26', '请补充空列表的测试用例。', {
          outcome: 'fixed', replies: [{ text: '已覆盖空数组和空白邮箱。', time: ago(28), auto: true }],
        }),
      ],
    }),
    makePr(identity, 842, 'fix: 修复 Token 刷新时的并发请求问题', 'you', ago(12), {
      branch: 'fix/token-refresh', added: 64, removed: 28, files: 5, approved: ['daniel'], requested: ['sophie'], taskId: 'ado-2378',
      threads: [
        comment('daniel', ago(12), 'src/session/Refresh.ts:58', '并发请求复用同一个 Promise 的实现很清晰。'),
        comment('sophie', ago(38), 'tests/Refresh.test.ts:80', '刷新失败后，后续请求可以恢复吗？', {
          outcome: 'replied', replies: [{ text: '可以，finally 会清理当前任务，下一次请求会重新发起刷新。', time: ago(20), auto: true }],
        }),
        comment('daniel', ago(62), 'src/session/Refresh.ts:34', '补充一下重试次数的上限。', { outcome: 'fixed' }),
      ],
    }),
    makePr(design, 356, 'feat: 为 DatePicker 添加快捷日期范围', 'you', ago(28), {
      branch: 'feat/date-presets', added: 232, removed: 56, files: 9, approved: ['sophie', 'ryan', 'maya'], taskId: `${repoKey(design)}:issue:312`,
      threads: [
        comment('maya', ago(34), 'src/DatePicker/Presets.tsx:92', '键盘操作已在预览环境验证，没问题。'),
        comment('sophie', ago(54), 'src/DatePicker/Presets.tsx:24', '能否补一个跨月范围的示例？', { outcome: 'fixed' }),
      ],
    }),
    makePr(gateway, 839, 'perf: 优化 API 网关的路由匹配性能', 'you', ago(56), {
      branch: 'perf/route-index', added: 98, removed: 37, build: 'running', buildFinish: now + 420000,
      requested: ['alex', 'zoe'],
    }),
    makePr(consoleWeb, 1271, 'refactor: 统一前端全局错误处理逻辑', 'you', ago(130), {
      branch: 'refactor/error-boundary', added: 152, removed: 208, files: 16, approved: ['alex', 'zoe'], conflict: true, taskId: 'ado-2355',
      threads: [comment('zoe', ago(142), 'src/App.tsx:53', '页面级错误边界已覆盖懒加载异常。')],
    }),
    makePr(infra, 218, 'chore: 更新容器镜像构建配置', 'you', ago(245), {
      branch: 'chore/image-build', added: 24, removed: 8, files: 3, draft: true, build: 'none',
    }),
    makePr(consoleWeb, 1289, 'feat: 新增工作区级别的权限控制', 'alex', ago(5), {
      branch: 'feat/workspace-roles', added: 248, removed: 62, files: 24, requested: ['you'],
      review: { ...newReview('running', now, '已手动选择此 PR 进行评审'), duration: 480000, elapsed: 307000 },
    }),
    makePr(gateway, 845, 'fix: 处理请求超时后的重试逻辑', 'olivia', ago(17), {
      branch: 'fix/retry-timeout', added: 75, removed: 17, files: 7, build: 'failed',
      failure: 'retry.spec.ts › 不重试被主动取消的请求\n\nExpected retries: 0\nReceived: 2',
      review: done(17, '发现主动取消的请求会触发重试，已给出评审建议。'), requested: ['you'],
      threads: [comment('alex', ago(17), 'src/retry.ts:21', '建议区分超时和主动取消。', { outcome: 'pending' })],
    }),
    makePr(design, 359, 'feat: 增加表格列宽拖拽能力', 'sophie', ago(24), {
      branch: 'feat/resizable-columns', added: 308, removed: 45, files: 17,
      review: done(24, '发现两处边界问题，已生成行内评论。建议先处理最小列宽和事件清理问题。'),
      threads: [
        comment('codex', ago(25), 'src/Table/useResize.ts:44', '拖拽经过列左侧时会产生负数宽度，请使用 minWidth 限制下界。', { outcome: 'pending' }),
        comment('codex', ago(26), 'src/Table/useResize.ts:73', '拖拽中卸载组件时需要移除 document 上的监听器。', { outcome: 'pending' }),
      ],
    }),
    makePr(identity, 838, 'refactor: 提取会话管理公共模块', 'daniel', ago(48), {
      branch: 'refactor/session', added: 136, removed: 195, files: 10, approved: ['alex'], requested: ['you'],
      review: done(48, '公共模块保留了原有会话行为，相关测试已覆盖。未发现阻塞问题。'),
    }),
    makePr(consoleWeb, 1278, 'fix: 修复侧边栏折叠时的布局偏移', 'maya', ago(76), {
      branch: 'fix/layout-shift', added: 32, removed: 19, files: 3, approved: ['you', 'zoe'],
      review: done(76, '已核对断点切换和窄屏布局，上轮反馈已修复。'),
      threads: [comment('you', ago(109), 'src/Layout.tsx:32', '请同时验证窄屏下导航的焦点位置。')],
    }),
    makePr(infra, 216, 'chore: 调整流水线缓存策略', 'ryan', ago(179), {
      draft: true, branch: 'chore/cache', added: 12, removed: 4, files: 1, build: 'none',
      review: newReview('skipped', ago(179), '草稿 PR，转为可评审后再检查'),
    }),
    makePr(design, 347, 'fix: 修正深色模式下的文本对比度', 'zoe', ago(295), {
      branch: 'fix/color-contrast', added: 35, removed: 21, files: 4, approved: ['you'],
      review: done(295, '已核对文字与背景的颜色组合，默认主题没有变化。'),
    }),
    makePr(gateway, 824, 'feat: 支持按路由配置请求限流', 'alex', ago(390), {
      branch: 'feat/route-limit', added: 315, removed: 12, files: 18,
      review: done(390, '建议为无匹配路由补充默认配置的测试。'),
      threads: [comment('codex', ago(391), 'test/limit.test.ts:74', '缺少未匹配任何路由时应用默认规则的测试。', { outcome: 'pending' })],
    }),
  ]
  const tasks = demoTasks(now).slice(0, 7)
  return initializeLocal({
    prs, tasks, chats: {},
    rules: { sources: { GitHub: true, 'Azure DevOps': true }, reviewRules: [], autoValidate: true, autoFix: true, autoReply: true, pullTasks: true, pullIssues: true, implement: true, routes: { ...routes } },
    connections: {
      repos: [consoleWeb, identity, design, gateway, infra],
      identities: [
        { id: 'gh-personal', provider: 'GitHub', label: 'Ethan · 个人', access: 'write' },
        { id: 'gh-ops', provider: 'GitHub', label: 'Orbit Ops', access: 'read' },
        { id: 'ado-work', provider: 'Azure DevOps', label: 'Orbit · 工作', access: 'write' },
        { id: 'ado-bot', provider: 'Azure DevOps', label: 'Review Bot', access: 'comment' },
      ],
      defaults: { GitHub: 'gh-personal', 'Azure DevOps': 'ado-work' },
      overrides: { [repoKey(infra)]: 'gh-ops', [repoKey(gateway)]: 'ado-work' },
    },
    activity: [
      activityFor(prs[0], '构建失败 · 正在等待确认邀请失败策略', 'checks', ago(3)),
      activityFor(prs[6], '新建 PR · Codex 已开始评审', 'review', ago(5)),
      activityFor(tasks[6], '缺少目标仓库 · 需要你确认', 'task', ago(6)),
      activityFor(prs[0], '收到新的评审评论', 'comments', ago(7)),
      activityFor(tasks[0], 'Codex 需要确认导出范围', 'task', ago(8)),
      activityFor(prs[1], 'Daniel Wu 批准了你的 PR', 'approvals', ago(12)),
      activityFor(tasks[4], 'GitHub Issue 已分配 · 开始实现', 'task', ago(14)),
      activityFor(prs[7], '收到评审请求', 'review', ago(17)),
      activityFor(prs[8], 'Codex 完成评审 · 2 条建议', 'review', ago(24)),
      activityFor(prs[2], 'Maya Williams 批准了你的 PR', 'approvals', ago(28)),
      activityFor(prs[11], '草稿 PR · 已跳过评审', 'review', ago(179)),
    ],
    lastRead: ago(6),
  })
}

export function restoreWorkspace(saved: Workspace, now: number) {
  let state = initializeLocal(saved)
  if (!state.rules.reviewRules) state = { ...state, rules: { ...state.rules, reviewRules: [] } }
  if (state.rules.routes) return state
  const seed = demoTasks(now)
  const incoming = seed.slice(4, 7).filter(task => !state.tasks.some(existing => existing.id === task.id))
  const tasks = state.tasks.map(task => ({ ...seed.find(source => source.id === task.id), ...task }))
  state = { ...state, rules: { ...state.rules, pullIssues: state.rules.pullIssues ?? true, routes: { ...routes } }, tasks: [...tasks, ...incoming] }
  for (const task of incoming) {
    const linked = state.prs.find(pr => pr.id === task.prId)
    const chats = { ...state.chats }
    if (linked) {
      state = replacePr(state, { ...linked, taskId: task.id })
      chats[task.id] = chats[linked.id] ?? []
      delete chats[linked.id]
      state = { ...state, local: { ...state.local, trees: state.local.trees.map(tree => tree.key === linked.id ? { ...tree, key: task.id, session: task.id } : tree) } }
    }
    if (!chats[task.id]?.length) chats[task.id] = [{ author: 'codex', text: task.phase === 'routing' ? '这个任务应该在哪个仓库实现？' : task.work?.reason ?? '已关联现有 PR，后续变更将同步到这里。', time: task.updated }]
    state = provision({ ...state, chats }, task)
  }
  return state
}

export type EventKind = 'create' | 'push' | 'metadata' | 'comment' | 'failed'
export const eventLabels: Record<EventKind, string> = {
  create: '新建 PR', push: '推送新代码', metadata: '仅更新描述', comment: '收到评论', failed: '构建失败',
}

export function simulate(state: Workspace, target: PullRequest, kind: EventKind, now: number) {
  if (!state.rules.sources[target.provider] || !identityFor(state.connections, target)) return state
  let pr = { ...target, updated: now }
  const label = eventLabels[kind]
  if (kind === 'comment') {
    const change = pr.threads.length % 2 === 0
      ? { file: 'src/shared/format.ts:31', text: '可以复用已有的空值处理吗？', decision: 'fix' as const,
        reason: '使用空值合并可保留合法的空字符串和 0。', diff: ['return value || fallback', 'return value ?? fallback'] as [string, string],
        suggestedReply: '已将判断改为空值合并，保留了 0 和空字符串。' }
      : { file: 'src/shared/format.ts:12', text: '这里还需要手动去除首尾空格吗？', decision: 'reply' as const,
        reason: '调用前已经执行 normalize，重复清理没有额外作用。', suggestedReply: '上游 normalize 已经去掉首尾空格，这里就不重复处理了。' }
    pr.threads = [comment('olivia', now, change.file, change.text, { ...change, outcome: 'pending' }), ...pr.threads]
    if (state.rules.autoValidate && !pr.draft) pr.validatingUntil = now + 2200
    return replacePr(state, pr, activityFor(pr, pr.validatingUntil ? `${label} · Codex 正在验证` : label, 'comments', now))
  }
  if (kind === 'failed') {
    const repair = mine(pr) && !pr.draft && identityFor(state.connections, pr)?.access === 'write' && !pending(pr).some(thread => thread.decision === 'confirm')
    pr = { ...pr, build: 'failed', buildFinish: undefined, failureAt: 'build', failure: 'src/config/index.ts:42:7 · Build failed\n配置缺少必填字段 environment，无法完成编译。', editingUntil: repair ? now + 12000 : undefined }
    return replacePr(state, pr, activityFor(pr, label, 'checks', now))
  }
  if (kind === 'metadata') {
    return replacePr(state, pr, activityFor(pr, '未检测到代码变更 · 无需重复评审', mine(pr) ? 'comments' : 'review', now))
  }
  if (kind === 'push') {
    pr = { ...pr, added: pr.added + 16, approved: pr.approved.filter(person => person !== 'you'), ...buildChanges(now) }
  }
  if (mine(pr)) {
    if (pending(pr).length && state.rules.autoValidate && !pr.draft) pr.validatingUntil = now + 2200
    return replacePr(state, pr, activityFor(pr, `${label} · ${pr.validatingUntil ? '重新验证评论' : '自己的 PR 无需评审'}`, 'comments', now))
  }
  const review = reviewDecision(pr, state.rules, now)
  return replacePr(state, { ...pr, review }, activityFor(pr, `${label} · ${review.reason}`, 'review', now))
}
