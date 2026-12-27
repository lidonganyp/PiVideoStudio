# PiVideoStudio 项目概览

PiVideoStudio 将小说按原文顺序拆成可审核的片段，用已核对的动作和对白生成视频。项目使用 pnpm 10 工作区、Node.js 22.13 以上版本、TypeScript、内置 SQLite、Vue 3、Vite 和 FFmpeg。

## 数据和服务

| 目录 | 职责 |
| --- | --- |
| `runtime/` | 原文分段、场景和角色、提示词、供应商、任务调度、配音和质量检查 |
| `api/` | Express HTTP 服务。负责编辑、审核、任务入队、交付媒体和 ZIP 导出 |
| `worker/` | 提交视频任务、查询结果、下载校验、视频合成 |
| `web/` | 原文校对、分镜编辑、样片生成、版本审核和交付 |
| `scripts/` | 本地基准和临时文件清理 |
| `storage/` | 本地数据库、参考图、视频、配音和交付文件，默认由 API 与 worker 共用 |

## 从原文到成片

项目详情页可以直接按原文生成分镜，也可先改编剧本辅助场景规划。编辑分镜可调整画面动作和说话人，原文与时间轴由服务端保管。角色卡和场景卡可选，MiniMax H3 会按出场人物与匹配场景绑定已选图片。模拟模式只用于检查流程。其他视频供应商支持 Seedance。

| 操作 | HTTP 接口 |
| --- | --- |
| 新建项目 | `POST /api/projects` |
| 解析、改编、分镜 | `POST /api/projects/:id/analyze-story`、`adapt-screenplay`、`split` |
| 查看与编辑 | `GET /api/projects/:id/segments`、`PUT /api/segments/:id/plan` |
| 提取资产 | `POST /api/projects/:id/extract-assets` |
| 创建与选择参考图 | `POST /api/assets/:id/generate-images`、`PUT /api/assets/:id/select-image` |
| 生成提示词 | `POST /api/projects/:id/build-prompts` |
| 提交样片或其余片段 | `POST /api/projects/:id/generate-sample`、`generate-segments` |
| 查询进度 | `GET /api/projects/:id/jobs?latest=1`、`GET /api/projects/:id/segments?summary=1` |
| 审核和重做 | `POST /api/segments/:id/approve`、`reject`、`regenerate` |
| 配音、合成与素材包 | `POST /api/projects/:id/generate-tts`、`compose`、`export` |

样片与批量提交共用队列。每次重做创建新版本，审核和重做应提交当前的 `expectedVersion`。可以先打包通过审核的片段，全部片段获批后才能合成。

配置和运行方法见 [README](../README.md)。质量验收与性能数据见[质量复核](quality-review.md)。接收 PiNovelStudio 章节与人物设定的约定见[融合契约](integration-contract.md)。
