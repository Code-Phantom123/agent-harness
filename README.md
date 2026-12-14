# agent-harness · dsh 最小 core

对 deepseek harness 的 core 做一个最小可用实现：把「模型决策 → 工具执行 → 结果回填 → 收敛」跑通，
方便后续在此基础上接爬虫 agent。

## 结构

```
src/
├── index.ts                 # demo 入口：装配 Agent 并打印事件时间线
└── core/
    ├── types.ts             # 公共类型：消息 / 工具描述 / 调用 / 结果 / 事件
    ├── agent/
    │   └── index.ts         # 装配层：provider + tools + session + scope
    ├── agent-loop/
    │   └── index.ts         # 核心循环：想 → 做 → 看结果 → 再想
    ├── llm/
    │   └── index.ts         # provider：EchoProvider（离线）/ DeepSeekProvider（真实）
    ├── scope/
    │   └── index.ts         # 预算：步数 / 工具调用次数 / 截止时间
    ├── session/
    │   └── index.ts         # 会话：消息序列 + 事件时间线
    └── tools/
        ├── registry.ts      # 工具注册表：登记、列举、安全调用
        └── builtin.ts       # 内置工具：echo、fetch_text
```

## 设计要点

1. **依赖单向**：`agent -> agent-loop -> types`，循环本身不感知具体 provider 与工具，便于单测替换。
2. **失败不中断**：工具抛异常在注册表内被收束为 `{ ok: false }`，由循环决定下一步，而不是炸掉整个会话。
3. **一定有边界**：`Scope` 提供三重闸门，避免模型反复请求工具导致死循环。
4. **可复盘**：每条事件带递增 `seq`，消息序列给模型、事件时间线给人，出错时能对上。

## 运行

```bash
npm install -D typescript tsx vitest @types/node
npm run typecheck     # 类型检查，无输出即通过
npm test              # 2 个用例：工具回填 + 步数截断
npm run demo          # 跑一次完整循环并打印时间线
```

设置 `DEEPSEEK_API_KEY` 后 demo 会自动换成真实模型（`DeepSeekProvider`），否则使用离线的 `EchoProvider`。

把密钥写进 `~/.dsh.env` 并执行 `chmod 600 ~/.dsh.env`；CLI 会在进程环境变量为空时读取该文件。

`web_search` 支持 DeepSeek、Serper 与 Firecrawl 三套搜索 Provider：

```bash
# ~/.dsh.env
SERPER_API_KEY=your-serper-key
FIRECRAWL_API_KEY=your-firecrawl-key
SEARCH_PROVIDER=firecrawl
```

`SEARCH_PROVIDER` 可设为 `deepseek`、`serper` 或 `firecrawl`，也可用 CLI 参数
`--search-provider firecrawl` 临时切换。未设置 `SEARCH_PROVIDER` 时保留原规则：
存在 `SERPER_API_KEY` 自动选择 Serper，否则选择 DeepSeek。
Firecrawl 可通过 `need_content=true` 在搜索时一并获取 Markdown 正文；独立正文
抓取仍由 `fetch_text`/`deepseek_fetch` 完成。

图片请求优先使用官方 `deepseek_web_search` 的图片结果；纯文本查询没有直接返回
`image_url` 时，使用 Bing 图片卡片提取 `murl` 直链，并以官方 Search/Fetch
找到的文件页和 Markdown 图片链接兜底。

```bash
npm run deepseek:check       # 8 个官方 Search/Fetch 回归用例
npm run serper:check -- "OpenAI"  # Serper 连通性检查
npm run firecrawl:check -- "OpenAI"  # Firecrawl 连通性检查
npm run try-search -- "OpenAI"    # 使用当前 SEARCH_PROVIDER 搜索
```

## Harness Bench Headless 模式

`dsh` 会识别 Runner 注入的固定参数并自动进入 Headless 模式；没有
`--baseurl` 时仍保留原来的交互式 demo。构建单文件入口：

```bash
npm run build:headless
```

本地按平台文档启动一次：

```bash
./dsh \
  --baseurl "https://bench.ainami.tech/model/v1" \
  --key "临时凭据" \
  prompt "完整提示词"
```

Headless 模式会：

- 平台临时地址和 Key 仅用于模型调用，不读取用户私有 User ID；
- 搜索与抓取工具使用独立的 `~/.dsh.env` 凭据，平台模型 Key 不会发送给工具接口；
- 使用与题目类别无关的通用工具循环，不注入固定学校、领域、网站或题目 ID；
- 步数、工具或时间预算耗尽时自动停止检索并强制收尾，异常时仍返回合法结果；
- 在本题启动目录内读写文件，通过 `write_file` 交付文本产物；
- 生成严格 JSONL 轨迹 `dsh_trace.jsonl`；
- 只在 stdout 输出一组 `<hb_result>` 标记，内部包含 `answer`、`outputs` 和 `trace` 绝对路径。

正式跑分：

```bash
./harness-bench run \
  --data-id websearch-bench@v1 \
  -- /root/agent-harness/dsh
```
