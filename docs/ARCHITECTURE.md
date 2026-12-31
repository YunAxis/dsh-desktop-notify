# 架构

本文描述 v3 的当前结构与约束，不记录历史方案。适用版本：3.0.x。

## 目标与边界

dsh-desktop-notify 是运行在 DSH 中的通知插件。它订阅宿主会话事件，把通知投递到浏览器或操作系统，并在点击后尽可能把用户带回目标会话；没有活动页面时受平台能力限制。

非目标：

- 不做浏览器扩展，也不承诺任意浏览器通知都能抬起窗口。
- 不伪造 Windows 前台权。
- 不在插件内维护会话数据库；通知状态以 DSH 事件与页面连接为准。

## 分层

```text
shared <- domain <- host <- src/index.ts
shared <- client
```

| 目录                | 职责                                           | 允许依赖                                      | 禁止                       |
| ------------------- | ---------------------------------------------- | --------------------------------------------- | -------------------------- |
| `src/shared`        | 双端共用契约：目标四态、线格式、ID、错误体     | 标准库                                        | `node:*`、DOM、三方包      |
| `src/domain`        | 纯策略：激活计划、静默判定、选页、lane 决策    | `shared`                                      | IO、框架、三方包           |
| `src/host`          | 宿主编排、DSH 事件订阅、令牌、页面注册表、账本 | `domain`、`shared`、DSH API、`node:*`、zod    | `client`                   |
| `src/host/routes`   | HTTP/SSE 端点，只做协议编解码与调用编排        | `host` 服务                                   | 业务规则                   |
| `src/host/native`   | Windows Toast、Linux D-Bus 与平台选择          | `shared`、后端端口、`node:*`                  | 编排层                     |
| `src/client`        | 浏览器半区：在线状态、SSE、通知呈现、导航      | `shared`、DOM、DSH 客户端服务                 | `host`、`domain`、`node:*` |

`scripts/check-layers.mjs` 在 `npm run check:arch` 中执行同一张表。新增层或例外必须先改表与本文，再改代码。

## 双线通知

一次通知在发送前只决定一次 lane：

| 运行时  | 条件                         | lane                                                           |
| ------- | ---------------------------- | -------------------------------------------------------------- |
| web     | `browser` 开且存在未静默的可投递页 | browser：SSE 到一个页面；Service Worker 仅呈现后备 |
| desktop | `browser` 开且存在未静默的可投递页 | browser：页面级 Notification，点击由接收页面处理 |
| 任意    | `browser` 关或没有可投递页，且监听、公开入口均为回环并未观察到远程访问 | native：宿主原生开关允许且后端可用时显示；本地 Desktop 可按聚焦静默 |
| 任意    | `browser` 关或没有可投递页，且已观察到远程、入口非回环或尚不能确定 | blocked：不探测原生后端，不签发原生点击令牌，不向宿主系统投递 |
| 任意    | 可投递的接收端都静默，或 Desktop 本地原生静默 | silent，不改走其他通道 |

宿主按 SSE 与 presence 请求的运输判定是否直连本机：回环套接字、回环 authority、已提供的 Origin 也是回环，且没有转发标记。非回环、代理标记或不能确认的连接都按远程处理。标准授权仍由 DSH 决定；这些信号不证明物理设备或人的身份。无转发标记并改写成本机 authority 的代理、SSH 隧道等可呈现为本地等价传输，需在部署层约束。任一远程观测在当前插件实例内保留一位信号，断连、闲置清理、同一 owner 或新增本地页面都不会解除。仅本地访问保持原生后备；仅远程或混合访问可以投递合格浏览器，但没有合格浏览器时不会选择宿主原生。没有页面时，仅在监听和公开入口均确定为回环且未观察到远程的实例保留原生路径。原生探测完成后、调用后端显示前再次检查这条边界、插件卸载状态、原生开关及本次通知对应的类型、API 或联动开关。等待期间失去投递资格的通知不再显示，也不改投浏览器。未运行通知客户端的访问无法通过这条数据面观测，回环部署仍须避免未标记的公网或局域网转发。

SSE 页按本地或远程运输范围、当前浏览器配置与站点的随机接收端 ID 分组。无 ID 的旧客户端或存储不可用的页面只代表自己；不按 IP、MAC 或 User-Agent 合并。`session` 和 `tab` 静默只在启用聚焦门控的接收端内生效；浏览器未授权、主动关闭或连接不安全不会挡住其他接收端。浏览器路线先排除已静默分组，再按点击可信度、近期聚焦和用户活动选一个页面。点击可信度只用于排序，不证明实际跳转或前台。同一授权配置档案的浏览器接收共享事件，接收端分组不是用户级访问控制。

