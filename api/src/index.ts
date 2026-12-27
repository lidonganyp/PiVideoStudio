import './env';
import express from 'express';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { enqueue, editPlan, clipPath, confirmReference } from './generation';
import { allowedMedia, exportClips, publicMedia } from './media';
import {
  STYLES,
  transaction,
  expireStaleTts,
  openDb,
  migrate,
  createProject,
  getProject,
  listProjects,
  listSegmentsByProject,
  splitText,
  buildPrompts,
  listJobsByProject,
  createJob,
  getSegment,
  transitionSegmentStatus,
  extractAssets,
  listAssetsByProject,
  getAsset,
  updateAsset,
  getImageProvider,
  referencePrompt,
  listSegmentVersions,
  generateTTS,
  getProjectCostSummary,
  analyzeStory,
  estimateProjectCost,
  getVideoProviderName,
  loginNovelStudio,
  listNovelProjects,
  fetchChapters,
  adaptScreenplay,
  getQualityTier,
  createSeries,
  getSeries,
  listSeries,
  updateSeries,
  getRouteTable,
  routeShot,
  STORAGE_DIR,
  type CreateProjectInput,
} from '@pivideo/runtime';

const app = express();
app.disable('x-powered-by');
// 浏览器中的跨站表单也能 POST 空请求，不能让它触发生成或修改审核结果。
app.use('/api', (req, res, next) => {
  if (req.get('sec-fetch-site') === 'cross-site' && !['GET','HEAD'].includes(req.method)) {
    res.status(403).json({ error: '请在工作台页面操作' });
    return;
  }
  next();
});
app.use(express.json({ limit: '1mb' }));

// 持久化层：SQLite（node:sqlite），启动时自动建表
const db = openDb();
migrate(db);

app.get(['/health', '/api/health'], (_req, res) => {
  res.json({ ok: true, service: 'pivideo-api' });
});
// 模型路由查询：返回当前质量档位与完整路由表；可选 ?shotClass= 查询单个镜头类型的路由
app.get('/api/model-routes', (req, res) => {
  const tier = getQualityTier();
  const routes = getRouteTable();
  const shotClass = typeof req.query.shotClass === 'string' ? req.query.shotClass : '';
  if (shotClass) {
    if (
      shotClass !== 'dialogue' &&
      shotClass !== 'performance' &&
      shotClass !== 'vfx' &&
      shotClass !== 'broll' &&
      shotClass !== 'draft'
    ) {
      res.status(400).json({ error: `invalid shotClass: ${shotClass}` });
      return;
    }
    res.json({ ok: true, tier, routes, route: routeShot(shotClass) });
    return;
  }
  res.json({ ok: true, tier, routes });
});
// 剧集管理（v1.1 跨集叙事排播）：300 集短剧顶层容器 + Story Bible 全局层
app.get('/api/series', (_req, res) => {
  res.json(listSeries(db));
});
app.post('/api/series', (req, res) => {
  const { title, novelProjectId, episodeCount, storyBible } = req.body ?? {};
  if (!title) {
    res.status(400).json({ error: 'title is required' });
    return;
  }
  const series = createSeries(db, { title, novelProjectId, episodeCount, storyBible });
  res.json({ ok: true, series });
});
app.get('/api/series/:id', (req, res) => {
  const series = getSeries(db, req.params.id);
  if (!series) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json(series);
});
app.put('/api/series/:id', (req, res) => {
  const { title, episodeCount, storyBible } = req.body ?? {};
  const series = updateSeries(db, req.params.id, {
    ...(title !== undefined && { title }), ...(episodeCount !== undefined && { episodeCount }),
    ...(storyBible !== undefined && { storyBible }),
  });
  if (!series) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({ ok: true, series });
});

app.get('/api/projects', (req, res) => {
  if (req.query.summary === '1') {
    res.json(db.prepare(`SELECT id,title,style,aspect_ratio AS aspectRatio,status,created_at AS createdAt,
      updated_at AS updatedAt FROM video_projects ORDER BY created_at DESC`).all());
    return;
  }
  res.json(listProjects(db));
});

