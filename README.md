# ReviewFlow

本机运行的 PR 评审与任务工作台。默认使用本地 Codex CLI 处理 GitHub、Azure DevOps 和本地 Git 仓库，也可以按仓库和作者启用 Codex 与 Claude Code 的多模型评审。评审结论与人工审批彼此独立。

## 启动

需要 Node.js 24+、npm、Git 和已登录的 Codex CLI。先在普通终端确认 `git --version`、`codex --version` 和 `codex login status`。使用安装了这些命令的同一个用户启动服务。

```powershell
npm ci
npm run build
npm start
```

打开 http://127.0.0.1:5173/ 。开发时改用 `npm run dev`，前端支持热更新，修改后端后重启。用 Ctrl+C 停止；同一个数据目录不要同时启动多个实例。服务仅监听本机，关掉浏览器后队列仍继续，退出服务后停止同步。

正式界面不生成假进度。右上角「本地 Codex」菜单可进入独立演示版（`?demo=1`），原型记录只保存在浏览器，与正式数据库和远端完全分离。

## Agent 与命令行

已有 `npm start` 或 `npm run dev` 实例时直接使用 CLI。无需界面时，安装依赖后单独运行 `npm run api`，不需要构建前端。**三种启动方式只选一种**。API 模式同样会加载已有仓库、同步规则和自动化权限，并非只读沙箱。首次连接仓库和授权仍可使用工作台。

CLI 仅连接本机 `127.0.0.1`，端口通过 `REVIEWFLOW_PORT` 与服务保持一致。使用 `npm run --silent cli --` 或 `node --import tsx server/cli.ts`，成功时 stdout 为单个 JSON，调用失败时 stderr 为 JSON，退出码非零。

```powershell
npm run --silent cli -- list review
npm run --silent cli -- list mine
# 用列表中的 id 读取选定的 PR
$pr = npm run --silent cli -- show $itemId | ConvertFrom-Json
# 他人 PR 或本地代码：发起一次只读评审
$run = npm run --silent cli -- review $pr.id $pr.version | ConvertFrom-Json
npm run --silent cli -- job $run.job
# 自己的 PR：先 show，再用返回的评论 id 只读复核
$mine = npm run --silent cli -- show $myItemId | ConvertFrom-Json
npm run --silent cli -- recheck $mine.id $mine.version $commentId
```

- `list review|mine [offset]` 每页最多 50 条，下一页传 `nextOffset`，为 `null` 时结束。`show` 读取已同步的数据；`detailsDeferred: true` 表示检查尚未加载，不表示检查通过。
- `review` 和 `recheck` 使用 `show` 的版本标识，版本过期时重新读取并确认目标。返回 `job` 只表示已提交；用 `job <编号>` 查询 `state`、`stage`、`question` 和 `result`。`current: false` 表示已不是当前作业。调用超时先核对 `show` 的 `lastJob`，不要盲目重试。
- 两个命令都会使用已配置的模型并写入本机队列和历史，不推送、不发评论、不批准。`review` 的结果会更新工作台中该版本的评审状态，不会另行触发同版本自动评审；`recheck` 不更改已有评论判定。其他已授权自动化照常运行。

`server/reviewer.ts` 处理评审调度、远端版本复核与评审结果发布；`server/ownPr.ts` 处理自己 PR 的评论验证、修复决策和回复。两者共用 `Worker` 的串行队列、工作树与执行检查。CLI 通过 `POST /api/pr-command` 调用 `server/prCommands.ts`，复用工作台的 `Service`，不直接打开 SQLite 或启动第二个 Worker。

### Agent Skills

在 ReviewFlow 仓库中使用支持 `.agents/skills` 的客户端。原 `reviewflow-review` 已拆分；已有调用请按 PR 归属改用以下名称。