桌面端不注册 Service Worker。页面级 Notification 的点击留在 Electron 的 `dsh-app://app` 页面。关窗时 Electron 可以只隐藏窗口；页面请求 `POST /dnotify/raise` 恢复主窗口，再定位会话。Windows helper 按还原矩形比较最小化窗口，只对最小化窗口执行 `SW_RESTORE`，只有隐藏时才显示；检查前台进程、可见性和最小化状态，失败回退 `dsh://open`。其他平台直接使用该入口。

Windows 本机桌面运行时选中 Desktop 接收端或原生后备、目标是会话且原生通道开启时，优先使用独立身份 `YunAxis.DSH.DesktopNotify`。先核验本地部署、持久存储、桌面协议及组件注册，在签发后复查静默和接收端。显示前准备失败可走原有路径；已尝试显示时不再跨通道重发。旧身份的 `dsh://open` 仅抬窗，不携带会话参数。

持久通知的 `launch` 是一次性票据摘要。Windows 按用户启动本地 COM 组件，将相应票据原子发布为 `.pending` 后调用固定的 `dsh://open`。宿主用文件事件、启动扫描与桌面连接上报接收点击，等待本机 Desktop 页面，2 分钟后放弃。优先最新有效点击，向同一点击最多投递四次 `navigate`，不再发通知。客户端等会话和工作区列表就绪，只调用一次 `openSession`，核对主视图持有及会话打开状态后回执，15 秒未就绪则报 `not-ready`。同一点击的后续投递只重发已缓存回执。点击处理不依赖上次启动的端口。

Linux D-Bus 的 `ActionInvoked` 回调宿主；Desktop 的原生激活只向通过回环上报的 Desktop 渲染器发送 `navigate`。Web 运行时的 Windows 原生点击通过 `/dnotify/click` 将系统打开的标签重定向到目标，Linux 原生点击由宿主启动目标深链；两者都不向其他浏览器或设备派发 `navigate`。`/dnotify/click` 在 Desktop 返回 `desktop-unsupported`；`/dnotify/activate` 是旧协议入口。深链不携带 DSH 登录凭据。

Windows 原生展示要求 AUMID 可用；兼容协议 `dsh-notify:` 注册失败不阻断展示。`/status` 报告 `identity`、`setting`、`launch` 与最近的失败阶段。激活 URL 无法表示或已知 `dsh://open` 不可用时，Toast 仍可显示，但没有可点击目标。协议的注册与注销在进程内串行执行。固定 PowerShell 脚本经 UTF-8 标准输入接收期望命令；注册后直接核对原始 `REG_SZ` 值，不解析 `reg.exe` 的本地化回读文本；注销前逐字核对原始 `Owner` 和命令值，缺失、不匹配或无法验证时不删除。注册与注销使用同一命令表示，普通 Unicode 和单引号路径保持原样，双引号、`%` 或控制字符路径不进入注册。只有最终点击目标为 HTTP 回环 `/dnotify/click` 时才更新 `activate-port`，其他通知不改变记录，已显示的通知仍可使用原端口。端口写入按更新代次串行化，旧写入失败不会取消更新的值，同一值失败后下次请求会重试，关闭会取消尚未开始的写入并等待在途写入。

`plugins.bundle.config` 配置区从状态指示开始，依次显示宿主配置、当前浏览器配置、逐项通知配置。插件是否加载由插件页顶部的原生开关控制。宿主配置字段为 volatile，`parseConfig` 返回 getter，编排每次投递读取最新值；`browser=false` 只移除浏览器候选，不能越过本地边界，`native=false` 禁用原生。调试、对外 API、主动联动均为宿主开关。逐项配置保存在授权用户的 DSH profile，沿用 `types: [{ kind, enabled, silence }]` 和 v2 兼容归一；同一所有者档案内共享，而非按自然人识别。启动简报固定 `never`、不可选择；持久终端为独立类型。当前浏览器通知开关与聚焦总门控独立保存在站点的浏览器配置中。同源标签监听 `storage` 重读已提交值；写入失败时只在当前页生效并提示，不改宿主账号配置或浏览器权限。

插件页的样式由 `src/client/styles.ts` 注入一张 `[data-ddn-ui]` 作用域的样式表，只使用 DSH 主题 token（带 fallback），不依赖 `dsh-claude-style`。开关用 transform 移动圆钮，按钮与下拉菜单有 hover/active/focus-visible/disabled 状态，`prefers-reduced-motion` 关闭位移；静默档是自定义 listbox，支持方向键、Home/End、Enter/Escape 和外部点击关闭。

