<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useRoute } from 'vue-router';
import { api, type CostEstimate, type Job } from '../api';
import { useProduction } from '../useProduction';
import { errorMessage, fileUrl, PAGE_SIZE, statusText } from '../production';
import SegmentPlan from '../components/SegmentPlan.vue';
import SegmentNavigator from '../components/SegmentNavigator.vue';
import ClipReview from '../components/ClipReview.vue';
import AssetPanel from '../components/AssetPanel.vue';

const id = useRoute().params.id as string;
const editing = ref(false);
const revising = ref(false);
const hasEdits = computed(() => editing.value || revising.value);
const {
  project, segments, jobs, videoJobs, active, action, busy, error, syncError, run, refresh, replaceSegment,
} = useProduction(id, { editing: hasEdits });
const assetBusy = ref(false);
const showAssets = ref(false);
const showSource = ref(false);
const locked = computed(() => busy.value || hasEdits.value || assetBusy.value || !!syncError.value);
const story = computed(() => project.value?.novelSource.storyProfile);
const scenes = computed(() => project.value?.novelSource.screenplay?.scenes);
const total = computed(() => segments.value.length);
const mismatch = ref(false);
watch([() => project.value?.novelSource.rawText, segments], ([raw, parts], [previous, oldParts]) => {
  if (raw === previous && parts.length === oldParts.length &&
    parts.every((s, i) => s.sourceText === oldParts[i].sourceText)) return;
  mismatch.value = !!raw && parts.length > 0 &&
    parts.map(s => s.sourceText).join('').replace(/\s/g, '') !== raw.replace(/\s/g, '');
});
const selectedId = ref('');
const current = computed(() => segments.value.find(s => s.id === selectedId.value) ?? segments.value[0]);
const stats = computed(() => {
  const counts = { draft: 0, ready: 0, running: 0, review: 0, failed: 0, retryable: 0, approved: 0, seconds: 0 };
  for (const seg of segments.value) {
    counts.seconds += seg.estimatedSeconds;
    if (seg.status === 'draft') counts.draft++;
    else if (seg.status === 'prompt_ready') counts.ready++;
    else if (seg.status === 'succeeded') counts.review++;
    else if (seg.status === 'approved') counts.approved++;
    else if (seg.status === 'failed' || seg.status === 'rejected') {
      counts.failed++;
      if (seg.status === 'failed' && seg.prompt) counts.retryable++;
    }
    else counts.running++;
  }
  return counts;
});
const started = computed(() => stats.value.ready + stats.value.draft < total.value);
const step = computed(() => started.value ? 4 : total.value ? 3 : story.value ? 2 : 1);
const sample = computed(() => total.value === stats.value.ready + stats.value.draft + 1 &&
  !['prompt_ready', 'draft'].includes(segments.value[0].status));
const pendingSample = computed(() => sample.value && segments.value[0].status !== 'approved');
const allApproved = computed(() => total.value > 0 && stats.value.approved === total.value);
const batchSize = computed(() => stats.value.ready + stats.value.retryable);
const showHistory = ref(false);
const historyLimit = ref(PAGE_SIZE);
const latestJobs = computed(() => jobs.value.slice(-historyLimit.value).reverse());
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
function lastJob(kind: Job['kind']) {
  for (let i = jobs.value.length - 1; i >= 0; i--) {
    if (jobs.value[i].kind === kind) return jobs.value[i];
  }
}
const latestCompose = computed(() => lastJob('compose'));
const latestTts = computed(() => lastJob('tts'));
const hasNarration = computed(() => segments.value.some(s => (s.prompt?.narration ?? s.sourceText).trim()));
const finalVideo = computed(() => fileUrl(project.value?.finalVideoUrl, latestCompose.value?.id));
const subtitles = computed(() => fileUrl(project.value?.subtitleUrl, latestCompose.value?.id));
const estimate = ref<CostEstimate>();
const estimateError = ref('');
const estimating = ref(false);
let estimateRequest = 0;

async function loadEstimate() {
  if (!total.value) return;
  const request = ++estimateRequest;
  estimating.value = true;
  estimate.value = undefined;
  estimateError.value = '';
  try {
    const response = await api.estimate(id);
    if (request === estimateRequest) estimate.value = response.estimate;
  } catch (err) {
    if (request === estimateRequest) estimateError.value = errorMessage(err);
  } finally {
    if (request === estimateRequest) estimating.value = false;
  }
}
watch([total, () => stats.value.seconds], () => {
  if (total.value && !allApproved.value) void loadEstimate();
});

