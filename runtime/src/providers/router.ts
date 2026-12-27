/** 视频供应商由 VIDEO_PROVIDER 唯一决定。仅在 Seedance 内部按质量档与镜头类型选模型。 */

/** 镜头类型：决定路由到哪个模型 */
export type ShotClass = 'dialogue' | 'performance' | 'vfx' | 'broll' | 'draft';

/** 质量档位：test=测试期，prod=稳定期 */
export type QualityTier = 'test' | 'prod';

/** 路由结果：目标供应商与具体模型 */
export interface ModelRoute {
  provider: string;
  model: string;
}

/** 读取当前质量档位 */
export function getQualityTier(): QualityTier {
  const tier = process.env.QUALITY_TIER ?? 'test';
  return tier === 'prod' ? 'prod' : 'test';
}

export function usesH3(provider = process.env.VIDEO_PROVIDER ?? 'mock', model = process.env.MINIMAX_MODEL || 'MiniMax-H3') {
  return provider === 'minimax' && model.toLowerCase() === 'minimax-h3';
}

/** 离线测试也预览 H3 格式，提交仍服从 VIDEO_PROVIDER。 */
export function h3Preview() {
  return usesH3() || (process.env.VIDEO_PROVIDER ?? 'mock') === 'mock';
}

export function routeShot(shotClass?: ShotClass): ModelRoute {
  const provider = process.env.VIDEO_PROVIDER ?? 'mock';
  const cls = shotClass ?? 'dialogue';
  if (provider === 'mock') return { provider, model: 'mock' };
  if (provider === 'minimax') return { provider, model: process.env.MINIMAX_MODEL || 'MiniMax-H3' };
  if (provider === 'seedance') {
    let model = process.env.SEEDANCE_MODEL || 'seedance-2.5';
    if (getQualityTier() === 'prod') {
      if (cls === 'broll') model = process.env.SEEDANCE_BROLL_MODEL || 'seedance-2.0-mini';
      if (cls === 'draft') model = process.env.SEEDANCE_DRAFT_MODEL || 'seedance-2.0-fast';
    }
    return { provider, model };
  }
  throw new Error('未知的视频供应商，请检查 VIDEO_PROVIDER');
}

/** 返回当前档位的完整路由表（供管理端展示与调试） */
export function getRouteTable(): Record<ShotClass, ModelRoute> {
  return { dialogue: routeShot('dialogue'), performance: routeShot('performance'),
    vfx: routeShot('vfx'), broll: routeShot('broll'), draft: routeShot('draft') };
}
