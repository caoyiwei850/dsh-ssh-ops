# SSH 出站代理（SOCKS5 / HTTP CONNECT）设计说明

> 状态：**已实施**（2026-12-04，含 §12 的方案 A） · 适用版本：0.4.15 之后
> 目标读者：维护者 / 实施者。行号以 v0.4.15 为准，改动前请以符号名重新定位。

## 0. 结论摘要

- **现状**：插件只有「跳板机（ProxyJump）」，没有任何出站网络代理能力；`ssh2` 本身不读 `HTTP_PROXY`/`ALL_PROXY`，设环境变量无效。
- **方案**：给 SSH 资源增加可选 `proxy { type: "socks5" | "http", host, port, username? }`，密码走宿主凭据库；连接时先用 `node:net` 与代理完成握手拿到一个 socket，交给 `ssh2` 的 `sock` 选项（跳板链已经在用同一注入点）。
- **影响面**：新增 1 个模块，改 5 个文件，加 1 个测试文件；**零新依赖、不动 ssh2 版本、无存储迁移**（新字段可选，老记录照常加载）。
- **成本**：约 650 行变更（含测试），一个工作日内可完成并验证。
- **补充（2026-12-04 修订）**：原计划**未覆盖 OpenSSH 配置导入**——现状是带 `ProxyCommand` 的 Host 会整条导入失败。是否顺带解析见 §12，建议选 A（白名单解析）。

## 1. 现状与代码事实

### 1.1 连接建立只有三条路径

| 步骤 | 位置 | 说明 |
|---|---|---|
| 组装 `connectConfig` | `src/index.js:1159` `connectInternal` | host/port/username/readyTimeout/keepalive + 主次认证因子 |
| 建立传输 | `src/index.js:1352` `connectClient` | 直连（ssh2 自己拨号）或先建跳板链再给 `sock` |
| 跳板链 | `src/index.js:1563` `connectChain` | 逐跳 `forwardOut` 出 stream，作为下一跳/目标的 `sock`（`hopConnectConfig.sock`） |
| socket 注入点 | `src/index.js:1439` | `if (sock !== undefined) config.sock = sock;` |
| 横幅修复 | `src/index.js:1532` `openRepairedSock` | 有能力自建 `net.createConnection`，也接受传入的 upstream socket |

### 1.2 为什么 ProxyJump 解决不了

ProxyJump 的每一跳都必须是**一台已保存的 SSH 服务器**，且第一跳必须能直连。用户场景是「目标机只能经 HTTP/SOCKS 代理到达」，第一跳本身就连不上，链路无从开始。

### 1.3 其他证据

- 保存服务器的高级选项只有：默认项目目录、登录命令、主机指纹校验、第二因素、SSH agent 转发、远程工作区（`src/client/SshResources.jsx:305` 起）。没有代理字段。
- OpenSSH 配置导入把 `ProxyCommand` 明确标为不支持（`src/openssh-import.js:137`）。
- `src/socks5.js` 是 **SOCKS5 服务端**（`ssh -D` 的等价物，给第三方当出口），方向与本需求相反，但它的协议帧解析可以复用同一套常量与写法。

## 2. 目标与非目标

### 2.1 目标

1. 已保存的 SSH 资源可选配置出站代理：**SOCKS5**（RFC 1928，含用户名/密码认证）与 **HTTP CONNECT**（含 Basic 认证）。
2. 代理密码只进 DSH 凭据库，不出现在浏览器存储、工具结果、日志与对话中。
3. 与现有能力正交：TOFU 指纹校验、断线重连、横幅修复、跳板链、SFTP/隧道/数据库隧道、加密备份导入导出。

### 2.2 非目标（明确不做，避免范围蔓延）

- 不支持 PAC / 自动代理发现 / 按目标分流。
- 不支持代理链（代理 A → 代理 B）。
- 不支持给 `ssh_connect`（不保存的临时连接）配代理 —— 临时连接仍直连。
- 不改 server 侧动态 SOCKS5 隧道（那是「从服务器出网」，与本需求相反）。
- 不改数据库直连（MySQL/PG 直连不受影响；走 SSH 隧道时天然继承代理）。

## 3. 方案对比

| 方案 | 做法 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| A. 本机桥（不改代码） | `ssh -o ProxyCommand='nc -X 5 -x proxy %h %p' -N -L 2222:TARGET:22 TARGET`，资源填 `127.0.0.1:2222` | 今天可用 | 要常驻进程、指纹记在本地地址、HTTP 认证带不了、每台机一套 | 仅作过渡 |
| B. 引入 npm 代理库 | `socks` / `http-proxy-agent` | 现成实现 | 新增生产依赖；本项目风格是零依赖自写（已有 socks5 服务端先例） | 不采纳 |
| C. 自写最小代理客户端 + `ssh2.sock` | 本文方案 | 零依赖、可控错误语义、复用现有注入点 | 需自己保证协议细节与超时 | **采纳** |