function replan() {
  if (!window.confirm('重新拆分会替换当前分镜、修改和提示词，确定继续？')) return;
  return split();
}
function split() {
  return run('split', async () => {
    segments.value = (await api.splitText(id)).segments;
    selectedId.value = '';
  }, false);
}
function buildPrompts() {
  return run('prompts', async () => {
    segments.value = (await api.buildPrompts(id)).segments;
  }, false);
}

function generateSample() {
  selectedId.value = segments.value[0].id;
  return run('sample', () => api.generateSample(id));
}
function generateBatch() {
  const warning = stats.value.retryable
    ? '其中 ' + stats.value.retryable + ' 段为失败重试。上次已提交的任务可能已计费，请先核对供应商记录，避免重复付费。'
    : started.value ? '' : '尚未验证样片效果。';
  if (!window.confirm(warning + '确定提交 ' + batchSize.value + ' 段视频？可能产生费用。')) return;
  return run('batch', async () => {
    const res = await api.generateSegments(id);
    if (res.errors?.length) error.value = res.errors.length + ' 段提交失败。' + res.errors[0].error;
  });
}
function approve() {
  const segment = current.value;
  return run('approve', async () => {
    replaceSegment((await api.approveSegment(segment)).segment);
    const next = segments.value.find(s => s.status === 'succeeded');
    if (next) selectedId.value = next.id;
  }, false);
}
function generateTts() {
  if (!window.confirm('确认将各段旁白文本发送到 Edge TTS 配音？配音会用于本地合成。')) return;
  return run('tts', () => api.generateTts(id));
}
function exportSegments() {
  return run('export', async () => {
    const resp = await fetch(api.exportSegmentsUrl(id), { method: 'POST' });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || '导出片段失败');
    }
    const url = URL.createObjectURL(await resp.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = 'segments-' + id + '.zip';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }, false);
}
</script>