通知正文沿用 v2 的 `workspace/session:detail`：`sessionTitle` 来自 DSH 的 `sessionTitle` 服务，workspace 取会话 `header.cwd` 的 basename；两者都取不到时正文只保留 detail，不使用字面量“会话”。子代理（`header.origin === 'subagent'`）沿 `header.parentSession` 回溯到顶层会话作为点击目标；分叉会话保留自身标题、工作区与点击目标，不按母会话上报。启动简报的点击目标是 `page:plugins`，持久终端沿用开启它的会话。启动简报只统计 profile 安装的 bundle 行。开启「主动联动」（`activeIntegrations`）且市场启用时，可以追加可升级数；市场提供“一直不提醒”快照时扣除对应插件，快照不可用则使用公开摘要的计数。`activeIntegrations` 是宿主级通用总开关，控制所有由桌面通知接入的可选跨插件联动，包括主动查询和联动信号产生的提醒。可选联动在发起查询和投递前读取当前值；它不控制 DSH 自身事件或对外通知服务的准入。

Ralph 循环和时间线使用各自的逐项开关和静默档，不受 `activeIntegrations` 控制。Ralph 以工具调用和工作流事件关联开始、每轮结束和最终结果，不从工作流名称、子代理标签或模型文本猜测；循环结果区分完成、阻塞、轮次用尽、失败和取消。时间线以实际写入的任务树及成功的更新结果判断状态变化，忽略周期报告、历史回放和仅修改文字的任务更新；同一次更新的多项状态变化合为一条通知，最多列出三项，优先保留阻塞项并按原顺序展示。任务树完成时只显示整树完成，不重复列出末次完成的任务。

跨插件联动通知不新增逐项配置。ChatGPT 重登提醒只在对应凭据记录或引用变动后，通过一个已认证、支持核验的通知连接询问账号插件的现有状态。同步时序允许一次延时复查；没有连接、回执过期或状态无法确认时不补发，不常驻轮询。只有账号插件明确报告登录失效或绑定的登录资料已丢失才提醒。同一次失效在宿主进程内只报一次，不做聚焦静默；手动解绑、尚未登录和暂时性故障不提醒。`chatgpt-check` 不进入背压队列；`POST /dnotify/chatgpt-relogin-report` 要求已认证所有者、同源请求与客户端头，只接受同一存活连接持有的限时一次性编号。回执只包含校验编号、页面、失效代码及同步时间，不读取或转发凭据。重登提醒在客户端通过 `pluginNavigation.openBundle('dsh-chatgpt-sub')` 打开该插件详情，缺少详情接口或调用报错时回退到插件列表。此固定目标不对外开放；Windows Desktop 的原生通知仍只抬窗。

原生通知沿用 `assets/deepseek-whale.png`（Windows 用 `appLogoOverride`，Linux 用 `app_icon`）并请求系统提示音。DSH 正常关闭时，只对已使用的旧 `DSH` 身份调用 `ToastNotificationManager.History.Clear`（3 秒上限），通过 `bye: shutdown` 关闭页面级与 Service Worker 通知。桌面会话专用身份的通知及未消费票据跨重启保留，签发有效期最长 72 小时，保留最近 128 项，系统可提前清除通知。显式卸载路由负责注销自有身份和清理票据。被引用到正文的模型输出会先去掉 Markdown 标记，再取首段。

插件页将「当前浏览器配置」的权限与「宿主配置」分开。每个页面共享一个事件驱动的权限观察器；`PermissionStatus.change`、返回页面与获得焦点时重读浏览器实际权限。用户手势才可申请授权；同时申请只启动一次。同一页面最多一个提示弹窗，权限变化原位更新；同一来源和浏览器配置的关闭提示选择在 24 小时内共享并随 live 状态变化失效，不作为授权证据。局域网 HTTP 上报为 `insecure`，不申请权限、不注册工作线程。

Windows Firefox 的已验证组合中，`alerts.useSystemBackend.windows.notificationserver.enabled=false` 使点击回到页面并跳转会话，但不能依赖原有的前台权传递。读取宿主默认 Firefox 配置不能证明当前浏览器实例的点击能力；Windows Firefox 仍可按实时权限显示通知，但 `clickReady=false`，同等可用时优先其他浏览器。

宿主向已打开的页面切换会话时发送 SSE `navigate` 帧，而不是再发一条 `deliver`；页面因此不会为一次点击弹出第二条通知。

