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
| web     | `browser` 开且存在可投递页面 | browser：SSE 到页面，页面级 Notification；Service Worker 仅后备 |
| web     | `browser` 关或无页面          | native：WinRT Toast 或 D-Bus 通知                              |
| desktop | `browser` 开且存在**在线**页面 | browser：页面级 Notification；点击留在页面，由页面执行 `openSession` |
| desktop | 无页面、页面超过在线窗口或 `browser` 关 | native：Linux D-Bus 进程内回调；Windows Toast 使用 `dsh://open` 抬窗（协议投递未在 Windows 客户端验证） |
| 任意    | 静默档命中                   | silent                                                         |

桌面端优先使用页面级 Notification：Electron 仍由系统显示通知，但点击处理留在 `dsh-app://app` 页面内，页面执行 `openSession`，不会打开浏览器。Electron 在用户关窗时只 `hide()`，renderer 的 `window.focus()` 不能显示隐藏窗口，所以页面在点击后先请求 `POST /dnotify/raise`：Windows 宿主用固定 PowerShell helper 按父进程枚举窗口并 `ShowWindow` 恢复主窗口，其他平台走 `dsh://open`；页面再切换会话。该路由要求本机 owner、回环来源、同源与 `X-DDN-Client: 1`，不接收载荷，只操作窗口；web 宿主是 no-op。只有没有已连接页面时才回退原生通道；Linux D-Bus 的 `ActionInvoked` 在宿主进程内回调，Windows Toast 的原生点击最多抬窗，且 Windows 11 未打包 Toast 可能不投递 `dsh://open`，因此原生通道不能替用户选择会话。`/dnotify/click` 在 desktop 返回 `desktop-unsupported`，只作为旧通知的兜底；不再把桌面点击导向浏览器。Web 端 Windows Toast 的点击打开宿主 origin 的 `/dnotify/click`（本地默认是回环；TLS/非回环绑定使用同一 origin）：有页面时同时投递 SSE，系统打开的标签使用不带凭据的 DSH 深链；激活 URL 无法表示时 Toast 仍显示但不带点击，`/status` 记录 activation 失败。自定义 `dsh-notify:` 协议在 Windows 11 未打包 Toast 上不会被投递，`/dnotify/activate` 仅保留兼容入口。Windows 原生展示只要求 AUMID 身份可用，`dsh-notify:` 协议注册在后台进行、失败不阻断无按钮通知；`/status` 的 native 段报告 `identity`、`setting`、`launch` 与最近一次失败阶段。`dsh://open` 入口探不到时 `launch` 为 `unavailable`，Toast 仍显示但不带点击目标。桌面端不注册 Service Worker。

浏览器通知权限由插件页的 `plugins.bundle.config` 配置区承担：浏览器通知、原生通知、调试日志、逐项通知与权限状态都在这里；侧边栏不放置通知图标。插件是否加载由插件页顶部的原生开关控制，配置区不再重复总开关。宿主导出的 `Config` 字段是 volatile，`parseConfig` 返回 getter，通知编排每次投递读取最新值，所以开关不需要重载插件。`browser=false` 时 lane 选择跳过浏览器通道并改走原生；`native=false` 时原生通道被拒绝。逐项配置沿用 v2 的 `types: [{ kind, enabled, silence }]`；`normalizeKindSettings` 把旧 v2 kind 名映射到对应 v3 项，并由 `notifier` 在选 lane 前读取该项。`插件启动简报` 固定在列表第一行，静默档强制 `never`、不可选择；`持久终端` 是独立 kind，不再并入后台任务。

插件页的样式由 `src/client/styles.ts` 注入一张 `[data-ddn-ui]` 作用域的样式表，只使用 DSH 主题 token（带 fallback），不依赖 `dsh-claude-style`。开关用 transform 移动圆钮，按钮与下拉菜单有 hover/active/focus-visible/disabled 状态，`prefers-reduced-motion` 关闭位移；静默档是自定义 listbox，支持方向键、Home/End、Enter/Escape 和外部点击关闭。

