import { referenceUrl } from './input';
import { h3Body, h3Resolution, H3_RESOLUTIONS } from './h3';
import { usesH3 } from './router';
export { checkH3Duration } from './h3';

export interface SubmitJobInput {
  requestId?: string;
  /** 已与提示词中图片编号对齐的参考图，不含首帧。 */
  referencePaths?: string[];
  /** 分镜 ID */
  segmentId: string;
  /** 画面提示词 */
  prompt: string;
  /** 负面提示词 */
  negative?: string;
  /** 画幅比例 */
  aspectRatio: string;
  /** 预计时长（秒） */
  estimatedSeconds: number;
  /** 参考图路径（i2v 模式） */
  referenceImagePath?: string;
  /** 首帧参考图路径（首帧链：上一块尾帧，v1.1） */
  firstFramePath?: string;
}

export interface SubmitResult {
  providerJobId: string;
}

export interface QueryResult {
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  videoUrl?: string;
  error?: string;
}

/** 供应商能力元数据：描述单个视频 Provider 的能力边界 */
export interface ProviderCapability {
  /** 单片段最长时长（秒） */
  maxDuration: number;
  /** 支持的分辨率档位 */
  supportedResolutions: string[];
  /** 是否支持首帧参考图（i2v） */
  supportsFirstFrame: boolean;
  /** 是否支持音频/对白生成 */
  supportsAudio: boolean;
  /** 接口并发上限 */
  maxConcurrency: number;
}

/** 视频生成供应商接口 */
export interface VideoProvider {
  name: string;
  /** 能力元数据 */
  capability: ProviderCapability;
  submit(job: SubmitJobInput): Promise<SubmitResult>;
  query(providerJobId: string): Promise<QueryResult>;
}

// --- MockProvider ---


/**
 * MockProvider：直接返回占位视频 URL，用于无 API 额度时的全链路联调。
 * submit 后立即标记为 succeeded，query 返回固定视频 URL。
 */
export class MockProvider implements VideoProvider {
  name = 'mock';

  readonly capability: ProviderCapability = {
    maxDuration: 30,
    supportedResolutions: ['768P'],
    supportsFirstFrame: true,
    supportsAudio: false,
    maxConcurrency: 99,
  };

  /**
   * 无状态实现：不依赖进程内 Map，保证 API 进程 submit 的任务
   * 在 worker 进程 query 时同样可见（跨进程共享数据库，但 Map 不共享）。
   * 延迟判断基于 jobId 内嵌的时间戳，而非进程内存。
   */
  async submit(job: SubmitJobInput): Promise<SubmitResult> {
    const providerJobId = `mock-${job.segmentId}-${Date.now()}`;
    console.log(
      `[mock-provider] submit segmentId=${job.segmentId} providerJobId=${providerJobId}`,
    );
    return { providerJobId };
  }

  async query(providerJobId: string): Promise<QueryResult> {
    // 从 jobId 末尾解析提交时间戳，模拟 3 秒处理延迟
    const match = providerJobId.match(/-(\d+)$/);
    const createdAt = match ? Number(match[1]) : 0;
    const elapsed = Date.now() - createdAt;
    if (elapsed < 3000) {
      return { status: 'running' };
    }
    return { status: 'succeeded', videoUrl: 'mock://test-card' };
  }
}

// --- MiniMaxProvider ---

/**
 * MiniMaxProvider：通过 MiniMax H3 API 生成视频。
 * 秘塔 v2 文生视频、多图及首帧参考 https://metaso.cn/minimax-h3/api-docs
 */
export class MiniMaxProvider implements VideoProvider {
  name = 'minimax';

  readonly capability: ProviderCapability = {
    maxDuration: 30,
    supportedResolutions: H3_RESOLUTIONS,
    supportsFirstFrame: true,
    supportsAudio: true,
    maxConcurrency: 4,
  };

  private baseUrl: string;
  private token: string;
  private model: string;
  private resolution: string;

