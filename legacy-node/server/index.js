'use strict';
/**
 * 知源 · 企业知识库管理平台 —— 后端入口
 *
 * 分层结构：
 *   接入层  routes/*             REST + SSE 接口
 *   鉴权层  middlewares/auth     JWT 认证 / RBAC 功能权限拦截
 *   引擎层  services/agent       AI 鉴权问答引擎（Agent 端）
 *   检索层  services/retriever   RAG 端混合检索
 *   权限层  services/acl         四维混合数据权限鉴权引擎
 *   数据层  db.js + node:sqlite  零原生依赖持久化
 */
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const cors = require('cors');
const config = require('./config');
const db = require('./db');
const { attach } = require('./middlewares/auth');

const app = express();
app.disable('x-powered-by');
app.use(cors());
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(attach);

// 静态资源（前端控制台）
app.use(express.static(config.WEB_DIR, { index: 'index.html', etag: false }));
app.use('/datasets', express.static(config.SAMPLE_DIR));

// 健康检查
app.get('/api/health', (req, res) => {
  const retriever = require('./services/retriever');
  const llm = require('./services/llm');
  const faq = require('./services/faq');
  res.json({
    ok: true,
    service: 'knowledgebase-hub',
    version: '1.0.0',
    time: new Date().toISOString(),
    db: path.basename(config.DB_FILE),
    index: retriever.stats(),
    llm: llm.status(),
    faqCache: faq.cacheStats(),
  });
});

// 业务路由
app.use('/api/auth', require('./routes/auth'));
app.use('/api/org', require('./routes/org'));
app.use('/api/knowledge', require('./routes/knowledge'));
app.use('/api/chat', require('./routes/chat'));
app.use('/api/faq', require('./routes/faq'));
app.use('/api/gaps', require('./routes/gaps'));
app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/config', require('./routes/config'));

// 404
app.use('/api', (req, res) => res.status(404).json({ code: 'NOT_FOUND', message: `接口不存在：${req.method} ${req.originalUrl}` }));

// SPA 兜底
app.get(/^(?!\/api).*/, (req, res) => {
  const file = path.join(config.WEB_DIR, 'index.html');
  if (fs.existsSync(file)) return res.sendFile(file);
  res.status(404).send('前端资源缺失');
});

// 统一错误处理
app.use((err, req, res, next) => {
  // eslint-disable-next-line no-console
  console.error('[error]', req.method, req.originalUrl, '-', err.message);
  if (res.headersSent) return next(err);
  const status = err.code === 'UNSUPPORTED_FORMAT' || err.code === 'BAD_REQUEST' ? 400 : (err.status || 500);
  res.status(status).json({
    code: err.code || 'INTERNAL_ERROR',
    message: err.message || '服务器内部错误',
  });
});

/**
 * 监听端口，若被占用则依次向后探测（最多 10 个），避免与本机其他服务冲突
 */
function listenWithFallback(port, host, tries) {
  const remain = tries === undefined ? 10 : tries;
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once('listening', () => resolve({ server, port }));
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && remain > 0) {
        console.warn(`   端口 ${port} 已被占用，尝试 ${port + 1} …`);
        listenWithFallback(port + 1, host, remain - 1).then(resolve, reject);
      } else {
        reject(err);
      }
    });
  });
}

async function bootstrap() {
  db.getDb();
  const seed = require('./seed');
  await seed.ensureSeed({ silent: false });

  const faq = require('./services/faq');
  await faq.refreshCache();
  faq.startMiner();

  const retriever = require('./services/retriever');
  const llm = require('./services/llm');

  let port = config.PORT;
  try {
    ({ port } = await listenWithFallback(config.PORT, config.HOST));
  } catch (e) {
    console.error('监听失败：', e.message);
    process.exit(1);
  }

  const url = `http://${config.HOST}:${port}`;
  console.log('');
  console.log('  ╭──────────────────────────────────────────────────────────────╮');
  console.log('  │  知源 · 企业知识库管理平台  已启动                            │');
  console.log('  ╰──────────────────────────────────────────────────────────────╯');
  console.log(`   控制台地址   ${url}`);
  console.log(`   健康检查     ${url}/api/health`);
  console.log(`   数据库文件   ${config.DB_FILE}`);
  if (port !== config.PORT) console.log(`   端口提示     默认端口 ${config.PORT} 被占用，已自动切换；可用 PORT=xxxx 指定端口`);
  console.log('');
  console.log(`   检索引擎     ${JSON.stringify(retriever.stats())}`);
  console.log(`   模型服务     ${llm.status().provider} / ${llm.status().model}`);
  console.log('');
  console.log('   演示账号：');
  console.log('     admin     / admin123   系统管理员（全量权限）');
  console.log('     zhishiku  / kh123456   知识管理员（导入 / 权限 / 审核）');
  console.log('     zhangsan  / user123    普通用户 · 销售部（仅公开知识）');
  console.log('     lihr      / user123    普通用户 · 人力资源部');
  console.log('     wangzong  / user123    普通用户 · 管理层角色');
  console.log('');
}

if (require.main === module) {
  bootstrap().catch((e) => {
    console.error('启动失败：', e);
    process.exit(1);
  });
}

module.exports = { app, bootstrap };
