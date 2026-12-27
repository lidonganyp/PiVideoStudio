<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Segment } from '../api';
import { PAGE_SIZE, segmentPage, statusText } from '../production';

const props = defineProps<{
  segments: Segment[];
  selected: string;
  disabled?: boolean;
  compact?: boolean;
}>();
const emit = defineEmits<{ select: [id: string] }>();
const page = computed(() => segmentPage(props.segments, props.selected));
const list = ref<HTMLElement>();

function selectPage(start: number) {
  const first = props.segments[start];
  if (first && !props.disabled) emit('select', first.id);
}

// 快捷键、自动跳到下一段及筛选变化后让当前分镜保持可见，不移动整个页面。
watch([() => props.selected, () => page.value.start], () => {
  const root = list.value;
  const item = root?.querySelector<HTMLElement>('[aria-pressed=true]');
  if (!root || !item) return;
  if (item.offsetTop < root.scrollTop || item.offsetTop + item.offsetHeight > root.scrollTop + root.clientHeight) {
    root.scrollTop = item.offsetTop;
  }
  if (item.offsetLeft < root.scrollLeft || item.offsetLeft + item.offsetWidth > root.scrollLeft + root.clientWidth) {
    root.scrollLeft = item.offsetLeft;
  }
}, { flush: 'post' });
</script>

<template>
  <nav aria-label="选择分镜">
    <div v-if="page.count > 1" class="pages">
      <button :disabled="disabled || !page.start" aria-label="上一页" @click="selectPage(page.start - PAGE_SIZE)">‹</button>
      <select :disabled="disabled" :value="page.start" aria-label="跳转分镜范围"
        @change="selectPage(Number(($event.target as HTMLSelectElement).value))">
        <option v-for="i in page.count" :key="i" :value="(i-1) * PAGE_SIZE">
          #{{ segments[(i-1) * PAGE_SIZE].order }}–{{ segments[Math.min(i * PAGE_SIZE, segments.length) - 1].order }}
        </option>
      </select>
      <button :disabled="disabled || page.start + PAGE_SIZE >= segments.length" aria-label="下一页"
        @click="selectPage(page.start + PAGE_SIZE)">›</button>
    </div>
    <div ref="list" :class="compact ? 'grid' : 'sidebar'">
      <button v-for="seg of page.items" :key="seg.id" :disabled="disabled"
        :aria-pressed="seg.id === selected" :title="seg.event || seg.sceneSummary"
        :class="seg.status" @click="emit('select', seg.id)">
        #{{ seg.order }} · {{ seg.status === 'succeeded' ? '待审' : statusText(seg.status) }}
        <span v-if="!compact">{{ seg.event || seg.sceneSummary }}</span>
      </button>
    </div>
  </nav>
</template>

<style scoped>
nav { min-width: 0; }
.pages, .grid, .sidebar { display: flex; gap: 8px; padding: 3px; }
.grid, .sidebar { position: relative; overflow: auto; }
.pages { align-items: center; }
.grid { flex-wrap: wrap; max-height: 208px; }
.sidebar { flex-direction: column; max-height: 70vh; }
button, select { padding: 6px 9px; font-size: 13px; text-align: left; color: #334155; background: white; border: 1px solid #cbd5e1; border-radius: 6px; cursor: pointer; }
select { min-width: 0; }
.sidebar button { flex: 0 0 auto; }
button:enabled:hover { border-color: #2563eb; }
button[aria-pressed=true] { outline: 2px solid #2563eb; }
span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.approved { background: #d1fae5; color: #065f46; }
.failed, .rejected { color: #b91c1c; background: #fef2f2; }
.succeeded, .queued, .submitted, .polling { background: #eff6ff; color: #1d4ed8; }
@media (max-width: 940px) {
  .sidebar { flex-direction: row; }
  .sidebar button { width: 138px; }
}
</style>