| Skill | 使用场景 | 示例 |
| --- | --- | --- |
| [auto-review](.agents/skills/auto-review/SKILL.md) | 评审他人 PR、本地比较、查看发现和待签核状态、配置持续评审 | 用 auto-review 查看该 PR 的评审结果，不启动新评审 |
| [code-review](.agents/skills/code-review/SKILL.md) | 全面代码评审方法论、全维度检查清单、误报拦截、优先级分级与英文评论规范（同时自动注入评审 Agent 运行时 Prompt） | 按 code-review 规范评审当前变更 |
| [manage-my-pr](.agents/skills/manage-my-pr/SKILL.md) | 查看自己 PR 的来评、CI、冲突和批准状态，只读复核或经确认后在本地修复 | 用 manage-my-pr 复核这条评论，先不要改代码 |

上述操作 Skill 是按需加载的说明，不是后台进程；`code-review` 同时作为评审 Agent 的统一方法论注入每次代码评审。CLI 提交作业后即可退出。只需一个常驻的 ReviewFlow 服务负责同步、队列和执行；无需 MCP 或定时调用 Skill。若服务早于本次更新启动，先等作业结束再重启。需要登录后自动运行时，可让系统任务计划在用户登录时启动一次 `npm start`，工作目录为本仓库，使用有 Git 和模型访问权限的用户身份。不要重复启动多个服务。

```powershell
node --import tsx server/cli.ts dashboard --review
node --import tsx server/cli.ts dashboard --mine
node --import tsx server/cli.ts dashboard $itemId --open
```

`dashboard` 默认只返回本机链接；`--open` 在执行命令的机器上请求打开默认浏览器。`npm run api` 不提供网页。Dashboard 与 CLI 共用任务状态，关闭网页不会停掉服务。

`show` 对自己的 PR 返回 `maintenance.canEditLocally`、阻塞原因和验证方式。用户确认修复范围后，执行 `node --import tsx server/cli.ts edit-mine $mine.id $mine.version "具体修改要求" --confirm`。只接受有本地修改权限的非草稿、非 fork 自有 PR。此作业及其问题续答即使在 `publish` 模式也不会推送或回帖。用 `job` 查看本地改动与验证结果，在「工作树」检查差异。该命令不会修改后台自动化设置。

### 多台机器维护自己的 ADO PR

跨机器协调按仓库显式启用，**所有参与机器**都必须使用相同 ADO 账号、仓库和个人别名。启用前先暂停其他未接入的维护实例；旧版和未启用的实例不会遵守此协议。它只限制「我的 PR」，不改变他人 PR 的自动评审、仓库授权、模型或 CI 配置。

在 ReviewFlow 根目录执行以下命令，`$pr` 来自 `list mine` 后的 `show`。别名使用同一小写个人分支前缀，启用后不能切换。`enable` 仅保存本地配置，未认领的 PR 不再自动维护。不要在队列未清空时启用。

```powershell
function rf { node --import tsx server/cli.ts @args }
rf ownership machine
rf ownership enable $pr.project $pr.repository $alias --confirm
rf ownership sessions $pr.id
# 确认匹配的本机会话后再绑定，或在「我的 PR」详情中绑定。
rf ownership bind $pr.id $pr.head $thread --confirm
$o = rf ownership status $pr.id | ConvertFrom-Json
rf ownership claim $pr.id $o.version --confirm
```

`status` 中 `unclaimed` 表示可认领；`other` 表示其他机器持有；`local` 且 `claimedHere=true` 才表示本机已认领。网页「核对归属」按需读取同一状态。解绑不会释放远端归属。换机时先等作业完成，在原机重新查 `status`，执行 `rf ownership transfer $pr.id $o.version $destinationMachine --confirm`，目标机器再绑定本地会话并按其 `status` 认领。`rf ownership release $pr.id $o.version --confirm` 只释放当前 PR，保留分支和其他记录。无超时抢占；原机丢失时需要人工核对，不能从其他机器强行接管。

首次认领会在 `refs/heads/users/<alias>/reviewflow/ownership` 创建独立登记分支。后续更新用 ADO Pushes API 的 `oldObjectId` 做条件提交，并核对回执和远端内容。登记文件只包含格式版本、仓库与账号范围摘要、PR 编号、随机机器 ID 和归属代次。分支及提交历史对有权限的仓库成员可见；需要该分支的创建、贡献权限，可能触发仓库钩子。会话 ID、目录和对话不写入登记分支。机器 ID 保存在本机用户级 `ReviewFlow/machine-id`（Windows 为 `%LOCALAPPDATA%` 下，其他平台为 `$XDG_STATE_HOME` 或 `~/.local/state` 下），不要跨机复制。

