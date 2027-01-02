# Windows 通知点击验证

本次记录对应 2027 年 1 月 1 日至 2 日的本地工作区。目标宿主为 DSH `0.4.0-rc.2`。验收环境为 Windows Server 2028 Standard 预览版（10.0.29706）、Windows PowerShell 5.1 和 Electron 44.11.5。

## 如何判定窗口被拉起

在解锁的交互桌面上同时打开两个独立进程的窗口，让它们有一块重叠区域。在另一个进程里输入后，先确认它持有前台和重叠位置。点击通知后分别检查四项。

1. 窗口确实可见，且没有最小化。
2. `GetForegroundWindow` 指向目标主窗或该主窗的活动模态对话框，所属进程符合预期。
3. 用独立进程调用 `WindowFromPoint` 核对重叠位置，确认显示在前面的窗口。
4. 单独检查点击凭据的消费次数和会话导航。窗口测试无法证明会话切换成功。

SSH 会话 0 可以编译助手并验证无可用窗口时的结果。交互试验使用控制台会话 1。两个应用都能在自身报告聚焦时误判实际前台。因而不能仅依赖 Electron 的 `isFocused()` 或窗口可见性。

## Electron 与原生通知实测

使用独立 Electron 测试应用，复现 DSH 的主进程、Node 模式宿主子进程、单实例唤醒和隐藏窗口行为。测试调用了项目的窗口助手、启动器和页面聚焦逻辑。页面通过测试桥接调用宿主。原生按钮使用 Windows 实际通知、协议转发器、临时回环服务和项目的票据校验。第一轮通过测试程序直接启动第二实例，第二轮经 Windows 的 `dsh://open` 协议启动。两轮协议目标均为测试应用。没有替换用户的 DSH 安装。

| 场景 | 观察结果 |
| --- | --- |
| Electron 页面通知，窗口被遮挡 | 两轮均获得前台，重叠位置属于目标窗口 |
| Electron 页面通知，窗口隐藏 | 两轮均经应用入口显示，随后只读核验通过 |
| Electron 页面通知，窗口最小化 | 两轮均由窗口助手恢复并确认前台 |
| 原生 Toast 独立按钮，窗口隐藏 | 两轮均获得前台。每轮第一次 POST 返回 200，相同票据重放返回 409，激活回调只执行一次 |
| Win32 测试窗口，最大化后最小化 | 恢复后仍保持最大化 |
| 主窗口被模态对话框禁用 | 沿同进程 `GW_OWNER` 链找到对话框，前台属于对话框 |
| 冷启动 | Windows PowerShell 和类型编译曾耗时 2.13 秒。助手上限已改为 4 秒 |
| 对照组，其他程序收到输入后直接在后台请求抬窗 | 旧助手曾返回成功，实际前台和重叠位置仍属于其他进程。新助手与应用入口都未获得前台时记录 `unconfirmed` |