  constructor(modelOverride?: string) {
    this.baseUrl = (process.env.MINIMAX_BASE_URL || 'https://metaso.cn/api/minimax').replace(/\/+$/, '');
    this.token = process.env.MINIMAX_API_KEY ?? '';
    this.model = modelOverride ?? process.env.MINIMAX_MODEL ?? 'MiniMax-H3';
    this.resolution = usesH3(this.name, this.model) ? h3Resolution() : (process.env.MINIMAX_RESOLUTION || '768P');

    if (!this.token) {
      throw new Error('MINIMAX_API_KEY 未设置，请在 .env 中配置 MiniMax API Key');
    }
  }

  async submit(job: SubmitJobInput): Promise<SubmitResult> {
    const url = `${this.baseUrl}/v2/video_generation`;
    const h3 = usesH3(this.name, this.model);
    const single = job.firstFramePath ?? job.referenceImagePath;
    const body = h3 ? await h3Body(job, this.model, this.resolution) : {
      model: this.model, resolution: this.resolution, duration: job.estimatedSeconds, ratio: job.aspectRatio,
      content: [...(single ? [{ type: 'image_url', image_url: { url: referenceUrl(single) } }] : []),
        { type: 'text', text: job.prompt }],
    };

    console.log(`[minimax-provider] submit segmentId=${job.segmentId} model=${this.model}`);

    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) > 64 * 1024 * 1024) throw new Error('H3 请求体超过 64 MiB');
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(60_000),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        ...(h3 && job.requestId ? { 'Idempotency-Key': job.requestId } : {}),
      },
      body: payload,
    });

    if (!resp.ok) {
      await resp.body?.cancel();
      const hint: Record<number, string> = { 400: '请核对时长、画幅和参考图', 401: '请核对密钥',
        402: '账户余额不足', 409: '相同任务的参数已改变', 422: '请核对素材和内容审核要求', 429: '并发或频率超限' };
      throw new Error(`MiniMax 提交失败 HTTP ${resp.status}，${hint[resp.status] || '请核对供应商任务记录'}`);
    }

    const data = await resp.json() as { task_id?: string; id?: string };
    const providerJobId = data.task_id ?? data.id ?? '';

    if (!providerJobId) {
      throw new Error('MiniMax submit failed: 未返回 task_id');
    }

    console.log(`[minimax-provider] submitted providerJobId=${providerJobId}`);
    return { providerJobId };
  }

  async query(providerJobId: string): Promise<QueryResult> {
    const url = `${this.baseUrl}/v2/query/video_generation/${providerJobId}`;

    const resp = await fetch(url, {
      signal: AbortSignal.timeout(60_000),
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
    });

    if (!resp.ok) {
      await resp.body?.cancel();
      if (resp.status === 429 || resp.status >= 500) throw new Error('查询暂不可用 HTTP ' + resp.status);
      return { status: 'failed', error: `MiniMax 查询失败 HTTP ${resp.status}` };
    }

    const data = await resp.json() as {
      task?: {
        status?: string;
        error_message?: string;
        content?: { url?: string };
      };
      status?: string;
      state?: string;
      video_url?: string;
      error?: string;
      base_resp?: { status_msg?: string };
    };

    // 真实 API 结构：{ task: { status, content: { url } } }（兼容扁平结构）
    const rawStatus = (
      data.task?.status ?? data.status ?? data.state ?? ''
    ).toLowerCase();

    // MiniMax 状态映射
    let status: QueryResult['status'];
    if (rawStatus === 'succeeded' || rawStatus === 'success' || rawStatus === 'done' || rawStatus === 'completed') {
      status = 'succeeded';
    } else if (['failed','error','expired','cancelled','canceled'].includes(rawStatus)) {
      status = 'failed';
    } else if (rawStatus === 'running' || rawStatus === 'processing' || rawStatus === 'queued') {
      status = 'running';
    } else {
      status = 'pending';
    }

    const videoUrl =
      data.task?.content?.url ?? data.video_url;
    const error = data.task?.error_message ?? data.error ?? data.base_resp?.status_msg;

    if (status === 'failed') {
      return { status, error: error ?? 'MiniMax 生成失败' };
    }
    if (status === 'succeeded' && !videoUrl) {
      return { status: 'failed', error: 'MiniMax 返回成功但未提供视频 URL' };
    }

    return { status, videoUrl };
  }
}