## 4. 数据模型

### 4.1 保存的资源（新增字段）

```js
proxy: {
  type: "socks5" | "http",   // http = HTTP CONNECT
  host: string,              // 代理地址（域名或 IP，最长 255）
  port: number,              // 1-65535
  username?: string          // 可选；SOCKS5 用户名/密码 或 HTTP Basic 的用户名
} | null
```

- 代理密码引用为 `DSH_SSH_OPS_{PROFILE_STEM}_{REVISION}_PROXY_PASSWORD`。首次配置、更换代理或恢复备份时生成新的随机版本号。重连前后核对路径，凭据读取失败时终止连接。含代理的备份使用 v2，直连备份保留 v1。
- 存储记录 schema（`src/index.js:168` `profileRecordSchema`）加 `proxy: z.object({...}).nullable().optional()`。**必须 optional**：DSH 重开 domain 时会用记录 schema 重新校验全部旧记录，字段非可选会让整个 domain 启动失败（项目历史上 #20 就是这么炸的）。
- 请求 schema（`src/schemas.js:290` `profileSaveRequestSchema` 继承的 `profileMetadataSchema`）同步加字段；返回体（`src/schemas.js:312` `profileInfoSchema`）加 `proxy` 与 `proxyPasswordConfigured`，**不含密码**。

### 4.2 语义：代理作用于「第一个真正拨号的 TCP 连接」

| 配置 | 实际链路 |
|---|---|
| 只有代理 | `本机 → 代理 → 目标:22` |
| 代理 + 跳板 A、B | `本机 → 代理 → A → forwardOut → B → forwardOut → 目标:22` |
| 只有跳板 | 现状不变 |

这与 OpenSSH 的语义一致（`ProxyCommand` 只影响调用方自己发起的那次连接，跳板内部回环由 `-J` 负责）。后续几跳因为走上一跳的 `forwardOut`，代理配置被忽略——**UI 必须写明这一点**，否则用户会以为每跳都过代理。

## 5. 连接流程（改动后的顺序）

1. `connectClient` 入口：若 `record.proxy` 且本次要拨号（无论后面有没有跳板），先 `await connectThroughProxy(...)` 拿到 `proxySock`；超时 = `min(readyTimeout, 15000)`。
2. 有跳板：`connectChain(proxyJump, host, port, proxySock)` —— 新增第 4 个参数作为**第一跳的初始 sock**（现有 `if (sock !== undefined) hopConnectConfig.sock = sock` 正好承接）。
3. 无跳板：`sock = proxySock`，走现有 `if (sock !== undefined) config.sock = sock`。
4. 横幅修复（`openRepairedSock(record, sock)`）自动复用传入的 sock，无需改动。
5. `ssh2` 握手、指纹校验（`attachHostVerifier` 仍用目标的 host/port）、认证——全部不变。

错误与重试：

| 情况 | 错误码 | 是否重试 |
|---|---|---|
| 代理连不上 / 超时 / 拒绝 | `proxy-unreachable` | 是（沿用 `CONNECT_RETRIES` 指数退避） |
| 代理认证失败（SOCKS5 auth 失败、HTTP 407） | `proxy-auth` | **否**（与 host-key 失败同级，立即返回） |
| 代理协议异常（应答非法、CONNECT 被拒） | `proxy-refused` | 否 |
| 代理不接受该目标（SOCKS5 REP ≠ 0） | `proxy-refused`，带 REP 含义 | 否 |

断线重连（`src/index.js:1731` `scheduleReconnect`）会重新走 `connectClient`，因此每次重连都会重建代理 socket；必须在失败分支里销毁上一轮的 socket（见风险 2）。

## 6. 改动清单

