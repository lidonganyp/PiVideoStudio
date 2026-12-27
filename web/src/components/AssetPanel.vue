<script setup lang="ts">
import { ref, computed, shallowRef, onMounted } from 'vue';
import { api, type Asset, type Project } from '../api';
import { errorMessage, fileUrl } from '../production';

const props = defineProps<{ project: Project; disabled?: boolean; canExtract?: boolean }>();
const readOnly = computed(() => props.project.status !== 'planning');
const emit = defineEmits<{ busy: [value: boolean]; changed: [] }>();
const assets = shallowRef<Asset[]>([]);
const busy = ref('');
const error = ref('');
const filter = ref('all');
const revisions = ref<Record<string, string>>({});
const filtered = computed(() => filter.value === 'all' ? assets.value : assets.value.filter(a => a.kind === filter.value));
const placeholder = (path?: string) => path?.startsWith('mock:') || path?.includes('picsum.photos');
const selected = computed(() => assets.value.filter(a => a.referenceImagePath && !placeholder(a.referenceImagePath)).length);

async function perform(key: string, op: () => Promise<Asset[]>) {
  if (busy.value) return;
  error.value = '';
  busy.value = key;
  emit('busy', true);
  try {
    assets.value = await op();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    busy.value = '';
    emit('busy', false);
  }
}
function load() {
  return perform('load', () => api.getAssets(props.project.id));
}
function extract() {
  return perform('extract', async () => {
    const { assets } = await api.extractAssets(props.project.id);
    emit('changed');
    return assets;
  });
}
function generate(id: string) {
  return perform(id, async () => {
    const { assets } = await api.generateImages(id);
    revisions.value[id] = String(Date.now());
    return assets;
  });
}
function select(id: string, path: string) {
  return perform(id, async () => {
    const { asset } = await api.selectImage(id, path);
    emit('changed');
    return assets.value.map(a => a.id === id ? asset : a);
  });
}

onMounted(load);
</script>

<template>
  <div>
    <p v-if="error" role="alert">{{ error }} <button :disabled="!!busy" @click="load">刷新</button></p>
    <p v-if="busy === 'load'">加载资产中…</p>
    <p v-else-if="!assets.length && canExtract">
      提取角色和场景描述，帮助各段保持一致。提取后需重新编写提示词。
      <button :disabled="disabled || !!busy" @click="extract">{{ busy === 'extract' ? '提取中…' : '提取角色与场景' }}</button>
    </p>
    <p v-else-if="!assets.length">当前项目没有角色和场景卡。</p>
    <template v-else>
      <p v-if="readOnly">项目已离开规划阶段，当前仅可查看参考图。</p>
      <p v-else-if="project.imageProvider?.startsWith('mock')" class="notice">当前图片服务仅提供测试占位图，请勿用于真实生成。</p>
      <p v-else>未选图的角色或场景将缺少图片参考。生成候选图可能产生费用。</p>
      <div class="tools">
        <label>筛选
          <select v-model="filter"><option value="all">全部</option><option value="character">角色</option><option value="scene">场景</option></select>
        </label>
        <span>已选参考图 {{ selected }} / {{ assets.length }}</span>
      </div>
      <div v-for="asset in filtered" :key="asset.id" class="asset">
        <b>{{ asset.kind === 'character' ? '角色' : '场景' }} · {{ asset.name }}</b>
        <p>{{ asset.description }}</p>
        <p v-if="asset.voiceId">音色 · {{ asset.voiceId }}</p>
        <p v-if="placeholder(asset.referenceImagePath)">已选测试占位图，真实视频不会使用它。</p>
        <img v-else-if="asset.referenceImagePath" loading="lazy" :src="fileUrl(asset.referenceImagePath, revisions[asset.id])" :alt="asset.name + '当前参考图'" />
        <div v-if="!readOnly" class="tools">
          <button v-for="(path, i) in asset.candidateImages" :key="path" :disabled="disabled || !!busy"
            @click="select(asset.id, path)">
            <span v-if="placeholder(path)">测试占位 · </span>
            <img v-else loading="lazy" :src="fileUrl(path, revisions[asset.id])" :alt="asset.name + '候选图' + (i + 1)" />选用第 {{ i + 1 }} 张
          </button>
          <button v-if="!asset.referenceImagePath || placeholder(asset.referenceImagePath)" :disabled="disabled || !!busy" @click="generate(asset.id)">
            {{ busy === asset.id ? '处理中…' : asset.candidateImages?.length ? '重新生成' : '生成候选参考图' }}
          </button>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
p, .tools { font-size: 14px; color: #475569; }
.tools { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; }
button, select { border: 1px solid #cbd5e1; background: white; color: #1d4ed8; border-radius: 6px; cursor: pointer; padding: 6px 10px; }
.asset { margin-top: 12px; padding: 12px; border: 1px solid #e2e8f0; border-radius: 8px; }
img { display: block; width: 132px; height: 148px; object-fit: contain; }
[role=alert] { color: #b91c1c; }
.notice { color: #92400e; }
</style>
