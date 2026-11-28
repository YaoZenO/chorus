# chorus · 本机多 AI 调度台

> chorus 是合唱团。本机上那些互不相通的 AI——Codex、Gemini、WorkBuddy、Antigravity、Trae、豆包、DeepSeek——各自唱一个声部，你是指挥。

一句指令丢进去，它判断该谁来做，把活派下去，然后你在这个页面上看着它们干：谁在跑、跑到哪、回了什么、还剩多少额度。

零依赖，`git clone` 完直接 `node room/server.js`。

---

## 为什么需要它

这些工具装在同一台机器上，却互相不知道对方存在。想让 Antigravity 借 GPT 的能力写一段代码，你得手动复制粘贴，来回三趟。

chorus 的判断只有一条：**有命令行的 AI 能被程序调用，只有界面的不能。** 于是分出三种通道：

| 通道 | 适用 | 行为 |
|---|---|---|
| **CLI 自动** | `codex` / `gemini` / `codebuddy` / `claude` / `qwen` | 真的开子进程跑，stdout / stderr 实时回传，有退出码 |
| **GUI 投递** | Antigravity / Trae / 豆包 / DeepSeek | 生成一张待投递卡片，指令一键复制，你贴进那个应用；它干完回来点「已回帖」 |
| **MCP 取单** | 任何挂了本服务 MCP 的 GUI 应用 | 它在对话里调 `check_inbox` 自己领活，干完调 `reply_task`，卡片自动变成「已回帖」 |

第三条是给「拉群」准备的：Antigravity 只要在 MCP 配置里挂上 `server.js`，就能自己来取单，不需要你搬运。

## 快速开始

```bash
git clone https://github.com/YaoZenO/chorus.git
cd chorus
node room/server.js
```

浏览器打开 <http://127.0.0.1:7788>。需要 Node 18+，不需要 `npm install`。

首次打开代理列表里大半是灰的——因为对应 CLI 还没登录，或者路径没对上。往下看两步就能亮。

## 两步配置

**1. 登录每个 CLI**（只需一次）

```bash
codex login      # 或 codex 首次运行按提示
gemini           # 首次运行走 Google 授权
codebuddy        # 进入后输入 /login
```

**2. 填本机真实路径**

`agents.json` 里只放占位符（`${LOCALAPPDATA}`、`${AI_IDE_HOME}`），避免把某台机器的目录结构写进仓库。你的真实路径写进 `agents.local.json`：

```bash
cp agents.local.example.json agents.local.json
```

然后按注释改成自己的路径。这个文件已经在 `.gitignore` 里，深度合并覆盖 `agents.json`，`args` 数组整体替换。

DeepSeek 余额想显示的话，在页面上点「配置 Key」填入 `sk-` 开头的 Key，保存前会先打一次官方接口校验，假的会被拒。Key 落在 `config/keys.json`，同样不入库。

## 目录结构

```
chorus/
├── agents.json              代理表（占位符版，可提交）
├── agents.local.json        你的真实路径（不入库）
├── runner.js                执行核心：解析命令、spawn、塞 stdin、收输出
├── server.js                MCP stdio 服务，给 GUI 应用挂
├── accounts.js              只读聚合 WorkDaddy 多账号档案
├── quotas.js                额度采集，官方 / 本地 / 未接入 三档
└── room/
    ├── server.js            HTTP + SSE 服务，调度器在这里
    ├── ui.html              单文件界面
    ├── roles.json           岗位说明，调度器据此分工
    └── inbox.json           收件箱（运行时生成）
```

调度器本身也是一次模型调用：把任务 + `roles.json` 里的岗位描述交给 `room.router`（默认 Codex），要它返回一份 JSON 分工，再并发派下去。

## 额度：三个档位，不混着说

界面上每条额度都标了来源，因为「厂商告诉我还剩多少」和「我从日志里数出来用了多少」是两件事：

| 档位 | 含义 | 谁 |
|---|---|---|
| **官方** | 厂商接口返回的真实额度 | Codex `rate_limits`、WorkBuddy 积分、DeepSeek 余额接口 |
| **本地** | 本地日志能算出的真实消耗，不是额度 | Codex token 聚合、Antigravity 对话数与步数 |
| **未接入** | 本机没有可读数据 | Gemini、Trae、豆包 |

- **Codex**：读 `~/.codex/sessions/**/*.jsonl` 里每次响应带的 `rate_limits`，取最新一份。窗口长度看 `window_minutes`——Plus 是 5 小时 + 每周，free 只有一个 30 天窗口。
- **WorkBuddy**：`%APPDATA%\WorkDaddy\` 下的积分缓存，按「3 天内 / 7 天内到期」分桶，免得积分过期。
- **Antigravity**：额度只在客户端里，本地只落了 `conversation_summaries.db`，所以显示对话数与步数——是消耗，不是余额。
- **Trae / 豆包**：逐个扫过 `state.vscdb` 与 Local Storage，没有任何用量字段，卡片给的是控制台直达链接。

## 挂到 GUI 应用（MCP）

在你的 IDE 的 MCP 配置里加：

```json
{
  "mcpServers": {
    "chorus": {
      "command": "node",
      "args": ["D:\\path\\to\\chorus\\server.js"]
    }
  }
}
```

它暴露四个工具：`list_agents`、`ask_agent`、`ask_many`、`check_inbox` / `reply_task`。重启应用后，那个 AI 就能自己领活、自己交活。

## 隐私与边界

- 只监听 `127.0.0.1`，不对外开端口，没有鉴权也不需要。
- 不读取、不转存任何登录 token。`accounts.js` 只读 WorkDaddy 自己写的积分与账号元数据，手机号一律脱敏输出（`133****6774`）。
- `agents.local.json`、`config/keys.json`、`room/inbox.json` 全部在 `.gitignore` 里。
- GUI 代理不会自己返回结果——它们没有可调用的入口，卡片会一直停在「待投递」，直到你手点或者它通过 MCP 回帖。

## 已知限制

- 没有 token 级流式，只有进程 stdout 的块级回传。
- 不支持多轮追问：一次派活是一次性调用，上下文不自动累积。
- 任务历史不落盘，刷新页面后当前批次之外的就没了。
- 收件箱里被认领超过 10 分钟的任务会自动释放，防止某个应用卡死把活锁住。

## License

MIT