| # | 文件 | 改动 | 风险 |
|---|---|---|---|
| 1 | `src/ssh-proxy.js`（新增，~200 行） | `connectThroughProxy(proxy, targetHost, targetPort, { password, timeoutMs, signal })`；内部：SOCKS5 握手/认证/CONNECT/应答解析；HTTP `CONNECT` + Basic 认证 + 头部解析；统一 `destroy()` 与残留字节回填 | 中（协议细节，见风险 1） |
| 2 | `src/schemas.js` | 新增 `proxyConfigSchema`；`profileMetadataSchema`（~279）与 `profileInfoSchema`（312）接入 | 低 |
| 3 | `src/index.js` | `profileRecordSchema`（168）加 `proxy`；`profileSave`（2061）持久化 `proxy` 并在返回值 `credentialRefs` 里加 `proxyPassword`；`profilePublic`（1870）回传 `proxy` + `proxyPasswordConfigured`；`profileDelete`（2145）清理代理密码；`connectInternal`（1159）在 `record` 上挂 `proxy` 并解析密码；`connectClient`（1352）建 socket 并注入；`connectChain`（1563）加 `initialSock` 参数；错误分类上抛 `proxy-*` | 中 |
| 4 | `src/resource-backup-store.js` | `refs()`（22）加 `proxyPassword`；`collectResourceBackup`/`restoreResourceBackup` 带上并写回（备份已加密，密码只在密文里） | 中（漏了就静默丢密码） |
| 5 | `src/client/SshResources.jsx` | 「高级选项」加「网络代理」区块：类型（无/SOCKS5/HTTP CONNECT）、地址、端口、用户名、密码（占位显示已保存 + 清除勾选）；保存时按现有模式 `credentials.set(saved.credentialRefs.proxyPassword, …)`（同 196-240 行现有写法）；保存前做字段基本校验 | 低 |
| 6 | `src/i18n/messages.en.js` | 新增文案（约 20 条），用 `npm run i18n:extract` 校验 | 低 |
| 7 | `src/typert.js` | 补 `SshProfileSaveRequest`/`SshProfileInfo` 的 `proxy` 字段，顺带修已有的字段漂移（`proxyJump`/`loginCommand`/`execPolicy` 缺失、`downloadRemoteHash` 重复） | 低（`test/typert-sync.mjs` 会检查） |
| 8 | `test/ssh-proxy.mjs`（新增，~250 行） | 假 SOCKS5 / 假 HTTP 代理服务端；成功、认证失败、拒绝、超时、残留字节、schema 往返、备份往返 | — |
| 9 | 现有测试 | `test/domain-records.mjs`、`test/credentials.mjs`、`test/profile-connection.mjs` 视改动补断言；`test/manifest.mjs` 不受影响 | 低 |
| 10 | 文档 | README「能做什么」、`docs/product-guide.md`/`.en.md` 功能详解、CHANGELOG、本文件状态改「已实施」 | 低 |
| 11 | 仓库索引 | 实施完成后跑一次 `aoci_maintain`（本仓已接 AOCI），再 `codegraph sync` | 低 |

## 7. 影响面分析

### 7.1 兼容性

- **老记录**：`proxy` 为可选字段，缺省即直连；不需要存储迁移，不需要新 domain 版本（`ssh_ops_profiles` 版本保持 1）。
- **老备份 → 新版本**：无 `proxy` 字段，解析为缺省（直连），正常导入。
- **新备份 → 旧版本**：会**硬失败**而不是静默忽略——`savedSchema.profiles[].secrets` 是 `.strict()` 校验（`src/resource-backup-store.js:15`），多出的 `proxyPassword` 键会让旧版本整包拒绝。CHANGELOG 必须写明「含代理配置的备份需要同版本或更新版本导入」。
- **API**：`profileSave` / `profilePublic` 增加字段属于向后兼容的扩展；`connectChain` 参数追加不改变现有调用语义。
- **工具面**：Agent 工具（`ssh_connect_profile` 等）不受影响；`ssh_ops_profiles` 管理工具若回显 profile 会多出 `proxy` 字段（无密码）。

### 7.2 安全

- 密码只经 `credentials.set/unset` 进宿主凭据库；`profilePublic` 只回 `proxyPasswordConfigured: boolean`。
- 代理地址/用户名会进记录与备份（与 host/username 同级），密码不会。
- 工具结果与终端输出天然不含代理密码；`src/redact.js` 无需改动（但也**不能**把代理配置拼进任何返回文案）。
- 加密备份（`resource-backup-crypto.js`）已覆盖全部 secrets 数组，只需把 `proxyPassword` 放进 `refs()`。

### 7.3 运行时行为

| 场景 | 行为 |
|---|---|
| 代理慢/挂 | 受 `min(readyTimeout, 15s)` 约束，失败按瞬态退避重试（最多 3 次） |
| 代理认证错 | 立即失败并给出「代理认证失败」，不重试、不落到「服务器不可达」的误导文案 |
| 断线重连 | 每次重连重建代理 socket；旧 socket 必须销毁 |
| 横幅修复 | 与代理共存：修复读取的是同一个 socket（`openRepairedSock` 已支持 upstream） |
| 网络设备（VRP 等） | 与代理无关，exec 探测/PTY 回退逻辑不变 |
| SFTP / 隧道 / DB 隧道 | 复用同一条 SSH 连接，自动继承代理，无需额外改动 |
| 指纹 | 仍记录/校验**目标机**的 host key（不是代理的） |

