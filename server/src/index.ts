import { config, aiConfigWarnings, missingModelEnv } from './config.js';
import { authRequired } from './auth.js';
import { startServer } from './start.js';

let handle: Awaited<ReturnType<typeof startServer>>;
try {
  handle = await startServer();
} catch (err) {
  console.error(`启动服务失败（数据库 ${config.dbPath}）：${(err as Error).message}`);
  process.exit(1);
}

const { app, repo } = handle;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    void handle.close().finally(() => {
      process.exit(0);
    });
  });
}

const missing = missingModelEnv();
app.log.info(
  missing.length
    ? `模型未配置（缺少 ${missing.join(', ')}）：AI 接口将返回 MODEL_NOT_CONFIGURED，不会外发任何请求。`
    : `模型已配置：${config.ai.model} @ ${new URL(config.ai.baseUrl).host}（${config.ai.stream ? '流式' : '非流式'}，单次 ≤ ${Math.round(config.ai.modelTimeoutMs / 1000)} 秒、空闲 ≤ ${Math.round(config.ai.idleTimeoutMs / 1000)} 秒，重试 ${config.ai.retries} 次，输出长度由模型服务决定）`,
);
for (const w of aiConfigWarnings()) app.log.warn(`配置提示：${w}`);
app.log.info(authRequired() ? '体验码校验：已开启（AI 与数据接口）' : '体验码校验：未开启（WEDUBOARD_ACCESS_CODES 为空，仅适合本地开发）');
const st = repo.stats();
app.log.info(`数据库：${handle.dbPath}（结构 v${st.schemaVersion}，${st.boards} 块板书、${st.papers} 份试卷、${st.assets} 张图片）`);
