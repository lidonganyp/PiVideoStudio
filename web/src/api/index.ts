async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const resp = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ error: resp.statusText }));
    throw new Error(err.error || `HTTP ${resp.status}`);
  }
  return resp.json();
}

export interface StoryProfile {
  genre: string;
  narrativeTone: string;
  mainPlot: string;
  characters: Array<{
    name: string;
    role: string;
    relations: string;
    visualAnchor: string;
  }>;
  worldSetting: string;
  visualStyleHint: string;
}

export interface CostEstimate {
  longSegments?: number;
  unpriced?: boolean;
  provider: string;
  segmentCount: number;
  totalSeconds: number;
  videoCost: number;
  imageCost: number;
  ttsCost: number;
  totalCost: number;
  rateDetail: { unit: string; rate: number };
}

export interface Project {
  id: string;
  title: string;
  novelSource: {
    chapterIds: string[];
    rawText?: string;
    storyProfile?: StoryProfile;
    screenplay?: Screenplay;
  };
  style: string;
  aspectRatio: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  finalVideoUrl?: string;
  subtitleUrl?: string;
  videoProvider?: string;
  draftAvailable?: boolean;
  imageProvider?: string;
}

export interface ShotPlan {
  shotNo: number;
  sourceText?: string;
  speakers?: string[];
  timeRange: string;
  shotType: string;
  cameraMovement: string;
  fov?: string;
  action: string;
}

export type ProjectSummary = Pick<Project, 'id' | 'title' | 'style' | 'aspectRatio' | 'status' | 'createdAt' | 'updatedAt'>;

export interface SegmentPlan {
  shots: ShotPlan[];
  characterNames: string[];
  sceneSummary: string;
  event: string;
}

export interface Segment {
  id: string;
  projectId: string;
  order: number;
  sourceText: string;
  sceneSummary: string;
  characterNames: string[];
  emotion: string;
  estimatedSeconds: number;
  event: string;
  characterState: string;
  nextSceneHint: string;
  status: string;
  currentVersion: number;
  prompt?: {
    camera: string;
    visual: string;
    negative?: string;
    narration: string;
    subtitle: string;
  };
  shots?: ShotPlan[];
  promptV2?: {
    modules: Record<string, string>;
    negative?: string;
    finalPrompt?: string;
  };
  shotClass?: string;
  axisLock?: string;
}
export type SegmentSummary = Pick<Segment, 'id' | 'status' | 'currentVersion'>;

export interface Asset {
  id: string;
  projectId: string;
  kind: 'character' | 'scene';
  name: string;
  description: string;
  referenceImagePath?: string;
  candidateImages: string[];
  voiceId?: string;
}

export interface Job {
  id: string;
  projectId: string;
  segmentId?: string;
  kind: string;
  provider: string;
  providerJobId?: string;
  status: string;
  retryCount: number;
  priority?: number;
  providerModel?: string;
  qcResult?: 'approved' | 'suspect' | 'rejected';
  resultPath?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}
export interface Series {
  id: string;
  title: string;
  novelProjectId?: string;
  episodeCount: number;
  storyBible?: string;
  createdAt: string;
}
export interface ModelRoute {
  provider: string;
  model: string;
}
export interface ModelRouteTable {
  tier: string;
  routes: Record<string, ModelRoute>;
}
export interface ScreenplayScene {
  sceneNo: number;
  location: string;
  timeOfDay: string;
  lighting: string;
  characters: string[];
  emotion: string;
  content: string;
  sourceText: string;
}
export interface Screenplay {
  scenes: ScreenplayScene[];
}