### 7.4 性能与依赖

- 每个连接多一次本地→代理的握手（同城 < 50ms），无新依赖、无新进程。
- 代理不可达时的一次失败最多增加 15s（受 readyTimeout 约束），与现有直连超时量级相同。

## 8. 风险与对策

| # | 风险 | 后果 | 对策 |
|---|---|---|---|
| 1 | HTTP CONNECT 响应后，socket 缓冲区可能已包含目标送来的 SSH banner 字节（代理与目标之间可能提前推数据） | 丢弃残留 → 握手失败/卡死 | 解析完响应后把多余字节 `sock.unshift(rest)` 再交给 ssh2；单测专门覆盖「响应头 + banner 同包到达」 |
| 2 | 代理连接失败/重试时 socket 未销毁 | 句柄泄漏，重连多次后耗尽 fd | `connectThroughProxy` 内部 `try/finally`，失败即 `destroy()`；`connectClient` 失败分支销毁本轮 sock |
| 3 | 认证失败被当成瞬态反复重试 | 代理侧触发风控/封禁 | 错误码 `proxy-auth` 直接返回，与 host-key 失败同路径 |
| 4 | 用户误解「代理作用于哪一跳」 | 配了代理仍连不上，误判为 bug | UI 文案写明「作用于本资源发起的第一条连接；有跳板时是第一台跳板」 |
| 5 | 备份恢复漏掉代理密码 | 换机后静默要重新输入 | `refs()` 扩展 + `test/resource-backup-store.mjs` 补断言 |
| 6 | 记录 schema 写成必填 | 开机时 domain 校验失败，插件起不来（#20 同型） | 必选 optional + `test/domain-records.mjs` 加老记录回读用例 |
| 7 | `typert.js` 手写类型继续漂移 | `test/typert-sync.mjs` 红 | 同批补齐字段 |

## 9. 验证计划

**自动**（`npm ci && npm run build && npm test && npm run lint`）：

- `test/ssh-proxy.mjs`：SOCKS5 无认证/用户名密码、REP 非 0、HTTP 200/407/非 200、残留字节、连接超时、socket 销毁；`connectThroughProxy` 与假代理端到端。
- `test/domain-records.mjs`：无 `proxy` 的老记录可读；带 `proxy` 的记录往返。
- `test/credentials.mjs`：代理密码写入/解析/删除路径。
- `test/resource-backup-store.mjs`：导出→导入后代理配置与密码保持。
- `test/profile-connection.mjs`：复用判定不受新字段影响。

**手工**（需要真实代理 + 真实服务器）：

1. 直连不通、配置代理后能连上：终端、SFTP、隧道、数据库隧道各跑一次。
2. 故意填错密码 → 报「代理认证失败」且不重试；填错端口 → 报不可达并重试 3 次后失败。
3. 拔掉代理进程 → 断线重连按退避重试，恢复代理后自动连回。
4. 代理 + 跳板组合：确认第一跳走代理、后一跳走 forwardOut。
5. 指纹：首次连接记录目标机指纹；换代理不影响；目标机换 key 时仍按 TOFU 拒绝。

## 10. 里程碑

| 阶段 | 内容 | 产出 |
|---|---|---|
| P1 | `src/ssh-proxy.js` + `connectClient`/`connectChain` 注入（先跑通 SOCKS5） | 能连，无 UI |
| P2 | HTTP CONNECT + 认证 + 凭据存取 + 备份 | 功能完整 |
| P3 | UI（高级选项区块）+ i18n + 测试补齐 + 文档 + 索引维护 | 可发布 |

## 11. 待确认的开放问题

1. **代理认证**：SOCKS5 用户名/密码、HTTP Basic 是否都要（我按都要实现，可砍）。
2. **共享代理凭据**：多台服务器共用一个代理账号时，是否要像「共享凭据」那样抽出一份可复用的代理凭据？（默认先做每资源独立，复用靠手工重填）
3. **临时连接**：`ssh_connect` 不保存的连接是否需要支持代理？（默认不做）
4. **「测试代理」按钮**：保存前点一下验证代理连通性？（默认不做，靠保存后连接报错）
5. **语义确认**：有跳板时「代理只作用于第一跳」是否可接受（与 OpenSSH 一致）。
6. **OpenSSH 导入**：是否顺带解析 `ProxyCommand`（见 §12，建议选 A）。

