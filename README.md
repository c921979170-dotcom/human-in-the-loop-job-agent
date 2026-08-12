# Human-in-the-Loop Job Agent

一个本地运行的求职流程 Agent：Edge 扩展读取公开职位字段，Electron 控制台负责任务编排与人工确认，本地 Ollama 只处理通过硬规则后的模糊候选。重点不是“批量点击”，而是把真实外部操作放进可审计、可暂停、失败即关闭的状态机。

> 这是工程作品和研究型原型，不是无人值守投递服务。请遵守目标平台条款、账号规则和适用法律；不要绕过验证码、风控或访问限制。真实页面验收目前仍是明确的未完成门禁。

## 为什么值得看

- **人工确认优先**：先 `PREPARE` 生成只读队列，进入 `REVIEW_READY` 后，只有用户点击正式开始按钮才允许真实动作。
- **渐进式放量**：内部阶段按 `1 → 3 → 10 → 30` 提升，默认每次间隔 10 分钟；错误、未知页面和安全挑战都会暂停。
- **确定性规则在前**：已联系、超出地点、过期职位和明确排除类别先由硬规则处理，只有模糊样本才交给本地小模型。
- **本地隐私边界**：模型只接收公开职位信息；不读取招聘方回复、聊天正文、Cookie、账号密码或简历正文。
- **可恢复与防重复**：SQLite 保存运行状态、匿名化扫描证据、最终队列和投递结果；稳定指纹与永久阻断防止重启或跨日重复。
- **扩展桥接安全**：桌面端与扩展只通过本机 WebSocket 配对，令牌随机生成并保存在本机用户数据目录。
- **可审计验收**：仓库包含只读报告、模型质量门禁、制品校验和最终审计 CLI；缺少真实证据时审计应失败，而不是生成“通过”结果。

## 架构

```mermaid
flowchart LR
    UI["Electron Control Center"] --> ORCH["Fail-closed Orchestrator"]
    ORCH --> RULES["Hard Rules + Ranking"]
    RULES -->|ambiguous only| LLM["Local Ollama"]
    ORCH --> DB[("SQLite Ledger")]
    ORCH <-->|"localhost WebSocket + pairing"| EXT["Edge Extension"]
    EXT -->|"public job fields"| PAGE["Job Search / Detail Page"]
    ORCH --> GATE{"Human START confirmation"}
    GATE -->|approved| DELIVERY["Paced greeting + existing resume"]
    GATE -->|not approved| DRY["Review only"]
```

主要模块：

- `packages/shared`：Zod 契约、硬规则、排序、指纹与状态机。
- `packages/extension`：Manifest V3 扩展、DOM 读取、页面安全检测、投递适配和断线恢复。
- `packages/desktop`：Electron 控制台、编排器、本地模型适配、SQLite 仓储、通知和本地桥接。
- `scripts/acceptance`：Ollama 检查、脱敏报告、30 样本质量门禁和最终审计。
- `tests/mock-boss`：完全本地的页面 fixture，不访问真实职位。

## 安全状态流

```text
IDLE → PREFLIGHT → SCANNING → CLASSIFYING → REVIEW_READY
                                                │
                                      explicit START click
                                                ↓
                                             RUNNING
                                 ↙ error / challenge  ↘ limit reached
                            PAUSED_ERROR             COMPLETED
```

关键约束：

- `PREPARE` 只扫描、分类和展示，不发送招呼或简历。
- `START` 是唯一正式入口；旧的批准/晋级动作不能绕过它。
- 正式动作前再次检查登录、扩展、模型、页面结构与安全挑战。
- 未知 DOM、部分成功、超时或验证码一律失败关闭，不猜测点击。
- 不实现验证码绕过、反检测、招聘方回复抓取或自动聊天。

## 当前验证

公开版在 Windows / Node.js 24.14 环境中完成：

- `npm run verify`：ESLint、TypeScript、**391 个 Vitest 测试**和全部 workspace 构建通过。
- `npm run test:e2e`：**2 个 Playwright mock E2E** 通过，覆盖扩展到桌面端桥接、人工门禁、节奏控制、`1/3/10/30` 阶段与重启恢复。
- `npm audit --omit=dev`：生产依赖 0 个已知漏洞。

这些结果验证本地代码路径，不代表真实 BOSS 页面已经通过验收。仓库没有发布安装包、浏览器用户目录、配对令牌、SQLite 数据库、真实职位/简历数据或验收截图。

## 本地开发

要求：

- Windows 11
- Node.js 24.14+
- Microsoft Edge
- 可选：本地 Ollama 与 `gemma3:1b`

安装并验证：

```powershell
npm ci
npm run verify
npm run test:e2e
```

开发构建：

```powershell
npm run build:extension
npm run build:desktop
```

然后以开发者模式加载 `packages/extension/dist`，启动桌面端：

```powershell
npm run start --workspace @boss-auto/desktop
```

页面筛选、地点优先级和岗位硬规则是项目原始业务示例，不是通用默认值。把它用于自己的场景前，应先修改 `packages/shared/src/rules.ts`、`ranking.ts` 及对应测试，并从只读 `PREPARE` 开始重新验收。

## 真实页面验收边界

只有在用户本人登录、确认页面状态、确认招呼语和唯一在线简历后，才可以进行小规模分阶段验证。详细证据格式见 `docs/acceptance-checklist.md`。任何缺失、过期、来源不一致或包含隐私字段的证据都必须让审计失败。
