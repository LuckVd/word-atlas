# 部署 / Deployment

`npm run build` 生成静态站点 `dist/`。系统词库和学习可以使用任何静态托管（Nginx、Cloudflare Pages、Vercel、GitHub Pages）；生词本另需下文的单用户服务。

## 子路径

```bash
ATLAS_BASE=/words/ npm run build
```

## Nginx 示例

```nginx
location ^~ /words/ {
    alias /var/www/word-atlas/;
    try_files $uri $uri/ /words/index.html;
    expires 7d;
}
```

## 单用户生词本服务

需要 **Node.js 22.13+**。生词服务默认只监听 `127.0.0.1:5189`。它独立于网页运行，生产环境应由 systemd 等进程管理器启动，并配置异常退出后重启。服务和前端应部署在同一站点；公网访问必须走 HTTPS。

应用不要求另填访问令牌。生词本及模型设置使用同源 API，由站点本身的发布入口控制访问。由项目根目录执行 `npm run wordbook:serve`，服务用户需要对数据目录有读写权限。

```ini
WORDBOOK_DATA_DIR=/var/lib/word-atlas
```

在「我的 → AI 模型设置」新增和选择模型配置。词条支持 GLM 和火山方舟 Agent Plan，插画支持 MiniMax，语音支持 ElevenLabs 或 MiniMax；同一个供应商可保存多套。Key 保存在服务端，接口不回显原文。旧部署的 `WORDBOOK_TEXT_KEY`、`WORDBOOK_MINIMAX_KEYS`、`WORDBOOK_ELEVENLABS_KEYS` 等环境配置会在升级时首次导入。GLM 使用内置的智谱 Coding 接口地址。升级后，增改配置以页面保存的设置为准，不再重新读取环境中的模型配置。环境文件和数据目录都不要提交到 Git。

火山方舟配置使用 Agent Plan 的订阅 API Key 和套餐支持的模型 ID，默认 `deepseek-v4-1-flash-261017`，词条生成关闭深度思考。请求使用 `/api/plan/v3`，不会切换到按量付费接口。新词生成文本预览后，可选择是否在保存时一并生成插画和语音。

Vite 的 dev / preview 会代理同源 API（若改端口，同时为两端配置 `WORDBOOK_PORT`；若部署在子路径，构建及启动 preview 都带同一个 `ATLAS_BASE`）。修改 Vite 配置后需重启 preview 进程。使用 Nginx 直接托管静态文件时，在上面的静态 location 同级加：

```nginx
location ^~ /words/api/wordbook {
    proxy_pass http://127.0.0.1:5189/api/wordbook;
    proxy_cache off;
    proxy_read_timeout 125s;
}
```

根路径部署时把 location 改为 `/api/wordbook`。该路由应走与前端相同的发布入口；不要直接对公网暴露后端监听端口或用于本地运行的 Vite 服务，也不要让 CDN 缓存 API 或生词媒体。生词数据目录不是静态文件目录。

**备份**：浏览器可导出 FSRS 记录；生词本已连接时也可随之导出收藏、词条和备注（不含生成媒体、暂停题单或密钥）。要完整迁移媒体和队列，请暂停生词服务后备份整个 `WORDBOOK_DATA_DIR`，恢复目录后再启动。旧版浏览器里的自建词会在连接后迁移到服务端，保留原词 ID 和本地学习进度。

在部署前可运行 `npm test`、`npm run test:wordbook`；安装 Playwright 的 Chromium 后可运行 `npm run test:wordbook:browser`。这些测试不需要供应商密钥，不会发起付费请求。

## GitHub Pages

仓库带有 `.github/workflows/pages.yml`。在仓库 Settings → Pages 选择 “GitHub Actions”，然后手动运行 “Deploy to GitHub Pages”。

## 体积

插画与音频合计约数百 MB。建议在 CDN 后部署，或按需只发布 `thumb/` 和部分音频。
