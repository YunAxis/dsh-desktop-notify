# 对外 API

本文是 `desktopNotify` 的完整开发契约。面向用户的安装、配置与通知格式在 [README](../README.md)；分层与路由边界在 [ARCHITECTURE](ARCHITECTURE.md)。

## 服务与生命周期

插件在宿主进程内注册一个 Cordis 服务：

```js
const desktopNotify = ctx.get('desktopNotify')
if (!desktopNotify) return
```

调用方也可以声明硬依赖：

```js
export const inject = ['desktopNotify']
```

服务随插件卸载撤回。仍持有旧服务引用的调用方会收到 `unloaded`。服务对象在插件页「对外 API」关闭后仍然可读，但所有推送都会被拒绝。该服务不新增 HTTP 路由，也不接受网络调用；跨进程调用不属于本契约。「主动联动」是桌面通知主动接入其他插件的总开关，适用于已有和以后新增的可选联动，不影响此服务。

## 版本与能力

`apiVersion` 当前为 `1.2.0`。调用方按 `capabilities` 探测能力，不按版本号猜测行为。从 `1.2.0` 起能力列表只增；相对 v2 的 `1.1.0`，本实现移除了 `led.*` 与 `dialog.four-state`。

```js
if (desktopNotify.capabilities.includes('click.session')) {
  // 当前实现支持会话点击目标
}
```

`led` 是 v2 的串口灯控制面；本实现没有该功能，属性固定为 `null`。调用方必须判空。

能力清单的当前含义：

| 能力 | 含义 |
| --- | --- |
| `push` / `pushAlways` / `notify` | 三个方法可用。 |
| `click.session` / `click.page` / `click.page.plugins` / `click.url` / `click.legacy-url` | 四态点击目标与旧 `url` 字段。 |
| `web-notification` | 页面级浏览器通知；浏览器写入失败不跨通道补发。 |
| `native-notification` | Windows Toast 或 Linux D-Bus 宿主原生通道；不承接仅远程或混合访问的浏览器失败。 |

## 载荷

`push`、`pushAlways`、`notify` 接受同一个对象：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `title` | `string` | 是 | 标题；空标题使整个载荷无效。按 160 个 Unicode 码点截断。 |
| `message` | `string` | 否 | 正文；按 400 个 Unicode 码点截断。 |
| `urgency` | `'low' \| 'normal' \| 'critical'` | 否 | v2 兼容字段；当前接受但不改变通道或系统优先级。 |
| `sessionId` | `NotifySessionRef` | 否 | 只参与聚焦门控。取前 16 个不同的非空 id。读取到超过 200 字符的 id 时拒绝载荷。 |
| `click` | `NotifyClick \| null` | 否 | 点击目标。显式传入 `{ type: 'none' }` 可关闭点击。 |
| `url` | `string` | 否 | 旧字段。仅在 `click` 缺失或为 `null` 时读取。 |
| `v` / `apiVersion` | `string` | 否 | 调用方声明的协议版本；`v` 优先。只比较主版本，回带值最多 32 字符。 |

未知字段忽略。标题和正文按纯文本处理。先把连续的控制字符和空白折叠成一个空格，去掉首尾空白，再按码点截断。超长文本的末尾省略号计入长度限制。恰好达到上限时保留最后一个码点。

读取 `sessionId` 时最多访问 64 个值，包含根值、数组空位和对象的 `id`，最大嵌套深度为 4。收齐 16 个不同的 id 或用完访问次数就停止读取，后面的内容不再参与校验。

`sessionId` 与 `click` 是两件事：前者只决定“用户正在看对应会话时是否静默”，后者只决定“点击后打开什么”。两者可以指向不同会话；省略 `click` 时，通知仍然可以带 `sessionId` 做门控。静默按浏览器接收端评估；若一个接收端静默而另一个可投递，同一事件仍只选一个页面。

## 方法

### `push(item): boolean`

走聚焦门控，返回是否已接受投递。载荷无效、API 关闭、命中 1.5 秒去重、静默或无可用通道时返回 `false`。没有合格浏览器时，仅允许未观察到远程访问且监听和公开入口均为回环的宿主使用原生。