[Windows 的前台规则](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setforegroundwindow)允许系统拒绝切换前台。跨线程激活有异步阶段，核验方式参考[微软对消息队列同步的说明](https://devblogs.microsoft.com/oldnewthing/20161118-00/?p=94745)。上述次数只描述本次样本。未在正式 DSH 安装内验收登录、完整会话导航、不同 Windows 版本、锁屏、跨虚拟桌面或全屏独占应用。

## 原生 Toast 直达 Web 会话的隔离实验

2027 年 1 月 1 日，在 Windows Server 2028 预览版 10.0.29706 的控制台桌面上，点击真实的 Windows 原生 Toast 正文。**已有网页可通过 SSE 切到指定会话，整个过程无需打开中转页。** 如果 DSH 在后台标签，抬起 Firefox 主窗口后仍可能看到另一个标签。实验改动仅用于独立副本，正式版 Web 原生点击仍沿用原有入口。

### 实验方法

1. 在临时应用标识下注册 [COM 激活回调](https://learn.microsoft.com/en-us/windows/win32/api/notificationactivationcallback/nn-notificationactivationcallback-inotificationactivationcallback)。用控制台鼠标输入点击系统横幅，Windows 把随机一次性票据交给实验助手。助手向固定回环地址 POST。通知里无需携带 DSH 登录凭据、会话 ID 或网页地址。
2. 使用 Windows Firefox 156.0.1 x64、独立配置、三个真实的测试会话。DSH Web 0.4.0-rc.2 运行在 Linux，通过 SSH 映射到测试机的回环地址。实验服务与 DSH 同机。登录只用于建立测试档案。实验开启了 Web 客户端对 `navigate` 的处理，使用项目的页面登记、SSE、导航队列及 DSH 工作区。
3. 生成票据时在测试端预先选定已认证的本机页面、接收端及目标会话。点击时检查票据、时效和登记，向指定连接发一次命令，`deepLink` 字段置空。目标页消失时停止。接收端标识只用于匹配，登录鉴权仍由 DSH 完成。
4. 分开记录命令、页面接收、导航回调及稍后 `mainView` 实际保留的会话。核对 `GetForegroundWindow`、`IsIconic` 和重叠位置 `WindowFromPoint`。其中 12 次另有独立进程观测。实验助手只针对已知路径的单个测试浏览器主窗操作，没有从网页接收进程号或窗口句柄。
5. 选标签对照使用临时 Firefox 扩展。扩展检查来源和顶层页面，向实验服务核对本次点击与页面的短时授权，使用浏览器提供的发送标签标识调用 [`tabs.update`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/tabs/update) 和 [`windows.update`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/windows/update)。普通网页无法直接使用这两个扩展接口。

### 实测结果

[31 次 COM 回调逐条记录](windows-native-web.csv)中，26 次实际发出导航命令。每次都只有指定页面执行了一次导航，复核时主视图与目标一致。下表的「完整通过」还要求目标标签可见、Firefox 未最小化、系统前台与重叠位置均属于 Firefox。

| 已发出命令的条件 | 会话正确 | 完整通过 | 观察 |
| --- | --- | --- | --- |
| 已有页面，仅网页请求焦点 | 3/3 | 0/3 | 遮挡没有解除，最小化没有恢复。初始在前台的一次，点击后前台属于 Explorer |
| 另向 Firefox 进程授予前台权限 | 1/1 | 0/1 | 授权调用返回成功，窗口仍然最小化 |
| 原生助手直接恢复并抬窗，无扩展 | 7/7 | 6/7 | 第 7 条记录中，目标会话在隐藏标签打开，另一个标签仍显示原会话 |
| 扩展选标签并请求聚焦 | 4/4 | 2/4 | 最小化、Win+D 各成功一次，两次遮挡均未解除 |
| 扩展选标签，另授前台权限 | 3/3 | 1/3 | Win+D 成功，两次遮挡均未解除 |
| 原生助手直接抬窗，扩展选标签 | 5/5 | 5/5 | 两次遮挡、一次最小化、一次 Win+D、一次 Firefox 已在前台。后四次有独立进程复核 |
| 已登录档案，Firefox 完全退出 | 3/3 | 3/3 | 只启动普通 DSH 根地址，三个新页面均无目标片段，依次选中会话 3、1、3 |

未派发的五次也计入原始记录。票据重放返回 409，绑定标签已关闭返回 410，另一张已登录标签未被选中。第 17、18 次遇到实验宿主退出，助手收到 `ReceiveFailure`，没有对应的导航记录。退出原因未确定。重启后原来的两页重新连接，相关 Win+D 组合重新测试。第 27 次使用未登录的干净配置，只到达 DSH 登录页，16 秒后等待到期，无会话交付。统计从 COM 回调开始，不用于估算横幅送达率。

**拒绝网页通知权限仍可定位。** 第 28 至 31 次 Firefox 报告 `denied`，没有加载临时扩展，已登录档案在冷启动、前台、遮挡、Win+D 下均定位并通过前台复核。此前各次已派发页面报告 `default`。这条路径由系统原生通知触发，没有要求网页显示新通知。

**不能把网页的聚焦报告当成前台证据。** 26 次收到 SSE 时，`navigator.userActivation.isActive` 均为假。通过普通消息要求测试工作线程调用 [`WindowClient.focus()`](https://developer.mozilla.org/en-US/docs/Web/API/WindowClient/focus) 均返回 `InvalidAccessError`。第 14、15、19、20 次网页和扩展都报告聚焦，实际前台属于 Explorer，重叠位置仍属于遮挡程序。[Windows 允许拒绝前台切换](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setforegroundwindow)。授权组在宿主接收 POST 并派发后调用 [`AllowSetForegroundWindow`](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-allowsetforegroundwindow)，与网页首次请求焦点存在时序差异，不能据此排除其他授权顺序。

### 数据与适用范围

CSV 中 `plain` 表示网页尝试聚焦，`grant` 增加原生授权，`raise` 表示助手主动恢复并抬窗。后缀 `ext` 表示启用了选标签扩展。`cold` 表示宿主短时保留目标，等待指定档案重新建立唯一合格连接。`page` 和 `target` 是脱敏代号。毫秒列从实验服务派发起算，依次记录收到页面收件报告、导航回调报告、延迟复核报告的时间。23 次已有页面的导航回调中位数为 97 毫秒，包含测试链路传输。冷启动从服务收到点击至收到导航回调约 5.1 秒。这些数字不能代表用户看到目标所需时间。

本次测试预先知道目标页面与唯一浏览器窗口。正式使用还需可靠地绑定原生通知、浏览器配置、窗口和标签，并在重连、切换档案或撤销权限后重新核对。普通根地址无法单独区分同时打开的多个页面。发生歧义或派发结果不明时，应避免向其他页面重发。实验未覆盖多浏览器窗口、系统重启后激活、其他 Windows 版本、跨设备、macOS 或 Linux 原生点击。

## 无扩展选中已有标签并打开会话

2027 年 1 月 2 日，单独验证 Windows UI Automation（UIA）能否补上前一轮的选标签能力。**Firefox 156.0.1 和 Chrome 158.0.8127.108 各完成 10 次精确跳转。** 两个浏览器分别使用独立配置、默认横向标签栏，网页通知权限均为 `denied`。没有安装扩展、调整 Firefox 聚焦首选项或打开中转页。这轮只改了实验副本。后续接入默认关闭的「实验性原生通知精确跳转」，见[接入后的复测](WINDOWS-UIA-BENCHMARK.md#实验开关接入后的复测)。

### 从点击到会话

1. 沿用上述隔离环境和三个真实 DSH 会话。每次签发时预选一个已登录、保持 SSE 连接的本机页面，选择与该页当前会话不同的目标。真实系统横幅只携带有效期 90 秒的一次性随机票据。独立进程用鼠标输入点击正文，记录点击位置属于 `ShellExperienceHost`。Windows 通过 COM 回调交付票据。
2. 实验服务领取票据时检查有效期、消费状态、接收端和页面登记。通过 SSE 请目标页在标题前临时加上 96 位随机标记。标题可能短暂可见，标记仅供定位。票据、登录凭据和目标会话均不写入标记。
3. 原生助手按交互会话、进程路径和窗口类筛选，Chrome 另限定实验进程号。按[微软的线程建议](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-threading)在 MTA 中查找浏览器标签栏里的 [TabItem](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-supporttabitemcontroltype)。间隔 85 毫秒扫描两次，要求唯一匹配且为同一窗口的同一元素。需要切换时调用 `SelectionItemPattern.Select()`。可对照 [Firefox 156.0.1 的选择实现](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_156_0_1_RELEASE/accessible/windows/uia/uiaRawElmProvider.cpp#L1227-L1238)。
4. 恢复最小化窗口并在需要时请求前台。等待 130 毫秒，再核对标记、选中状态、前台句柄和最小化状态。通过后服务重新核对页面登记，仅向绑定的页面发送一次会话导航，`deepLink` 为空。页面移除标记，经导航队列打开会话。
5. 导航回调后约 700 毫秒核对页面可见性、焦点、标题和 `mainView` 实际保留的会话。另用独立进程复查系统前台和窗口重叠位置，对比所有已登记页面的会话快照。

### 29 次原生通知点击

| 场景 | Firefox | Chrome | 结果 |
| --- | ---: | ---: | --- |
| 目标标签原来未选中 | 9 | 9 | 全部选中正确标签并打开目标会话 |
| 另一窗口中的目标标签已选中 | 1 | 1 | 全部拉起对应窗口并打开目标会话 |
| 两个或四个标签具有同一标记 | 2 | 1 | 拒绝选标签，无会话派发 |
| 领票前关闭目标标签 | 1 | 1 | 返回 410，未改投其他标签 |
| 重放已消费票据 | 2 | 1 | 返回 409，包括一次在标记冲突后重放 |
| 选中后丢失标记 | 1 | 0 | 窗口已到前台，终止会话派发 |

[逐次脱敏记录](windows-uia.csv)中，20 次正常点击均通过系统前台和重叠位置检查，每次只有指定页面收件一次，复核时会话正确。包括单窗双标签、双窗四标签、其他程序遮挡、Win+D、两个窗口同时最小化及页面改写标题。10 次定位时目标窗口处于最小化状态。所有点击中，其他标签的会话均未变化。31 次设置标记均报告恢复原有或更新后的标题。

**第 6 次暴露了一个竞态。** 人为提前清除标记，Firefox 已经选中目标标签并获得前台，随后复核失败。取消派发保护了会话，浏览器仍停留在新选中的标签。选标签、抬窗与会话切换无法作为一次原子操作完成。若用户此时主动切页，自动切回也可能打断用户。

CSV 的 `tabs_before` 是签发票据时的页面数，关闭测试在签发后关页，重放沿用原票据。窗口、页面和会话均用代号表示。空白代表未进入该步骤。`overlap_before` 和 `overlap` 分别记录点击前和复核时重叠点所属窗口，`watch` 是遮挡程序。`uia_selected_before` 和 `target_minimized_before` 在选择前采样。

| 计时列 | 同一台机器上的起止点 | 20 次正常点击的中位数 |
| --- | --- | ---: |
| `input_to_ready_ms` | Windows 记录鼠标按下前至助手确认选中及前台 | 757.5 毫秒 |
| `callback_to_commit_ms` | Windows 收到 COM 回调至会话派发请求返回 | 657.5 毫秒 |
| `claim_to_opened_ms` | 服务接受票据至收到网页导航回调报告 | 650 毫秒 |

三段计时相互重叠，包含测试链路及主动等待时间。未测量首帧绘制时间。

### 可用边界

Firefox 限定 `TabsToolbar → tabbrowser-tabs → tabbrowser-tab`，Chrome 限定 `HorizontalTabStripRegionViewOld → TabStrip → TabContainer → Tab`。Chrome 单标签时全树还出现两个翻译浮窗的 `TabItem`，因此必须识别真正的标签栏。浏览器更新或布局变化后需要重新验证。标题可由网页改写，不能用来鉴权。

本次预先知道应当接收点击的页面及允许操作的浏览器范围。正式接入前仍需解决多配置、多浏览器并存时的绑定，以及连续点击、用户抢先切页和连接更替时的复核。未验证浏览器完全退出、垂直标签、长时间休眠、其他 Windows 版本或其他操作系统。单台虚拟机的样本无法保证每次都能获得系统前台权。

后续的[延迟、前台权与输入竞态对照](WINDOWS-UIA-BENCHMARK.md)单独计量首次调用、窗口实际可见和会话更新，并记录宿主中断、用户切窗及连续点击时的行为。

## Firefox

**建议 Windows Firefox 保留 `alerts.useSystemBackend.windows.notificationserver.enabled=true`。** 在这组试验里，两个取值都能把点击传给网页。关闭该选项可以复现会话已切换、窗口仍隐藏、任务栏闪烁。独立网页通知也能复现，说明这一现象可以发生在 DSH 之外。此前记录的「开启后完全不回调」在本次环境没有复现，仍需按具体版本、安装方式和配置区分。

### 162.0.2 对照方法

- 在同一台虚拟机的交互控制台上使用 Mozilla 官方 Windows x64 Firefox 162.0.2，核验下载校验值与 Windows 签名。使用解压运行时、临时应用标识和 COM 注册。四份独立测试配置分别覆盖默认值和 `false`，其中两份使用插件重启时的 `-new-instance -profile <测试目录> -new-tab <本地测试地址>` 参数。仅在测试配置预授予通知权限。
- 对照组直接调用网页 `new Notification()`。插件组在回环测试页加载实际客户端，使用 SSE `hello` 与 `deliver`，工作线程路径加载项目脚本并记录点击。另编译 `5c33ee3` 做基线。实际用控制台输入点击 Windows 通知，分别记录回调、目标会话、回执、页面可见性、窗口表现和 Firefox 通知日志。
- 测试接收器记录 `uiWorkspace.openSession` 调用。登记、事件流和回执由测试服务提供。该实验未覆盖正式 DSH 登录、应用内最终渲染、系统安装版与商店版差异、Windows 10/11 或企业策略。下表记录功能试验，后续对登记拒绝及关闭竞态的修复另由下方自动化测试覆盖。

| 场景 | 观察结果 |
| --- | --- |
| 默认 `true`，普通最小化后点击 | 基线和本次客户端的页面通知与工作线程通知均能交付目标并恢复窗口。通知中心中等候约 28 秒再点击也成功 |
| `false`，先激活 Firefox 再普通最小化 | 也能成功交付和恢复。只测这一种情况会漏掉前台问题 |
| 启动后用 Win+D 显示桌面，默认 `true` | 基线和本次客户端都观察到窗口恢复、页面可见且目标正确。Firefox 日志记录了向原进程授予前台权限 |
| 同样显示桌面，`false` | 多次看到页面通知和工作线程通知均交付目标并收到回执，窗口仍隐藏。独立网页的点击处理器也执行了。出现 `skipNotificationServer`，用插件重启参数复测也出现同一现象 |
| 默认 `true`，发出工作线程通知后刷新 DSH 测试页 | 旧通知点击后交付给刷新后的页面一次 |
| 默认 `true`，发出工作线程通知后关掉唯一的 DSH 测试页，保留另一个普通标签 | 点击打开同源根页面，启动时消费并移除目标片段，记录正确的会话编号。回执为 `browser-sw / no-window` |

显示桌面时曾同时观察到 `document.hasFocus() === true` 与 `document.visibilityState === 'hidden'`。DOM 焦点与应用回执都不足以证明已取得 Windows 前台。Firefox 的[默认设置](https://github.com/mozilla-firefox/firefox/blob/main/modules/libpref/init/StaticPrefList.yaml#L342-L349)为 `true`。[创建通知时的分支](https://github.com/mozilla-firefox/firefox/blob/main/widget/windows/ToastNotificationHandler.cpp#L195-L211)决定是否绕过通知服务。启用时服务可以调用 [`AllowSetForegroundWindow`](https://github.com/mozilla-firefox/firefox/blob/main/toolkit/mozapps/notificationserver/NotificationCallback.cpp#L281-L308) 向原进程传递前台权限。Mozilla 在[前台修复记录](https://bugzilla.mozilla.org/show_bug.cgi?id=1795974#c18)中也要求开启该项验证。

### 156.0.1 新开页面后停在旧会话

保留 Windows Firefox 默认通知服务，在 Windows Server 预览版的交互桌面上复测。Firefox 156.0.1 x64 使用 Mozilla 官方包，校验下载摘要和 Windows 签名，单独使用临时配置。DSH 0.4.0-rc.2 使用独立安装的 Web 档案，通过 `http://127.0.0.1` 访问。宿主在 Linux 运行，通过 SSH 将端口映射到测试机回环地址。Windows 侧运行真实 Firefox 并点击系统通知。

在测试档案内创建两个会话，不向模型发送消息。用插件的 `pushAlways` 发送指定会话的通知。临时观测代码记录进入插件前是否有目标片段、调用 `openSession` 时列表的阶段和目标，随后用主视图保留的会话以及 `/dnotify/status` 的在线页面核对结果。工作线程组仅让本次页面通知构造失败，以触发正常的后备分支。原生管线在此组中关闭。

| 场景 | 观察结果 |
| --- | --- |
| 页面已加载，另一个标签在前台 | 普通页面通知能切回 DSH 并选中指定会话 |
| 修复前，保留工作线程通知并关闭唯一 DSH 页，再点击通知 | 新页面收到会话片段。调用发生在会话列表仍为 `pending` 时，DSH 报 `sessions.retain: unknown session`。列表就绪后主视图仍在旧会话。再次点击相同目标的页面通知可成功 |
| 仅改为在列表变为 `ready` 时同步打开 | 目标已被识别，主视图仍出现恢复到旧会话的情况 |
| 完整修复后，关闭 DSH 标签再点击 | 先等列表就绪，在本轮同步恢复结束后打开。新页面的主视图与指定目标一致 |
| 完整修复后，切换目标并完全退出 Firefox 再点击 | Firefox 重新启动，DSH 新页面选中另一个指定会话。两次新开页均记录 `browser-sw / no-window` |
| 对照，未登录的 DSH 页面直接打开带会话片段的链接 | DSH 登录页清除片段并提示扫码信息无效，插件尚未加载。测试档案登录后再次打开链接才可定位 |

DSH 的[会话解析](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/api/session-controller/src/client/sessions/manager.ts#L131-L149)要求目标已经可识别。[工作区启动](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/client/ui-workspace/src/client/navigation.ts#L517-L581)会恢复上次选择，保留会话时还会触发列表更新。页面导航队列在就绪后等待本轮同步调用完成，重新核对权限，只执行最新目标一次。[未登录页面](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/client/remote-connection/src/login-page.ts#L171-L205)处理片段的时机早于插件，深链不携带登录凭据。

本机 HTTP 还可排除 Firefox 156.0.1 的一条[直接打开站点根地址的回退路径](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_156_0_1_RELEASE/dom/notification/NotificationHandler.cpp#L32-L61)，该分支要求 HTTPS。页面进入后插件会主动移除已读取的片段，不能只看最后的地址栏判断会话信息是否传入。

同源多标签另有一种丢失目标的情况。在早先的交互桌面实验中，聚焦的同源根页面没有加载插件，工作线程向该页发出了消息，但该页没有执行导航。这个场景没有打开新窗口，与上面的新页启动问题分开判定。

### 多标签交接复测

2027 年 1 月 1 日在 Windows Server 测试机和 Linux 上分别使用独立的 Firefox 156.0.1 配置复测。回环 HTTP 服务提供两个同源根页面，一个加载实际构建的客户端，另一个模拟未加载插件的登录页。交换两页的打开顺序，检查两页收到的消息、测试工作区的 `openSession` 调用和回执。

| 条件 | 观察结果 |
| --- | --- |
| 旧实现，两页均未聚焦，模拟登录页排在前面 | 该页收到了完整目标，应用页没有选择会话，也没有回执 |
| 新实现，两种打开顺序 | 模拟登录页只收到 `ddn:probe`，应用页通过独立端口收到目标，调用一次 `openSession` 并回报一次 `browser-sw / navigated` |
| 新实现，选页期间连续注入 20 个不同的点击 | 仅第 20 个目标到达工作区，收到一条对应回执 |
| 新实现，宿主已确认关闭浏览器通知 | 未交付目标，未选择会话，未收到打开窗口的回执 |

Linux 的 Firefox 162.0.3 和 Chrome 159 也通过了单击、并发点击和宿主停用三组测试。以上复测使用无头浏览器和模拟的通知点击入口、宿主响应与工作区 API。Service Worker 注册、窗口枚举、消息端口和回执请求由实际浏览器执行。Windows 复测位于会话 0，不覆盖系统横幅点击、交互桌面前台权或完整 DSH 登录。

### 在受影响的设备上复查

1. 在实际接收通知的配置中检查 `about:config`。如果以前用插件写了 `false`，用「恢复默认并重启」写回 `true`。手动修改时也要检查 `user.js` 是否在每次启动时覆盖选择。每次完全退出后重新启动，再发一条新通知。
2. 在已经授予站点通知权限的安全页面中，可用开发者工具运行下面的独立对照。保持网页打开，分别尝试普通最小化、遮挡和 Win+D，再点击系统通知。先检查是否记录可信点击，再检查窗口是否恢复。此测试不向 DSH 发送消息。
3. 用同一配置重新触发插件通知。检查 `/dnotify/status` 的 `recentClicks`，核对 `browser-page`、`browser-sw` 和结果。没有回执也可能是鉴权、断流、回执超时或页面已经关闭。独立点击有效但插件未交付时，先核对页面授权、工作线程来源和工作区就绪情况。仅在独立网页也收不到点击时，才临时对照 `false`。不要同时更改其他偏好。

```js
const probe = new Notification('Firefox 点击对照')
probe.onclick = (event) => {
  console.log('click', event.isTrusted, document.visibilityState, document.hasFocus())
  window.focus()
  setTimeout(() => console.log('after', document.visibilityState, document.hasFocus()), 500)
}
```

## 回归命令

Windows 使用 Node 24.9.0，设置环境变量 `CI=true`，在独立临时目录按锁文件准备 Windows 依赖后执行以下命令。注册表测试以隔离夹具替代真实注册表根。

```powershell
.\node.exe node_modules/vitest/vitest.mjs run
```

| 命令 | 结果 | 退出码 |
| --- | --- | --- |
| Windows 上述 Vitest 命令 | 91 个文件，1,490 项通过，2 项跳过。跳过 POSIX 状态目录符号链接测试与 macOS 自动化脚本实测 | 0 |
| Linux Node 24.9.0 和 26.15.1 分别运行 `npm run verify` | 各 91 个文件，1,465 项通过，27 项跳过。客户端和工作线程 gzip 后分别为 31.3 KiB 和 2.3 KiB | 0 |
| `npm run audit` | `found 0 vulnerabilities`，仅检查生产依赖 | 0 |
| `npm pack --dry-run --ignore-scripts --json` | 清单包含窗口助手、协议转发器和宿主启动模块 | 0 |

测试后移除了临时应用与测试配置、协议、通知标识、COM 注册、端口记录和任务，恢复了虚拟机最初的关机状态。
