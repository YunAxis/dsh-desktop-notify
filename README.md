# DSH 桌面通知（dsh-desktop-notify）

[![powered by DSH](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

DDN 为 DSH 会话事件推送桌面通知，并附带快捷跳转和聚焦静默。

## 兼容性

- DSH 适配版本：`0.3.0-rc.3`（兼容范围 `>=0.2.2-rc.2 <=0.3.1`）；
- Node.js `^24.9.0 || >=26.0.0`；
- 支持平台 Windows 10/11、Linux；

## 通知格式

| 通知 | 标题 | 正文 |
| --- | --- | --- |
| 启动简报 | `🚀 DSH 插件启动简报` | `共有N个插件成功加载，N个插件运行异常，N个插件未启用[，N个插件可升级]` |
| 会话任务 | `✅ DSH 任务完成` | `工作区/会话名:结尾输出的首段内容` |
| 持久终端 | `🖥️ DSH 持久终端已启动` / `🖥️ DSH 持久终端已终止` | `工作区/会话名:持久终端名已启动` / `工作区/会话名:持久终端名已终止（终止原因）` |
| 会话终止 | `⛔ DSH 会话终止` | `工作区/会话名:终止原因` |
| 审批请求 | `⏳ DSH 等待你的确认` | `工作区/会话名:[工具]详情` |
| 等待回答 | `❓ DSH 等待你的回答` | `工作区/会话名:问题内容` |
| 操作被拒绝 | `🚫 DSH 操作被自动拒绝` | `工作区/会话名:[工具]原因` |
| 后台任务 | `🧰 DSH 后台任务结束` | `工作区/会话名:后台任务名已完成 / 失败 / 被终止` |
| 团队任务 | `🕒 DSH 团队任务待处理` / `✅ DSH 团队任务已完成` | `工作区/会话名:任务标题` |
| 上下文压缩 | `🗜️ DSH 上下文已压缩` | `工作区/会话名:上下文已智能压缩` |
| 子代理 | `🤖 DSH 后台子代理已完成` / `⏹️ DSH 后台子代理终止` | `工作区/母会话名:子代理名已完成` / `工作区/母会话名/子代理名:终止原因` |
| 目标状态 | `🎯 DSH 目标已完成` / `🎯 DSH 目标已阻塞` | `工作区/会话名:目标-已完成` / `工作区/会话名:目标（阻塞原因或已阻塞）` |
| 定时任务 | `⏰ DSH 定时任务已启动` | `工作区/会话名:定时任务标题或提醒提示词` |
| Ralph 循环 | `🔁 DSH Ralph 循环` | `工作区/会话名:Ralph 循环已启动` / `工作区/会话名:Ralph 第 N 轮已结束` / `工作区/会话名:Ralph 工作代理报告完成（共 N 轮）` |
| 时间线 | `📋 DSH 时间线` | `工作区/会话名:「计划名」：任务树已完成` / `工作区/会话名:「计划名」：「任务名」已完成/阻塞` |
| ChatGPT 重登 | `🔑 DSH ChatGPT 需要重新登录` | `请在插件页重新登录 ChatGPT 账号。` |

## 安装

在 DSH 插件页中添加插件：

- **GitHub**：`https://github.com/YunAxis/dsh-desktop-notify`

或使用dsh-market安装，

GitHub 源安装会执行本仓库的 `prepare`，pnpm 默认拦截构建脚本可能导致安装失败，须允许执行自动化构建脚本。
Release 附件中的 `dsh-desktop-notify-<版本>.tgz` 是预构建包，安装时不执行构建脚本。

## 配置和诊断

### 动态双通知管线

| 项目 | 浏览器管线 | 原生管线 |
| --- | --- | --- |
| 投递方式 | 页面级 `Notification`，Web 上由专用 Service Worker 后备呈现 | Windows Toast/Linux D-Bus |
| 点击行为 | 在接收端切换会话；桌面端先请求宿主恢复隐藏窗口 | Web 运行时在宿主设备的浏览器打开目标，不切换其他设备的页面；Windows Desktop 原生 Toast 仅抬窗 |
| 所有 DSH 标签页关闭后 | 不接收新提醒；已显示的 Service Worker 通知若仍能收到点击，可以重开一个目标页 | 后端可用时仍在 DSH 宿主设备显示 |

普通网页不能恢复已关闭的全部标签页、窗口或浏览历史。工作线程的 [`Clients.openWindow()`](https://developer.mozilla.org/en-US/docs/Web/API/Clients/openWindow) 只能在收到相关点击后打开一个目标页，不保证浏览器完全退出后仍能收到点击。此插件没有 Web Push。新标签页没有有效会话时，由 DSH 的正常认证流程处理。

### 默认配置

除「后台任务」在安装后默认关闭（档位为「聚焦DSH页面时静默」）外，其余事件默认开启并采用「聚焦对应会话时静默」；「启动简报」没有会话归属，固定为「从不静默」。逐项设置保存在 profile 的 `cordis.patch.yml`，修改后由 loader 就地重载。

### 主动联动

「主动联动」是桌面通知主动接入其他插件的总开关，位于「宿主通知配置」的「对外 API」下方，默认开启。它适用于已有和后续新增的可选跨插件联动；关闭后，桌面通知不主动查询其他插件或根据其联动信号发出提醒。DSH 自身事件的通知仍由各自的设置控制。

### 浏览器通知权限

浏览器只在安全上下文中开放通知权限：`https://`、`localhost` 与 `127.0.0.1` 可用，通过局域网 IP 访问的 `http://` 页面不可用。该环境下 Chromium/Edge 仍暴露 `Notification`，但 `Notification.permission` 固定为 `denied`，`requestPermission()` 不会弹出授权框，修改站点权限也不会生效；Firefox 可能直接不暴露该接口。

插件页把这种状态标为“不安全上下文”。可用入口包括受信任的 HTTPS（可由反向代理提供），或通过 SSH 隧道在接收设备上用 `localhost` 访问。仅把代理上游改成回环地址不会改变浏览器看到的 HTTP 入口。普通拒绝仍需在浏览器的站点权限中处理。

插件配置页分别显示「当前浏览器」和「宿主通知配置」。权限取自当前浏览器的实时状态；插件只在当前浏览器配置和站点缓存关闭提示的选择（有效期 24 小时，在打开或返回页面时重新检查），不缓存授权。另一个浏览器、配置文件或访问地址有自己的权限；当前浏览器未授权不会修改宿主开关。局域网 HTTP 只显示不安全上下文说明，不请求权限。

### 多浏览器和设备

同一浏览器配置在同一站点的标签页共享随机接收端标识；不同浏览器、配置、设备和站点分别计算聚焦静默。插件不采集 MAC，也不用来源 IP 分组。一个接收端正在查看会话只静默该接收端；还有其他可接收的浏览器时，同一事件最多发一次。没有可用浏览器时，Web 的原生后备在宿主设备显示，访客页面不能把它静默掉。清理站点存储会清除分组，存储不可用时每个标签页独立计算。接收端分组不提供用户或权限隔离。

### 反向代理

DSH Web 必须挂在根路径；带前缀的反向代理不支持。反向代理改写 Host 时，请同时配置 DSH 的 `--public-url` 与 `--trusted-host`，或让代理保留浏览器可见的 Host。插件用 DSH WebApp 公告的 origin 校验同源数据路由并生成深链，因此只改 Host 而不配置公开地址时，页面上报和点击回执会被拒绝。任何 `Forwarded`/`X-Real-IP`/`X-Forwarded-*` 头都会使本机写路由按远程处理；SSH 隧道属于本机等价访问。

### Firefox 问题

Windows Firefox 的「设置并重启」在宿主默认 Firefox 配置的 `user.js` 中写入 `alerts.useSystemBackend.windows.notificationserver.enabled=false`。自动重启只关闭经验证的 Firefox 窗口，并等 Firefox 进程全部退出；不会关闭 Chrome、Edge 等浏览器，不强杀进程。无法验证进程或同时运行不同路径的 Firefox 时，改由用户手动重启。自动重启最多额外打开一个不带凭据的 DSH 入口，其他 Firefox 标签页由浏览器自己的[会话恢复](https://firefox-source-docs.mozilla.org/browser/components/sessionstore/docs/index.html)处理。插件不修改会话恢复设置。「撤回并重启」把托管偏好写回 `true`。

从局域网或带转发头的代理访问时，需在接收端的实际 Firefox 配置中手动设置；插件不会改宿主文件或重启宿主 Firefox。根据已验证的 Firefox 行为，`false` 用于修复点击后的会话跳转，不能保证窗口获得 Windows 前台焦点。无法确认 Firefox 兼容性的页面仍可显示通知，但有其他合格接收端时不优先选择它。

## 给其它插件调用（对外 API）

插件注册进程内 Cordis 服务 `desktopNotify`，提供 `push`、`pushAlways`、`notify` 与四态点击目标。完整契约、类型、错误码与示例见 [API.md](docs/API.md)。

## 开发

- 开发、测试与提交规则见 [CONTRIBUTING.md](docs/CONTRIBUTING.md)；
- 分层与路由见 [ARCHITECTURE.md](docs/ARCHITECTURE.md)；
- 对外 API 见 [API.md](docs/API.md)；
- 漏洞报告见 [SECURITY.md](docs/SECURITY.md)。

## 许可

GPL-3.0-or-later。版权归沐云Mvyvn（[@Mvyvn](https://github.com/Mvyvn)，[mvyvn@qq.com](mailto:mvyvn@qq.com)）与苏拾柒（[@seventeen-su](https://github.com/seventeen-su)，[seventeen_su@proton.me](mailto:seventeen_su@proton.me)）所有，详见 [COPYRIGHT](COPYRIGHT) 与 [LICENSE](LICENSE)。
