<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';

const route = useRoute();
const projectId = computed(() => (route.params.id || route.query.projectId) as string | undefined);
const workbenches = [
  { name: 'prompt-workbench', title: '提示词' },
  { name: 'asset-library', title: '资产库' },
  { name: 'review-workbench', title: '审核台' },
];
</script>

<template>
  <div class="app">
    <nav class="navbar" aria-label="工作台">
      <router-link to="/" class="nav-link">项目</router-link>
      <router-link v-if="projectId" :to="{ name: 'project-detail', params: { id: projectId } }" class="nav-link">当前项目</router-link>
      <router-link v-for="item in workbenches" :key="item.name"
        :to="{ name: item.name, query: { projectId } }" class="nav-link">{{ item.title }}</router-link>
      <router-link to="/series-workbench" class="nav-link">剧集</router-link>
    </nav>
    <router-view :key="route.fullPath" />
  </div>
</template>

<style>
body { margin: 0; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; color: #1e293b; }
.app { min-height: 100vh; }
.navbar { display: flex; background: #2c3e50; padding: 0 12px; align-items: center; overflow-x: auto; }
.nav-link {
  color: #ecf0f1;
  text-decoration: none;
  padding: 0 14px;
  height: 48px;
  display: flex;
  align-items: center;
  font-size: 0.9rem;
  white-space: nowrap;
}
.nav-link:hover { background: #34495e; }
.nav-link.router-link-active { background: #2563eb; color: #fff; }
button, select, input, textarea { font: inherit; }
button:disabled { opacity: 0.6; cursor: not-allowed; }
@media (max-width: 600px) {
  .navbar { padding: 0; }
  .nav-link { padding: 0 8px; font-size: 13px; }
}
</style>