export const api = {
  listProjects: () => request<ProjectSummary[]>('/api/projects?summary=1'),
  getProject: (id: string, signal?: AbortSignal) => request<Project>(`/api/projects/${id}`, { signal }),
  createProject: (data: {
    title: string;
    style?: string;
    aspectRatio?: string;
    rawText?: string;
    chapterIds?: string[];
  }) =>
    request<Project>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getSegments: (id: string, signal?: AbortSignal) =>
    request<Segment[]>(`/api/projects/${id}/segments`, { signal }),
  getSegmentSummary: (id: string, signal?: AbortSignal) =>
    request<SegmentSummary[]>(`/api/projects/${id}/segments?summary=1`, { signal }),
  updatePlan: (id: string, plan: SegmentPlan) =>
    request<{ ok: boolean; segment: Segment }>(`/api/segments/${id}/plan`, {
      method: 'PUT',
      body: JSON.stringify({
        ...plan,
        shots: plan.shots.map(({ action, speakers }) => ({
          action,
          // 保留未知说话人所在的位置，移出场景的人物回到自动判断。
          speakers: speakers?.length
            ? speakers.map(name => plan.characterNames.includes(name) ? name : '')
            : undefined,
        })),
      }),
    }),
  splitText: (id: string) =>
    request<{ ok: boolean; segments: Segment[] }>(
      `/api/projects/${id}/split`,
      { method: 'POST' },
    ),
  buildPrompts: (id: string) =>
    request<{ ok: boolean; segments: Segment[] }>(
      `/api/projects/${id}/build-prompts`,
      { method: 'POST' },
    ),
  generateSegments: (id: string) =>
    request<{ ok: boolean; jobs: Job[]; errors?: Array<{segmentId: string; error: string}> }>(
      `/api/projects/${id}/generate-segments`,
      { method: 'POST' },
    ),
  getJobs: (id: string, signal?: AbortSignal, latest = false) =>
    request<Job[]>(`/api/projects/${id}/jobs${latest ? '?latest=1' : ''}`, { signal }),
  generateTts: (id: string) =>
    request<{ ok: boolean }>(`/api/projects/${id}/generate-tts`, { method: 'POST' }),
  compose: (id: string) =>
    request<{ ok: boolean; job: Job }>(`/api/projects/${id}/compose`, {
      method: 'POST',
    }),
  analyzeStory: (id: string) =>
    request<{ ok: boolean; storyProfile: StoryProfile }>(
      `/api/projects/${id}/analyze-story`,
      { method: 'POST' },
    ),
  estimate: (id: string) =>
    request<{ ok: boolean; estimate: CostEstimate }>(
      `/api/projects/${id}/estimate`,
      { method: 'POST' },
    ),
  extractAssets: (id: string) =>
    request<{ ok: boolean; assets: Asset[] }>(
      `/api/projects/${id}/extract-assets`,
      { method: 'POST' },
    ),
  getAssets: (id: string) => request<Asset[]>(`/api/projects/${id}/assets`),
  generateImages: (assetId: string) =>
    request<{ ok: boolean; assets: Asset[] }>(
      `/api/assets/${assetId}/generate-images`,
      { method: 'POST' },
    ),
  selectImage: (assetId: string, imagePath: string) =>
    request<{ ok: boolean; asset: Asset }>(
      `/api/assets/${assetId}/select-image`,
      { method: 'PUT', body: JSON.stringify({ imagePath }) },
    ),
  generateSample: (id: string) =>
    request<{ ok: boolean; job: Job; segmentId: string }>(
      `/api/projects/${id}/generate-sample`,
      { method: 'POST' },
    ),
  approveSegment: (segment: Segment) =>
    request<{ ok: boolean; segment: Segment }>(`/api/segments/${segment.id}/approve`, {
      method: 'POST', body: JSON.stringify({ expectedVersion: segment.currentVersion }),
    }),
  exportSegmentsUrl: (id: string) => `/api/projects/${id}/export`,
  listSeries: () => request<Series[]>('/api/series'),
  createSeries: (data: { title: string; novelProjectId?: string; episodeCount?: number; storyBible?: string }) =>
    request<{ ok: boolean; series: Series }>('/api/series', { method: 'POST', body: JSON.stringify(data) }),
  updateSeries: (id: string, data: { title?: string; episodeCount?: number; storyBible?: string }) =>
    request<{ ok: boolean; series: Series }>(`/api/series/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  getModelRoutes: () => request<ModelRouteTable>('/api/model-routes'),
  adaptScreenplay: (projectId: string) =>
    request<{ ok: boolean; screenplay: Screenplay }>(`/api/projects/${projectId}/adapt-screenplay`, { method: 'POST' }),
  regenerateSegment: (segment: Segment, options?: { prompt?: Partial<NonNullable<Segment['prompt']>>; draft?: boolean }) =>
    request<{ ok: boolean; segment: Segment }>(`/api/segments/${segment.id}/regenerate`, {
      method: 'POST',
      body: JSON.stringify({ ...options, expectedVersion: segment.currentVersion }),
    }),
};

export interface NovelProject {
  id: number;
  title: string;
  chapterCount?: number;
  updatedAt?: string;
}

export interface NovelChapter {
  id: number;
  projectId: number;
  chapterNumber: number;
  title: string;
  content: string;
  wordCount: number;
  status: string;
  version: number;
}

/** PiNovelStudio 章节来源（经 PiVideoStudio API 代理） */
export const pinovelApi = {
  login: (email: string, password: string) =>
    request<{ accessToken: string; user?: unknown }>('/api/pinovel/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  listProjects: (token: string, page = 1, pageSize = 50) =>
    request<{ items: NovelProject[]; total: number; page: number; pageSize: number }>(
      `/api/pinovel/projects?page=${page}&pageSize=${pageSize}`,
      { headers: { Authorization: `Bearer ${token}` } },
    ),
  listChapters: (token: string, projectId: number | string) =>
    request<NovelChapter[]>(`/api/pinovel/projects/${projectId}/chapters`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
};
