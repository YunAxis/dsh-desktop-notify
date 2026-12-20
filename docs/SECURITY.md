# 安全

## 支持范围

当前维护 3.x。3.0 处于预发布阶段，安全修复进入最新 3.x 补丁版本。2.x 历史版本不在本分支，修复按实际影响单独评估。

## 报告漏洞

未修复的漏洞不公开披露。使用 GitHub Security Advisories 私密报告：

```text
https://github.com/YunAxis/dsh-desktop-notify/security/advisories/new
```

报告包含：受影响版本、复现步骤、影响范围、是否需要本机访问权限，以及期望的披露时间。报告中不放入真实凭据、生产数据或他人隐私数据。

## 信任边界

插件有四个入口，每个入口的信任级别不同：

| 入口           | 凭据               | 能做什么                             |
| -------------- | ------------------ | ------------------------------------ |
| DSH 页面       | DSH Peer（Cookie） | 上报页面状态、接收投递、回报点击结果 |
| 系统通知点击   | HMAC 能力令牌（一次性） | 对单个目标触发一次激活               |
| 本机协议转发器 | HMAC 能力令牌（一次性） | 提交一次激活；只访问回环地址         |
| DSH 宿主       | 进程内上下文       | 订阅事件、注册路由、写账本           |
| 其它 DSH 插件  | 进程内 Cordis 服务 | 经 `desktopNotify` 推送；受 API 开关约束 |

系统通知与协议 URI 视为不可信输入；页面文本、会话标题与外部 URL 同样不可信。插件不把 `X-Forwarded-*` 当作可信来源，只用“存在任意转发头”这一事实把请求降级为远程，不用它推断原始地址或判断同源；也不根据 User-Agent 做安全判断。

## 鉴权模型