## 12. OpenSSH 配置导入（原计划遗漏，需决策）

### 12.1 现状（代码事实，2026-12-04 核对）

- `scanOpenSshConfig` 只读 `Host/HostName/User/Port/IdentityFile/ProxyJump/ProxyCommand` 这几项；`ProxyJump` 会转成跳板链，**`ProxyCommand` 读到后仅用于判一个问题标记**：
  `if (proxy && proxy.toLowerCase() !== "none") issues.push("ProxyCommand");`（`src/openssh-import.js:137`）
- 解析出的值随后**被直接丢弃**，返回的 entry 里没有代理字段（`src/openssh-import.js:140`）。
- 导入阶段对 `unsupported` 的条目直接判失败：`reason = entry.unsupported ? "unsupported" : …`，明细里只回显 issue 名 `ProxyCommand`（`src/index.js:2010`）；真正落库的调用只传 `name/host/port/username/authKind/groupId/proxyJump`（`src/index.js:2017`）。

**结论**：现在导入一个用 `ProxyCommand` 配了代理的 Host，会得到「配置暂不支持」，整台服务器不会建；用户得手抄地址到高级选项。原设计文档（§2 非目标、§6 改动清单）都没覆盖这一点，属于漏项。

### 12.2 为什么不能"直接导入"

OpenSSH **没有代理指令**，只有两种表达：`ProxyJump`（跳板，已支持）和 `ProxyCommand`（任意 shell 命令）。所以"按 ssh 配置导入代理"本质是解析一条命令行：

| 真实写法 | 能否确定性映射 |
|---|---|
| `ProxyCommand nc -X 5 -x 127.0.0.1:1080 %h %p` | 能 → SOCKS5 |
| `ProxyCommand nc -X connect -x proxy:8080 %h %p` | 能 → HTTP CONNECT |
| `ProxyCommand ncat --proxy proxy:1080 --proxy-type socks5 %h %p` | 能 → SOCKS5 |
| `ProxyCommand corkscrew proxy 8080 %h %p` | 能 → HTTP CONNECT |
| `ProxyCommand ssh -W %h:%p jump` | 语义等价于 ProxyJump，但 v1 不自动改写跳板链（见 §12.3） |
| `ProxyCommand cloudflared access ssh --hostname %h`、`socat …`、`sshpass -p …` | 不能 → 保持不支持 |
| `ProxyCommand /path/to/my-wrapper %h %p` | 不能（任意可执行文件，无法推断语义） |

解析任意 shell 等于写一个 shell 解释器，不可行；只能**白名单 + 失败即保持现状**，绝不猜测、绝不执行命令。

### 12.3 三个选项

**选项 A（推荐）：白名单解析**

严格 argv 匹配（必须出现 `%h`/`%p` 占位符，多余参数一律判不能识别）：

| 工具 | 形态 | 映射 |
|---|---|---|
| `nc`（Apple/OpenBSD） | `nc -X 5 -x H:P %h %p`（选项顺序不限） | socks5 |
| `nc` | `nc -X connect -x H:P %h %p` | http |
| `ncat` | `ncat --proxy H:P --proxy-type socks5\|http %h %p` | socks5 / http |
| `connect` | `connect -S H:P %h %p` / `connect -H H:P %h %p` | socks5 / http |
| `corkscrew` | `corkscrew H P %h %p` | http |
| `ssh -W %h:%p <别名>` | 不识别（v1 有意不做：需要跨 Host 解析别名并改写跳板链，收益低、风险高）。导入后手动加一条跳板即可 | — |

配套规则：

- **不导入密码**：命令里出现 `user:pass@`、`-p`、`-P`、`--password` 之类形态时，只导 host/port/username，**密码丢弃**并在预览标「代理密码需手填」；原文不写进结果、日志或对话。
- **绝不执行** `ProxyCommand`，只做字符串解析与字段校验（长度、字符集、端口范围），失败时把原命令截断回显（≤120 字符）供人工判断。
- 与 `ProxyJump` 同时存在时，代理作用于第一跳——正好等价于 OpenSSH 的语义。

改动（在 §6 清单外追加）：