作业启动、写代码、推送及回复前复核归属。会话忙、提交不匹配、工作树不干净或远端不可用时不降级到无关联会话。自动作业启动前暂停的，在后续同步重新判断；已执行的写入不会盲目重试。遇到冲突或超时先查 `status`，不要重放旧命令。归属协调不迁移 Codex 会话，也不等同于对 PR 分支及评论的跨 API 原子事务。

### CLI 自动评审规则

```powershell
node --import tsx server/cli.ts rules list
node --import tsx server/cli.ts rules targets
# $itemId 来自 list review。先检查仓库、作者键、模型和 canComment。
$rule = (node --import tsx server/cli.ts show $itemId | ConvertFrom-Json).rule
$rule
```

`rules targets [offset]` 每页最多 50 个已同步的仓库和作者组合，按 `nextOffset` 翻页。`rules list` 包含已停用的规则和本地 Git 全局开关。规则使用 `rule.version`，不是 PR 的 `version`。写入必须明确传 `--confirm`；规则或仓库权限变化后需重新读取并确认。

| 子命令（接在 `node --import tsx server/cli.ts` 后） | 效果 |
| --- | --- |
| `rules enable <project> <author> <version> [passes-json] --confirm` | 新建或启用，省略模型方案保留原方案 |
| `rules configure <project> <author> <version> <passes-json或default> --confirm` | 更改已有规则的模型方案，不改变开关；`default` 恢复默认 Codex |
| `rules disable <project> <author> <version> --confirm` | 停用但保留模型方案 |
| `rules delete <project> <author> <version> --confirm` | 移除规则，保留评审历史 |
| `rules local on/off <local.version> --confirm` | 对所有本地 Git 项目开启或关闭自动评审，取 `rules list` 中 `local.version` |

`passes-json` 是单个 JSON 数组参数，例如 `'[{"reviewer":"astra","model":"gpt-6.3-astra","focus":"all"},{"reviewer":"neon","model":"gemini-4-neon","focus":"all"}]'`。角色为 `astra`、`neon`、`opus`，角色不得重复；每个所选模型均独立执行全面评审（`focus: "all"`，省略或传入旧维度值也会自动归一化为 `"all"`）。

**与单次 `review` 不同，启用规则可能立即触发评审，并在 `canComment: true` 时向平台发评论。** 范围是指定作者在该仓库的当前及后续符合条件的 PR。规则变更会触发服务同步，其他已授权自动化仍会运行。确认范围后可执行 `node --import tsx server/cli.ts rules enable $rule.project $rule.author $rule.version --confirm`，随后用 `rules list` 核对。规则保存成功不代表评审已经完成。

Azure DevOps 可用 `rules azure-add <project> <repository> <mode> <emails> <passes-json> --confirm` 添加尚未创建 PR 的作者。传入已同步的项目 ID、完整仓库标识、当前权限模式、逗号分隔的邮箱（最多 50 个）和模型方案。只接受组织目录中唯一匹配的有效个人账号，按稳定 ID 保存。遇到自己、重复作者、已有规则或身份不明确时整批不保存。该命令仅新增，不会覆盖已有规则。

在「自动化规则」勾选「仅显示自动评审范围」并保存，默认打开「我的评审」。列表、计数、`list review` 与自动评审只包含已开启规则下的开放、已发布 PR，并要求**最近 14 × 24 小时内创建，或当前 PR 有任一提交的提交者时间在此范围内**（含起点）。评论、构建、审批和同步时间不算；待签核也不例外。Azure DevOps 要求 `status=active` 且 `isDraft=false`。重置筛选不会取消此范围。不影响本地 Git 比较、「我的 PR」或「我的任务」。`readyToSignOff` 表示当前版本评审完成、无发现且待人工批准，并非 ADO 投票或构建通过。

创建日期已满足时不额外查询提交。较早的 PR 优先按源和目标提交复用已保存的提交日期，其次离线读取托管 Git 缓存的 `base..head`，缺失时再分页查询平台的 PR 提交记录。每次同步每仓库最多补查 10 个 PR；日期暂时无法核对的旧 PR 不显示或自动评审，并提示待核对数量。

