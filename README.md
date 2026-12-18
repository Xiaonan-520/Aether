# Aether

[English](README.en.md) | 中文

> 项目正式名称 **Aether**（曾用名 Multi-Provider AI Gateway）。仓库与镜像的迁移说明见
> [docs/RENAME-AETHER.md](docs/RENAME-AETHER.md)。

自托管的多 Provider AI 网关。对外暴露一个 OpenAI 兼容的 `/v1` 端点，对内管理一池 Provider 账号：路由、token 自动刷新、额度感知、故障切换、后台维护任务。凭据静态加密存储，永远不会出现在 API 响应或日志里。

这个项目最初解决的问题很实际：手里有一批各家 AI 产品的账号（WorkBuddy、CodeBuddy、ZCode、Qoder……），每家的接口协议、登录方式、额度规则都不一样，客户端工具却只认 OpenAI 格式。与其在每个工具里各配一遍，不如做一个网关把它们统一收口。

```text
客户端（任意 OpenAI 兼容工具）
  │  Authorization: Bearer <GATEWAY_API_KEY>
  ▼
OpenAI 兼容 API   /v1/chat/completions · /v1/models（支持 SSE 流式）
  ▼
模型路由          provider::model 显式路由 + 优先级回退
  ▼
Provider 适配     内置适配器或独立 Extension 容器
  ▼
账号池            状态机 + 故障切换 + 冷却/限流窗口
  ▼
上游 Provider API
```

配套能力：调度器按账号跑 `token_refresh` / `quota_sync` / `credit_claim` / `health_check` 后台任务；SQLite 持久化（WAL、顺序迁移，原生驱动不可用时回退内存存储）；管理 API（`/api/*`）负责账号、登录、密钥和运维；Web Console 提供账号/额度/密钥/扩展的可视化管理。

## 当前实现状态

以下功能均已实现并被测试覆盖（644 个测试通过）：

- OpenAI 兼容 API —— `/v1/chat/completions`（流式 SSE 与非流式）、`/v1/models`
- 多账号池与状态机（`active` / `cooldown` / `rate_limited` / `quota_exhausted` / `needs_manual_action` 等）
- 账号间自动故障切换：鉴权错误先原位刷新 token 重试一次；限流/额度耗尽/传输错误换账号；终态错误快速失败
- 各 Provider 的 OAuth 与 token 刷新流程；轮换后的 refresh token 优先落盘
- 凭据静态加密（AES-256-GCM，密钥由 `GATEWAY_SECRET` 派生）
- 额度同步与每日积分签到（Provider 支持的前提下）；**声明式 Quota 契约**——Extension 在 manifest 里声明自己上报哪些额度资源及字段语义，Core 统一校验并投影到 Console，缺失数据保持缺失、不伪造 0
- 网关 API Key（只存哈希、前缀索引查找）
- Web Console：总览、按 Provider 的模型/额度/签到记录、密钥管理、扩展管理
- Extension 架构：Provider 可以从 Core 剥离为独立容器，经 Extension Manager 安装/升级/回滚，见下文

## Provider 支持情况

Provider 分两类：**内置适配器**（编译进 Core）和 **Extension**（独立容器，经 Extension Protocol v1 接入）。架构演进的方向是逐步把内置适配器迁移为 Extension——目前 WorkBuddy 两个版本已经完成迁移，其余几个还在内置侧。下表"登录"指运维者手动完成一次的交互流程，之后网关接管维护。

| Provider | 形态 | 登录方式 | 状态 |
| --- | --- | --- | --- |
| workbuddy / workbuddycn | Extension（独立容器） | 浏览器授权 | 真实账号 E2E 验证，生产运行中 |
| codebuddy | 内置 | 浏览器授权 | 真实账号 E2E 验证 |
| buddy-intl | 内置 | 浏览器授权 | 真实账号 E2E 验证 |
| zcode | Extension（`extensions/zcode`） | OAuth（CLI 两段式）或凭据导入 | 已迁移为 Extension 容器；自动识别 coding-plan / start-plan 并自动选路；CAPTCHA 默认自动求解；试用/周末套餐**自动领取**（auto-claim），见下文 |
| qoder / qoder-cn | 内置 | device code | 登录/模型/额度可用；聊天依赖客户端 WASM，见下文 |
| lobsterai / cline / trae / trae-intl / codearts / loomy / raccoon | Extension（`src/extensions/`） | 各异（WorkOS 设备码、短信、微信扫码、PKCE+DPoP 等） | 已迁移为 Extension 容器，各有 E2E 测试 |