- 每条路由显式声明 `anonymous`、`required` 或 `deny`；未知路径拒绝。DSH 0.2.2-rc.2 起宿主在 handler 之前用 `webserver/authorize` 裁决 `auth`；0.2.2-rc.1 没有路由级 `auth` 参数，因此兼容下限是 `0.2.2-rc.2`，上界是 `0.3.1`。
- OS 入口使用 HMAC-SHA256 令牌：`ddn1.<payload>.<signature>`。payload 绑定目标、受众（origin）、过期时间与随机 id；签名使用常量时间比较。
- 令牌一次性：`/click`、`/activate` 与原生激活共用一个 `jti` 账本，激活前占用，重放返回 409 `token-reused`。只有在**可以证明没有产生任何用户可见效果**的失败上才归还预留（例如页面断开且不会继续导航、系统启动器在进入子进程前明确失败、桌面端确认没有执行激活）；已经抬起桌面窗口、仍会通过 302 导航、启动器超时或非零退出、启动器子进程产生后报错（`launch-error`）、激活过程抛出异常等结果不确定的情况不归还，按已消费处理。Linux D-Bus 在异步激活结果确认可重试前保留通知 id 到 URL 的映射。预留追加写入 `$DSH_HOME/state/dsh-desktop-notify/consumed.jsonl`（0600，写入后 fsync）并在启动时重放，所以重启前用过的令牌在重启后仍被拒绝；重放时清理过期记录，崩溃留下的半行记录在接收新预留前原子移除，完整坏行保持 fail-closed。压缩日志时临时文件先 fsync，再原子替换并 fsync 父目录；替换失败不会先删除旧日志。失败后存储进入不可用状态，后续预留按 fail-closed 拒绝。有效预留达到 4096 条，或日志不可读、不可写、含损坏的完整行时按 fail-closed 返回 503 `token-store-unavailable`，不淘汰仍有效的记录；恢复方式是修复或删除该日志后重启，删除等于放弃跨重启的重放保护。
- 令牌密钥保存在 DSH 状态目录，权限 0600；不进入日志、通知、账本或配置。读取时先 `lstat` 拒绝符号链接（含 Windows 重解析点），再按描述符校验设备/文件标识与单一硬链接；POSIX 上还要求当前用户所有且不向组或其他用户开放。状态目录在读密钥前验证，末级目录拒绝链接。曾以宽松权限存放的密钥会轮换，而不是收紧权限后继续使用；对应的旧通知不再有效。Windows 上由状态目录 ACL 承担属主隔离。
- 数据路由要求有效的 DSH 所有者（`owner`）Peer、同源来源和路由规定的客户端头。通知页面和诊断数据在宿主内共享，不向受限 Peer 开放；Peer 撤销会关闭已连接的 SSE 流。同源比较接受 Host 或 DSH WebApp 对外公告的 origin（`webApp.getAdvertisedUrl` / `webStartup.publicUrl`）；反向代理保留 Host 或通过 DSH 配置公开 origin。跨站表单不能设置客户端头，跨站 fetch 的预检不会获准。点击回报只接受本进程实际投递给浏览器页面的 `deliveryId`；未签发或已过期的 `deliveryId` 被忽略且不写账本，同一点击 id 的重复回报保持幂等。`deliveryId` 只在 SSE 响应接受该帧后登记：立即写入立即登记，背压排队在排空后实际写入时登记，排队期间连接关闭被丢弃的帧不登记；因此投递 `sent` 不代表已经签发，未写入的排队帧不能用于回报。
- 接收端 ID 是浏览器配置和站点内生成的随机分组标识，不是身份、凭据或会话权限。它只随已认证页面上报并存于有界内存中的页面记录，不写日志、账本或状态响应。缺少 ID 时按页面隔离；本地和远程也不因标识相同而合并，不按 IP 或 MAC 分组。`owner` 是权限，不是个人身份；会话事件不能据此证明本地归属。观察到远程或无法判为直连本机的页面后，本次插件运行不再将浏览器不可投递的事件降级到宿主原生；断连与清理不放开此边界。
- 本机副作用要求回环套接字、回环 Host、如有 Origin 也须为回环，且没有 `Forwarded`、`X-Real-IP` 或任意 `X-Forwarded-*` 头。原生通知还要求宿主监听与公开入口均为已知回环；仅存在本机页面不足以放开。无标记的代理或 SSH 隧道在全部运输信号均呈回环时仍无法区分，部署不得把它们当作人员身份认证。
- `POST /dnotify/raise` 是 owner-only、仅回环的数据路由，忽略请求体；Windows 上运行固定 PowerShell helper 恢复父进程的 Electron 主窗口，其他平台只打开固定 `dsh://open`；不接受客户端 URL，不作为通用启动器。web 宿主直接返回 204，失败不改变导航结果。
- `desktopNotify` 是进程内 Cordis 服务，不暴露 HTTP；插件页「对外 API」关闭后服务仍可读，但推送被拒绝。
- 通知能力只授权目标激活，不授权登录 DSH。插件不采集或保存宿主启动凭据。SSE 投递、`302` 和系统启动器使用仅携带目标片段的 DSH 链接；只有浏览器已有有效 DSH 会话时才能直接打开私有页面，其他浏览器通过 DSH 的正常认证进入。跳转响应带 `cache-control: no-store` 与 `referrer-policy: no-referrer`。

### OS 激活 URL 中的令牌

- OS 通知的点击目标由宿主 origin 生成，本地默认 HTTP 是 `http://127.0.0.1:<port>/dnotify/activate?t=<令牌>`；Windows Web 可能把同一路径转换为 `/dnotify/click`，`https` 或具体非回环绑定地址也只接受与宿主 origin 完全匹配的地址。无法构造可点击 URL 时 Toast 仍显示但不带点击，`/status` 记录 activation 阶段失败。令牌只在这种情况下进入 URL 查询串，不出现在通知正文、页面文本或账本中。
- 令牌有效期 24 小时，且只能使用一次；第二次请求返回 409 `token-reused`。响应带 `cache-control: no-store` 与 `referrer-policy: no-referrer`。
- 插件日志在转发前屏蔽敏感字段、能力令牌、HTTP(S) URL 和 DSH 会话 Cookie；超过检查深度的对象不转发。请求模式错误只记录固定原因，不记录输入内容。宿主或代理自身的访问日志由其各自控制。点击账本只记录 clickId、入口、结果、目标类型、页面 id 与时间。
- `/click` 的内部目标跳转只含 DSH origin 与 `#dsh-notify=` 片段；明确配置的外部 URL 目标按 URL 自身跳转。两者均不附加插件或宿主凭据。`/click` 与 `/activate` 先验证能力令牌的签名与时效，再原子预留 `jti`；只有无效令牌计入来源地址的共享请求预算，有效令牌不占用也无法被无效请求耗尽该预算。有效令牌在原子预留 `jti` 前先扣每个令牌单独的尝试预算；被限流的请求不写 `consumed.jsonl`、不归还也不占用预留，也不触发任何激活副作用。