// --- ImageProvider 接口 ---

export interface ImageSubmitInput {
  /** 资产卡 ID */
  assetId: string;
  /** 画面提示词 */
  prompt: string;
  /** 负面提示词 */
  negative?: string;
  /** 画幅比例 */
  aspectRatio: string;
}

export interface ImageResult {
  imageUrl: string;
}

export interface ImageProvider {
  name: string;
  release?(providerJobId: string): void;
  submit(job: ImageSubmitInput): Promise<{ providerJobId: string }>;
  query(providerJobId: string): Promise<{
    status: 'pending' | 'running' | 'succeeded' | 'failed';
    images?: ImageResult[];
    error?: string;
  }>;
}

// --- MiniMaxImageProvider ---
import { STORAGE_DIR } from '../storage';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { SeedanceProvider } from './seedance';

export { SeedanceProvider } from './seedance';

/**
 * MiniMaxImageProvider：通过 MiniMax API 生成角色/场景参考图。
 * 异步提交，查询成功后才下载候选图。
 */
export class MiniMaxImageProvider implements ImageProvider {
  name = 'minimax-image';
  private baseUrl: string;
  private token: string;
  private model: string;

  constructor() {
    this.baseUrl = (process.env.MINIMAX_BASE_URL || 'https://metaso.cn/api/minimax').replace(/\/+$/, '');
    this.token = process.env.MINIMAX_API_KEY ?? '';
    this.model = process.env.MINIMAX_IMAGE_MODEL ?? 'MiniMax-H3-Image';
    if (!this.token) {
      throw new Error('MINIMAX_API_KEY 未设置，无法使用 MiniMaxImageProvider');
    }
  }

  private assetIds = new Map<string, string>();

  release(id: string) { this.assetIds.delete(id); }