app.post('/api/projects', (req, res) => {
  const { title, style, aspectRatio, chapterIds, rawText, novelContext } = req.body ?? {};
  if (!title) {
    res.status(400).json({ error: 'title is required' });
    return;
  }
  if (typeof title !== 'string' || !title.trim() || title.length > 200 ||
      typeof rawText !== 'string' || !rawText.trim() || !STYLES.includes(style ?? 'narration') ||
      !['16:9','9:16'].includes(aspectRatio ?? '9:16') || !Array.isArray(chapterIds ?? []) ||
      !Array.isArray(novelContext?.characters ?? []) || !Array.isArray(novelContext?.outline ?? [])) {
    res.status(400).json({ error: '请检查项目名称、小说原文、风格和画幅' });
    return;
  }
  const input: CreateProjectInput = {
    title,
    novelSource: {
      chapterIds: chapterIds ?? [],
      rawText,
      ...(novelContext ? { novelContext } : {}),
    },
    style: style ?? 'narration',
    aspectRatio: aspectRatio ?? '9:16',
  };
  const project = createProject(db, input);
  res.status(201).json(project);
});

app.get('/api/projects/:id', (req, res) => {
  const project = getProject(db, req.params.id);
  if (!project) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  // 检查成片是否存在
  const finalPath = resolve(STORAGE_DIR, 'output', project.id, 'final.mp4');
  const finalVideoUrl = project.status === 'done' && existsSync(finalPath)
    ? `/files/output/${project.id}/final.mp4`
    : undefined;
  const srt = resolve(STORAGE_DIR, 'output', project.id, 'subtitles.srt');
  const subtitleUrl = project.status === 'done' && existsSync(srt) ? publicMedia(srt) : undefined;
  res.json({ ...project, subtitleUrl, finalVideoUrl,
    draftAvailable: getVideoProviderName() === 'seedance' && routeShot('draft').model !== routeShot().model,
    videoProvider: getVideoProviderName(), imageProvider: process.env.IMAGE_PROVIDER ?? 'mock' });
});

