# PiVideoStudio

小说转视频生成平台：将小说章节拆分为分镜，生成分镜提示词，调用视频生成 API 产出片段，配音字幕后合成为成片。
与 PiNovelStudio（小说生成平台）独立开发，通过 B6 融合模块实现跨平台联动。

> 详细项目介绍见 [docs/project-overview.md](docs/project-overview.md)，融合契约见 [docs/integration-contract.md](docs/integration-contract.md)。

[质量复核、验收方法与基准数据](docs/quality-review.md)

## 架构

| 模块 | 职责 |
|---|---|
| runtime/ | 编排核心：领域模型、九阶段状态机、splitter / asset-extractor / prompt-builder / provider-gateway / queue |
| api/ | HTTP API：项目、分镜、任务管理（Express） |
| worker/ | 视频任务提交、查单、质检和 FFmpeg 合成 |
| web/ | 视频工作台前端（Vue 3 + Vite） |

## 九阶段流水线

0 任务创建 → 1 文本拆分 → 2 资产提取 → 3 提示词生成 → 4 参考图生成 → 5 片段生成 → 6 片段审核 → 7 配音字幕 → 8 ffmpeg 合成 → 9 交付

分镜和台词可以在提交前对照原文。先生成一段样片，审核后只提交剩余片段。也可确认费用后跳过样片。审核不通过时只重做对应片段，已通过的当前版本可以先导出 ZIP。所有片段通过后才可合成。

本地部署面向可信单用户。API 默认只监听本机，容器端口也只映射到回环地址。当前分支没有多用户认证与资源隔离，勿将整个服务直接暴露到公网。

## 开发

使用 Node.js 22.13+、pnpm 10 和包含 ffprobe 的 FFmpeg。API 和 worker 从项目根加载 .env，数据库相对路径也从项目根解析。各进程需使用同一个数据库与存储目录。用三个终端分别启动服务。

```sh
pnpm install --frozen-lockfile
pnpm dev:api     # http://localhost:3100
pnpm dev:web     # http://localhost:5173
pnpm dev:worker
```

离线联调可将 `LLM_MOCK_MODE=true`、`VIDEO_PROVIDER=mock`、`IMAGE_PROVIDER=mock` 一同设置。视频是带 MOCK 字样的测试卡。真实生成需要关闭 LLM 模拟并使用真实分镜，填好对应服务的密钥和型号。API 只负责入队，必须启动 worker。

## MiniMax H3 工作流