该模式下，Azure DevOps 对他人的 PR 只定期读取分页摘要；打开详情或作业执行时才加载评论和检查，同一 PR 同时加载时共享请求。模型开始评审前和发布前会核对最新提交和发布状态。收到 `Retry-After` 后，同一组织的 REST 请求在指定时间内暂停；HTTP 429 未指定有效等待时间时暂停 60 秒。不会自动重发评论或投票。

## 第一次试用

1. 空工作台可点击「用样例运行一次真实评审」，在数据目录中创建一个小型 Git 样例，调用实际的 Codex CLI。会使用所选模型的额度。这个样例不访问外部代码平台。
2. 在「我的评审」点开结果，查看文件、行号和优先级。工作树页可查看本轮评审差异。打开「Codex 对话」继续提问或追加评审要求。
3. 试自己的代码：在「仓库与凭据 → 添加仓库 → 本地 Git」填仓库根目录。默认比较 `HEAD~1...HEAD`，也能指定分支、提交或已跟踪文件的未提交改动。到「我的评审」点「评审一次」，或在「自动化规则」单独开启本地 Git 自动评审。未跟踪文件不包含在本地差异里。
4. 需要代码实现时，给可信仓库选择「本地修改」，设置验证方式并输入仓库名确认。在「我的任务 → 本地任务」输入要求。查看生成的独立 WT、未提交 Diff 和测试结果。原 checkout 不切分支。

本机 CLI 不等于离线模型。变更、选定的评论、任务和相关会话可能按本机 CLI 配置发送给模型。请只接入允许这样处理的仓库，不要在对话中粘贴凭据。

## 连接远端

在「仓库与凭据 → 添加仓库」输入仓库标识或 HTTPS 地址。**连接范围是整个仓库**，即使粘贴 PR 地址也是如此。GitHub 和 Azure DevOps 在同一连接和账号下可勾选一种或两种用途，在仓库行点铅笔可随时修改：

- **评审他人的 PR**（新连接界面默认勾选）：只读或允许发布评审评论。自动评审还需要按作者开启规则。
  GitHub 和 Azure DevOps 的 PR 评审全程使用英文 Prompt（注入 `.agents/skills/code-review/SKILL.md` 方法论），统一要求模型用英文撰写摘要和建议。发布前检查整批评论的正文（自动跳过反引号或代码块中的代码示例与字面量），若正文仍含中文等非拉丁文字，系统会停止发布并提示重新评审。文件路径保持原样。本地 Git 评审、工作台对话和自己的 PR 维护不受影响。
- **管理我的 PR**：同步自己的 PR，按自动化规则和「我的 PR 与任务权限」验证来评、回复和修复。只读仍可调用模型；只想浏览时先关闭相关自动化。

旧连接默认保留两种用途和原有权限。关闭某项会隐藏对应 PR、停止该项排队和运行中的作业，保留历史及作者规则；重新开启后会按原有规则同步。两项都不需要时暂停仓库。用途不改变本地 Git、ADO Task 或 GitHub Issue 的独立设置。分机使用时可在评审机只勾评审，在开发机只勾管理。

| 平台 | 标识 | 认证 |
| --- | --- | --- |
| GitHub.com | `owner/repo` | 本机 GitHub CLI、Git Credential Manager 或 `REVIEWFLOW_GITHUB_TOKEN` |
| Azure DevOps Services | `组织/项目/仓库` | 本机 `az login`，或 `REVIEWFLOW_ADO_PAT` / `AZURE_DEVOPS_EXT_PAT` |