app.get('/api/projects/:id/segments', (req, res) => {
  if (!db.prepare('SELECT 1 FROM video_projects WHERE id=?').get(req.params.id)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  if (req.query.summary === '1') {
    res.json(db.prepare(`SELECT id,status,current_version AS currentVersion FROM video_segments
      WHERE project_id=? ORDER BY seq_order`).all(req.params.id));
    return;
  }
  res.json(listSegmentsByProject(db, req.params.id));
});

app.post('/api/projects/:id/analyze-story', async (req, res) => {
  try {
    const profile = await analyzeStory(db, req.params.id);
    res.json({ ok: true, storyProfile: profile });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

app.post('/api/projects/:id/estimate', (req, res) => {
  try {
    const segments = db.prepare('SELECT estimated_seconds AS estimatedSeconds FROM video_segments WHERE project_id=?')
      .all(req.params.id) as Array<{ estimatedSeconds: number }>;
    if (segments.length === 0) {
      res.status(400).json({ error: '项目还没有分镜，请先完成场景切片' });
      return;
    }
    const providerName = getVideoProviderName();
    const estimate = estimateProjectCost(providerName, segments);
    res.json({ ok: true, estimate });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

// 剧本化改写：将小说原文改写为分场剧本，存入 novelSource.screenplay，作为拆分与提示词生成的输入
app.post('/api/projects/:id/adapt-screenplay', async (req, res) => {
  try {
    const screenplay = await adaptScreenplay(db, req.params.id);
    res.json({ ok: true, screenplay });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});
app.post('/api/projects/:id/split', async (req, res) => {
  try {
    await splitText(db, req.params.id);
    const segments = listSegmentsByProject(db, req.params.id);
    res.json({ ok: true, segments });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

app.post('/api/projects/:id/build-prompts', async (req, res) => {
  try {
    await buildPrompts(db, req.params.id);
    const segments = listSegmentsByProject(db, req.params.id);
    res.json({ ok: true, segments });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

app.post('/api/projects/:id/extract-assets', async (req, res) => {
  try {
    await extractAssets(db, req.params.id);
    const assets = listAssetsByProject(db, req.params.id);
    res.json({ ok: true, assets });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

app.get('/api/projects/:id/assets', (req, res) => {
  if (!db.prepare('SELECT 1 FROM video_projects WHERE id=?').get(req.params.id)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json(listAssetsByProject(db, req.params.id));
});

const pendingImages = new Set<string>();
app.post('/api/assets/:id/generate-images', async (req, res) => {
  if (pendingImages.has(req.params.id)) {
    res.status(409).json({ error: '当前资产正在生成参考图，请勿重复提交' });
    return;
  }
  pendingImages.add(req.params.id);
  let release: (() => void) | undefined;
  try {
    const asset = getAsset(db, req.params.id);
    if (!asset) {
      res.status(404).json({ error: 'asset not found' });
      return;
    }
    const project = getProject(db, asset.projectId);
    if (project?.status !== 'planning') {
      res.status(409).json({ error: '请在生成视频前准备参考图' });
      return;
    }
    const provider = getImageProvider();
    const submitResult = await provider.submit({
      assetId: asset.id,
      prompt: provider.name === 'minimax-image' ? referencePrompt(project, asset) : asset.description,
      aspectRatio: project.aspectRatio,
    });
    release = () => provider.release?.(submitResult.providerJobId);
    const mock = provider.name === 'mock-image';
    const deadline = Date.now() + (mock ? 30_000 : 180_000);
    let images: string[] = [];
    let lastError = '';
    while (Date.now() < deadline) {
      const query = await provider.query(submitResult.providerJobId);
      if (query.status === 'succeeded' && query.images) {
        images = query.images.map((img) => img.imageUrl);
        break;
      }
      if (query.status === 'failed') {
        lastError = query.error ?? 'image generation failed';
        break;
      }
      await new Promise((r) => setTimeout(r, mock ? 1000 : 3000));
    }
    if (images.length === 0) {
      res.status(500).json({
        error: lastError || `候选图等待超时，请核对任务 ${submitResult.providerJobId}，避免重复提交`,
      });
      return;
    }
    // 候选图写入资产（select-image 确认后清空）
    updateAsset(db, asset.id, { candidateImages: images });
    const assets = listAssetsByProject(db, asset.projectId);
    res.json({ ok: true, assets });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  } finally {
    release?.();
    pendingImages.delete(req.params.id);
  }
});

app.put('/api/assets/:id/select-image', (req, res) => {
  try {
    const asset = confirmReference(db, req.params.id, req.body?.imagePath);
    if (!asset) {
      res.status(404).json({ error: 'asset not found' });
      return;
    }
    res.json({ ok: true, asset });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(message.includes('锁定') ? 409 : 400).json({ error: message });
  }
});

app.post(['/api/segments/:id/approve', '/api/segments/:id/reject'], (req, res) => {
  const decision = /\/approve\/?$/i.test(req.path) ? 'approved' : 'rejected';
  try {
    const segment = transaction(db, () => {
      const seg = getSegment(db, req.params.id);
      if (!seg) return;
      if (req.body?.expectedVersion !== undefined && req.body.expectedVersion !== seg.currentVersion) {
        throw new Error('分镜版本已更新，请刷新后核对新视频');
      }
      if (decision === 'approved' && !existsSync(clipPath(seg))) {
        throw new Error('当前版本片段缺失，请重新生成');
      }
      return transitionSegmentStatus(db, seg.id, decision);
    });
    if (!segment) res.status(404).json({ error: '找不到分镜' });
    else res.json({ ok: true, segment });
  } catch (err) {
    res.status(409).json({ error: (err as Error).message });
  }
});

app.put('/api/segments/:id/plan', (req, res) => {
  try {
    res.json({ ok: true, segment: editPlan(db, req.params.id, req.body) });
  } catch (err) {
    res.status(422).json({ error: (err as Error).message });
  }
});

app.post('/api/segments/:id/regenerate', (req, res) => {
  try {
    const [job] = enqueue(db, { segmentId: req.params.id, expectedVersion: req.body?.expectedVersion, draft: req.body?.draft === true, prompt: req.body?.prompt });
    res.json({ ok: true, job, segment: getSegment(db, req.params.id) });
  } catch (err) {
    res.status(409).json({ error: (err as Error).message });
  }
});

app.get('/api/segments/:id/versions', (req, res) => {
  const seg = getSegment(db, req.params.id);
  if (!seg) {
    res.status(404).json({ error: 'segment not found' });
    return;
  }
  res.json(listSegmentVersions(db, seg.id).map(v => ({ ...v,
    videoPath: v.videoPath && publicMedia(v.videoPath), audioPath: v.audioPath && publicMedia(v.audioPath),
  })));
});

app.post('/api/projects/:id/generate-tts', async (req, res) => {
  try {
    await generateTTS(db, req.params.id);
    res.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

app.post('/api/projects/:id/generate-sample', (req, res) => {
  try {
    const [job] = enqueue(db, { projectId: req.params.id, sample: true });
    res.json({ ok: true, job, segmentId: job.segmentId });
  } catch (err) {
    res.status(409).json({ error: (err as Error).message });
  }
});

app.post('/api/projects/:id/generate-segments', (req, res) => {
  try {
    const jobs = enqueue(db, { projectId: req.params.id, draft: req.body?.draft === true });
    res.json({ ok: true, jobs, errors: [] });
  } catch (err) {
    res.status(409).json({ error: (err as Error).message });
  }
});

app.post('/api/projects/:id/export', (req, res) => {
  const project = getProject(db, req.params.id);
  if (!project) {
    res.status(404).json({ error: '找不到项目' });
    return;
  }
  try {
    exportClips(project, listSegmentsByProject(db, project.id), res);
  } catch (err) {
    if (res.headersSent) res.destroy();
    else res.status(409).json({ error: (err as Error).message });
  }
});

app.get('/api/projects/:id/jobs', (req, res) => {
  if (!db.prepare('SELECT 1 FROM video_projects WHERE id=?').get(req.params.id)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  const latest = req.query.latest === '1';
  let jobs = listJobsByProject(db, req.params.id, latest);
  if (jobs.some(j => j.kind === 'tts' && ['running','queued'].includes(j.status))
    && expireStaleTts(db, req.params.id)) jobs = listJobsByProject(db, req.params.id, latest);
  res.json(jobs.map(job => ({ ...job, resultPath: job.resultPath && publicMedia(job.resultPath) })));
});

app.get('/api/projects/:id/cost', (req, res) => {
  if (!db.prepare('SELECT 1 FROM video_projects WHERE id=?').get(req.params.id)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  const summary = getProjectCostSummary(db, req.params.id);
  res.json({
    projectId: summary.projectId,
    unpriced: summary.unpriced,
    totalCost: summary.totalCost,
    records: summary.records,
    byProvider: Object.fromEntries(summary.byProvider),
    byKind: Object.fromEntries(summary.byKind),
  });
});

app.post('/api/projects/:id/compose', (req, res) => {
  try {
    const projectId = req.params.id;
    const project = getProject(db, projectId);
    if (!project) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    const segments = listSegmentsByProject(db, projectId);
    if (['done','delivering','composing'].includes(project.status)) {
      res.status(409).json({ error: '项目已合成或正在合成中' });
      return;
    }
    expireStaleTts(db, projectId);
    const allApproved = segments.length > 0 && segments.every((s) => s.status === 'approved');
    if (!allApproved) {
      res.status(400).json({ error: '存在未审核通过的分镜，无法合成' });
      return;
    }
    const job = createJob(db, {
      projectId,
      kind: 'compose',
      provider: 'ffmpeg',
    });
    res.json({ ok: true, job });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(409).json({ error: message });
  }
});

// ---- PiNovelStudio 章节来源代理（B5）----
// 鉴权 token 从请求头 Authorization: Bearer <token> 透传到 PiNovelStudio

app.post('/api/pinovel/login', async (req, res) => {
  try {
    const { email, password } = req.body ?? {};
    if (!email || !password) {
      res.status(400).json({ error: 'email and password are required' });
      return;
    }
    const result = await loginNovelStudio(String(email), String(password));
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: message });
  }
});

app.get('/api/pinovel/projects', async (req, res) => {
  try {
    const auth = req.headers.authorization;
    const token =
      typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
    const page = Number(req.query.page ?? 1);
    const pageSize = Number(req.query.pageSize ?? 50);
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
      res.status(400).json({ error: '无效的分页参数' });
      return;
    }
    const result = await listNovelProjects(page, pageSize, token);
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: message });
  }
});

app.get('/api/pinovel/projects/:id/chapters', async (req, res) => {
  try {
    const auth = req.headers.authorization;
    const token =
      typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
    if (!/^\d+$/.test(req.params.id)) {
      res.status(400).json({ error: '小说项目编号无效' });
      return;
    }
    const chapters = await fetchChapters(req.params.id, token);
    res.json(chapters);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: message });
  }
});

const port = Number(process.env.PORT ?? 3100);

// 仅允许发布媒体。sendFile 支持视频拖动与分段读取。
app.get<{ 0: string }>('/files/*', (req, res) => {
  const path = allowedMedia(req.params[0]);
  if (!path) {
    res.status(404).end();
    return;
  }
  res.set('X-Content-Type-Options', 'nosniff');
  res.sendFile(path, { dotfiles: 'deny' });
});

const host = process.env.PIVIDEO_HOST || '127.0.0.1';
const server = app.listen(port, host, () => {
  const address = server.address();
  console.log('[pivideo-api] listening on http://' + host + ':' + (typeof address === 'object' && address?.port || port));
});
