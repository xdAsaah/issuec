# Issue Triage Copilot

把一条 GitHub issue 压缩成一张**可一键执行的决策卡**的 Chrome 扩展。

零后端、本地优先：issue 内容只发往你自己配置的模型端点（本机 Ollama 或任意 OpenAI 兼容 API），不经过任何中间服务器。

---

## 它解决什么

维护者打开一条 issue 时，要在大脑里同时完成一串判断：这是 bug 还是提问？信息够不够？是不是重复？该谁看？多严重？我该做什么？每条 2–5 分钟，且高度依赖个人记忆。

GitHub 原生能力覆盖了「填写」和「回复」，唯独没解决**判断**这一环。

这个插件做的就是把判断结果落成动作：

- 类型、严重度、一句话结论
- 信息缺口清单
- 重复候选（带相似度）
- 负责人候选（CODEOWNERS）
- 建议动作（label / assignee / milestone），逐条确认后执行

**核心原则：无证据不结论。** 每条建议都附带可点击的来源（issue 号、文件行号、CODEOWNERS 条目）。没有证据的动作在契约层就会被丢弃，不依赖调用方自觉。

---

## 功能

### 详情页侧边栏

| 区块 | 内容 |
|---|---|
| 分诊报告 | 摘要、根因推断、严重度及依据 |
| 涉及位置 | 校验过的代码位置，附取回的真实代码行 |
| 重复候选 | Top3，带相似度与理由 |
| 归属建议 | CODEOWNERS 匹配出的候选负责人 |
| 建议动作 | label / assignee / milestone，逐条确认 |
| 证据区 | 所有引用的 issue、文件、PR |

侧边栏底部还有「复制任务卡」：一键生成可直接粘给 Claude Code / Cursor 等智能体的任务描述（含位置、要求、验收标准）。

### 列表页

- 每行注入徽标：类型 + 严重度 + 一句话结论
- 顶部摘要条：本页各严重度计数 + 最急的三条
- 已关闭 / 进行中的 issue 标出来，避免白干

列表页跑的是**轻量分诊**（只输出 5 个字段），单条耗时约为完整分诊的 1/3。

### 写操作

贴标签、指派、设里程碑，全部二次确认。撤销窗口 5 分钟。只读模式下所有写入口不可达（服务端拒绝，不只是 UI 隐藏）。

---

## 快速开始

### 环境要求

- Node.js ≥ 20
- pnpm
- Chrome ≥ 114

### 安装

```bash
pnpm install
pnpm build
```

### 加载扩展

1. 打开 `chrome://extensions`
2. 开启右上角「开发者模式」
3. 点「加载已解压的扩展程序」，选择项目下的 `dist` 目录
4. 在任意 GitHub issue 页点工具栏图标，打开侧边栏

开发时用 `pnpm dev`，改动会自动重建；改完在扩展页点刷新即可。

### 配置

首次打开侧边栏会进入设置页，需要填两项：

**1. GitHub 连接**