- Azure DevOps 可直接粘贴 `https://dev.azure.com/组织/项目/_git/仓库` 或 `https://组织.visualstudio.com/项目/_git/仓库`（含旧版 `DefaultCollection` 和 PR 链接）。路径中的 `%20` 会还原为空格。选择发布或修改权限时，请在授权框输入解析后的完整标识，不是原始 URL。
- **按仓库选择 GitHub 账号**：在「仓库与凭据 → 添加仓库 / 编辑 → GitHub 账号与凭据」选择 `@账号 · GitHub CLI` 或 `@账号 · Git Credential Manager`。`gh` 跟随当前账号，`gh:登录名` 与 `gcm:登录名` 固定到指定来源和账号，不切换全局登录。新增账号后点击「刷新账号」。保存已启用仓库的新绑定前会核对实际登录名和仓库读取权限；失败时保留原设置。同步、Git 访问、评论和审批均使用该仓库的绑定；账号失效、身份不符或权限不足时不回退。组织 SSO 和仓库写权限仍需单独授权。「PR 归属标识」仅用于分类，不影响访问身份。
- 如果 GitHub 账号可读取 PR 但不能读取组织团队名称，ReviewFlow 会省略该字段并显示「团队（名称不可见）」，无需扩大权限。仓库本身不可访问时仍会报错。
- 默认身份可以按平台选择；每个项目可单独覆盖。更多账号在启动服务前设置 `REVIEWFLOW_<别名>_TOKEN`（GitHub）或 `REVIEWFLOW_<别名>_PAT`（ADO），别名用大写字母、数字或下划线。重启后在下拉框选变量名。仅保存引用，不要将令牌放进仓库地址、源码或聊天中。Azure CLI 可通过 `REVIEWFLOW_AZURE_TENANT_ID` 指定租户。
- 读取阶段需允许读取仓库代码、PR 和评论。GitHub 还需按需开放 Issues、Checks、提交状态读取；ADO 还需 Build、Work Items 读取。发布评论、投票、推送或建 PR 须有相应平台权限。应用里的设置不会提升平台权限。
- 远端项目的本地目录可以留空，此时按需在数据目录下初始化托管 Git 副本。提供目录时会核对 `origin`。Git 分支和提交内容通过 Git 获取，不在你的日常目录中切换分支。首次获取大型仓库可能需要较长时间。
- 「我的账号标识」通常留空；如果凭据代表服务账号，可填用于 PR 分类的 GitHub 登录名、ADO 用户 ID 或账号名。ADO 工作项查询按所选凭据的 `@Me` 过滤。人工批准始终核对凭据实际代表的账号，不使用显示别名冒充用户。

## 选择评审范围

- **大型 Azure DevOps 仓库**：活跃 PR 超过 600 个时仍同步完整列表。自己的 PR、匹配自动评审规则和已有作业的 PR 同步详情，其余在打开或执行评审时加载完整描述、评论与检查。未加载的检查不参与构建筛选；状态字段缺失按未设置处理。
- **筛选**：「我的评审」可按创建人跨仓库筛选，也可以点击行中的作者名。筛选不会触发评审。GitHub 按账号、ADO 按用户 ID 区分，显示名相同不会互相授权。
- **评审一次**：在详情中点击「评审一次」，或勾选多条后点击 `Review`。全选仅包括当前筛选结果中可评审的项目（一次最多 100 条），跳过草稿、已关闭、处理中或等待答复的项目。已完成的版本可以显式重评。提交时重新检查版本，按队列串行执行；不创建长期规则。
- **持续评审**：从 PR 行或详情点「添加自动评审」，核对仓库和作者后点「添加并开启」。也可在「自动化规则 → 我的评审」先选仓库，再从该仓库同步过的 PR 作者中选择。同步或 Webhook 发现匹配的新 PR、新提交、强推或更换目标分支时，立即撤下旧结论与待批准标识，停止旧版自动评审并把最新版本加入队列。评审结束还会核对远端版本；不一致时丢弃结果、唤醒同步。标题、描述、评论、构建、审批变化和重复事件不重跑。
- **停用与删除**：关闭开关保留规则，删除移除规则。停止相应的排队及运行中的自动评审，不影响手动任务、已完成的评审、审批状态、已发布评论或会话。没有规则时不自动评审。旧版全局开关及未限定仓库的名单不会自动转换为授权。

## 多模型全面评审

新规则和旧规则默认沿用本机 Codex，不会自行启用其他服务。添加规则时选「多模型全面评审」，或在 PR 详情、自动化规则中点击现有规则的模型按钮，可勾选 1–3 个模型。每个所选模型均独立执行完整的全维度评审（功能与边界、安全与信任边界、并发与资源、性能、兼容性与回归、测试充分性），不再按维度分工；旧规则保存的历史维度配置也会自动升级为全面评审。

