<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue';
import { useRoute } from 'vue-router';
import { api } from '../api';
import { statusText } from '../production';
import { useProduction } from '../useProduction';
import ProjectPicker from '../components/ProjectPicker.vue';
import ClipReview from '../components/ClipReview.vue';
import SegmentPlan from '../components/SegmentPlan.vue';
import SegmentNavigator from '../components/SegmentNavigator.vue';

const id = (useRoute().query.projectId as string | undefined) ?? '';
const revising = ref(false);
const { project, segments, videoJobs, active, busy, error, syncError, run, refresh, replaceSegment } =
  useProduction(id, { editing: revising, latestOnly: true });
const clip = ref<InstanceType<typeof ClipReview>>();
const filter = ref('succeeded');
const selected = ref('');
const filters = [
  { key: 'succeeded', label: '待审核' }, { key: 'suspect', label: '需复核' },
  { key: 'failed', label: '失败' }, { key: 'all', label: '全部' },
];
const filtered = computed(() => {
  switch (filter.value) {
    case 'succeeded': return segments.value.filter(s => s.status === 'succeeded');
    case 'suspect': return segments.value.filter(s => {
      const qc = videoJobs.value.get(s.id)?.qcResult;
      return s.status === 'succeeded' && (qc === 'suspect' || qc === 'rejected');
    });
    case 'failed': return segments.value.filter(s => s.status === 'failed' || s.status === 'rejected');
    default: return segments.value;
  }
});
const index = computed(() => Math.max(0, filtered.value.findIndex(s => s.id === selected.value)));
const current = computed(() => filtered.value[index.value]);
// 后台完成更早的片段时，不能切走用户正在观看的版本。
watch(current, segment => { if (segment) selected.value = segment.id; });
const locked = computed(() => busy.value || Boolean(syncError.value));
function step(delta: number) {
  const target = filtered.value[index.value + delta];
  if (!locked.value && target) selected.value = target.id;
}
function approve() {
  if (locked.value || !current.value) return;
  const seg = current.value;
  const next = filtered.value[index.value + 1] ?? filtered.value[index.value - 1];
  return run('approve', async () => {
    replaceSegment((await api.approveSegment(seg)).segment);
    if (next) selected.value = next.id;
  }, false);
}
function handleKey(event: KeyboardEvent) {
  if (!current.value || locked.value || revising.value || event.repeat || event.defaultPrevented || event.isComposing ||
    event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
    (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], video'))) return;
  switch (event.key.toLowerCase()) {
    case 'arrowright': step(1); break;
    case 'arrowleft': step(-1); break;
    case 'a': clip.value?.approve(); break;
    case 'r': clip.value?.retry(); break;
    default: return;
  }
  event.preventDefault();
}
onMounted(() => window.addEventListener('keydown', handleKey));
onUnmounted(() => window.removeEventListener('keydown', handleKey));
</script>

<template>
  <main>
    <header>
      <h2>批量审核台<span v-if="project"> · {{ project.title }}</span></h2>
      <button v-if="id" :disabled="busy || revising" @click="error = ''; refresh()">刷新</button>
    </header>
    <ProjectPicker v-if="!id" />
    <p v-if="error || syncError" role="alert">{{ syncError || error }}</p>
    <template v-if="project">
      <div class="bar">
        <button v-for="item in filters" :key="item.key" :class="{ selected: filter === item.key }" :disabled="busy || revising"
          @click="filter = item.key; selected = ''">{{ item.label }}</button>
        <span>{{ filtered.length }} 段{{ active && !revising ? ' · 自动刷新中' : '' }}</span>
        <router-link :to="{ name: 'project-detail', params: { id } }">回到项目生成与合成 →</router-link>
      </div>
      <div v-if="current" class="layout">
        <SegmentNavigator :segments="filtered" :selected="current.id" :disabled="busy || revising" @select="selected = $event" />
        <article>
          <div class="bar">
            <strong>第 {{ current.order }} 段 · {{ statusText(current.status) }} · 版本 {{ current.currentVersion }}</strong>
            <button @click="step(-1)" :disabled="locked || revising || !index">← 上一个</button>
            <button @click="step(1)" :disabled="locked || revising || index + 1 >= filtered.length">下一个 →</button>
          </div>
          <p>按 ← → 切换，A 通过，R 重做。</p>
          <div class="compare">
            <ClipReview ref="clip" :key="current.id" :segment="current" :job="videoJobs.get(current.id)" :draft-available="project.draftAvailable"
              :disabled="locked" @editing="revising = $event" @approve="approve"
              @retry="options => run('retry', () => api.regenerateSegment(current, options))" />
            <SegmentPlan :key="current.id + '-plan'" :segment="current" />
          </div>
        </article>
      </div>
      <p v-else>当前筛选下没有片段。</p>
    </template>
  </main>
</template>

<style scoped>
main { max-width: 1320px; padding: 20px; margin: 0 auto; }
header, .bar { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.bar { padding-bottom: 12px; }
button { padding: 8px 12px; border: 1px solid #cbd5e1; border-radius: 6px; color: #334155; background: white; cursor: pointer; font-size: 14px; }
a, .selected { color: #1d4ed8; }
.selected { border-color: #2563eb; background: #eff6ff; }
.layout, .compare { display: grid; gap: 16px; grid-template-columns: 196px minmax(0,1fr); }
.compare { grid-template-columns: repeat(2,minmax(0,1fr)); }
span, p, a { font-size: 14px; }
p { color: #475569; margin-top: 0; }
[role=alert] { color: #b91c1c; }
@media (max-width: 940px) {
  .compare, .layout { grid-template-columns: minmax(0, 1fr); }
}
</style>