一条事件不会跨 lane 补发。浏览器线写入 SSE 成功即视为送达；写入失败按 `dropped` 计数并记日志，不用第二条原生通知掩盖。

Web 的服务工作线程后备使用 `/dnotify/` 专用作用域，不接管 DSH 根页面。页面只接收经当前注册确认的工作线程消息；旧版根作用域注册不会被新版自动修改或移除。所有标签页关闭后没有 SSE，工作线程不接收新通知；若已显示的持久通知还收到 `notificationclick`，可尝试 `Clients.openWindow` 打开一个 DSH 目标，不能恢复完整浏览器会话。上报协议为兼容旧宿主保留 pathname，不上传查询串和片段。新宿主不保存 pathname。

### 点击结果的归属

- 页面级通知的点击在页面任务里执行，页面 ack `navigated` 或失败原因，入口记为 `browser-page`。
- Service Worker 只在页面通知不可用时兜底，且只在无法交付时 ack：`focus-failed`、`no-window`、`open-failed`；成功交给页面后由页面 ack。
- 浏览器入口的 ack 必须携带本进程实际投递给浏览器页面的 `deliveryId`；未签发、所属宿主进程已重启或已被容量淘汰的 `deliveryId` 被忽略且不写账本，同一 `clickId` 的重复回报保持幂等。`deliveryId` 只在 SSE 响应接受该帧后登记：立即写入立即登记，背压排队在排空后实际写入时登记，排队期间连接关闭被丢弃的帧不登记；因此投递 `sent` 不代表已经签发，未写入的排队帧不能用于回报。登记仅有界保存在宿主进程内存中（最多 4096 条，超出时淘汰最旧签发的记录，重新登记会刷新位置），不按时间过期，重启即清空。
- `/click` 与 `/activate` 的投递结果由路由写入账本（入口分别记为 `http` 与 `protocol`），同时增加点击计数；页面 ack 只覆盖浏览器入口。
- 窗口恢复不等于前台：Firefox 的 `alerts.useSystemBackend.windows.notificationserver.enabled=false` 时点击能回到页面，但 Windows 不授予浏览器前台权，窗口可能仍被其他应用盖住；改为 `true` 会让点击不再回到页面。插件固定要求 `false`，接受该边界，不伪造前台权。

## 点击与鉴权