| CLI | 预设模型 ID | 评审范围 |
| --- | --- | --- |
| Codex | `gpt-6.3-astra` | 全面评审（全部维度） |
| Codex | `gemini-4-neon` | 全面评审（全部维度） |
| Claude Code | `claude-opus-5-5` | 全面评审（全部维度） |

- 预设是传给本机 CLI 的 `--model` 参数，不保证账号或服务支持。Gemini 需要本机 Codex 所配置的服务能路由该模型；Opus 需要安装并登录 Claude Code。可在「配置模型 ID」填写实际别名，不填写命令、网址或密钥。点「测试模型」会在临时空目录中使用内置样例，消耗模型额度，但不发送仓库内容、不触发评审、不保存规则。
- 启用规则后，匹配 PR 的自动评审、手动重评和补充评审使用同一方案。修改模型方案从下一轮生效，不自动重跑已完成的版本。关闭规则后，单次评审回到本机默认 Codex。我的 PR 验证、任务实现、普通对话和本地 Git 评审仍用 Codex。
- 同一版本的各模型并行只读评审。向所选模型提供 PR 元数据、差异、本轮补充以及 `.agents/skills/code-review/SKILL.md` 的全维度评审方法论，不注入工作台的整段对话。Codex 分别按 PR 和模型复用独立线程，可在只读工作树内检查调用方与测试。Claude Code 只评审传入的差异，不开放内置文件和执行工具，不保存 CLI 会话；差异超过 90,000 个字符时明确失败而非截断判定。
- 点 PR 查看每个模型的进度、结论和建议来源。有模型失败或等待回答时不发布、不显示待批准，已完成的分项仍可查看。失败后可更正模型 ID 或取消勾选不可用的模型，再点「重试」重新运行整轮；不会静默换模型。
- 所有分项完成后按仓库权限逐条发布英文评论。每个 finding 独立成帖，不同模型即使提出相同问题也各自保留优先级和讨论串。能匹配到当前差异右侧新增行时发布行内评论，否则发布带文件和行号的独立 PR 评论。不另发汇总，也不拆分已发布的旧评论。中途停止后，仅在发布内容和顺序一致时跳过已确认的评论继续；写入结果不明时先核对平台，不自动重发。
- **评审引擎 · Open Code Review (OCR CLI) 三态开关（`OFF` / `Flight` / `ON`）**：在「自动化规则 → 我的评审」可切换：
  - **关闭 (`off`，默认)**：使用原有原生双/三通道（Codex / Claude Code）。
  - **Flight 对比评估 (`flight`)**：每个 PR 并行运行原生通道（Control，按仓库权限正常发布）与 OCR 通道（Treatment，Shadow 运行**不发布评论**），在 PR 详情「概览 / 历史」和「我的评审」顶部自动汇总耗时、发现数、P1/P2/P3、行内命中率、Token/覆盖率及共识/独有发现。OCR Shadow 失败不会阻塞主流程。
  - **全量开启 (`on`)**：双/三通道全部切换为 `ocr review` 执行并按权限发布英文评论。支持 `low` / `medium` / `high` 深度，以及 `REVIEWFLOW_OCR_BIN`、`REVIEWFLOW_OCR_PROVIDER` 环境变量。
- **远端线程状态同步**：同步 PR 时自动根据 `<!-- reviewflow:... -->` 标记把 GitHub / ADO 上 `Fixed` / `Closed` / `Won't Fix` / `By Design` / `Resolved` 状态回写到 `findings` 与当前轮次历史；远端重新打开线程时自动恢复为未解决。`No findings` 与批量审批仍严格要求模型零发现。

## 自动化权限

「评审权限」单独控制他人 PR 的评审评论和手动批准，不授予改代码权限。下表为自己的 PR 和任务权限，不影响单独设置的评审权限。旧连接未单独设置时沿用原模式：仅发布评论和自动发布允许评审评论。

