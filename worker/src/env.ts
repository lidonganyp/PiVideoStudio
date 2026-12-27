import { fileURLToPath } from 'node:url';

// dev 脚本在子包目录启动，PM2 在仓库根启动。两种场景使用相同配置。
try {
  process.loadEnvFile(fileURLToPath(new URL('../../.env', import.meta.url)));
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
}
