<script setup lang="ts">
import { computed, ref, shallowRef, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { api, type Segment } from '../api';
import { errorMessage, parseTimeRange } from '../production';
import SegmentPlan from '../components/SegmentPlan.vue';
import SegmentNavigator from '../components/SegmentNavigator.vue';
import ProjectPicker from '../components/ProjectPicker.vue';

const projectId = useRoute().query.projectId as string | undefined;
const segments = shallowRef<Segment[]>();
const selected = ref('');
const error = ref('');
const current = computed(() => segments.value?.find(s => s.id === selected.value) ?? segments.value?.[0]);
const timeline = computed(() => current.value?.shots?.map(shot => {
  const { start, end } = parseTimeRange(shot.timeRange);
  return { ...shot, duration: Math.max(1, end - start) };
}));
const titles: Record<string, string> = {
  sceneContext: '场景背景', activeReferences: '角色与参考', locationMap: '空间关系',
  firstFrameBlocking: '首帧与站位', formatMode: '画面格式', optics: '镜头参数',
  camera: '运镜', actionTimeline: '动作时间轴', physics: '物理细节',
  lighting: '灯光', audio: '声音与对白', style: '画面风格',
};
onMounted(async () => {
  if (!projectId) return;
  try {
    segments.value = await api.getSegments(projectId);
  } catch (err) {
    error.value = errorMessage(err);
  }
});
</script>

<template>
  <main>
    <h2>提示词与镜头时间轴</h2>
    <ProjectPicker v-if="!projectId" />
    <p v-else-if="error" role="alert">{{ error }}</p>
    <p v-else-if="!segments">加载中…</p>
    <template v-else>
      <router-link :to="{ name: 'project-detail', params: { id: projectId } }">回到项目校对分镜和生成提示词 →</router-link>
      <div v-if="current" class="layout">
        <SegmentNavigator :segments="segments" :selected="current.id" @select="selected = $event" />
        <article>
          <h3>第 {{ current.order }} 段 · {{ current.estimatedSeconds }} 秒</h3>
          <div v-if="timeline?.length" class="timeline">
            <div v-for="shot in timeline" :key="shot.shotNo" :title="shot.action" :style="{ flexGrow: shot.duration }">
              <b>{{ shot.timeRange }}</b>
              <div>{{ shot.shotType }}</div>
              <div>{{ shot.cameraMovement }}</div>
            </div>
          </div>
          <SegmentPlan :key="current.id" :segment="current" />
          <p v-if="!current.prompt && !current.promptV2">本段尚未生成提示词。</p>
          <div v-if="current.promptV2?.modules" class="modules">
            <details v-for="(value, key) in current.promptV2.modules" :key="key">
              <summary>{{ titles[key] || key }}</summary>
              <pre>{{ value }}</pre>
            </details>
          </div>
          <details v-if="current.promptV2?.negative || current.prompt?.negative">
            <summary>负面提示词</summary>
            <pre>{{ current.promptV2?.negative || current.prompt?.negative }}</pre>
          </details>
        </article>
      </div>
      <p v-else>还没有分镜。</p>
    </template>
  </main>
</template>

<style scoped>
main { max-width: 1200px; padding: 20px; margin: 0 auto; }
a { color: #1d4ed8; font-size: 14px; }
.layout { display: grid; grid-template-columns: 200px minmax(0,1fr); gap: 16px; margin-top: 16px; }
h3 { margin-top: 0; }
.timeline { display: flex; overflow-x: auto; gap: 4px; margin-bottom: 16px; }
.timeline > div { background: #eff6ff; color: #1d4ed8; padding: 6px; min-width: 58px; flex-basis: 0; font-size: 12px; }
.modules { margin-top: 16px; }
details { padding: 12px; border-top: 1px solid #e2e8f0; }
summary { cursor: pointer; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 940px) {
  .layout { grid-template-columns: minmax(0,1fr); }
}
</style>