### 本机文件与进程边界

- 令牌密钥、状态目录与 Firefox profile 的写入都先确认目标身份；路径解析与权限检查见上。
- Firefox 重启只处理已验证为同一现存 `firefox.exe` 绝对路径的进程，不依据窗口类名单独判断；发送关闭消息前复核窗口的 PID/TID。Firefox 全部退出后才用该 exe 重新启动，不终止其他浏览器，重开的 DSH 入口限已配置的同源根路径。
- `powershell.exe` 与 `reg.exe` 使用 `%SystemRoot%` 下的绝对路径，不经过 `PATH` 查找；缺少该环境变量时回退为程序名。
- Windows Toast 展示经过并发上限（3 并发、8 排队、5 秒等待）；注册失败后 30 秒内不重试，避免循环调用放大为进程风暴。

## 输入与输出

- 请求体、令牌 payload、SSE 消息由 zod schema 校验；非法输入返回 problem+json，不进入执行路径。
- 长度限制分两层：公开 `desktopNotify` API 按标题 160、正文 400 个 Unicode 码点截断；内部协议与 DSH 事件投递使用 shared 契约的 200/500 码点（`LIMITS.titleCodePoints`/`LIMITS.bodyCodePoints`）。两组数字服务于不同层，不能互相代入；session id 200 字符、URL 2048 字符对两层都适用。URL click 编码后的 wire 还受共享 4096 单位预算约束，令牌 8 KiB、SSE 帧 32 KiB、Toast 激活 URL 8 KiB；超过预算的 URL click 在归一化时返回 `invalid-payload`，不允许先展示再让点击失效。
- 浏览器服务工作线程只允许 `/dnotify/` 作用域。客户端仅使用脚本地址和作用域均符合约定的注册，且不关闭其他注册的通知。内部点击目标根据当前 DSH 页面 origin 生成，并由工作线程校验；外部目标仅在用户点击通知时打开。
- 外部 URL 只接受 `http:`/`https:`；拒绝 `javascript:`、`data:`、`file:`、空主机与控制字符（`new URL` 会静默剥离的 tab/换行也先在边界拒绝）。
- Toast XML、HTML、JSON、D-Bus 与日志分别编码；用户文本不进入命令、脚本或 HTML 模板。
- 启动外部程序使用参数数组，不经过 shell。

## 凭据与隐私

- 仓库不包含 `.env`、令牌、Cookie、证书、私钥、会话日志、通知正文或用户数据。
- 日志与账本不记录完整 URL、令牌、Cookie 或通知正文。运行故障记录固定事件、原因和计数，不记录请求正文或操作系统异常正文。
- 提交内容不包含他人的个人路径、主机名、内网地址或联系邮箱；维护者的公开署名与联系邮箱只出现在 README、COPYRIGHT 等署名文件中。
- 报告安全问题时不附带真实用户数据；复现使用合成样本。

## 依赖

- 运行时依赖锁定在 lockfile；`npm audit --omit=dev` 的 high/critical 阻断发布。
- 构建工具使用精确版本；不使用 `postinstall` 执行网络下载。
- 新增运行时依赖需要说明用途、失败边界与替代方案；依赖升级独立提交。

## 平台约束

