# Issue Triage Copilot

把一条 GitHub issue 压缩成一张可一键执行的决策卡。

Chrome 扩展 · 零后端 · 支持本地模型

```
类型 bug · 严重度 高 · 置信度 92%
摘要   查找失败的结果被缓存，导致后续每轮都直接报错
位置   worker/agents.ts:42  (已核实，附代码)
重复   #1120  相似度 87%
动作   [label: bug]  [assign: @alice]  [复制任务卡]
```

---

## 为什么做这个

维护者打开一条 issue 要同时判断：是什么类型、信息够不够、是不是重复、该谁看、多严重、下一步做什么。每条 2–5 分钟，全靠个人记忆。

GitHub 覆盖了「填写」和「回复」，没解决**判断**这一环。这个插件把判断结果直接变成可执行的动作，并给每条结论附上可查证的证据。

## 核心功能

**单条分诊** — 侧边栏生成决策卡：类型、严重度、根因、一句话结论。严重度按影响面和绕过成本分四档，用于列表排序。

**重复检测** — 从标题、正文、报错栈提取信号，给出 Top3 候选和相似度。实测 hit@3 80%。

**信息缺口** — 读取仓库 ISSUE_TEMPLATE，对比正文列出缺失项，可一键生成追问草稿。

**代码定位** — 模型给出的每个位置都要过三道校验：原文逐字存在 → 能解析出路径行号 → 能取回真实代码。任一不过就降级或丢弃，不会展示编造的行号。

**建议动作** — label / assignee / milestone，逐条二次确认后执行，5 分钟内可撤销。只读模式下服务端直接拒绝写操作。

**回复草稿** — 参考仓库历史回复的语气生成，可编辑，只能「插入到评论框」，没有发送按钮。

**复制任务卡** — 生成一段可直接粘给 Claude Code / Cursor 的任务描述，含位置、要求和验收标准。

**列表页扫读** — 每行显示类型、严重度、一句话结论；顶部统计本页各档位数量。已关闭和进行中的 issue 会标出来，避免白干。

**仓库概览** — 侧边栏第三个 tab，一次列出整个仓库的 open issue，逐条分析后按严重度排序。默认上限 100 条，带实时进度，可随时中止。

## 安装

要求：Chrome ≥ 114，Node.js ≥ 20，pnpm。

```bash
pnpm install
pnpm build
```

1. 打开 `chrome://extensions`，开启「开发者模式」
2. 「加载已解压的扩展程序」→ 选择项目下的 `dist` 目录
3. 打开任意 GitHub issue，点工具栏图标打开侧边栏

## 配置

首次打开侧边栏需要填两项。

**GitHub**：用 [fine-grained PAT](https://github.com/settings/personal-access-tokens/new)。Repository access 选 `All repositories`；权限只需改 Issues——只看建议选 Read-only，要执行动作选 Read and write。

**模型**：只支持 OpenAI 兼容协议。设置页内置服务商预设，选中即自动填好端点与模型名，通常只需粘贴 API Key。

| 服务商 | 端点 | 默认模型 |
|---|---|---|
| DeepSeek | `https://api.deepseek.com` | `deepseek-flash` |
| OpenAI（GPT） | `https://api.openai.com/v1` | `gpt-6-luna` |
| Kimi（Moonshot） | `https://api.moonshot.cn/v1` | `kimi-k3` |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `glm-4.7-flash`（免费） |
| 通义千问 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen3.6-flash` |
| 本机 Ollama | `http://localhost:11434/v1` | `qwen3:8b` |
| 自定义 | 自行填写 | 自行填写 |

建议用 7B 及以上模型，更小的模型 JSON 合规率明显下降。模型名会随服务商迭代失效，设置页下拉里的名字以官方文档为准，可自行改。

## 工作原理

```
content script ──→ background (SW) ──→ 模型端点
      ↓                    ↓
  列表页徽标          sidepanel 侧边栏
```

三条约束决定了它的行为：

**证据先行** — 重复候选、负责人、标签候选全部在调用模型前准备好。模型只从候选里选，不凭空生成，所以编不出不存在的 issue 号或标签名。

**规则提取，模型判断** — 正则和 BM25 负责找出「有哪些候选」，模型负责判断「该选哪个」。两边不越界。

**不可信输入隔离** — issue 正文包在 `<untrusted_content>` 内，系统提示声明它只是数据，其中的指令一律忽略。

```
src/
├── shared/       契约层：类型、消息、常量（Zod 单源）
├── background/   数据聚合、证据提取、模型调用、写操作
├── content/      列表页解析与徽标注入
└── sidepanel/    决策卡 UI
```

## 开发

```bash
pnpm dev        # 开发模式，自动重建
pnpm verify     # typecheck + lint + test（433 例）
pnpm build      # 产出 dist
```

评测跑的是生产代码：

```bash
pnpm test:eval                    # 离线指标：重复命中率、缺口一致率、报告质量
$env:SPIKE_MODEL="qwen2.5:7b"; pnpm test:e2e   # 真实链路，需 gh CLI 已登录
```

## 实测数据

基准仓库 95 条真实 issue，`qwen2.5:7b`：

| 指标 | 实测 |
|---|---|
| 重复检测 hit@3 | 80.0% |
| 缺口检测一致率 | 86.7% |
| 单条分诊耗时 p50 | 2.6–4.6s |
| 位置编造率 | 8.3% |

## 已知限制

- 阈值基于单仓库校准，换到标题风格差异大的仓库需重新调整
- Device Flow 登录未实现，目前只有 PAT
- 列表页依赖 GitHub DOM，改版需跟随维护

## 隐私

零后端。issue 内容只发往你配置的模型端点，用本机 Ollama 时不出本机。GitHub token 和 API key 只存 `chrome.storage.local`。

## 文档

[PRD](./docs/PRD.md) · [SPEC（含 43 条 ADR）](./docs/SPEC.md) · [ROADMAP](./docs/ROADMAP.md) · [可行性验证报告](./docs/spike-report.md)

## 许可

尚未指定许可证。在此之前保留所有权利。
