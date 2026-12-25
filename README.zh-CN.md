# magpie-context-wash 上下文净化

[English](README.md)

Magpie gateway middleware。编码、排查日志或做授权安全评测时，如果某一轮触发了模型误判拒答，历史里的拒答回复和重试元讨论会把后续模型也带偏（refusal inertia），换模型也容易跟着拒。

这个插件在请求路由前确定性地清理历史里的拒答污染；可选在**紧邻上一轮刚发生拒答**的那一轮切换到备用模型或路由组。

## 做什么

- **无污染零干预**：历史里没有拒答轮次时原样放行（返回 `undefined`）。
- **清理拒答轮次**：删除中英文常见拒答回复、OpenAI 原生 `refusal` 字段 / content block；包含代码块、缺信息/环境访问限制说明、多段结构化内容或较长回复（中文为主 > 300 字，其余 > 500 字符）不会误删。
- **忽略内部思考长度**：Gemini 过滤 `thought: true` 片段后再判断是否拒答，避免长思考过程掩盖短拒答。
- **Codex / Responses 兼容**：删除拒答回复时同步移除紧邻其前的 `reasoning` 条目，防止跨模型重试留下悬空推理项。
- **level 2（默认）清理元讨论与折叠尾句**：仅在**紧邻被删拒答**的链条内删掉「为什么拒绝」「换个模型再试」等短元讨论，且绝不制造连续的 `assistant`/`model` 轮次；末尾折叠仅针对纯裸重试词（如「继续 / retry / try again」），且前置消息不能仅是 `<environment_context>` 等包装块。
- **仅在断口处合并相邻 `user`（默认开启）**：只合并因删轮次而变成相邻的 `user` 消息（含 Anthropic `tool_result` + 后续文本），绝不合并客户端原本就相邻的前缀消息（如 Codex 环境上下文），保护提示词缓存。
- **保护工具配对、多模态与末尾请求**：保留最后一条有实际内容的 `user` 请求；含工具调用（`tool_calls` / `tool_use` / `*_tool_use` / `functionCall` / `*_call`）或多模态产出（`image` / `audio` / `inlineData` / `fileData`）的模型回合不会被当作拒答删除。
- **可选单轮 `retryModel`**：仅当 `lastUserIdx` 紧邻的上一条模型回复是拒答时，把这一轮的 `body.model` 切到 `retryModel`；恢复正常回复后的后续轮次自动回到客户端原选模型。
- **纯本地确定性逻辑**：单文件零依赖、无 `fetch`、不改写用户请求正文、不注入提示词。日志只记录删除条数（及可选 `retryModel` 名），不记录正文。

## 安装

```sh
magpie plugin add ./magpie-context-wash
# 或发布到 GitHub 后：
magpie plugin add github:vc999999999/magpie-context-wash
```

一键分享 / 安装链接：https://usemagpie.ai/p/github/vc999999999/magpie-context-wash

给仓库打上 `magpie-plugin` topic 后，Magpie 插件页会在 **发现 → 非官方插件 · GitHub** 收录。

## 选项

在 Magpie 的 **插件 → 已安装 → Options** 中配置，或使用命令行：

```sh
magpie plugin options magpie-context-wash '{"level": 2, "foldConsecutiveUser": true, "retryModel": ""}'
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `level` | `2` | `1` 只删拒答轮次；`2` 再删重试元讨论并折叠末尾裸重试指令。 |
| `foldConsecutiveUser` | `true` | 仅在删除污染轮次形成的断口处合并相邻 `user` 轮次，避免严格上游因连续 `user` 报错。 |
| `retryModel` | `""` | 留空关闭。填 `provider/model` 或 `group/<id>` 后，仅在**紧邻上一轮刚拒答**的请求里切换一次模型。 |

> 停用插件直接使用 Magpie 自带的开关即可（停用后网关会完全卸载中间件）；为兼容旧配置，代码仍尊重 `"enabled": false`。

## 边界

- 面向编码过度拒答（false positive）和有授权的安全评测场景，还原接近“新开干净会话”的历史状态。
- 不做响应流里憋字拦截与自动重发（避免破坏所有正常请求的 TTFT 和隐式双倍扣费）。
- 不改写用户请求内容、不注入越狱/对抗提示词、不提供模型和额度。所有供应商都禁止的请求不在范围内。

## 测试

```sh
bun test        # 社区标准：通过 scripts/middleware.mjs 运行 cases.json 与单元测试
node test.mjs   # 兼容 Node.js 直接运行同一套 cases.json
```
