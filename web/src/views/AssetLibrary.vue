<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { api, type Project } from '../api';
import { errorMessage } from '../production';
import AssetPanel from '../components/AssetPanel.vue';
import ProjectPicker from '../components/ProjectPicker.vue';

const projectId = useRoute().query.projectId as string | undefined;
const project = ref<Project>();
const canExtract = ref(false);
const error = ref('');

onMounted(async () => {
  if (!projectId) return;
  try {
    const p = await api.getProject(projectId);
    project.value = p;
    canExtract.value = p.status === 'planning' && Boolean(p.novelSource.storyProfile);
  } catch (err) {
    error.value = errorMessage(err);
  }
});
</script>

<template>
  <main>
    <h2>资产库<span v-if="project"> · {{ project.title }}</span></h2>
    <ProjectPicker v-if="!projectId" />
    <p v-else-if="error" role="alert">{{ error }}</p>
    <AssetPanel v-else-if="project" :project="project" :can-extract="canExtract" :disabled="project.status !== 'planning'" />
  </main>
</template>

<style scoped>
main { max-width: 900px; padding: 24px; margin: 0 auto; }
</style>