| # | 文件 | 改动 |
|---|---|---|
| 12a | `src/openssh-import.js` | 新增 `parseProxyCommand(command)`（纯函数、可单测）；entry 增加 `proxy` 字段；只有解析失败或出现无法映射的形态才 `issues.push("ProxyCommand")`；`ssh -W` 形态转跳板 |
| 12b | `src/index.js` | 预览回传 `entry.proxy`；`profileSave` 调用透传 `proxy`（`src/index.js:2017`） |
| 12c | `src/schemas.js` | `openSshImportResultSchema` 的 preview entry 加 `proxy`（可选） |
| 12d | `src/client/SshResources.jsx` | 预览行显示「代理：SOCKS5 127.0.0.1:1080」或「代理无法自动识别，导入后可手填」 |
| 12e | `test/openssh-import.mjs` | 每种形态的解析用例 + 拒绝用例 + 「命令含密码时结果里不含密码」+ 「不执行命令」（用副作用证明：临时目录里放一个会被执行就会留下痕迹的脚本，断言无痕迹） |
| 12f | i18n / 文档 | 新文案；产品文档导入章节说明「代理为尽力识别」 |

工作量：约 +0.5 天（含测试）。

**选项 B（最省）：只回显，不解析**

预览里展示 `ProxyCommand` 原文（截断），导入仍判不支持（或允许导入但代理留空并提示手填）。只改 12c + 12d，约 1 小时。适合「配置里 ProxyCommand 写法五花八门、不想维护解析器」的情况。

**选项 C：不做**

保持现状（整条失败 + 提示手填代理）。改动为 0，但用户体验最差。

### 12.4 建议

选 **A**：覆盖 `nc/ncat/corkscrew/connect` 已能吃掉绝大多数 macOS/Linux 用户的代理配置；解析器是纯函数，失败即回退到现状，风险可控。若你的 `~/.ssh/config` 里有代理，把那一行 `ProxyCommand` 发我，我可以先确认能否被白名单覆盖。

## 13. 实施记录（2026-12-04）

按 P1–P3 一次完成，实际落点：

| 文件 | 结果 |
|---|---|
| `src/ssh-proxy.js`（新增） | SOCKS5（含用户名密码）+ HTTP CONNECT（含 Basic）；`ProxyError` 带 `proxy-auth` / `proxy-refused` / `proxy-unreachable`；应答后的残留字节回填 socket |
| `src/index.js` | 记录 schema 加可选 `proxy`；`profileSave` / `profilePublic`（含 `proxyPasswordConfigured`）/ `profileDelete`；`connectInternal` 解析代理密码；`connectClient` 先建代理 socket、再走跳板链；`connectChain(…, initialSock)` |
| `src/schemas.js` | `proxyConfigSchema` + 三处接入（保存请求、资源信息、导入预览） |
| `src/openssh-import.js` | `parseProxyCommand()`：`nc -X 5\|-X connect -x`、`ncat --proxy`、`connect -S\|-H`、`corkscrew`；`ProxyCommand` 整行收集（原先只取第一个词）；内嵌凭据一律拒绝 |
| `src/resource-backup-store.js` | secrets 增加 `proxyPassword`，`refs()` 增加对应槽位 |
| `src/client/SshResources.jsx` | 高级选项「网络代理」区块；导入预览显示识别到的代理 |
| `src/typert.js` | `ProxyConfig` 类型 + 两个声明补字段，顺带修掉重复的 `downloadRemoteHash` |
| 测试 | 新增 `test/ssh-proxy.mjs`（10 项）；`test/openssh-import.mjs` 加 4 项；`credentials` / `domain-records` / `resource-backup-store` / `dual-factor` / `login-command` / `project-directory` 补断言 |
| 文档 | README ×2、产品文档 ×2、CHANGELOG |

验证：`npm ci` → `npm run lint` 通过；`npm test` **357 项全过**（含新增 14 项）。环境注：若本机 npm 缓存目录被 root 所有的文件污染，`npm pack` 类测试会 EPERM 失败，此时把 `npm_config_cache` 指向一个可写的临时目录即可，与本改动无关。

### 13.1 审查回合修复（2026-12-04 第二轮）

设计评审发现 6 个问题，均已修复并补回归：

| # | 问题 | 修复 |
|---|---|---|
| 1 | 代理 + 跳板链时隧道连到**目标机**而不是第一跳，跳板被绕过、还会把目标的 host key 记到跳板名下 | 抽出 `proxyDialTarget(record)`：有链时取 `proxyJump[0]`；`connectClient` 统一走它 |
| 2 | `proxy-refused` 被当瞬态重试（4 次、3.5s），错误码被压平成 `connect-failed` | 只对 `proxy-unreachable` 重试；`proxy-auth` / `proxy-refused` 直接返回并保留 code |
| 3 | 取消连接无法打断代理握手，要等满超时 | `connectThroughProxy` 新增 `onSocket` 回调，`connectClient` 把 socket 挂到 `record.pendingSocket`；`cancelProfileConnect`/`disconnect` 销毁它 |
| 4 | 拨号与握手各算一份超时，单次尝试可达 2× | 一个 `deadline` 覆盖两段 |
| 5 | `::ffff:192.0.2.1` 被按十六进制解析成错误地址 | `expandIpv6` 把点分末段当两个十进制组；测试断言完整 16 字节 |
| 6 | 移除代理不清密码，换代理后会静默复用 | 保存时 `!proxyType` 即 `unset(proxyPassword)` |
| 附 | 重连成功直接覆盖 `record.hops`，旧跳板 client 泄漏；`typert.js` 声明仍缺字段；HTTP CONNECT 目标 host 可注入请求头 | 覆盖前关闭旧 hops；补齐声明字段；`httpHandshake` 拒绝控制字符/空白 |