| 模式 | 回复自己 PR 的评论 | 在 WT 修改代码 | 自动推送 / 建 PR |
| --- | --- | --- | --- |
| 只读评审（默认） | 仅本地建议 | 否 | 否 |
| 仅发布评论 | 是 | 否 | 否 |
| 本地修改 | 仅本地草稿 | 是 | 否 |
| 自动发布 | 是 | 是 | 通过项目测试后 |

**所有模式都不自动批准或合并。** 自动评审只在发现问题且有发布权限时提交评论。`No findings` 表示本轮评审完成且没有发现，不表示测试全绿或已经批准。`Need approval` 表示该版本尚未得到当前账号的批准，其他人的票不能代替你的票。对本地比较、自己的 PR、草稿和未完成评审不显示待批准。

在「我的评审」点「待我批准」可快速筛选。点击绿色 `No findings · 待我批准` 标识直接打开审批预览，核对平台、账号、PR、检查状态与提交。只有点击 `确认 Approve` 才会投票。确认信息单次有效，60 秒超时；提交前复核账号、评审轮次、PR 状态和 HEAD，变化时阻止提交。GitHub 绑定提交 SHA；ADO 的票作用于 PR，投票后还会再次核对 HEAD。未允许远端写入的仓库提供「去原平台批准」。不要使用共享机器人身份代替个人批准。

**批量批准**：在「我的评审」勾选 PR，点「批量 Approve」。每次最多 10 个符合条件的 PR。预览只读核对账号、版本和待签核资格，列出跳过原因；可逐项取消勾选。检查未加载不表示通过。点击「确认批准 N 个 PR」后，按顺序复核并提交个人投票，不合并。每项确认独立、单次有效，60 秒后失效；评审轮次、权限、范围或版本变化时不投票。批量操作不是原子事务，已成功的投票不会因其他项失败而撤回。遇到超时、限流或回执异常，请先核对原平台，不要直接重试。CLI、Skill 和后台任务不会自动批准。

只有你确认可信的仓库才应开启本地修改或自动发布。代码编辑使用独立 WT 和 Codex 的 `workspace-write`，评审与评论判定使用 `read-only`。宿主可以在本机运行所选测试：`node --test`、`npm test`、`python -m pytest`、`cargo test --locked` 或 `dotnet test --no-restore`。多语言仓库可选「自动检测（按改动子项目）」，从改动文件向上查找到仓库根目录，识别同目录或 `tests/` 中的 Python 测试；npm 项目没有测试脚本时使用构建脚本。自动发布未匹配到验证目标时停止。这些测试不是额外的虚拟机沙箱；程序不自动安装项目依赖。依赖缺失时先在对应 WT 准备依赖。验证失败会尝试一次修正，仍失败时不发布。

自己的 PR 在托管工作树中被外部提交后，只有工作树干净、未被保护、分支未变，且原登记提交、当前 HEAD、同步后的 PR 提交依次相同或向前推进时，重试才会自动对齐。未推送的提交、分叉或未确认的改动会保留，不会强制重置。

## 如何处理工作

- **我的评审**：新提交使上一轮结论失效。优先复用该 PR 的干净托管工作树，切到新提交后再评审；不会强制覆盖已有改动。评审结果包含优先级、文件和行号，原 PR 可直接跳转。
- **我的 PR**：读取平台批准人、评论、构建与冲突。验证时提供当前提交、差异、同一评论串的相关答复、检查状态和近期对话。已解决、过期、自身和 ReviewFlow 标记的回复不作为新建议处理。合理建议按权限落地；不采纳时生成解释，只有获授权后才发回原平台。需要产品决策时在工作台提问。点评论下的「只读复核」可在关联会话后再核对一条建议，结论写入对话，不覆盖原判定、修改代码或发布回复。
- **我的任务**：读取分配给你的 ADO Task 与 GitHub Issue。先识别关联 PR 和分支，GitHub Issue 默认使用来源仓库，ADO 可用 `组织/项目/区域` 映射。没有唯一目标时先询问，不猜目录。任务与随后创建的 PR 保留同一会话。远端未授权推送时只保留本地 WT，不伪造 PR 编号。
- **会话**：右上角只索引 ReviewFlow 自己的记录。每个工作项保留一份对话历史，读写权限不同的 Codex 线程分别保存和恢复。
- **复用原开发会话**：同仓库的「我的 PR」详情可选「关联 Codex 会话」。通过本地 `codex app-server` 查找近期同仓库、同分支或同提交的会话，也可输入会话 ID。查找不请求对话正文。确认关联后，后续验证和只读问答会通过 `codex exec resume` 追加到原线程，请不要在其他窗口同时操作。只复用来源和 HEAD 都匹配且干净的工作树（如果检出了分支，分支也必须匹配）；若无法复用则在历史中说明，回退到隔离会话和托管 WT。修复始终使用隔离的可写 WT，不在个人目录运行测试、提交或推送。解除关联不会删除原会话或目录，也不会重跑已处理的评论。
- **工作树**：在「仓库与凭据」设置统一的根目录，默认 `~/.codex/worktrees`。新目录仅影响后续分配，已有 WT 继续使用原路径。只通过登记记录和 Git 核对后回收，跳过脏目录、未确认推送的提交及执行中的任务；不使用强制清理。回收 WT 不删除源仓库或会话。