- `/dnotify/click` 与 `/dnotify/activate` 是 OS 入口，使用 HMAC 能力令牌：`ddn1.<payload>.<signature>`，绑定目标、受众、过期时间与随机 `jti`。令牌一次性：激活前占用 `jti`，第二次请求返回 409 `token-reused`；只有可以证明没有产生任何用户可见效果的失败才归还预留（例如页面断开且不会继续导航、系统启动器在进入子进程前明确失败）；已经抬起桌面窗口、仍会 302 导航、启动器超时或非零退出、启动器子进程产生后报错（`launch-error`）、激活过程抛出异常等结果不确定的情况不归还。Linux D-Bus 的异步激活在结果确认可重试前保留通知 id 映射。`/click` 与 `/activate` 先验证令牌签名与时效；只有无效令牌计入来源地址的共享请求预算，有效令牌不占用该预算。有效令牌在原子预留 `jti` 前先扣每个令牌单独的尝试预算；被限流的请求不写 `consumed.jsonl`、不归还也不占用预留，也不触发任何激活副作用。预留写入与令牌密钥同目录的 `consumed.jsonl`（0600，追加并 fsync）；压缩日志同样先 fsync 临时文件、原子替换并 fsync 父目录，替换失败不删除旧日志并进入 fail-closed。重启时先移除不完整尾记录，再接收新追加；完整坏行拒绝写入。重启后重放仍被拒；加载时清理过期记录，达到 4096 条有效预留或日志不可读写时按 fail-closed 返回 503，不淘汰仍有效的记录。
- `/dnotify/firefox-pref` 是 owner-only 数据路由：客户端只发送 `status`/`set`/`revert`（可带 `restart` 与同源 `reopenUrl`），宿主根据本机索引选择 Firefox 配置，并仅在选中配置的 `user.js` 中维护带标记的 `user_pref` 块；不接受客户端路径，不修改其它行。`set` 写入 `false`，`revert` 写回 `true`。该行只在 Windows Firefox 显示。只有判为直连本机时才查找、写入或重启宿主的 Firefox；远程只得到手动说明。profile 目录先解析真实路径，再与解析后的 Firefox 根比较；指向根外的 junction 或符号链接不成为写入目标；`profiles.ini` 是主索引；只有它没有 `[General] Version` 且没有安装节时，才尝试从 `installs.ini` 恢复旧版改写后丢失的安装记录；备份缺失不阻断传统默认选择，备份存在但无法读取时不猜选。安装节的空 `Default=` 表示尚未选择默认；默认目录缺失、不是目录、无法解析或未列入主索引时，也返回 `default-profile-unavailable`，不回退到别的配置。没有安装默认声明时，才按 `ProfileN Default=1` 和最近使用时间选择配置；标记为默认却缺少路径的条目不回退。声明的默认目录位于 Firefox 根外时返回 `default-profile-outside-root`，不改写其它配置。Windows 上先枚举并校验全部 Firefox（`firefox.exe`）进程：所有进程必须能验证为同一条现存的绝对 `firefox.exe` 路径，无法验证或存在不同路径时拒绝自动关闭；对已验证进程的可见 Firefox 窗口复核 PID/TID 后投递 `WM_CLOSE`，在统一期限内等待所有 Firefox 进程退出并复查（正常启动不带 `-profile`/`-P`，旧进程不退出会沿用旧配置）。窗口不响应或进程未退出时报告失败，不强杀。重启使用同一份 exe、`-new-instance` 与本次写入的 profile，最多用 `-new-tab` 打开一个已配置同源的 DSH 根路径，不携带查询串或片段，不修改 Firefox 会话恢复设置。写入 `user.js` 时删除块外所有同名 `user_pref` 行，使标记块成为最后一条赋值。其它平台不扫描 profile。`user.js` 不存在时创建，profile 目录不存在时不猜路径；超过读取上限、符号链接或不可读时拒绝写入，符号链接的目标仍会被读取用于显示当前值。
- 宿主只在开启「主动联动」、启用启动简报且仍需市场数据时，在认证 SSE 的 `hello` 首帧带上 `startupMarket: true`。页面仅在收到这个标志后读取同源市场；缺少标志时不查询，重叠请求在同页合并。两次尝试共享 7 秒预算，失败则上报 `null`。`/dnotify/startup-report` 只接收可升级数；宿主处理上报和生成简报时再次检查开关，关闭时不使用计数。清单结算后最多等第一个页面 5 秒（供浏览器通知或市场读取），页面连接后最多等市场 8 秒。主动联动关闭时不等待市场；如果启用了浏览器通道，仍可等待页面接收基础简报。仅建立 SSE 不代表具备通知权限，基础简报可在最初的 5 秒窗口内等待合格接收端上报。等待依赖连接、上报事件和可取消的截止计时，不轮询。已经发出的简报不会因重连或重新开启开关而补发。
- 页面 presence 分别上报 `permission`、`browserReady`、`clickReady`、浏览器开关 `browserEnabled`、焦点总门控 `focusGateEnabled` 和可选的 `receiverId`；省略 `browserEnabled` 按开启处理，省略 `focusGateEnabled` 继承实时宿主默认。显式真或假均覆盖默认。页面区分两种时钟：`lastSeenMs`（在线，决定能否投递）与 `attentionMs`（最近一次用户事件，决定静默）。`attentionMs` 在首个真实上报前为 `null`：SSE 先连上、或首个上报只是 `beat` 时，都不代表有人看过页面，静默窗口不会因此打开。Desktop 与 Web 使用同一浏览器选页规则：需要 SSE、在线、当前浏览器开关开启、授权及就绪。Web 页面显示失败时在本浏览器尝试 Service Worker；仍无法显示时上报 `browserReady=false`，Desktop 不尝试工作线程。60 秒后重新上报可参与后续投递，不重发该条通知。远程访问下后续事件没有合格页面时也不得回退到宿主。当前浏览器关闭后立即刷新上报，呈现前及工作线程等待就绪后再检查开关。页面收到 SSE keepalive 注释时按距上次上报的时间决定是否回一次 `beat`（最多每 `presenceBeatMs` 一次），因此闲置页面不会被判为过期；`beat` 只刷新在线，不刷新 `attentionMs`；权限、兼容性和接收端分组变化也不算新的聚焦。`/status` 报告页面访问类别、权限和就绪/开关状态，并以 `nativeFallbackBlocked` 标记远程观测或部署入口不符合原生后备条件，不含稳定接收端 ID 或网络地址。键入、单击、滚轮与滚动只写一个“有输入”标志位，下一次 keepalive 回答就按用户事件上报，读长回复时静默窗口不会失效，也不产生额外请求。宿主在报告回复里发现该页面没有 SSE 流时返回 `stream: 'reconnect'`，页面据此重建连接。客户端在宿主 `bye(shutdown)` 后按 1s、2s、5s、10s、30s、60s 的阶梯持续重试（`online` 或标签可见时立即重试，收到真实投递才清零）；连接建立后没有流量就断开时也按阶梯退避，不热循环；读取流 60 秒收不到任何字节（含 `: ping`）即主动 abort 并重连，半开连接不会让恢复路径永久失效。Service Worker 注册失败按 1 秒起、每次翻倍、上限 30 秒的阶梯重试，`online` 时立即重试并重置阶梯，页面 dispose 时取消待触发的定时器并移除监听。宿主不把默认 Firefox 配置当作当前接收端的权限或点击验证，也不因本地拒绝关闭宿主级浏览器开关。
- `/dnotify/raise` 是 owner-only 数据路由：桌面窗口未聚焦或页面隐藏时，客户端发送空 POST。Windows 宿主运行固定 PowerShell 脚本，按父进程找到最大的 `Chrome_WidgetWin_1` 窗口。仅当窗口已最小化时才执行 `SW_RESTORE`；隐藏但未最小化时用 `SW_SHOW` 显示；可见且未最小化时只请求前台焦点，保留全屏、最大化或普通窗口状态。其他平台打开固定 `dsh://open`。不接收载荷、不接受客户端 URL，web 宿主返回 204 no-op，失败不阻断页面自身的 `openSession`。
- 数据路由要求有效的 DSH owner Peer、同源来源与路由规定的客户端头；Peer 撤销会关闭已有 SSE。同源比较接受宿主监听 origin 与 DSH WebApp 对外公告的 origin（`webApp.getAdvertisedUrl`，回退 `webStartup.publicUrl` 或绑定 origin）；反向代理必须保留 Host，或用 DSH 的 `--public-url`/`--trusted-host` 配置公开 origin。本机写路由把任何 `Forwarded`/`X-Real-IP`/`X-Forwarded-*` 头都视为远程；SSH 隧道与不写头的最小代理在协议层仍是本机等价，需要在部署上限制。所有 `/dnotify` 路由与客户端端点都按 origin 根路径注册和请求；DSH Web 必须直接挂在根路径，带前缀的反向代理部署不在支持范围内（挂载前缀会让 SSE、ack、report、SW 一起 404）。DSH 0.2.2-rc.2 起路由的 `auth` 由宿主的 `webserver/authorize` 在 handler 之前裁决；0.2.2-rc.1 没有该参数，因此兼容下限是 `0.2.2-rc.2`。`0.4.0-rc.1` 保留该鉴权事件、路由 `auth` 和传给处理器的可选 `PeerScope`。guard 另外拒绝“required 但没有 Peer”的请求。
- 自检按 `includePrerelease` 解析 `>=0.2.2-rc.2 <=0.3.1 || 0.4.0-rc.1`，不将整个 0.4 系列视为兼容。Cordis 事件监听器仅使用对象形式的选项。
- 令牌密钥只存在宿主状态目录，权限 0600；不写入日志、通知或账本。读取时先 `lstat` 拒绝符号链接与非普通文件，再按描述符比对设备/文件标识与硬链接数；POSIX 上校验属主与 0600 权限，状态目录先校验，暴露给组或其他用户的旧密钥直接轮换，不能通过收权限恢复可信状态。
- 所有内部目标都使用同一个无状态的深链构造器：保留 DSH 对外公告的 origin（回退监听 origin）和目标片段，不保留查询串、旧片段或用户信息。已认证页面仍可通过 SSE 切换；新标签或系统启动的浏览器没有有效会话时，由 DSH 认证，不自动登录。`/status.entryUrl` 保留为 `false` 以兼容旧读者，`selfCheck` 的 `entry-url` 检查报告可用的浏览器 origin。
- SSE 重连使旧登记失效，客户端以 `reportAfter` 标明连接前已发出的上报序号。宿主忽略不高于该序号的上报。分组改变时心跳不继承旧接收端的焦点。宿主复用只读投递快照，登记、连接或默认值变化时失效，在线和焦点时效按每次投递计算。
- 页面上报回执返回本页来源、原生后备状态和宿主默认门控，不含地址或其他页的信息。新连接或页面恢复接收资格后，收到有效登记回执才显示浏览器就绪。断流或丢失回执保留来源和宿主默认，清除原生可用性。原生状态查询只读最近探测与显示结果，不运行平台后端。