测试从 10 项扩到 15 项，新增覆盖：代理目标必须是第一跳（真实 `connectClient` + 记录 DST 的假代理）、拒绝不重试且保留错误码、取消销毁在途 socket、HTTP CONNECT 拒绝注入、IPv6 完整字节。

### 13.2 第三轮审查修复（2026-12-10）

| # | 问题 | 归因 | 修复 |
|---|---|---|---|
| 1 | 代理 TCP 拨号阶段无法取消，取消要等满超时（实测 4004ms） | 本次引入 | `connectThroughProxy` 在 `net.createConnection` 后**立即**发布 socket 给 `onSocket`，不再等 `connect`；`dialProxy` 补 `close` 监听，dial 期被销毁时立刻以 `proxy-unreachable` 拒绝 |
| 2 | 代理侧瞬时断连（ECONNRESET）被误判为 `proxy-refused`，只试 1 次 | 本次引入 | catch 里用 `isTransientConnectError` 区分：底层瞬态错误映射为 `proxy-unreachable`（走退避重试），只有协议层失败才是 `proxy-refused` |
| 3 | 改代理配置后仍复用旧连接（旧路由、旧密码） | 本次改动未同步扩展复用判定 | `findReusableProfileConnection` 增加 `sameProxy` 比较（type/host/port/username，`undefined` 与 `null` 等价）；`src/profile-connection.js` 此前零改动，本次补齐 |
| 附 | 取消代理握手返回 `proxy-refused` 而不是 `connect-cancelled` | 本次引入 | 代理分支 catch 先判 `record.closing`，返回 `connect-cancelled`（客户端对该码静默） |

回归测试：`test/ssh-proxy.mjs` 加 2 条（RST 走瞬态、拨号期发布 socket 可被打断）；`test/profile-connection.mjs` 加 5 条代理身份比较断言。共 366 项全过。

归因说明：#1、#2 是新增代码本身的缺陷；#3 的代码位置（`profile-connection.js`）是 0.3.3 既有文件，但缺陷只在本次引入 `proxy` 字段后才产生实际后果，属本次改动必须同步而未同步。

### 13.3 第四轮审查修复（2026-12-10，7d-code-reviewer 复审）

| # | 问题 | 修复 |
|---|---|---|
| 中等 1 | 自动重连对永久性代理失败无限重试（实测 4.2s 内重试 3 次且无上限，与设计 §8 风险 3 相悖） | `scheduleReconnect` 停止条件加入 `proxy-auth`/`proxy-refused`/`connect-cancelled`；`proxy-unreachable` 仍走退避重试 |
| 中等 2 | 换代理后旧密码被静默发往新代理（触发条件：代理 A 存密码 → 改成代理 B、密码框留空 → 保存） | 双端收口：客户端按 type/host/port/username 判身份变化即 unset；宿主 `profileSave` 在 `previous.proxy !== null && (proxy === null \|\| proxyChanged)` 时 unset |
| 中等 3 | 备份导入去重忽略 proxy（同名不同代理被当作重复跳过，迁移后仍走旧路由） | `resource-backup-store.js` 的 `identity()` 纳入 `proxyIdentity`（type/host 小写/port/username） |
| 轻微 2 | FIN 与 RST 分类不一致（代理重启既可能 FIN 也可能 RST） | `HandshakeReader.onEnd`/`onClose` 改为 `proxy-unreachable`，即"尚未收到协议应答就结束"统一算瞬态 |
| 轻微 3 | HTTP CONNECT 状态行解析不健壮（`100 Continue` 后跟 200 误判、小写 `http/1.1` 误判） | 改为循环读状态行，1xx 继续读最终应答，正则加 `i` 标志并允许 `HTTP/1` 无次版本号 |

### 13.4 第五轮：轻微问题清零（2026-12-10）

上一轮记录在案的 4 项轻微问题全部修复：

