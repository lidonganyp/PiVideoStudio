import { defineConfig, loadEnv } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig(({ mode }) => {
  const { PIVIDEO_API_URL } = loadEnv(mode, '..', 'PIVIDEO_API_URL');
  const api = PIVIDEO_API_URL || 'http://127.0.0.1:3100';
  return {
    plugins: [vue()],
    server: {
      port: 5173,
      proxy: { '/api': api, '/files': api },
    },
  };
});