协议细节在实现阶段进入 `src/shared` 与路由测试，本文只固定边界。

## 对外 API

`src/host/api.ts` 实现 `desktopNotify`，插件入口在 `apply` 的单个 effect 内用 `ctx.provide` 注册并随卸载撤回。服务只做 v2 载荷归一、API 开关、去重窗口与 `notifier.enqueue` 调用；lane、静默、原生可用性与点击目标仍由既有模块决定。`push` 使用会话门控，`pushAlways` 使用 `never` 静默并跳过 1.5 秒去重窗口，两者都受插件页「对外 API」开关约束。失败不占用去重窗口，返回稳定错误码而不是后端文本。该服务不新增 HTTP 路由，也不接受网络调用；外部 intent 的 kind 固定为 `external`，不进入逐项通知配置。完整契约见 [API.md](API.md)。

## 数据所有权

| 事实                             | 唯一写者         |
| -------------------------------- | ---------------- |
| 页面在线、聚焦、当前会话、运行时 | 页面注册表       |
| 一次投递的 deliveryId 与目标     | 通知编排         |
| 点击的准入与执行结果             | 点击执行器与账本 |
| 令牌密钥                         | 令牌服务         |
| 通知文本                         | domain 通知模型  |
| 对外 API 的载荷归一与去重        | API 适配器       |
| Firefox `user.js` 托管块         | Firefox 偏好管理器 |
| 启动简报计数与发送时机           | 启动简报 reporter |
| 持久终端开始/终止与标签          | 会话事件跟踪器   |