| # | 问题 | 修复 |
|---|---|---|
| 轻微 1 | `src/index.js` 远程工作区两处复用点未传 `target`，改代理后仍复用旧路由 | 两处补 `target`（保存的资源记录）；顺手去掉重复的 profile 查询 |
| 轻微 4 | 诊断阶段把代理失败混入 `network`，与「服务器不可达」不可区分 | `diagnosticStages` 新增 `proxy` 阶段（`ConnectionDiagnostics.jsx` 加「网络代理」标签）；代理拨号期间 `stage = "proxy"`、成功后 `mark("proxy")`；代理建链时不再重复 `mark("network")`（那条直连从未发生） |
| 轻微 5 | `connectChain` 位置参数相邻，未来按旧签名传布尔会被当成 socket | 第 4/5 参改为对象 `{ initialSock, diagnostic }` |
| 轻微 6 | 状态迁移层缺测试 | 新增：远程工作区复用点代理断言、重试耗尽保留 proxy 错误码 |

**额外发现并修复**：重试耗尽时 `connectClient` 把所有失败压平成 `connect-failed`（含代理失败），导致诊断报告无法区分代理问题和 SSH 握手问题。改为 `lastError instanceof ProxyError` 时保留其错误码。

测试：368 项全过。手动验证：同代理保存保留密码 / 换代理清密码 / 关代理清密码；proxy-auth 后 3s 内不再重连；FIN 触发 4 次重试；代理失败时诊断报告落在 `proxy` 阶段且保留 `proxy-unreachable` 错误码。

### 13.5 第六轮：第五轮复审发现的问题（2026-12-10）

| 级别 | 问题 | 修复 |
|---|---|---|
| 🟡 中等 | 代理建链时 `network` 仍被标「通过」——第五轮「轻微 4」修复未生效。`src/index.js` 的守卫跳过了显式 mark，但 ssh2 的 `client.once("connect")` 对所有连接无条件 `mark("network")`，注入 socket 已连接会同步触发 | 把守卫移到 ssh2 的 `connect` 回调内（`if (!record.proxy) diagnostic.mark("network")`），并删掉外层已无意义的预 mark。实测：代理建链后 `proxy: ok`、`network: not-run` |
| 🟡 中等 | 目标机侧代理应答被判永久失败，目标机重启后不再自动重连。SOCKS5 REP 0x03/0x04/0x05/0x06、HTTP 502/503/504 都是「目标当前不可达」的瞬态，却映射为 `proxy-refused`，而 `scheduleReconnect` 已把它列入永久停止列表 | `SOCKS5_TRANSIENT_REPLIES`（0x03-0x06）→ `proxy-unreachable`；HTTP 502/503/504 同理。0x02/0x07/0x08 与 4xx/501/505 仍是永久（代理明确拒绝该请求）。实测：目标不可达时重试 4 次，错误码 `proxy-unreachable` |
| 🟢 轻微（**未采纳**） | `HandshakeReader.release()` 摘 data 监听前未 `pause()`，与 `ssh-banner.js` 既有做法不一致 | 实测后判定为误报并回退：`connectClient` 在 promise resolve 的同一微任务内就挂上监听，`pause()`+立即 `resume()` 是空操作；真正需要 pause 的是跨宏任务交接的场景，当前调用链不存在。已在 `release()` 旁注明这个契约（返回后不得 await 再挂监听） |
| 🟢 轻微 | 跳板链/banner 修复失败后 `record.pendingSocket` 残留指向已销毁 socket | 两处失败路径补 `record.pendingSocket = undefined` |
| 🟢 轻微 | `src/typert.js` 的 `OpenSshImportResult` 声明缺 `proxy` 字段（typert-sync 只校验类型名，查不出） | entries 声明补 `proxy?: ProxyConfig \| null` |
| 🟢 轻微 | `SshResources.jsx` 先输入代理密码再切回「无代理」会写回孤立密码（`if (proxySecret)` 先于 `!proxyType` 分支） | 重排分支：`!proxyType \|\| proxyIdentityChanged` 先判并 unset，再判是否写入 |
| 🟢 轻微 | 代理身份判定三份实现、host 归一化不一致（`sameProxy`/`sameProxyConfig` 大小写敏感，`proxyIdentity` 转小写） | 统一为 `profile-connection.js` 导出的 `sameProxy`（host 大小写不敏感，port/username 敏感）；`index.js` 删除重复实现改引用；备份去重保留元组形式但注明须与 `sameProxy` 同步 |

测试：368 项全过。手动验证：代理建链后 `network` 保持 `not-run`；SOCKS5 0x05 触发 4 次重试且码为 `proxy-unreachable`。