### `pushAlways(item): boolean`

跳过聚焦门控和 1.5 秒去重，仍受 API 开关与浏览器/原生通道配置约束。原生后端的探测或显示失败发生在入队之后，只记录日志与计数。它不写入去重窗口，因此不会让后续 `push` 误判为重复。

### `notify(item): NotifyApiOutcome`

与 `push` 走同一路径，但返回结构化结果。调用方需要区分“载荷无效”“被静默”“重复”“通道不可用”时使用本方法。

## 结果

```ts
interface NotifyApiOutcome {
  ok: boolean
  queued: boolean
  silenced: boolean
  reason: NotifyApiReason
  apiVersion: string
  unsupportedVersion: boolean
}
```

- `ok`：载荷成功归一且 API 开关允许尝试。载荷无效或适配器内部异常时为 `false`。
- `queued`：宿主已接受投递。浏览器路径表示已写入 SSE 或已进入该连接的有界队列；原生路径表示宿主已接管探测和投递。Linux Desktop 可在首次确认系统点击能力前接受请求，探测后只选择一个通道。等待期间权限、静默或配置变化可能使本次投递取消，已返回的结果不变。`queued` 不代表已弹窗或已打开目标。
- `silenced`：聚焦门控抑制了本次通知。
- `reason`：入队时为空字符串；否则是稳定错误码。
- `apiVersion`：回带调用方声明的版本；未声明时为当前版本。
- `unsupportedVersion`：调用方声明的主版本高于当前实现时为 `true`。通知仍会尽力投递，调用方可据此降级。

### 错误码

| `reason` | 含义 |
| --- | --- |
| `''` | 已入队。 |
| `invalid-payload` | 标题为空、`sessionId` 单项超长、click 结构无法归一，或 URL click 编码后超过共享 target wire 预算。 |
| `api-disabled` | 插件页「对外 API」已关闭。 |
| `duplicate` | 1.5 秒内出现相同标题、正文、click 与 session 列表；仅 `push` / `notify`。 |
| `silenced` | 聚焦门控命中。 |
| `kind-disabled` | 外部 intent 绕过了 API 适配器，被 notifier 的 kind 门禁拒绝；正常调用不会出现。 |
| `page-gone` | 浏览器通道选中的页面在写入前已断开。 |
| `native-disabled` | 原生通道被配置关闭。 |
| `backend-missing` | 当前平台没有可用的原生后端。 |
| `origin-unavailable` | 无法取得宿主 origin 或生成点击令牌。 |
| `internal` | 适配器自身异常；服务不会把异常抛给调用方。 |
| `unloaded` | 插件已卸载，持有旧服务引用的调用方不能再投递。 |
| `dropped` | 包括浏览器接收队列已满、交付帧超限、原生请求达到每实例 32 条的并发上限，或没有合格浏览器且因远程访问、非回环或未知入口而阻止原生后备。 |

错误码是稳定契约。后端返回的 `registration-failed`、`timeout`、D-Bus 错误等文本不会直接暴露给调用方。

## 点击目标

下表描述目标语义。系统可能限制点击动作或前台焦点。Desktop 内部跳转由本机桌面页执行，无需浏览器通知权限。Linux 通知服务需支持 `actions`。Windows Desktop 会话通知可使用独立的 COM 激活组件，在退出后通过正文点击重新启动 DSH。传统 Toast 为会话和内置页按需提供独立按钮，正文仅请求抬窗，按钮不转发外部 URL。

`/status` 的 `dispatched` 只表示宿主已发出导航命令。通知中心恢复路径的 `desktop` 回执在桌面页确认主视图已选中目标后发送。宿主提供会话绑定时，页面还会核对会话已打开。

浏览器点击回执记录在 `/dnotify/status`。`browser-page` 或 `browser-sw` 的内部目标返回 `navigated`，只表示页面已将目标交给相应服务。工作线程的 `no-window` 表示未选到已有页面且成功取得新窗口。`open-unconfirmed` 表示打开超时或跨源打开返回空值，无法确认最终结果。回执不证明操作系统已经授予前台权，不应据此重发。