<template>
  <main>
    <header>
      <router-link to="/">← 项目</router-link>
      <h1>{{ project?.title || '加载中…' }}</h1>
      <button :disabled="busy || hasEdits || assetBusy" @click="error = ''; refresh()">刷新</button>
    </header>
    <p v-if="syncError || error" class="error" role="alert">{{ syncError || error }}</p>
    <template v-if="project">
      <p v-if="project.videoProvider === 'mock'" class="notice">模拟模式 · 视频为测试占位素材，无法反映小说内容，不能交付。</p>
      <ol class="steps">
        <li v-for="(name, i) in ['解析原文', '拆分场景', '校对分镜', '生成与审核']" :key="name"
          :class="{ current: step === i + 1, done: step > i + 1 }">{{ i + 1 }} {{ name }}</li>
      </ol>

      <section v-if="step === 1">
        <h2>解析小说</h2>
        <p>提取主线、人物关系与视觉特征，供分镜和提示词使用。</p>
        <button class="primary" :disabled="locked" @click="run('analyze', () => api.analyzeStory(id))">
          {{ action === 'analyze' ? '解析中…' : '开始解析' }}
        </button>
      </section>
      <details v-if="project.novelSource.rawText" class="card" @toggle="showSource = ($event.target as HTMLDetailsElement).open">
        <summary>完整原文 · {{ project.novelSource.rawText.length }} 字符</summary>
        <p v-if="showSource" class="text">{{ project.novelSource.rawText }}</p>
      </details>
      <details v-if="story" class="card" :open="step === 2">
        <summary>故事档案 · {{ story.genre }} · {{ story.narrativeTone }}</summary>
        <p>{{ story.mainPlot }}</p>
        <p>{{ story.worldSetting }}</p>
        <p v-for="c in story.characters" :key="c.name"><b>{{ c.name }} · {{ c.role }}</b> {{ c.visualAnchor }} {{ c.relations }}</p>
      </details>
      <section v-if="step === 2">
        <h2>拆分场景</h2>
        <p>按小说顺序规划画面与动作。也可以先改编为分场剧本，核对后再拆分。</p>
        <details v-if="scenes?.length" class="text" open>
          <summary>分场剧本 · {{ scenes.length }} 场</summary>
          <div v-for="scene in scenes" :key="scene.sceneNo">
            <h3>{{ scene.sceneNo }} · {{ scene.location }} · {{ scene.timeOfDay }}</h3>
            <p>原文 · {{ scene.sourceText }}</p>
            <p>剧本 · {{ scene.content }}</p>
          </div>
        </details>
        <div class="actions">
          <button class="primary" :disabled="locked" @click="split">
            {{ action === 'split' ? '拆分中…' : '生成场景切片' }}
          </button>
          <button v-if="!scenes?.length" :disabled="locked" @click="run('adapt', () => api.adaptScreenplay(id))">
            {{ action === 'adapt' ? '改编中…' : '先改编剧本' }}
          </button>
        </div>
      </section>

      <section v-if="started">
        <h2>生成进度</h2>
        <progress :value="stats.approved + stats.review" :max="total"></progress>
        <p aria-live="polite">已生成 {{ stats.approved + stats.review }} / {{ total }} 段 · 待审核 {{ stats.review }} · 已通过 {{ stats.approved }}
          <span v-if="stats.running"> · 排队或生成中 {{ stats.running }}</span>
          <span v-if="stats.failed" class="failed"> · 失败或退回 {{ stats.failed }}</span>
        </p>
        <p v-if="active">任务在后台运行，{{ hasEdits ? '结束编辑后恢复刷新。' : '进度自动刷新。离开页面不会中断任务。' }}</p>
        <p v-if="pendingSample && total > 1" class="notice">先审核首段样片，确认人物和剧情符合原文后再生成其余片段。</p>
        <router-link v-if="!editing" :to="{ name: 'review-workbench', query: { projectId: id } }">进入批量审核台 →</router-link>
      </section>
      <section v-if="current">
        <h2>{{ sample ? '样片与分镜' : '逐段核对' }} · {{ total }} 段</h2>
        <p v-if="mismatch" role="alert">
          分镜中的原文与小说不一致，可能有漏句、改写或顺序变化。
          {{ started ? '请用完整原文新建项目，保留已生成的片段。' : '请重新拆分并核对。' }}
        </p>
        <SegmentNavigator compact :segments="segments" :selected="current.id"
          :disabled="hasEdits || busy" @select="selectedId = $event" />
        <h3>第 {{ current.order }} 段 · {{ current.estimatedSeconds }} 秒 · {{ statusText(current.status) }}</h3>
        <SegmentPlan :key="current.id" :segment="current" :disabled="locked || active"
          :editable="['draft','prompt_ready'].includes(current.status)"
          @editing="editing = $event" @saved="replaceSegment" />
        <button v-if="!started" :disabled="locked || active" @click="replan">
          {{ action === 'split' ? '拆分中…' : '按原文重新拆分' }}
        </button>
        <ClipReview v-if="started" :key="current.id + '-clip'" :segment="current" :job="videoJobs.get(current.id)" :draft-available="project.draftAvailable"
          :disabled="busy || editing || !!syncError" @editing="revising = $event"
          @approve="approve" @retry="options => run('retry', () => api.regenerateSegment(current, options))" />
      </section>

      <details v-if="step === 3" class="card" @toggle="showAssets = true">
        <summary>角色和场景参考图（可选）</summary>
        <AssetPanel v-if="showAssets" :project="project" :disabled="busy || hasEdits" :can-extract="project.status === 'planning'"
          @busy="assetBusy = $event" @changed="refresh()" />
      </details>
      <section v-if="total && !allApproved && !mismatch && (stats.draft || batchSize)">
        <h2>时长与费用预估</h2>
        <p v-if="estimate">{{ estimate.provider }} · 全片 {{ total }} 段 · 约 {{ estimate.totalSeconds }} 秒
          <b v-if="!estimate.unpriced && (estimate.rateDetail.rate > 0 || estimate.provider === 'mock')"> · 约 ¥{{ estimate.totalCost }}</b>
          <b v-else> · 费率未知，实际费用以供应商账单为准</b>
        </p>
        <p v-if="estimate?.longSegments" class="notice">有 {{ estimate.longSegments }} 段超过 15 秒，秘塔 H3 会整段加倍计费，建议按原文重新拆分。</p>
        <details v-if="estimate && !estimate.unpriced && estimate.rateDetail.rate > 0">
          <summary>费用明细</summary>
          <p v-if="estimate.provider === 'minimax'">按配置单价估算视频费用，不含参考素材、重做等费用。实际费用以供应商账单为准。</p>
          <p v-else>视频 ¥{{ estimate.videoCost }} · 参考图 ¥{{ estimate.imageCost }} · 配音 ¥{{ estimate.ttsCost }}。重复生成另计。</p>
        </details>
        <p v-if="estimateError" role="alert">{{ estimateError }} <button @click="loadEstimate">重试预估</button></p>
        <p v-if="estimating">计算费用中…</p>
        <p v-if="stats.draft">核对出场人物、动作与原文后生成提示词，可在提交视频前检查对白、旁白和字幕。</p>
        <div class="actions">
          <button v-if="stats.draft" :disabled="locked || active" class="primary" @click="buildPrompts">
            {{ action === 'prompts' ? '编写中…' : '生成提示词并预览（' + stats.draft + ' 段）' }}
          </button>
          <template v-else-if="!pendingSample">
            <button v-if="!started" :disabled="locked || active || !estimate" class="primary" @click="generateSample">
              {{ action === 'sample' ? '提交中…' : '生成首段样片' }}
            </button>
            <button v-if="started || total > 1" :disabled="locked || active || !estimate" :class="{ primary: started }" @click="generateBatch">
              {{ !started ? '跳过样片，直接生成全部' : stats.ready ? '生成剩余分镜' : '重试失败分镜' }}（{{ batchSize }} 段）
            </button>
          </template>
        </div>
      </section>
      <section v-if="started && (stats.review || stats.approved)">
        <h2>合成与导出</h2>
        <p v-if="!allApproved">还有 {{ total - stats.approved }} 段未通过审核，全部通过后即可合成。</p>
        <p v-else-if="latestTts?.status === 'succeeded'">已生成配音。</p>
        <p v-else-if="latestTts?.status === 'failed'" role="alert">配音失败，可重新生成旁白或直接使用原声和字幕合成。{{ latestTts.error }}</p>
        <p v-else>默认保留视频原声和字幕。<span v-if="hasNarration">也可以选择用 Edge TTS 生成旁白。</span></p>
        <p v-if="latestCompose?.status === 'failed'" role="alert">{{ latestCompose.error }}</p>
        <div class="actions">
          <button v-if="allApproved && !finalVideo && hasNarration"
            :disabled="locked || active" @click="generateTts">{{ action === 'tts' ? '配音中…' : '生成旁白（可选）' }}</button>
          <button v-if="!finalVideo" class="primary" :disabled="locked || active || !allApproved"
            @click="run('compose', () => api.compose(id))">
            {{ ['queued','running'].includes(latestCompose?.status || '') ? '合成中…' : '本地合成成片' }}
          </button>
          <button :disabled="locked || active || stats.approved === 0" @click="exportSegments">
            {{ action === 'export' ? '打包中…' : '导出已通过的 ' + stats.approved + ' 段（ZIP）' }}
          </button>
        </div>
      </section>
      <section v-if="finalVideo">
        <h2>成片预览</h2>
        <video :src="finalVideo" controls playsinline preload="metadata"></video>
        <div class="actions">
          <a :href="finalVideo" download>下载成片</a>
          <a v-if="subtitles" :href="subtitles" download>下载字幕（SRT）</a>
        </div>
      </section>
      <details v-if="jobs.length" class="card" @toggle="showHistory = ($event.target as HTMLDetailsElement).open">
        <summary>任务记录（{{ jobs.length }}）</summary>
        <div v-if="showHistory" class="text">
          <p v-for="job in latestJobs" :key="job.id">
            {{ dateFormat.format(new Date(job.createdAt)) }} · {{ job.provider }} · {{ job.kind }} · {{ statusText(job.status) }}
            <span v-if="job.error" class="failed">{{ job.error }}</span>
          </p>
          <button v-if="historyLimit < jobs.length" @click="historyLimit += PAGE_SIZE">查看更早记录</button>
        </div>
      </details>
    </template>
  </main>
