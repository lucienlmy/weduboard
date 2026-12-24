# 模型调用：流式、超时、重试与兼容性

所有 AI 接口（识别、出题、继续出题、按知识点 / 综合题、自检、AI 生图、手绘转图、补全知识点）都经 `server/src/llm.ts` 的 `chatJson` 调用 OpenAI 兼容的 Chat Completions。

## 「the agent canceled the request」是怎么来的

这句话不在本仓库里。它是一些 OpenAI 兼容网关 / 路由（如 Magpie 一类）在**客户端提前取消**时返回的 HTTP 499 文案，经我们的「模型服务返回错误（HTTP …）」转给了老师。旧版的原因：

1. **非流式 + 60 秒总超时**：每次请求一次性等完整响应，60 秒一到就 abort。慢的推理模型首字常常要 15–60 秒以上，整段要几分钟，于是我们自己在生成中途把请求取消了，网关记成 499「canceled」。有的网关还会掐断长时间没有字节的非流式连接。
2. **max_tokens 太小（默认 2500，自检 1500）**：推理模型的思考也算在里面，常常思考完就没额度了：正文为空或被截断（finish_reason = length），看起来像失败并触发重试。
3. **返回格式不兼容**：content 是分段数组（`[{type:'thinking'},{type:'text'}]`）或只有 `reasoning_content` 时，旧代码只认字符串，拿不到正文。有的模型拒绝 `temperature` / `response_format`。
4. **499 不重试**：旧代码只重试 429 和 5xx。

## 现在的做法

- **流式（默认）**：`stream: true`，解析 `chat.completion.chunk` SSE；请求 `stream_options.include_usage` 统计用量（不支持时自动去掉）。
  - 任何数据（首包、正文、思考增量、`:` 心跳注释）都重置**空闲计时**（`WEDUBOARD_MODEL_IDLE_TIMEOUT_MS`，默认 120 秒）。
  - 另有单次**总时长上限**（`WEDUBOARD_MODEL_TIMEOUT_MS`，默认 300 秒）。
  - 思考内容不进结果，只算作「还活着」。
  - 网关忽略 stream、直接回 JSON 时照常解析。
  - `WEDUBOARD_AI_STREAM=false` 改回非流式。注意：Node 内置 fetch 等首包最多约 300 秒。
- **正文提取**：
  - content 是字符串或分段数组时都能处理：拼接 text / output_text 段，丢掉 thinking / reasoning 段。
  - 正文里的 `<think>…</think>` 去掉。
  - `reasoning_content` / `reasoning` 只用来判断「模型在思考」。
- **输出长度**
  - 所有模型调用（含课件、出题、自检、知识图谱和连接测试）及重试均省略 `max_tokens` 和 `max_completion_tokens`，使用服务商的默认额度。服务商仍可能限制输出长度或将思考计入额度。
  - 旧版的 `WEDUBOARD_AI_MAX_TOKENS`、`WEDUBOARD_AI_MIN_TOKENS`、`WEDUBOARD_AI_MAX_TOKENS_CAP`、`WEDUBOARD_AI_MAX_TOKENS_PARAM`、`WEDUBOARD_AI_REASONING_HEADROOM` 和供应商思考余量设置不再生效。每日用量配额和超时仍有效。
  - 收到 `finish_reason = length` 时，完整 JSON 继续校验，残缺 JSON 重试一次。若再次截断则报 `MODEL_OUTPUT_TRUNCATED`。
  - 正文为空时重试一次，仍为空报 `MODEL_EMPTY_OUTPUT`。
- **重试**：
  - 会重试的情况：上游 408 / 425 / 429 / 499 / 5xx，「canceled」类消息，连接重置，流在完成前中断，流里的 error 事件，以及空闲超时。
  - 采用指数退避（`WEDUBOARD_AI_RETRY_BASE_MS`，最多 15 秒），遵守 Retry-After（最多 30 秒），最多重试 `WEDUBOARD_AI_RETRIES` 次（默认 2）。
  - 总时长超时不重试，因为重试只会更久。
- **我们自己取消时绝不重试**：用户取消、浏览器断开、任务到了总时长上限，这些都通过 `ctx.signal` 立即中止上游请求（连接关闭，不泄漏），错误码是 `JOB_CANCELLED`。上游取消则是 `MODEL_UPSTREAM_CANCELED`，提示「这不是你取消的」，并建议开流式、调大网关超时或换更快的模型。
- **参数兼容**：
  - 上游 400 / 422 说不支持 `temperature`、`response_format`、`stream_options`、`stream` 时，去掉该参数立即重试，并在本进程内记住。
  - 也可以直接配置：`WEDUBOARD_AI_TEMPERATURE=none`。
- **路由 / 任务上限**：`aiRouteTimeoutMs()` = max(`WEDUBOARD_JOB_TIMEOUT_MS`，2 × 单次上限 + 30 秒)。识别、生图、手绘转图、补全知识点和出题任务都按它执行，不会在模型还没超时前被路由砍断；配置偏小时启动日志会提示。
- **前端**：AI 请求（出题 SSE、识别、生图）不设自己的超时；出题 SSE 每 15 秒有心跳。浏览器断开时服务端立即中止上游调用。
- **反向代理**：前面有 nginx 等时，`proxy_read_timeout` 需不小于任务上限，并关闭缓冲（`proxy_buffering off`，出题流式事件才能及时到达）。

## 慢的推理模型推荐配置

```
WEDUBOARD_AI_STREAM=true
WEDUBOARD_MODEL_TIMEOUT_MS=600000
WEDUBOARD_MODEL_IDLE_TIMEOUT_MS=180000
WEDUBOARD_JOB_TIMEOUT_MS=1800000
WEDUBOARD_AI_TEMPERATURE=none        # 模型只接受默认温度时
WEDUBOARD_AI_SELF_CHECK=false        # 可选：出题调用次数减半
```

网关自身的超时也要不小于这些值。

## 验证

`npm run check:llm` 在本机起一个假的 OpenAI 兼容服务，覆盖上述行为，不调用任何真实模型。