  async submit(job: ImageSubmitInput): Promise<{ providerJobId: string }> {
    const url = `${this.baseUrl}/v2/image_generation`;
    if (!job.prompt.trim() || Array.from(job.prompt).length > 2000) throw new Error('H3 参考图提示词应为 1 至 2000 字符');
    const isPortrait = job.aspectRatio === '9:16';
    const body = {
      model: this.model,
      prompt: job.prompt,
      size: isPortrait ? '1440x2560' : '2560x1440',
      output_format: 'jpeg',
      enhance_prompt: false,
    };

    const resp = await fetch(url, {
      signal: AbortSignal.timeout(60_000),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.token}`,
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      await resp.body?.cancel();
      throw new Error(`MiniMax 参考图提交失败 HTTP ${resp.status}，请核对生图权限和额度`);
    }

    const data = await resp.json() as { task_id?: string };
    if (!data.task_id) {
      throw new Error('MiniMax image API 未返回 task_id');
    }

    this.assetIds.set(data.task_id, job.assetId);
    console.log(`[minimax-image-provider] submit assetId=${job.assetId} taskId=${data.task_id}`);
    return { providerJobId: data.task_id };
  }

  async query(providerJobId: string): Promise<{
    status: 'pending' | 'running' | 'succeeded' | 'failed';
    images?: ImageResult[];
    error?: string;
  }> {
    const url = `${this.baseUrl}/v2/query/image_generation/${providerJobId}`;
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(60_000),
      headers: { 'Authorization': `Bearer ${this.token}` },
    });

    if (!resp.ok) {
      await resp.body?.cancel();
      if (resp.status === 429 || resp.status >= 500) return { status: 'pending' };
      return { status: 'failed', error: `查询参考图失败 HTTP ${resp.status}` };
    }

    const data = await resp.json() as {
      task?: {
        status: string;
        content?: { url?: string; file_id?: string };
      };
    };

    const task = data.task;
    if (!task) {
      return { status: 'running' };
    }

    if (task.status === 'succeeded' && task.content?.url) {
      const assetId = this.assetIds.get(providerJobId);
      if (!assetId) return { status: 'failed', error: '参考图任务已过期' };
      const imageDir = resolve(STORAGE_DIR, 'images', assetId);
      const imgResp = await fetch(task.content.url, { signal: AbortSignal.timeout(30_000) });
      if (!imgResp.ok || !imgResp.body) {
        throw new Error(`下载图片失败 HTTP ${imgResp.status}`);
      }
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of imgResp.body) {
        bytes += chunk.byteLength;
        if (bytes > 20 * 1024 * 1024) throw new Error('候选图片超过 20 MiB');
        chunks.push(chunk);
      }
      const buffer = Buffer.concat(chunks);
      const format = buffer[0] === 0xff && buffer[1] === 0xd8 ? 'jpg'
        : buffer.subarray(1, 4).toString() === 'PNG' ? 'png'
        : buffer.subarray(8, 12).toString() === 'WEBP' ? 'webp' : '';
      if (!format) throw new Error('供应商未返回可用的参考图');
      const filename = `candidate-${randomUUID()}.${format}`;
      await mkdir(imageDir, { recursive: true });
      await writeFile(resolve(imageDir, filename), buffer, { flag: 'wx' });

      console.log(`[minimax-image-provider] query succeeded, image saved for assetId=${assetId}`);
      return {
        status: 'succeeded',
        images: [{ imageUrl: `storage/images/${assetId}/${filename}` }],
      };
    }

    if (['failed', 'cancelled', 'expired'].includes(task.status)) {
      return { status: 'failed', error: 'MiniMax image generation failed' };
    }

    return { status: 'running' };
  }
}

// --- MockImageProvider ---

export class MockImageProvider implements ImageProvider {
  name = 'mock-image';

  async submit(job: ImageSubmitInput) {
    return { providerJobId: 'mock-img-' + job.assetId };
  }

  async query(_providerJobId: string) {
    return { status: 'succeeded' as const,
      images: [1, 2, 3, 4].map(i => ({ imageUrl: 'mock://reference/' + i })) };
  }
}

// --- Provider 工厂 ---

/** 返回当前配置的视频供应商名称（不实例化，供费用预估等轻量场景使用） */
export function getVideoProviderName(): string {
  return process.env.VIDEO_PROVIDER ?? 'mock';
}

export function getProviderByName(name: string, model?: string): VideoProvider {
  switch (name) {
    case 'mock':
      return new MockProvider();
    case 'minimax':
      return new MiniMaxProvider(model);
    case 'seedance':
      return new SeedanceProvider(model);
    default:
      throw new Error(`未知的 provider: ${name}（当前支持: mock, minimax, seedance）`);
  }
}

let cachedImageProvider: ImageProvider | undefined;

/**
 * 根据环境变量 IMAGE_PROVIDER 选择图片供应商。
 * 默认 mock。
 */
export function getImageProvider(): ImageProvider {
  if (cachedImageProvider) return cachedImageProvider;

  const providerName = process.env.IMAGE_PROVIDER ?? 'mock';

  switch (providerName) {
    case 'mock':
      cachedImageProvider = new MockImageProvider();
      break;
    case 'minimax':
      cachedImageProvider = new MiniMaxImageProvider();
      break;
    default:
      throw new Error(
        `未知的 IMAGE_PROVIDER: ${providerName}（当前支持: mock, minimax）`,
      );
  }

  console.log(`[provider-gateway] 使用图片供应商: ${cachedImageProvider.name}`);
  return cachedImageProvider;
}