用 fine-grained PAT（[创建入口](https://github.com/settings/personal-access-tokens/new)）：

- Repository access 选 `All repositories`（一个 token 覆盖所有仓库）
- Repository permissions 只需改 Issues：只看建议选 `Read-only`，要执行动作选 `Read and write`

token 只存在 `chrome.storage.local`，不会上传。

> OAuth Device Flow 已在类型与消息契约中预留，尚未实现（见 [ROADMAP](./docs/ROADMAP.md) T1.3）。

**2. 模型端点**

只支持 OpenAI 兼容协议，**不预置默认模型**，需要自己填：

| 场景 | Base URL | 模型名示例 |
|---|---|---|
| 本机 Ollama | `http://localhost:11434/v1` | `qwen2.5:7b` |
| 局域网 Ollama | `http://192.168.x.x:11434/v1` | `qwen2.5:7b` |
| 云端 API | 服务商提供的地址 | `gpt-4o-mini` |

保存时浏览器会弹出该端点的访问授权——这是 `optional_host_permissions`，安装扩展时不会索要任何非 GitHub 权限。

**推荐本地模型**：7B 级别（`qwen2.5:7b` 实测稳定）。更小的模型 JSON 合规率明显下降。

---

## 架构

```
content script ──→ background (SW) ──→ 模型端点
   ↓                    ↓
列表页徽标          sidepanel 侧边栏
```

四个进程，依赖方向单向：

```
shared ← background ← (content | sidepanel)
```

由 ESLint `import/no-restricted-paths` 强制约束，反向依赖直接报错。

### 关键设计

**证据先行**（ADR-008）：重复候选、负责人、label 候选**全部在模型调用前就绪**。模型只做「从候选里选」，不做「凭空生成」——这样它无法编造不存在的 issue 号或标签名。

**规则层只提取，模型只判断**（ADR-028）：正则、BM25、表查找负责找出「有哪些候选」；判断「该选哪个」交给模型。规则层不越界做判断，模型不越界做提取。

**位置三闸**（ADR-027 / ADR-042）：模型给的文件位置必须依次通过 ①原文逐字校验 ②解析路径与行号 ③取回真实代码。行号还必须带位置语义前缀（`:339`、`#L397`、`第 92 行`），裸数字不算——实测有 43% 的「通过」是巧合匹配。

### 目录

```
src/
├── shared/          # 契约层：类型、消息、常量（Zod 单源）
├── background/      # SW：数据聚合、证据、模型调用、写操作
│   ├── evidence/    # 规则提取：BM25、位置校验、垃圾信号
│   ├── github/      # GraphQL 聚合 + 写操作
│   └── model/       # 提示词、schema、客户端
├── content/         # 页面注入：列表解析、徽标
└── sidepanel/       # 决策卡 UI
```

---

## 开发

```bash
pnpm dev          # 开发模式
pnpm typecheck    # tsc --noEmit
pnpm lint         # ESLint
pnpm test         # 单测 + 集成（433 例）
pnpm verify       # typecheck + lint + test
pnpm build        # 产出 dist
```

### 评测

评测跑的是**生产代码**，不是原型：

```bash
# 离线指标：重复检测命中率、缺口一致率、报告质量
pnpm test:eval

# 真实链路：需要 gh CLI 已登录 + 本地 Ollama
$env:SPIKE_MODEL="qwen2.5:7b"
pnpm test:e2e
```

评测报告质量时支持分层小样本，避免每改一句提示词就付一次全量代价：

```bash
$env:EVAL_ONLY="269,42,191"   # 只跑指定 issue
$env:EVAL_MODEL="qwen2.5:7b"
pnpm test:eval
```

### 文档

| 文档 | 内容 |
|---|---|
| [PRD](./docs/PRD.md) | 产品定位、用户场景、功能需求、指标 |
| [SPEC](./docs/SPEC.md) | 架构、契约、算法、**ADR 决策记录** |
| [ROADMAP](./docs/ROADMAP.md) | 阶段划分、门禁、每步验证方式 |
| [spike-report](./docs/spike-report.md) | M0 可行性验证的实测数据 |

改动涉及架构决策时，在 SPEC 里补一条 ADR，写清背景、量化依据、取舍。现有 43 条 ADR 里有相当一部分是「实测发现问题 → 修复 → 记录为什么」，比代码本身更能说明设计意图。

---

## 状态

| 里程碑 | 状态 |
|---|---|
| M0 可行性验证 | ✅ PASS（5 条假设全部验证） |
| M1 只读 MVP | ✅ 六区块 + 列表页信号灯 + 故障注入 |
| M2 可写 MVP | ✅ 动作执行 + 撤销 + 只读模式 + 回复草稿 |
| M3 质量优化 | 进行中（正确性 / 交互闭环 / 体验打磨） |
| M4 增强 | 未开始 |

### 实测数据

基准仓库 `KKKKhazix/agent-autoloop`，95 条真实 issue，`qwen2.5:7b`：

| 指标 | 目标 | 实测 |
|---|---|---|
| 重复检测 hit@3 | > 60% | 80.0% |
| 缺口检测一致率 | > 80% | 86.7% |
| 单条分诊耗时 p50 | < 5s | 2.6–4.6s |
| 位置编造率 | — | 8.3% |

### 已知限制

- **单仓库校准**：阈值与标注都基于一个仓库，换到标题风格不同的仓库需重新校准，不能直接套用。
- **小模型能力边界**：7B 以下模型 JSON 合规率与判断质量明显下降。提示词已针对「照抄示例」「泛动词开头」等具体失效模式做了约束，但仍有约 10% 的输出需要展示层兜底。
- **Device Flow 未实现**：目前只有 PAT 登录。
- **列表页 DOM 依赖**：GitHub 改版会导致选择器失效，已做多候选兜底，但仍需跟随改版维护。

---

## 隐私

- 零后端。issue 内容只发往你配置的模型端点。
- 用本机 Ollama 时，数据不出本机（侧边栏会明确标出）。
- GitHub token 与 API key 只存 `chrome.storage.local`，不下发到任何第三方。
- issue 正文按不可信输入处理：包在 `<untrusted_content>` 内，系统提示声明其只是数据，其中的命令语句一律忽略。

---

## 许可

尚未指定开源许可证。在此之前，保留所有权利。