## 不变量

1. 每条路由显式声明鉴权策略；未知路径拒绝。
2. 一次事件只产生一条 lane，不跨 lane 补发。
3. Web 原生点击只打开目标，不向任意已连接页面广播；Desktop 原生激活只在宿主自己的 Desktop 范围导航。
4. 所有集合有上限，所有出站调用有超时。
5. `src` 不使用轮询：`setInterval` 为零，定时器均为可取消的单次定时器；presence 心跳由 SSE keepalive 驱动，不新增定时器。
6. domain 不依赖 IO、框架或三方包。
7. 日志与账本不包含令牌、Cookie 或通知正文。
8. 桌面端不注册 Service Worker。Windows 的持久会话入口独立于 Web 点击 URL，Linux D-Bus 的 `ActionInvoked` 直接回调宿主。`/click` 在桌面端返回 `desktop-unsupported`。
9. 对外 API 只经 `notifier.enqueue` 投递，不新增第二条通道或重试路径。
10. OS 入口令牌一次性；重放不产生第二次激活。Windows Toast 的 helper 进程有并发与排队上限；超时但未确认退出时，暂停启动后继进程。Linux 通知服务换代时失效其旧点击映射。

## 规模与预算

本插件是单进程、单实例的 DSH 宿主插件。多个宿主进程共享同一通知状态目录不在支持范围内。下表是设计预算：

| 指标 | 预算 |
| --- | --- |
| 同时在线的 DSH 页面 | 1–3，硬上限 64 |
| 通知事件 | 常态 < 10/min，峰值 100/min |
| 点击 | < 1/s |
| 事件到通知 API 调用 | p99 < 100ms |
| 浏览器点击到会话切换 | p99 < 1s |
| 宿主常驻内存 | < 30MB |
| 每页面 SSE 队列 | ≤16 条，连续 60 秒不排空则释放连接 |
| 页面 presence 心跳 | ≤1 次/分钟/页面，仅在有 SSE 流时 |
| 同时运行的 Toast helper | 3 并发，8 排队，等待上限 5s |
| 点击诊断账本 | 活动文件与 5 个轮转副本，每个 ≤1 MiB；最多 64 条待写，停用等待 ≤500ms |
| 启动自检 | < 50ms |

队列、注册表、账本与缓存设有上限。密钥状态退化时，诊断账本只保留内存尾部，不写盘。点击诊断丢写增加 `ledgerDropped` 并产生限频 `click.ledger-dropped` 日志，不改变点击结果。浏览器 SSE 要求 `text/event-stream`，首次响应限时 1.5 秒，单帧最大 32 KiB；读失败后释放 reader，复用现有重连退避。通知摘要最多检查前 128 个内容块、保留 600 个 Unicode 码点。对两个已执行 `npm run build` 的副本，`node scripts/measure-notification-preview.mjs <基线目录> <候选目录>` 比较同一组合成摘要处理样本，不测量实际通知延迟。

## 失效与降级

