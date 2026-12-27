<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue';
import { useEditGuard } from '../useEditGuard';
import type { Job, Segment } from '../api';
import { statusText, videoUrl } from '../production';

const props = defineProps<{ segment: Segment; job?: Job; disabled?: boolean; draftAvailable?: boolean }>();
const emit = defineEmits<{
  approve: [];
  editing: [value: boolean];
  retry: [options: { draft: boolean; prompt?: { visual: string } }];
}>();
const url = computed(() => videoUrl(props.segment, props.job));
const canPlay = ref(false);
const broken = ref(false);
const editing = ref(false);
const visual = ref('');
const pending = computed(() => props.job?.status === 'queued' || props.job?.status === 'running');
const canApprove = computed(() =>
  props.segment.status === 'succeeded' && canPlay.value && !props.disabled && !editing.value);
const canRetry = computed(() =>
  ['succeeded', 'failed', 'rejected'].includes(props.segment.status) && !pending.value && !props.disabled);

watch(url, () => {
  canPlay.value = false;
  broken.value = false;
});
watch(() => props.segment.currentVersion, () => {
  editing.value = false;
});
watch(editing, value => emit('editing', value));
onBeforeUnmount(() => { if (editing.value) emit('editing', false); });
useEditGuard(() => editing.value, '提示词修订尚未提交，确定离开？');

function approve() {
  if (canApprove.value) emit('approve');
}
function retry(draft = false) {
  if (!canRetry.value || (editing.value && !visual.value.trim())) return;
  const label = draft ? '按草稿模式重做' : '重做';
  const warning = props.segment.status === 'failed' ? '上次任务可能已计费，请先核对供应商记录。' : '';
  if (!window.confirm(warning + '确定' + label + '第 ' + props.segment.order + ' 段？将提交一次新生成任务，可能产生费用。')) return;
  const prompt = editing.value ? { visual: visual.value.trim() } : undefined;
  emit('retry', { draft, prompt });
}
defineExpose({ approve, retry });
</script>

<template>
  <div class="review">
    <p v-if="job?.provider === 'mock'" class="warning">模拟片段仅用于测试，不能交付。</p>
    <p v-if="job?.qcResult && job.qcResult !== 'approved'" class="warning">自动质检{{ statusText(job.qcResult) }}，请核对画面、原文与声音。</p>
    <p v-if="job?.error" role="alert">{{ job.error }}</p>
    <video v-if="url" :key="url" :src="url" controls playsinline preload="auto"
      @loadeddata="canPlay = true" @error="broken = true; canPlay = false"></video>
    <p v-if="pending && segment.status === 'succeeded'">片段已生成，正在同步视频地址…</p>
    <p v-else-if="broken || (!url && ['succeeded', 'approved'].includes(segment.status))" role="alert">
      当前版本视频无法播放，请刷新后确认片段是否存在。
    </p>
    <p v-if="segment.status === 'succeeded'">请播放本段，确认人物、动作、对白和场景衔接符合原文。</p>
    <label v-if="editing">
      修订画面提示词，保留原文对白和时间轴
      <textarea v-model="visual" rows="10" :disabled="disabled" maxlength="24000"></textarea>
    </label>
    <div v-if="['succeeded', 'failed', 'rejected'].includes(segment.status)" class="actions">
      <button v-if="segment.status === 'succeeded'" :disabled="!canApprove" class="primary" @click="approve">审核通过</button>
      <button :disabled="!canRetry || (editing && !visual.trim())" @click="retry()">{{ editing ? '按修订重做' : '重做本段' }}</button>
      <button v-if="segment.prompt?.visual" :disabled="!editing && !canRetry"
        @click="editing = !editing; visual = segment.prompt.visual">{{ editing ? '取消修订' : '修订提示词' }}</button>
      <button v-if="draftAvailable" :disabled="!canRetry || (editing && !visual.trim())" @click="retry(true)">草稿重做</button>
    </div>
  </div>
</template>

<style scoped>
.review { margin: 12px 0; font-size: 14px; }
video { display: block; width: 100%; max-height: 420px; border-radius: 8px; background: #0f172a; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; }
button { border: 1px solid #cbd5e1; border-radius: 8px; background: white; padding: 8px 14px; cursor: pointer; }
.primary { background: #047857; color: white; }
.warning { color: #92400e; }
[role=alert] { color: #b91c1c; overflow-wrap: anywhere; }
textarea { width: 100%; box-sizing: border-box; margin: 8px 0; resize: vertical; }
</style>