项目使用[秘塔 v2 接口](https://metaso.cn/minimax-h3/api-docs)。离线模式也能预览 H3 提示词。真实生成前，在项目根目录的 `.env` 中设置 `VIDEO_PROVIDER=minimax`、`LLM_MOCK_MODE=false`，配置 LLM、`MINIMAX_API_KEY` 和模型。生成角色或场景参考图需要另设 `IMAGE_PROVIDER=minimax`。重启 API 与 worker 使配置一致。提交样片、批量和重做都可能产生费用。

1. 导入原文并拆分。新分镜每段 5–15 秒，最多 4 镜。核对人物、动作和逐句说话人。过长的连续对白需在原文中按自然停顿拆成独立引语。
2. 可先提取角色和场景，选好参考图后生成提示词。换图会使受影响的待生成分镜回到草稿。图片按本段出场角色排列，场景图随后。开启首帧链时，同场相邻段还会传入上一段尾帧。
3. 首段样片重点核对面容、说话人、口型、否定动作与道具归属。修订时保留镜头标记和每句对白的 `<d>` 标签。真实模型会收到本段提示词、关联参考图和启用的首帧，默认关闭服务端二次扩写、优先通道，保留原生声音。
4. 旧版已编写的提示词不会自动覆盖。尚未开始生成的项目可以重新拆分后编写新提示词。已生成项目若需整体换模型，保留旧项目并另建一份，避免混用测试卡与成片。

## 部署

### 环境变量

| 变量 | 说明 | 默认值 |
|---|---|---|
| `VIDEO_PROVIDER` | 视频生成供应商：mock / minimax / seedance，样片和批量共用 | mock |
| `IMAGE_PROVIDER` | 参考图服务，可选 mock / minimax | mock |
| `SEEDANCE_API_KEY` | Seedance 服务密钥 | - |
| `QUALITY_TIER` | Seedance 的 prod 档分流草稿与空镜，供应商仍由 VIDEO_PROVIDER 指定 | test |
| `GENERATE_CONCURRENCY` / `PROVIDER_MAX_CONCURRENCY` | 单项目 / 全局视频并发上限 | 4 / 4 |
| `PIVIDEO_STORAGE_DIR` | 文件存储目录 | storage |
| `ENABLE_FIRST_FRAME_CHAIN` | 同场景前后镜头串行衔接 | false |
| `ENABLE_AUTO_QC` | 增加片长和分辨率检查，基础文件与音轨检查始终启用 | false |
| `QC_VISION_LLM` / `QC_VISION_MODEL` | 可选画面核对，会向 LLM 网关外发三张抽帧、分镜和原文，可能计费 | false / 空 |
| `FADE_DURATION` | 逐片淡入淡出秒数，0 表示硬切 | 0 |
| `SUBTITLE_BURN` | on 烧录字幕，off 单独导出 SRT | off |
| `MINIMAX_API_KEY` | 秘塔 H3 控制台密钥 | - |
| `MINIMAX_MODEL` / `MINIMAX_IMAGE_MODEL` | 视频 / 参考图模型 | MiniMax-H3 / MiniMax-H3-Image |
| `MINIMAX_RESOLUTION` | 480p、768P、1080p 或 2K。成片工作流仍统一输出 1080p | 768P |
| `MINIMAX_ALLOW_LONG` | 允许提交旧版 16–30 秒非 2K 分镜。秘塔对超过 15 秒的 H3 视频整条加倍计费 | false |
| `MINIMAX_ESTIMATE_CNY_PER_SECOND` | 可选的内部预算单价，按当前账户及分辨率填写。未填时只估算时长 | 空 |
| `MINIMAX_BASE_URL` | MiniMax API 地址 | https://metaso.cn/api/minimax |
| `LLM_BASE_URL` | LLM API 地址 | - |
| `LLM_API_KEY` | LLM API Key | - |
| `LLM_MODEL` | LLM 模型名称 | - |
| `NOVEL_STUDIO_BASE_URL` | PiNovelStudio API 地址 | - |
| `NOVEL_STUDIO_TOKEN` | PiNovelStudio 访问令牌 | - |
| `PIVIDEO_DB_PATH` | SQLite 数据库路径 | storage/pivideo.db |
| `PIVIDEO_WEB_URL` | Web 前端地址（用于 Portal 跳转） | http://localhost:5173 |
| `PORT` | API 监听端口 | 3100 |

H3 在本机模式下会把选定的本地图像编码后随请求发送，不用开放公网访问。单图最多 30 MiB，整个请求最多 64 MiB。若配置了非本机的 `PIVIDEO_WEB_URL`，供应商须能读取对应的媒体链接。Seedance 使用本地参考图时仍需配置可达的媒体地址。只代理必要的媒体文件，保留 API 的访问限制。提交中断时请先查供应商记录再重做。

### Docker 部署

使用 BuildKit 和支持可选 env_file 的 Docker Compose v2.24+。

```bash
# 构建并启动全部服务
 docker compose up -d --build

# 查看日志
docker compose logs -f

# 停止
docker compose down
```

Docker Compose 编排三个容器：

- **pivideo-api**：HTTP API 服务，端口 3100
- **pivideo-worker**：ffmpeg 合成 worker 进程
- **pivideo-web**：Web 前端，端口 5173

后端基于 `node:22-alpine`，内置 ffmpeg。Web 使用 Nginx 提供静态页面并代理 API 和媒体。存储目录通过 volume 挂载持久化。

### PM2 部署

```bash
# 安装 PM2
npm install -g pm2

# 启动全部进程
pm2 start ecosystem.config.cjs

# 查看状态
pm2 status

# 查看日志
pm2 logs

# 停止
pm2 stop all
```

PM2 配置三个进程：

- **pivideo-api**：API 服务，端口 3100
- **pivideo-worker**：合成 worker
- **pivideo-web**：Web 前端，端口 5173

### 存储清理

`pnpm cleanup` 默认预览。确认清单后运行 `pnpm cleanup --apply`。旧的 `scripts/cleanup-storage.sh` 入口也会调用同一脚本，旧版按大小和日期清空存储的参数已停用。

只识别超过 24 小时的下载临时文件、配音临时文件和废弃合成中间文件。数据库、已选图片、正式视频、字幕、配音缓存、链接和无法辨认的文件一律保留。若一个合成目录仍有新文件、未知文件或交付物，保留整个目录。