| 失效 | 用户可见结果 | 降级动作 |
| --- | --- | --- |
| 页面 SSE 断开 | 后续事件可选其他合格浏览器；只有未观察到远程访问才可能走宿主原生 | 连接 close 事件从注册表移除；曾经持过流的页面在下一次 presence 上报时收到 `stream: 'reconnect'` 并重建连接，不引入定时器 |
| 浏览器通知权限被拒或局域网 HTTP | 当前浏览器不可投递 | 分别诊断拒绝和 `insecure`；不影响其他浏览器，远程不改走宿主原生 |
| 页面超过 2 分钟没有用户事件 | 聚焦静默不再生效 | 过期用户事件不作为“用户在看”的证据；键入/点击/滚轮/滚动只写标志位，随下一次心跳上报，心跳本身不延长这个窗口 |
| 浏览器窗口最小化/被遮挡 | 点击恢复窗口，可能仍不置顶 | Firefox 需保持 `notificationserver` pref=false 才能收到点击；Windows 不授予浏览器前台权时只恢复不置顶，不伪造前台权 |
| 原生后端不可用 | 无系统通知 | Linux 首次原生投递时探测，失败后 60 秒内不重复探测；Windows 首次原生投递先探测通知设置，确定不可用（设置禁用、身份失败、helper 缺失）即丢弃，只有瞬时探测失败才尝试一次 `show`；`show` 自身校验 AUMID 身份，无法表示点击 URL 时降级为无点击 Toast 并记 activation 失败；`/status` 反映最近一次可用性 |
| 点击协议缺失 | 通知照常显示，点击走 launch 兜底 | Windows 原生后端在后台注册 AUMID 与协议；协议注册失败不阻断无按钮通知，`/status` 的 `click` 报告 `failed` 与失败阶段 |
| 桌面协议未注册 | 点击无法抬窗 | Windows 原生 `show` 发现 `launch` 为 `unavailable` 时省略激活 URL，Toast 作为无点击展示；`/activate` 的 raise 失败按 `open-failed` 记入账本，不打开浏览器标签 |
| 令牌密钥不可写 | 重启后旧通知点击失效 | 临时密钥启动并标 degraded；不阻断新通知 |
| SSE 队列满 | 拒绝新帧 | 有界队列保持已接收帧的顺序；`sendDelivery()` 返回 `backpressure`（页面仍在但暂不可写），notifier 记 `page-busy`、API 归为 `dropped`；`too-large` 与页面断开分别记录，不再统一误报为页面不存在 |
| 多实例 DSH | 点在旧实例的通知 | 令牌绑定 audience；不匹配返回 403 `token-invalid` |
| 重复点击同一通知 | 第二次点击返回 409 `token-reused` | 首次点击已经执行；未产生效果的尝试会归还令牌 |
| DSH 鉴权/路由变更 | 入口 401/404 | 启动自检与兼容矩阵；已知 DSH 版本不支持或路由表不完整时拒绝继续加载，密钥/worker/native 等可选能力降级并保留在 `/status` |
| `settings-plugins` 内置页没有客户端入口 | 点击目标不可用 | 返回 `no-page-api`；`page:plugins` 走 `pluginNavigation.openList()`，不猜测 DOM，不静默跳到别的页面 |

宿主未提供 `dshVersion` 时，自检把该项记为未知，并说明无法在运行时证明版本匹配；硬门禁仍由 DSH 安装器对 `engines.dsh` 的检查与兼容矩阵承担，自检只拦截已知不在范围内的版本。

重试边界：只对读取本地文件做一次重试；通知投递与点击不自动重试，避免重复副作用。

## 扩展位置

| 新增内容         | 放置位置                                    |
| ---------------- | ------------------------------------------- |
| 新平台通知后端   | `src/host/native/<platform>.ts`，实现后端端口 |
| 新 HTTP/SSE 端点 | `src/host/routes/<name>.ts`，在路由表登记   |
| 新纯策略         | `src/domain/<policy>.ts`                    |
| 新双端契约       | `src/shared/<contract>.ts`                  |
| 新宿主服务       | `src/host/<service>.ts`，在组合根装配       |
| 新客户端功能     | `src/client/<feature>.ts`                   |
| 新配置项         | `host/config.ts` 的严格 schema；客户端不重复校验 |
| 工具脚本         | `scripts/*.mjs`，不进入运行时               |
| 静态资源         | `assets/`；本地化文案放 `locale/`           |

根目录不接收临时文件。实验代码进入 `src/experimental/<name>/` 并在独立分支验证，不直接进入发布路径。

## 优先级

安全、稳定、高效同级，高于可维护性与成本。三者冲突时按以下顺序裁决：

1. 安全问题不接受“以后再说”的临时绕过。
2. 稳定性优先于单次延迟优化；不为性能牺牲可恢复性。
3. 性能优化必须带测量数据与回退条件。

具体代码规则见 [CONTRIBUTING.md](CONTRIBUTING.md)。