通知正文沿用 v2 的 `workspace/session:detail`：`sessionTitle` 来自 DSH 的 `sessionTitle` 服务，workspace 取会话 `header.cwd` 的 basename；两者都取不到时正文只保留 detail，不使用字面量“会话”。子代理（`header.origin === 'subagent'`）沿 `header.parentSession` 回溯到顶层会话作为点击目标；分叉会话保留自身标题、工作区与点击目标，不按母会话上报。启动简报的点击目标是 `page:plugins`，持久终端沿用开启它的会话。启动简报只统计 profile 安装的 bundle 行，`dshmarket` 启用时由页面读取其同源更新摘要并上报可升级数；市场提供“一直不提醒”快照时扣除对应插件，快照不可用则回退公开摘要的计数。

原生通知统一渲染 DeepSeek 官方蓝的大肥鱼图标（`assets/deepseek-whale.png`；Windows 用 `appLogoOverride`，Linux 用 `app_icon`）并请求系统提示音（Windows `Notification.Default`，Linux `sound-name`，浏览器通知不再静默）。DSH 正常关闭时，若本进程显示过 Toast，宿主调用 `ToastNotificationManager.History.Clear` 清空本应用的 toast 历史（3 秒上限，失败只记调试日志），并通过 `bye: shutdown` 让页面关闭页面级与 Service Worker 通知；异常终止与 Linux 通知历史由平台决定，插件不处理。被引用到正文的模型输出会先去掉 Markdown 标记，再取首段。

权限本身由一个监听弹窗处理：页面加载时若权限不是 `granted` 就显示状态弹窗，`navigator.permissions` 的 `PermissionStatus.onchange` 保持同步；点“设置”调用 `Notification.requestPermission()`，授权后关闭；`denied` 时只提示站点权限，因为脚本不能再次弹授权框。权限判定先看 `window.isSecureContext`：局域网 IP 的 `http://` 页面不是安全上下文，通知 API 在该环境不开放，浏览器可能把 `permission` 固定为 `denied` 且 `requestPermission()` 不弹框；这种状态标为 `insecure`，提示改用 HTTPS、`localhost`、SSH 隧道或反向代理，不把用户引向站点权限。弹窗在 `ctx.effect` 中注册并在卸载时移除 DOM 与监听器。

Web 端的 Windows 原生 Toast 点击会打开一个浏览器标签：没有页面时它就是目标深链的落点；有页面时宿主先投递 SSE，再把这个标签也送到同一个深链。浏览器不允许脚本关闭由系统打开的标签，所以这个标签只能成为一次正常导航，不能原地关闭。桌面端不生成这种 HTTP launch。 浏览器没有有效的 DSH 会话时，这次导航不会自动登录。

Firefox on Windows 的点击投递与前台权互斥：`alerts.useSystemBackend.windows.notificationserver.enabled=false` 时点击回到页面，窗口可恢复但 Windows 不授予浏览器前台权；`true` 时点击由 Notification Server 接管，页面与 Service Worker 收不到事件，连恢复都不会发生。因此产品固定要求 `false`，接受“恢复但不置顶”，不引入宿主前台 helper，也不伪造前台权。

宿主向已打开的页面切换会话时发送 SSE `navigate` 帧，而不是再发一条 `deliver`；页面因此不会为一次点击弹出第二条通知。

一条事件不会跨 lane 补发。浏览器线写入 SSE 成功即视为送达；写入失败按 `dropped` 计数并记日志，不用第二条原生通知掩盖。

Web 的服务工作线程后备使用 `/dnotify/` 专用作用域，不接管 DSH 根页面。页面只接收经当前注册确认的工作线程消息；旧版根作用域注册不会被新版自动修改或移除。页面在线上报只包含 pathname，不上传查询串和片段。