</template>

<style scoped>
main { max-width: 880px; margin: 0 auto; padding: 20px; overflow-wrap: anywhere; }
header, .actions, .steps { display: flex; gap: 10px; align-items: center; }
header, .actions { flex-wrap: wrap; }
h1 { font-size: 24px; margin: 8px 0; flex: 1; }
h2 { font-size: 18px; margin: 0 0 12px; }
h3 { font-size: 16px; }
.steps { list-style: none; padding: 0; }
.steps li { flex: 1; align-self: stretch; text-align: center; font-size: 14px; background: #f1f5f9; border-radius: 6px; padding: 8px 4px; }
.steps .current, .primary { background: #2563eb; color: white; border-color: #2563eb; }
.steps .done { background: #d1fae5; color: #065f46; }
section, .card { padding: 18px; margin-bottom: 16px; border: 1px solid #e2e8f0; border-radius: 10px; }
p, a, summary { font-size: 14px; line-height: 1.6; }
summary { cursor: pointer; font-weight: 600; }
a { color: #1d4ed8; }
.text { white-space: pre-wrap; max-height: 320px; overflow: auto; }
button { cursor: pointer; background: white; padding: 9px 14px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; }
button:enabled:hover { border-color: #2563eb; }
.notice, .error { padding: 10px 14px; border-radius: 8px; }
.notice { color: #92400e; background: #fffbeb; }
.error { position: sticky; top: 4px; z-index: 1; }
.error, [role=alert], .failed { color: #b91c1c; background: #fef2f2; }
progress, video { width: 100%; accent-color: #2563eb; max-height: 520px; }
@media (max-width: 560px) {
  main { padding: 12px; }
  section, .card { padding: 12px; }
  .steps { gap: 4px; }
  .steps li { font-size: 12px; }
}
</style>