- Windows 原生后端在首次原生投递时向当前用户 HKCU 写入 AUMID，并在后台注册兼容用的 `dsh-notify:` 协议；协议键写入 `Owner` 标记，发现属于其它程序时报告冲突而不覆盖；归属无法验证（读取失败、未知输出或探测被策略拦截）时同样 fail-closed，不覆盖也不删除，`/dnotify/uninstall-windows` 在确认后只删除本插件所有的键；该路由要求本机 owner 与回环来源。注册与注销在进程内串行执行；注销改为固定 PowerShell 脚本，经 UTF-8 标准输入传入期望命令，脚本复核 `Owner` 与命令值完全一致后删除本插件的键，归属或命令不匹配时不删除；普通 Unicode 与单引号路径保持原样，双引号、`%` 或控制字符路径在注册前即被拒绝，注册与注销使用同一校验。注销与外部进程并发改写注册表的竞态属于不在范围的本机多进程边界。宿主还把当前监听端口写入 `%LOCALAPPDATA%\dsh-desktop-notify\activate-port`；只有最终点击目标为回环 `/dnotify/click` 时才写入或更新该记录，切换为 `dsh://open`、无点击或非回环目标时清除旧记录，端口写入按更新代次串行化：旧写入失败不会取消更新的值，同一值失败后下次请求会重试，关闭会取消尚未开始的写入并等待在途写入，不再产生延迟写入。协议转发脚本只在端口记录存在且与 URI 端口一致时发送令牌，记录缺失、为空或端口不符都拒绝（显式诊断覆盖除外）。兼容脚本不使用代理、不跟随重定向，只接受目标监听端的 2xx 响应。无按钮通知只依赖 AUMID；协议注册失败不阻断显示，由 `/status` 报告 click 失败阶段。Web 运行时的 Toast 点击打开宿主回环 origin 的 `/dnotify/click`，不依赖该协议；桌面端 launch 为 `dsh://open`，宿主未注册该入口时 launch 记为 `unavailable`，Toast 显示但点击不生效。激活 URL 无法表示时 Toast 仍显示，但点击目标被省略并记录 activation 阶段错误。Windows 原生展示前先探测通知设置；`notifications-disabled`、身份注册失败或 helper 缺失等确定不可用状态不会继续尝试展示，只有瞬时探测失败才允许尝试一次。注册内容不含通知正文或令牌。
- DSH Desktop 页面使用 `dsh-app://app`；Service Worker 不可用，页面不能聚焦隐藏窗口。桌面端由宿主抬窗：Windows 使用固定 PowerShell helper 恢复窗口句柄，其他平台走 `dsh://open`；页面点击先请求 `POST /dnotify/raise`，该路由只接受 owner、回环来源与客户端头，不接收 URL 或载荷。兼容原生点击需要 SSE 时只选回环上报的 Desktop 页面，不切换远端 Web 会话；无本地 Desktop 页面时只抬窗。
- Linux 的 D-Bus 回复绑定至发送请求时选定的通知服务唯一名称；激活信号还检查对象路径、接口与签名。通知服务所有者变更时，旧通知映射立即失效。
- 插件不伪造 Windows 前台权，不使用 `SendInput`、`ALT` 或 `AttachThreadInput`。
- Firefox 通知兼容性偏好只在 Windows Firefox 中显示，写入与重启须通过直连本机判定；远程只获手动设置指引，不读取宿主 profile、不写宿主文件、不重启宿主 Firefox。宿主不是 Windows 时不扫描 Firefox profile。安装级默认同时读取现代主索引 `installs.ini` 的 `[<HASH>] Default=...` 与旧备份 `profiles.ini` 的 `[Install<HASH>] Default=...`：现代主索引给出默认时以它为准并忽略旧备份条目，没有默认时回退旧索引。默认 profile 目录指向 Firefox 根外时拒绝写入并返回 `default-profile-outside-root`；缺失、不是目录或无法解析真实路径时拒绝写入并返回 `default-profile-unavailable`，界面不再把它误报为位于目录之外；两种情况都不会改写其它 profile。`user.js` 超过 1 MiB、是符号链接或读取失败时拒绝写入并保留原文件；符号链接的目标仍会被读取用于显示当前值，成功写入使用临时文件原子替换。
- 不引入浏览器扩展；没有扩展时，原生通知点击无法选中已有后台标签，这是平台边界。

## 不在范围

- 已获得本机用户权限的攻击者读取进程内存或修改用户配置。
- DSH 自身的认证、会话隔离与插件加载器漏洞。
- 多个插件宿主进程不共享同一通知状态目录。跨进程写入与轮转没有互斥，不属于持久重放防护的支持范围。
- 操作系统通知中心、Focus Assist 或桌面环境的策略行为。
- 第三方浏览器扩展、系统代理或输入法注入。
