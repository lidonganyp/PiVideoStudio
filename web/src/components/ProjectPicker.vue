<script setup lang="ts">
import { onMounted, shallowRef, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, type ProjectSummary } from '../api';
import { errorMessage } from '../production';

const projects = shallowRef<ProjectSummary[]>();
const error = ref('');
const router = useRouter();

onMounted(async () => {
  try {
    projects.value = await api.listProjects();
  } catch (err) {
    error.value = errorMessage(err);
  }
});
</script>

<template>
  <p v-if="error" role="alert">{{ error }}</p>
  <p v-else-if="!projects">正在加载项目…</p>
  <p v-else-if="!projects.length">还没有项目，<router-link to="/">去创建项目</router-link></p>
  <label v-else>
    选择项目
    <select @change="router.push({ query: { projectId: ($event.target as HTMLSelectElement).value } })">
      <option value="" disabled selected>请选择</option>
      <option v-for="p of projects" :key="p.id" :value="p.id">{{ p.title }} · {{ new Date(p.createdAt).toLocaleDateString() }}</option>
    </select>
  </label>
</template>

<style scoped>
select { padding: 6px 14px; border: 1px solid #cbd5e1; border-radius: 6px; max-width: 100%; }
</style>