状态按账号标注在 `/v1/models`（`available` 字段）和管理 API 里。表格反映的是当前开发状态，不是兼容性承诺——没有用真实账号长期跑过的 Provider 不会标"已验证"。

### ZCode 的 plan 与 CAPTCHA 策略

ZCode 有 `coding-plan` 和 `start-plan`（试用/周末包）两种账号。两者的上游路径相同但请求形态不同，扩展会**从 billing 的 `plans[]` 自动识别**并缓存到账号上，随后的聊天请求自动按对应形态发出：

| plan | 请求形态 |
| --- | --- |
| `coding-plan` | 裸 Anthropic Messages；被挑战时才补验证码 |
| `start-plan` | 注入 ZCode 身份 system 块 + 日期附件 + `metadata.user_id`；**每一发都带验证码**（裸发会被上游判为非官方客户端） |

模型目录同时包含两边：`glm-5.3-flash`（start-plan 授权）与 `glm-5.2 / 5.1 / 5-turbo / 4.7`（coding-plan）。被上游按套餐拒绝时会如实返回 `3006 model not allowed`。

验证码策略由 `extensions/zcode` 的 `ZCODE_CAPTCHA_MODE` 决定：

- **auto（默认）**：`src/solver/` 内置 happy-dom 求解器（移植自 [TriDefender/zcode-api](https://github.com/TriDefender/zcode-api)，CC BY-NC-SA 4.0）——固定指纹、网络层接管、严格结果校验、令牌池、CPU 治理；start-plan 账号在发请求前就预先求解。
- `manual`：检测到挑战后，扩展在 `GET /v1/captcha` 提供官方验证码组件给人工完成，token 提交回扩展（单飞等待：在飞请求在提交瞬间全部恢复）。
- `off`：不发送任何验证码头（仅 coding-plan 可用；start-plan 会如实返回 NEEDS_CAPTCHA）。

#### 试用套餐自动领取（auto-claim）

ZCode 的试用/周末套餐按"先到先得"发放，账号光有 JWT 还不够，必须**领取（claim）**才生效。扩展默认开启自动领取：每个账号一个调度器，默认每 5 分钟轮询活动（`ZCODE_AUTO_CLAIM_POLL_MS`），发现可领套餐立刻用 solver 产生的 captcha 令牌去领；`already_claimed` / `quota_exhausted` 会挂起到套餐 `ends_at`，瞬时失败按 `ZCODE_AUTO_CLAIM_COOLDOWN_MS` 退避，`login_required` 停止该账号的调度。`ZCODE_AUTO_CLAIM=0` 可整体关闭；运维也可用 `POST /v1/actions/claim-plan` 手动领取一次并查看失败原因。

套餐与模型权限会随账号投影一起同步到 Core（账号元数据的 `plan` / `models`）：池子按账号套餐筛选，试用账号不会被选去跑付费模型；上游仍以 `3006` 拒绝时按账号级处理并切换下一个可用账号，而不是让整个请求失败。额度账本按套餐窗口（活动 plan id + 结束时间）隔离，新套餐从零开始；上游没有消费计数时，本地推算的剩余量标为 `estimate`，不会把账号误判为耗尽。

Core 不再持有任何 zcode captcha 状态——旧的 `/captcha/zcode` 页面与 `/api/accounts/zcode/captcha` 提交端点已随迁移移入扩展。

### Qoder 加密推理

Qoder 的聊天端点要求请求体由官方客户端的 WASM 模块生成。这个二进制是专有文件，**本仓库不分发**。如果你合法持有它，放到 `src/providers/qoder/` 旁边（或设置 `QODER_WASM_PATH`），适配器会在运行时加载；没有它，登录、模型列表、额度照常工作，聊天请求会收到明确的错误。项目不提供任何提取或重分发指引。

## 快速开始

```bash
git clone https://github.com/Xiaonan-520/Aether.git
cd Aether
cp .env.example .env          # 填三个密钥，见下文配置
docker compose up -d
curl http://127.0.0.1:8080/healthz
```

不用 Docker 也行：

```bash
cp .env.example .env
npm install
npm run build && npm start    # 开发模式：npm run dev
```

### 首次初始化管理员

网关第一次启动时还没有任何管理员。打开控制台完成一次性注册：

```bash
open http://127.0.0.1:8080/console
```

页面会显示「Create the administrator account」：填邮箱、设一个至少 10 位（建议更长）的密码即可。
**没有邮箱验证，也不需要 SMTP** —— 邮箱只是账号标识，不代表已验证所有权。

注册成功后这个公开入口**永久关闭**：其他人无法再创建第二个管理员，已存在的管理员也不能重复注册。
并发提交是安全的（数据库层面原子插入，只有一个请求会成功）。

如果错过了浏览器流程，也可以用 API 完成：

```bash
curl -X POST -H 'Content-Type: application/json' \
     -d '{"email":"you@example.com","password":"a-long-password"}' \
     http://127.0.0.1:8080/api/auth/register
```

### 登录与 Admin Token

登录后，所有管理操作都用会话凭据完成，不需要手工配置密钥：

```bash
# 登录，拿到会话 token
curl -sX POST -H 'Content-Type: application/json' \
     -d '{"email":"you@example.com","password":"a-long-password"}' \
     http://127.0.0.1:8080/api/auth/login

# 用会话 token 访问管理 API
curl -H "Authorization: Bearer $SESSION" http://127.0.0.1:8080/api/accounts
```

在控制台的 **API Keys** 页面创建 **Admin Token** 给外部客户端用（RikkaHub 等）：

- 完整 Token **只在创建时显示一次**，之后只保留前缀；数据库里只存 SHA-256 哈希。
- 可以设置有效期，可以随时撤销；撤销后立即失效。
- Admin Token 只能用于 `/v1/*`，**不能**访问 `/api/*`。

### 三种凭据的区别

| 凭据 | 用途 | 存放位置 | 能否访问 `/api` | 能否访问 `/v1` |
| --- | --- | --- | --- | --- |
| 管理员邮箱 + 密码 | 登录换取会话 | 服务端 scrypt 摘要 | — | — |
| Web 登录会话 | 已登录的浏览器 | 库内 SHA-256，`adm-` 前缀 | ✅ | ❌ |
| Admin Token | 外部客户端调用 | 库内 SHA-256，`gw-` 前缀 | ❌ | ✅ |
| `GATEWAY_ADMIN_TOKEN` | 内部/自动化运维 | 仅环境变量，不进浏览器 | ✅ | ❌ |
| Extension Hop Token | Core ↔ Manager ↔ Extension | 各自密封存储 | ❌ | ❌ |

`GATEWAY_ADMIN_TOKEN` 是保留的服务端后门，用于自动化和故障恢复，**永远不要发给浏览器或客户端**。

### 注册 Provider 账号

```bash
# 发起某 Provider 的登录流程（用会话 token 或 GATEWAY_ADMIN_TOKEN 都行）
curl -X POST -H "Authorization: Bearer $SESSION" \
     -H "Content-Type: application/json" \
     -d '{"displayName": "main"}' \
     http://127.0.0.1:8080/api/accounts/workbuddy/login
# 轮询返回的 loginId 直到成功，然后用 Admin Token 聊天：
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"model": "workbuddy::glm-5.3", "messages": [{"role": "user", "content": "hi"}]}' \
     http://127.0.0.1:8080/v1/chat/completions
```

模型可以用 `model`（路由按优先级/可用性自动挑）或显式的 `provider::model` 形式指定。

## 配置

全部通过环境变量（compose 读 `.env`）：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `GATEWAY_API_KEY` | 是 | 客户端访问 `/v1/*` 的 Bearer key |
| `GATEWAY_SECRET` | 是 | 派生 AES-256-GCM 密钥用于加密存储的凭据。**建号之后不要改**，否则已存 token 无法解密 |
| `GATEWAY_ADMIN_TOKEN` | 是 | 管理 API `/api/*` 的 Bearer token，与网关 key 分离 |
| `DATA_DIR` | 否 | SQLite + 密钥的数据目录（默认 `./data`，Docker 内 `/data`） |
| `TZ` | 否 | 每日签到调度的时区（默认 `Asia/Shanghai`） |
| `LOG_LEVEL` | 否 | `debug` / `info` / `warn` / `error`（默认 `info`） |
| `HTTP_HOST` / `HTTP_PORT` | 否 | 监听地址（默认 `0.0.0.0:8080`） |
| `QODER_WASM_PATH` | 否 | 自备的 `qoder-auth-wasm.wasm` 绝对路径 |

## API

### OpenAI 兼容 — `Authorization: Bearer <GATEWAY_API_KEY>`

```text
GET  /v1/models               模型目录，带可用性标注
POST /v1/chat/completions     聊天；stream=true 时返回 SSE（data: {...} … data: [DONE]）
```

### 认证 — 无需凭据

```text
GET  /api/auth/status    是否已完成初始化（公开，不泄露管理员邮箱）
POST /api/auth/register  首次管理员注册（只在没有管理员时可用，之后永久 409）
POST /api/auth/login     邮箱 + 密码登录，返回会话 token
```

### 管理 — `Authorization: Bearer <会话 token 或 GATEWAY_ADMIN_TOKEN>`

```text
GET  /api/auth/me                                  当前身份与会话过期时间
POST /api/auth/logout                              撤销当前会话
POST /api/auth/password                            修改密码（需当前密码；撤销其他会话）
```

```text
GET    /api/providers                              已注册的 Provider
GET    /api/accounts?provider=                     账号及状态
POST   /api/accounts                               创建（导入凭据）
PATCH  /api/accounts/:id                           改状态/显示名/元数据
DELETE /api/accounts/:id
POST   /api/accounts/:provider/login               发起交互式登录
GET    /api/accounts/:provider/login/:loginId      轮询登录状态
POST   /api/accounts/:provider/login/:loginId/credential   完成验证码/token 交换
POST   /api/accounts/:id/import-credential         导入现成凭据
（zcode 的 CAPTCHA 提交端点已随扩展迁移移入 extensions/zcode —— POST /v1/captcha）
GET    /api/jobs?type=                             后台任务历史
GET    /api/events?limit=                          审计事件
POST   /api/keys                                   创建 Admin Token（完整值只返回这一次）
GET    /api/keys                                   列出（只有前缀，无明文、无哈希）
DELETE /api/keys/:id                               撤销
```

### Extension 生命周期 — 需要管理凭据

```text
GET  /api/console/extensions                        已安装扩展及三态
GET  /api/console/extensions/available              可注册的扩展
POST /api/console/extensions/install-from-image     按镜像名安装（推荐）
      body: {"image": {"repo": "local/gateway-extension-minimax", "tag": "1.0.14"}}
POST /api/console/extensions/install                按 manifest 安装（高级，需自行提供 manifest）
POST /api/console/extensions/:id/upgrade            升级
POST /api/console/extensions/:id/{stop,restart,remove}
POST /api/console/extensions/:id/reload             重新挂载 Provider（升级后 token 轮换时用）
GET  /api/console/extensions/:id                    详情
```

`install-from-image` 会先在临时容器里读取镜像自带的 `/manifest`，校验版本与 tag 一致后再走正常安装流程。
这样安装一个扩展只需要知道镜像名和版本，不必手工提取 manifest。

```bash
curl -X POST -H "Authorization: Bearer $SESSION" -H 'Content-Type: application/json' \
     -d '{"image":{"repo":"local/gateway-extension-minimax","tag":"1.0.14"}}' \
     http://127.0.0.1:8080/api/console/extensions/install-from-image
```

```text
（zcode 的 CAPTCHA 人工交接页已随扩展迁移移入 extensions/zcode —— GET /v1/captcha）
GET /healthz           存活探针，无需鉴权
```

管理 API 虽然是公开接口的一部分，但它是给运维者用的——**不要暴露给不可信网络**。

## 架构

```text
src/
├─ http/            Hono app：/v1、/api、/healthz；SSE 管道
├─ protocol/openai/ 请求解析、响应序列化、SSE 帧
├─ protocol/extension/  Extension Protocol v1：manifest、账号/额度契约、远程 Provider
├─ service/         聊天编排（故障切换）、模型、登录、admin、API key、Console 聚合
├─ core/
│  ├─ router/       模型 → Provider 路由（显式 + 回退）
│  ├─ pool/         账号状态机 + 选择 + 失败上报
│  ├─ registry/     Provider 适配器接口 + 注册表
│  ├─ worker/       任务调度（token_refresh / quota_sync / credit_claim / health_check）
│  └─ errors/       上游错误类型；Provider 无关的故障切换语义
├─ providers/       内置适配器（每 Provider 一个目录）+ 共享协议辅助模块
├─ extensions/      已容器化的 Provider Extension（每扩展一个 Dockerfile）
└─ store/           StoreGateway 接口；SQLite（WAL + 迁移）与内存后端
```

设计上有几条刻意的边界：

- **Core 不认识任何具体 Provider。** 适配器把上游协议翻译成规范的聊天接口，把上游失败映射到共享错误类型（`AUTH_INVALID`、`RATE_LIMIT`、`QUOTA_EXHAUSTED`、`NEEDS_CAPTCHA`……）；故障切换决策完全在账号池/聊天服务里。
- **Extension 是账号与凭据的权威。** 凭据明文只存在 Extension 自己的加密卷里，协议层不存在携带 token 的账号创建接口——Core 只拿到非敏感的结果标记。
- **额度数据走声明式契约。** Extension 在 manifest 里声明资源语义，Core 逐快照校验一致性；不对齐的地方如实标记，不猜测、不补零。
- 迁移的设计与红线详见 [Extension 架构 RFC](docs/EXTENSION_ARCHITECTURE_RFC.md)。

## 扩展（Extension）

Provider Extension 是独立容器，实现 Extension Protocol v1（HTTP + JSON + SSE），通过 Extension Manager 安装、升级、回滚——Core 不用重新构建。仓库内 `extensions/` 与 `src/extensions/` 下是官方扩展，`docker-compose.extensions.yml` / `docker-compose.phase3.yml` 是对应的部署编排。

写一个新扩展的最小集合：`manifest.ts`（Provider 声明 + 额度声明）、Provider 实现（login / refresh / models / chat / stream / quota）、`Dockerfile`。协议细节见 RFC 与 `src/protocol/extension/`。

## 开发

```bash
npm install
npm test            # vitest，644 个测试
npm run typecheck   # tsc --noEmit
npm run build       # tsc + 资源复制到 dist/
npm run dev         # tsx watch 模式
npm run migrate     # 手动执行 SQLite 迁移
```

Console 是独立的 Vite 应用（`console/`），`npm run build` 产出静态文件。

### 开发模式：Vibe Coding / AI 辅助开发

这个项目是 AI 辅助开发的产物：绝大部分代码、测试和文档由 AI 编码代理在人的持续指导下完成。具体分工是——人定义需求、架构方向、Provider 路线图，review 变更，跑验证，运维生产部署，做每个发布决定；AI 产出实现、重构、测试和大部分调试。

AI 生成的代码不默认正确：这里的所有东西都过了测试套件和类型检查，关键路径都用真实 Provider 账号验证过。生产行为以实际测试和部署过的为准，不以 AI 产出了什么为准。

AI 工具不是本项目的作者或版权持有人；版权与许可由人类维护者持有，见 `LICENSE`。

### 参与贡献

Issue 和 PR 都欢迎。写 Provider 适配器请保持 Core 的 Provider 无关性（新 Provider 在 `src/providers/register.ts` 注册），并带上测试。不接受 CAPTCHA 打码、绕过或客户端指纹伪造相关的代码。

## Docker

镜像由 GitHub Actions 构建，推送到 GHCR（`main` 分支每次 push 及所有 `v*` tag）：

```bash
# 规范地址（仓库改名为 Aether 后的 CI 发布目标）
docker pull ghcr.io/xiaonan-520/aether:latest

# 改名前的镜像仍保留在 GHCR，已有 tag 不受影响
docker pull ghcr.io/xiaonan-520/multi-provider-ai-gateway:latest
```

`docker-compose.yml` 把 `gateway-data` 卷挂到 `/data`，容器内健康检查打 `/healthz`，`restart: unless-stopped`。密钥来自 compose 文件旁边的 `.env`——永远不要烤进镜像。要可复现部署就把 `GATEWAY_IMAGE_TAG` 钉到 `sha-<commit>` tag。

## 许可证

[MIT](LICENSE)——第三方引用与署名见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 引用与第三方许可

本项目参考、改编或对接了以下开源项目。它们的名称、商标、代码与许可归各自作者所有。

| 项目 | 仓库 | 许可证 | 用途 |
| --- | --- | --- | --- |
| deepseek-harness-codearts ("jet-hub") | [gitee.com/iJetLi/deepseek-harness-codearts](https://gitee.com/iJetLi/deepseek-harness-codearts) | MIT | 改编代码（Provider 协议/签名材料、Qoder WASM 对接）+ 架构参考 |
| deepseek-harness | [github.com/deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | MIT | 架构参考；未包含其源码 |
| zcode-api | [github.com/TriDefender/zcode-api](https://github.com/TriDefender/zcode-api) | CC BY-NC-SA 4.0 | `extensions/zcode/src/solver/`（happy-dom 求解器）与 `start-plan` 请求形态（`system-prompt.ts`、身份头/请求体改写）的移植来源。相关部分**不可商用**，具体见 THIRD-PARTY-NOTICES |
| Qoder 客户端 `qoder-auth-wasm.wasm` | — | 专有 | 不分发。仅当运维者自备副本时在运行时加载 |

完整署名（含 jet-hub 的 MIT 声明文本）见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