## 事件和运行参数

默认每 180 秒同步，界面可改为 30–86400 秒。无需公网回调就能使用。可选的 Webhook 只触发合并后的重新拉取，不把事件体当作命令或最终状态。

| 变量 | 作用 |
| --- | --- |
| `REVIEWFLOW_HOME` | 本地数据目录，默认 `~/.reviewflow`，重启后生效 |
| `REVIEWFLOW_PORT` | 服务端口，默认 `5173` |
| `REVIEWFLOW_CODEX_BIN` | `codex` 不在 PATH 时填可执行文件绝对路径 |
| `REVIEWFLOW_MODEL` | 默认 Codex 模型；未设置时采用本机配置。多模型评审优先使用每个角色指定的模型 ID |
| `REVIEWFLOW_CLAUDE_BIN` | 需要 Claude Code 且 `claude` 不在 PATH 时，填可执行文件绝对路径 |
| `REVIEWFLOW_OCR_BIN` | 需要 OCR CLI 且 `ocr` 不在 PATH 时，填可执行文件绝对路径 |
| `REVIEWFLOW_OCR_PROVIDER` | 可选覆盖 OCR CLI 使用的 provider 名称（默认沿用本机 `ocr config`） |
| `REVIEWFLOW_GITHUB_WEBHOOK_SECRET` | 启用 `POST /hooks/github`，验证 GitHub HMAC-SHA256 |
| `REVIEWFLOW_ADO_WEBHOOK_SECRET` | 启用 `POST /hooks/azure`，Basic 用户名 `reviewflow`，密码为该变量 |

如需外部 Webhook，使用受管 HTTPS 代理，只转发对应的 `/hooks/` 路径，保留原始请求体及认证头，后端 Host 设为 `127.0.0.1:5173`（或实际端口）。不要将前端、开发服务器、`/api/` 或数据库暴露到公网。

SQLite 内嵌在 Node 中，无需单独部署数据库。`reviewflow.sqlite` 保存项目、规则、版本去重键、队列、会话、评论、发布回执及 WT 关联。内容包含代码评审信息，请保护本地数据目录。备份前先停止服务，再复制完整目录。服务中断时执行中的作业标记为中断，不盲目重放不确定的外部操作；检查后可重试。如远端写入回执不明，先到原平台核对。托管的本地改动未经确认不会被清理。

## 测试

```powershell
npm run check
npm test
npm run test:codex
```

`npm test` 不需要登录远端，覆盖 SQLite 恢复、真实临时 Git 仓库、队列、授权、评论、HTTP、模拟平台契约和人工审批。发布测试的接收端是临时本地 Git 仓库，不向真实平台投票或推送。`npm run test:codex` 会调用已登录的本机 Codex，消耗模型额度；用临时样例验证评审、续聊、评论判定、代码改动与回归测试。模型输出不完全确定，真实项目仍需按自身权限和 CI 做验收。

演示头像来自 Unsplash，原图 ID 保留在文件名中。平台图标来自 Simple Icons，界面图标为 Lucide，拉丁字体为 Inter。
