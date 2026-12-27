<script setup lang="ts">
import { computed, ref } from 'vue';
import { useEditGuard } from '../useEditGuard';
import { api, type Segment, type SegmentPlan } from '../api';
import { errorMessage } from '../production';

const props = defineProps<{ segment: Segment; editable?: boolean; disabled?: boolean }>();
const emit = defineEmits<{
  editing: [value: boolean];
  saved: [segment: Segment];
}>();
const draft = ref<SegmentPlan>();
const people = ref('');
const cast = computed(() => [...new Set(people.value.split(/[、,，]/).map(n => n.trim()).filter(Boolean))]);
const saving = ref(false);
const error = ref('');
const prompt = computed(() => props.segment.prompt);
const audio = computed(() => props.segment.promptV2?.modules?.audio);

function edit() {
  const { characterNames, event, sceneSummary, shots, estimatedSeconds } = props.segment;
  people.value = characterNames.join('、');
  draft.value = {
    event, sceneSummary, characterNames,
    shots: shots?.length ? shots.map(s => ({ ...s, speakers: s.speakers?.slice() })) : [
      { shotNo: 1, timeRange: '0-' + estimatedSeconds + 's', shotType: '中景', cameraMovement: '固定', action: event || sceneSummary },
    ],
  };
  emit('editing', true);
}

function close() {
  draft.value = undefined;
  error.value = '';
  emit('editing', false);
}

async function save() {
  if (!draft.value || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    const res = await api.updatePlan(props.segment.id, { ...draft.value, characterNames: cast.value });
    emit('saved', res.segment);
    close();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    saving.value = false;
  }
}

useEditGuard(() => !!draft.value, '分镜还没保存，确定放弃修改？', () => saving.value);
</script>

<template>
  <div class="plan">
    <div class="source">
      <b>小说原文</b>
      <p>{{ segment.sourceText }}</p>
    </div>
    <form v-if="draft" @submit.prevent="save">
      <fieldset :disabled="saving">
        <label>出场人物（用顿号分隔，无人可留空）<input v-model="people" /></label>
        <label>场景摘要<input v-model="draft.sceneSummary" required maxlength="500" /></label>
        <label>核心事件<input v-model="draft.event" required maxlength="500" /></label>
        <div v-for="s in draft.shots" :key="s.shotNo">
          <label>
            {{ s.timeRange }} · {{ s.shotType }} · {{ s.cameraMovement }}
            <span v-if="s.sourceText && draft.shots.length > 1" class="excerpt">{{ s.sourceText }}</span>
            <textarea v-model="s.action" rows="2" required maxlength="500"></textarea>
          </label>
          <div v-if="s.speakers?.length" class="voices">
            <label v-for="(speaker, i) in s.speakers" :key="i">
              第 {{ i + 1 }} 句对白
              <select :value="cast.includes(speaker) ? speaker : ''"
                :aria-label="'镜头 ' + s.shotNo + ' 第 ' + (i + 1) + ' 句说话人'"
                @change="s.speakers![i] = ($event.target as HTMLSelectElement).value">
                <option value="">按动作判断</option>
                <option v-for="name in cast" :key="name" :value="name">{{ name }}</option>
              </select>
            </label>
          </div>
        </div>
        <p>对白取自原文。保存后将重新编写本段提示词。</p>
        <p v-if="error" role="alert">{{ error }}</p>
        <button class="save" type="submit">{{ saving ? '保存中…' : '保存分镜' }}</button>
        <button type="button" @click="close">取消</button>
      </fieldset>
    </form>
    <template v-else>
      <div class="row">
        <b>{{ segment.event || segment.sceneSummary }}</b>
        <button v-if="editable" :disabled="disabled" @click="edit">修改分镜</button>
      </div>
      <p v-if="segment.sceneSummary !== segment.event">{{ segment.sceneSummary }}</p>
      <p>出场人物 · {{ segment.characterNames.join('、') || '无' }}</p>
      <p v-if="segment.characterState">{{ segment.characterState }}</p>
      <p v-if="segment.axisLock">站位 · {{ segment.axisLock }}</p>
      <div v-for="shot in segment.shots" :key="shot.shotNo" class="shot">
        <span>{{ shot.timeRange }}</span>
        <span>{{ shot.shotType }} · {{ shot.cameraMovement }}</span>
        <strong>
          <span v-if="shot.sourceText && (segment.shots?.length ?? 0) > 1" class="excerpt">{{ shot.sourceText }}</span>
          {{ shot.action }}
          <span v-if="shot.speakers?.length" class="voices">
            <span v-for="(speaker, i) in shot.speakers" :key="i">第 {{ i + 1 }} 句对白 · {{ speaker || '按动作判断' }}</span>
          </span>
        </strong>
      </div>
      <p v-if="segment.nextSceneHint">衔接 · {{ segment.nextSceneHint }}</p>
      <div v-if="prompt || audio" class="speech">
        <p v-if="audio"><b>对白与声音</b>{{ audio }}</p>
        <p v-if="prompt?.narration"><b>旁白</b>{{ prompt.narration }}</p>
        <p v-if="prompt?.subtitle"><b>字幕</b>{{ prompt.subtitle }}</p>
      </div>
      <details v-if="prompt?.visual">
        <summary>查看画面提示词</summary>
        <pre>{{ prompt.visual }}</pre>
      </details>
    </template>
  </div>
</template>

<style scoped>
.plan { font-size: 14px; line-height: 1.65; overflow-wrap: anywhere; }
p { margin: 4px 0; white-space: pre-wrap; }
.source { padding: 12px 16px; background: #f8fafc; border-left: 3px solid #2563eb; margin-bottom: 12px; }
.source b, .speech b { color: #475569; display: block; font-size: 12px; }
.row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.shot { display: grid; grid-template-columns: 80px minmax(120px, 22%) 1fr; gap: 8px; padding: 8px 0; border-bottom: 1px solid #e2e8f0; }
.shot span { color: #475569; font-size: 13px; }
.shot strong { font-weight: 500; }
.voices { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 4px 0; }
.voices label { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-weight: 400; margin: 0; }
.voices select { max-width: 100%; padding: 5px 8px; border-radius: 6px; border: 1px solid #cbd5e1; background: white; }
.excerpt { display: block; color: #475569; font-size: 13px; font-weight: 400; white-space: pre-wrap; }
.speech { margin: 12px 0; }
summary { color: #1d4ed8; cursor: pointer; }
pre { white-space: pre-wrap; max-height: 280px; overflow: auto; font-size: 13px; }
label { display: block; margin: 8px 0; font-weight: 600; }
fieldset { padding: 0; border: 0; min-width: 0; }
input, textarea { display: block; width: 100%; box-sizing: border-box; padding: 8px; font-weight: 400; border: 1px solid #cbd5e1; border-radius: 6px; }
button { border: 1px solid #cbd5e1; border-radius: 6px; white-space: nowrap; background: white; color: #1d4ed8; padding: 6px 12px; cursor: pointer; }
.save { background: #2563eb; color: white; margin-right: 8px; }
[role=alert] { color: #b91c1c; }
@media (max-width: 560px) {
  .shot { grid-template-columns: 72px 1fr; }
  .shot strong { grid-column: span 2; }
}
</style>