| `click` | 点击后 |
| --- | --- |
| 不传 / `null` | 有合法旧字段 `url` 时打开该地址，否则不跳转。 |
| `{ type: 'none' }` | 不跳转，原生通知不注册点击动作。 |
| `{ type: 'session', sessionId }` | 跳到该会话。 |
| `{ type: 'page', page: 'plugins' }` | 打开侧边栏插件页。 |
| `{ type: 'url', url: 'https://…' }` | 用系统默认浏览器打开外部地址。 |

`page` 当前只接受 `plugins`。v2 的 `settings-plugins` 没有客户端入口，不再对外提供；传入该值会按不可点击处理。URL 只接受 `http:`/`https:`，拒绝带用户名或密码的地址、控制字符，以及编码后超过共享 target wire 预算的目标。结构无法识别时按不可点击处理，不猜测意图；语法有效但编码后超过预算的 URL click 无法表示，适配器返回 `invalid-payload`，不会先通知再让点击在当前或其他平台失效。

旧字段 `url` 只在 `click` 缺失或为 `null` 时生效；`click` 存在但结构错误（包括字符串、数字等非对象值）时不会回退到 `url`。

## 示例

```js
const desktopNotify = ctx.get('desktopNotify')
if (!desktopNotify) return

const result = desktopNotify.notify({
  title: '构建完成',
  message: '全部通过',
  sessionId: session, // 只参与门控，可以是会话对象
  click: { type: 'session', sessionId: session.id },
})

if (!result.queued && result.reason === 'silenced') {
  // 用户正在看对应会话，按产品语义不重复提醒
}
```

强制提醒：

```js
desktopNotify.pushAlways({
  title: '磁盘告急',
  message: '剩余空间低于 5%',
  click: { type: 'url', url: 'https://example.com/runbook' },
})
```

## 与 v2 的差异

- API 版本为 `1.2.0`，新增稳定错误码与 `click.page.plugins` 能力，相对 v2 的 `1.1.0` 移除 `led.*` 与 `dialog.four-state` 能力；`push`/`pushAlways` 的布尔语义保持不变。
- `settings-plugins` 页面目标不再公开；`page:plugins` 仍然可用。
- `led` 固定为 `null`，没有串口控制面。
- `urgency` 接受但不改变行为；本实现没有按紧急度切换通道的能力。
- 原生显示是异步的；`queued: true` 表示宿主已接受，不表示系统已经显示成功。
- 标题/正文截断、1.5 秒去重窗口和 16 个 session id 上限是当前实现的硬边界。
- 标题 160、正文 400 个 Unicode 码点是公开 API 的归一化边界；内部通知协议按 shared 契约的 200/500 码点（`LIMITS`）截断。两组数字服务于不同层，不能互相代入；session id 200 字符、URL 2048 字符对两层都适用。URL 目标另有共享约束：percent-encoding 后的 wire 不得超过 4096 个 UTF-16 单位，因此长 Unicode URL 或包含大量需转义字符的 URL 可能在归一化阶段被拒绝；凡是编码后无法在当前的令牌/SSE/Toast 预算内表示的 URL click，一律返回 `invalid-payload`，不会静默降级为不可点击。

## 实现边界

- 适配器只做载荷归一、API 开关、去重与 `notifier.enqueue` 调用；lane、静默、原生可用性与点击目标由既有模块决定。
- 服务不新增 HTTP 路由、不重试、不跨 lane 补发。一次调用最多产生一个投递尝试。
- 所有集合有上限；`notify` 捕获归一与 notifier 异常，返回 `internal` 而不是把异常抛给其它插件。
- 类型定义从包入口导出：`NotifyApi`、`NotifyApiItem`、`NotifyApiOutcome`、`NotifyApiReason`、`NotifyClick`、`NotifySessionRef`、`NotifyUrgency`、`NOTIFY_API_VERSION`、`NOTIFY_API_CAPABILITIES`。