### 点击结果的归属

- 页面级通知的点击在页面任务里执行，页面 ack `navigated` 或失败原因，入口记为 `browser-page`。
- Service Worker 只在页面通知不可用时兜底，且只在无法交付时 ack：`focus-failed`、`no-window`、`open-failed`；成功交给页面后由页面 ack。
- `/click` 与 `/activate` 的投递结果由路由写入账本（入口分别记为 `http` 与 `protocol`），同时增加点击计数；页面 ack 只覆盖浏览器入口。
- 窗口恢复不等于前台：Firefox 的 `alerts.useSystemBackend.windows.notificationserver.enabled=false` 时点击能回到页面，但 Windows 不授予浏览器前台权，窗口可能仍被其他应用盖住；改为 `true` 会让点击不再回到页面。插件固定要求 `false`，接受该边界，不伪造前台权。

## 点击与鉴权

- `/dnotify/click` 与 `/dnotify/activate` 是 OS 入口，使用 HMAC 能力令牌：`ddn1.<payload>.<signature>`，绑定目标、受众、过期时间与随机 `jti`。令牌一次性：激活前占用 `jti`，第二次请求返回 409 `token-reused`；只有在没有产生任何用户可见效果的失败上才归还预留（例如页面断开且不会继续导航、系统启动器明确失败）；已经抬起桌面窗口或仍会 302 导航的失败不归还。Linux D-Bus 的异步激活在结果确认可重试前保留通知 id 映射。预留写入与令牌密钥同目录的 `consumed.jsonl`（0600，追加并 fsync）；压缩日志同样先 fsync 临时文件、原子替换并 fsync 父目录，替换失败不删除旧日志并进入 fail-closed。重启时先移除不完整尾记录，再接收新追加；完整坏行拒绝写入。重启后重放仍被拒；加载时清理过期记录，达到 4096 条有效预留或日志不可读写时按 fail-closed 返回 503，不淘汰仍有效的记录。
- `/dnotify/firefox-pref` 是 owner-only 数据路由：客户端只发送 `status`/`set`/`revert`（可带 `restart` 与同源 `reopenUrl`），宿主只扫描默认的 Firefox profile 并在 `user.js` 里维护一个带标记的 `user_pref` 块；不接受客户端路径，不修改其它行。`set` 写入 `false`，`revert` 写回 `true`。该行只在 Firefox on Windows 显示，且只对与宿主同机的请求可写：非回环来源或带任意 `Forwarded`/`X-Real-IP`/`X-Forwarded-*` 头的请求按远程处理，不写宿主文件、不重启宿主 Firefox；SSH 隧道呈回环地址且不带转发头，属于本机等价访问。profile 目录先解析真实路径，再与解析后的 Firefox 根比较；指向根外的 junction 或符号链接不成为写入目标；若 profile 级默认（`[Profile*] Default=1`）或安装级默认（`profiles.ini` 的 `[Install<HASH>] Default=...` 或 `installs.ini` 的 `[<HASH>] Default=...`）指向根外，管理器返回 `default-profile-outside-root` 并拒绝写入，避免静默改写排序后的其它 profile。Windows 上先枚举并校验全部 Firefox（`firefox.exe`）进程：每个进程的可执行文件必须是已存在的绝对路径且文件名为 `firefox.exe`，任一无法证明即报告 `close-unknown` 且不关闭任何窗口；随后对属于这些进程的全部可见顶层窗口投递 `WM_CLOSE`，并等待全部 Firefox 进程退出（正常启动不带 `-profile`/`-P`，旧进程不退出会沿用旧配置）。窗口不响应或进程未退出时报告失败，不强杀。重启使用同一份 exe、`-new-instance` 与本次写入的 profile，并用 `-new-tab` 打开校验过同源的 `reopenUrl`。写入 `user.js` 时删除块外所有同名 `user_pref` 行，使标记块成为最后一条赋值。其它平台不扫描 profile。`user.js` 不存在时创建，profile 目录不存在时不猜路径；超过读取上限、符号链接或不可读时拒绝写入，符号链接的目标仍会被读取用于显示当前值。
- `/dnotify/startup-report` 接收页面从 dshmarket 读到并校验过的可升级数，host 只把它并入启动简报。页面是唯一的触发器，因此页面一加载就发起检查；页面侧的两次尝试共享 7 秒预算，重试一次以覆盖市场路由晚挂载。清单结算后先等第一个页面（浏览器通道需要页面显示简报，可升级数也需要页面读取，因此最多 5 秒），页面出现后再等这次检查（从页面连上起最多 8 秒），检查失败时页面回报 null 让简报立即发出；没有页面时 5 秒后直接发出。等待由页面连接事件与市场回报驱动，截止时间各用一个可取消的单次定时器，不轮询。页面在清单结算前就上报时，清单就绪后立即发送。页面加载时的上报与首个 SSE hello 共用一次请求，只有加载之后的重新连接才会再读一次市场。
- 页面 presence 上报 `permission` 与 `browserReady`，并区分两种时钟：`lastSeenMs`（在线，决定能否投递）与 `attentionMs`（最近一次用户事件，决定静默）。`attentionMs` 在首个真实上报前为 `null`：SSE 先连上、或首个上报只是 `beat` 时，都不代表有人看过页面，静默窗口不会因此打开。Web 端只在 `granted` 且 `browserReady !== false`、且在线窗口内（`pageIdleMs`）的页面上选择浏览器通知 lane，否则回退原生；Desktop 与 Web 采用同一套投递页判定：页面仍需 SSE 连接、权限为 granted/undefined 且 `browserReady !== false`；页面构造不出 Notification（`show-failed`/`unsupported`）时：web 先尝试 Service Worker 兜底，只有兜底也不可用或也失败才把 `browserReady` 置 `false` 立即上报；desktop 没有 worker，直接上报。宿主暂时回退原生通道，60 秒后页面自动恢复并重新上报。页面收到 SSE keepalive 注释时按距上次上报的时间决定是否回一次 `beat`（最多每 `presenceBeatMs` 一次），因此闲置页面不会被判为过期；`beat` 只刷新在线，不刷新 `attentionMs`。键入、单击、滚轮与滚动只写一个“有输入”标志位，下一次 keepalive 回答就按用户事件上报，读长回复时静默窗口不会失效，也不产生额外请求。宿主在报告回复里发现该页面没有 SSE 流时返回 `stream: 'reconnect'`，页面据此重建连接。客户端在宿主 `bye(shutdown)` 后按 1s、2s、5s、10s、30s、60s 的阶梯持续重试（`online` 或标签可见时立即重试，收到真实投递才清零）；连接建立后没有流量就断开时也按阶梯退避，不热循环；读取流 60 秒收不到任何字节（含 `: ping`）即主动 abort 并重连，半开连接不会让恢复路径永久失效。Service Worker 注册失败按 1 秒起、每次翻倍、上限 30 秒的阶梯重试，`online` 时立即重试并重置阶梯，页面 dispose 时取消待触发的定时器并移除监听。只有宿主能确认的本地 Firefox profile 仍需要兼容性偏好时，才关闭浏览器开关；远程浏览器、未找到 profile 或 `user.js` 不可读只显示提示，不冒充“已确认”。权限未授权时主状态按原因显示：普通拒绝为“权限不足，禁用浏览器通知”，局域网 HTTP 等非安全上下文为“不安全上下文，浏览器通知不可用”并给出 HTTPS/隧道/反向代理说明，Firefox 的具体状态见兼容性行。
- `/dnotify/raise` 是 owner-only 数据路由：浏览器半区在桌面运行时、且窗口未聚焦时发送空 POST，Windows 宿主运行固定 PowerShell helper，按父进程找到最大的 `Chrome_WidgetWin_1` 窗口并 `ShowWindow` 恢复；其他平台打开固定 `dsh://open`。不接收载荷、不接受客户端 URL，web 宿主返回 204 no-op，失败不阻断页面自身的 `openSession`。
- 数据路由要求有效的 DSH owner Peer、同源来源与路由规定的客户端头；Peer 撤销会关闭已有 SSE。同源比较接受宿主监听 origin 与 DSH WebApp 对外公告的 origin（`webApp.getAdvertisedUrl`，回退 `webStartup.publicUrl` 或绑定 origin）；反向代理必须保留 Host，或用 DSH 的 `--public-url`/`--trusted-host` 配置公开 origin。本机写路由把任何 `Forwarded`/`X-Real-IP`/`X-Forwarded-*` 头都视为远程；SSH 隧道与不写头的最小代理在协议层仍是本机等价，需要在部署上限制。所有 `/dnotify` 路由与客户端端点都按 origin 根路径注册和请求；DSH Web 必须直接挂在根路径，带前缀的反向代理部署不在支持范围内（挂载前缀会让 SSE、ack、report、SW 一起 404）。DSH 0.2.2-rc.2 起路由的 `auth` 由宿主的 `webserver/authorize` 在 handler 之前裁决；0.2.2-rc.1 没有该参数，因此兼容下限是 `0.2.2-rc.2`。0.3.0-rc.2 的 `webserver/authorize`、PeerScope 与路由 `auth` 形状未变，兼容上界为 `0.3.1`；自检按 `includePrerelease` 接受预发布版本。guard 另外拒绝“required 但没有 Peer”的请求。
- 令牌密钥只存在宿主状态目录，权限 0600；不写入日志、通知或账本。读取时先 `lstat` 拒绝符号链接与非普通文件，再按描述符比对设备/文件标识与硬链接数；POSIX 上校验属主与 0600 权限，状态目录先校验，暴露给组或其他用户的旧密钥直接轮换，不能通过收权限恢复可信状态。
- 所有内部目标都使用同一个无状态的深链构造器：保留 DSH 对外公告的 origin（回退监听 origin）和目标片段，不保留查询串、旧片段或用户信息。已认证页面仍可通过 SSE 切换；新标签或系统启动的浏览器没有有效会话时，由 DSH 认证，不自动登录。`/status.entryUrl` 保留为 `false` 以兼容旧读者，`selfCheck` 的 `entry-url` 检查报告可用的浏览器 origin。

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
3. 点击不由插件再开窗口：OS 已打开的标签直接跳进 DSH，有页面时同时投递 SSE。
4. 所有集合有上限，所有出站调用有超时。
5. `src` 不使用轮询：`setInterval` 为零，定时器均为可取消的单次定时器；presence 心跳由 SSE keepalive 驱动，不新增定时器。
6. domain 不依赖 IO、框架或三方包。
7. 日志与账本不包含令牌、Cookie 或通知正文。
8. 桌面端不注册 Service Worker；页面级点击通过 `POST /dnotify/raise` 唤起隐藏的 Electron 窗口（Windows 用窗口句柄 helper，其他平台用 `dsh://open`），再执行 `openSession`。Windows 原生 Toast 仍只能抬窗，不能选择会话，未打包 Toast 对 `dsh://open` 的投递尚未在 Windows 客户端验证；Linux D-Bus 的 `ActionInvoked` 直接回调宿主，Windows Toast 的 `/click` 在桌面端返回 `desktop-unsupported`。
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
| 页面 SSE 断开 | 下一条提醒改走原生 | 连接 close 事件从注册表移除；曾经持过流的页面在下一次 presence 上报时收到 `stream: 'reconnect'` 并重建连接，不引入定时器 |
| 浏览器通知权限被拒 | 无浏览器通知 | 页面侧返回 `permission-denied`，不请求权限、不轮询；原生线不受影响 |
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
