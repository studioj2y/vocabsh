# 沪考词汇 v2 · 2026 上海高考英语背单词工具（Cloudflare Pages + D1 + R2）

专为手机与 iPad 优化的极简分步引导背词应用，零服务器运维、支持 GitHub 托管与 Cloudflare Pages 自动部署，并已内置**多用户底层数据隔离预留**（单人使用时完全无感知）。

## 核心特性
- **极简分步引导**：每屏聚焦单一任务，左上角全程保留「← 返回」路径；单词本体采用超大号清晰字体。
- **灵活词数与断点续背**：首页提示上次新背断点，支持「新背 / 复习」→ 选择词数（10 词步长，默认 40）→ 选择「先浏览再检验」或「直接开始刷词/测试」。
- **快速刷词（首选默认）**：每题先仅展示超大号单词本体，用户主动点击单词或按钮后展开中文释义与操作键：
  - **熟悉**：直接通过并进入下一词；
  - **不熟悉**：记入错题本并自动追加到本轮列表末尾循环重测；
  - **加入生词本**：将难词收入生词本集中学习，并结束该词在本轮的循环；当本轮所有词均已点击「熟悉」或「加入生词本」后，刷词结束。
- **生词本 + 单词连读（3 秒/词）**：底部独立「生词本」Tab（取代原星标），支持一键开启**单词连读**——自动轮播生词本单词，展示超大拼写、音标与中文释义并自动播音，每词停留 **3 秒**（带平滑倒计时条）后自动切入下一词，直至读完或用户点击「中断连读 / 暂停」。
- **双轨独立 + 错题互通**：首页勾选可启用**深度自评模式**（熟词生义三档核对），两轨掌握进度与断点互相独立，错题本与生词本互通参考。
- **原书例句与笔记隔离**：已完整入库 2026 版原书例句（4,002 词）与词组/辨析笔记（1,376 词），仅在浏览学习、展开释义后及查词时可折叠查看，出题时绝不泄题。
- **拼写友好判分**：英美拼写变体（如 `neighbour/neighbor`、`analyse/analyze`）均判对并轻提示考纲词头；答错立即入错题本并排入本轮最后重测。
- **Cloudflare R2 高质量发音**：配套脚本预生成英/美 MP3 存入 R2，手机端通过 Service Worker 本地缓存，未配置时自动降级浏览器语音兜底。

---

## 部署步骤

### 第一步：初始化 Cloudflare D1 并导入 2026 词库
```bash
npm i -g wrangler
wrangler login

# 1. 创建 D1 数据库（将输出的 database_id 填入 wrangler.toml）
wrangler d1 create shanghai-vocab-db

# 2. 导入表结构（含多用户 user_id 隔离预留）
wrangler d1 execute shanghai-vocab-db --remote --file=./schema.sql

# 3. 导入 4,300 条 2026 考纲词库（含例句与笔记）
wrangler d1 execute shanghai-vocab-db --remote --file=./seed_words_2026.sql
```

### 第二步：生成并上传英/美 MP3 音频到 Cloudflare R2（方案 B）
1. 在 Cloudflare Dashboard → **R2 Object Storage** 创建存储桶，在 Settings 中开启 Public Development URL 或绑定自定义域名。
2. 本地批量生成 MP3（支持断点续传，约 60–90 MB）：
   ```bash
   pip install edge-tts
   python3 scripts/generate_audio_r2.py \
     --vocab shanghai_vocab_2026_clean.json \
     --out-dir ./audio_out \
     --concurrency 8
   ```
3. 使用 `rclone` 将 `audio_out/` 同步到 R2 存储桶的 `audio/` 目录（最终路径如 `https://你的R2域名/audio/uk/abandon.mp3`）。

### 第三步：托管到 GitHub 并接入 Cloudflare Pages
1. 项目已内置 `.gitignore` 与 `.dev.vars.example`（敏感口令与 `audio_out/` 不会被提交）：
   ```bash
   git init
   git add .
   git commit -m "Initial commit: 沪考词汇 v2"
   git branch -M main
   git remote add origin https://github.com/你的用户名/shanghai-vocab-cf.git
   git push -u origin main
   ```
2. Cloudflare Dashboard → **Workers & Pages → Create → Pages → Connect to Git**：
   - **Framework preset**：`None`
   - **Build command**：留空
   - **Build output directory**：`public`
3. 在 Pages 项目的 **Settings → Bindings** 添加 D1 绑定：Variable name 填 `DB`，选择 `shanghai-vocab-db`。
4. 在 **Settings → Environment variables** 中添加：
   - `AUDIO_BASE_URL`：`https://你的R2域名/audio`（留空则自动用浏览器语音兜底）
   - `ACCESS_PIN`：自定义 6 位访问口令（可选，单人隐私保护）
5. 重新部署一次即可在手机 Safari / Chrome 中打开并「添加到主屏幕」作为全屏 App 使用。

---

## 后期扩展多用户说明
数据库（`users`、`word_progress`、`app_state`、`quiz_sessions`、`quiz_records`）与后端全部 SQL 查询均已按 `user_id` 完成隔离（词库表 `words` 全局只读共享）：
- **最省心方式**：在 Cloudflare Zero Trust 中为该 Pages 域名开启 **Cloudflare Access（邮箱一次性验证码登录）**，后端 `resolveUserId()` 已原生读取 `Cf-Access-Authenticated-User-Email` 请求头，无需改一行代码即可自动按邮箱隔离多用户进度。
- **自定义方式**：也可随时在 `functions/api/[[route]].js` 的 `resolveUserId()` 中接入自定义账号或分人口令，原有单人（`default`）的全部学习历史与错题数据无需迁移。
