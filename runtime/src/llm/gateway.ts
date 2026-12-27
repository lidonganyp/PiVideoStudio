/**
 * LLM 网关：封装统一的 LLM 调用接口。
 * 供原文分析、分场、分镜与资产提取复用。
 *
 * 配置走环境变量（.env.example 只留键名）：
 *   LLM_BASE_URL  — OpenAI 兼容 API 的 base URL（如 https://api.openai.com/v1）
 *   LLM_API_KEY   — API Key
 *   LLM_MODEL     — 模型名称（如 gpt-4o-mini）
 */

export interface CallLLMOptions {
  system: string;
  user: string;
  responseFormat?: 'json' | 'text';
  temperature?: number;
}

export interface LLMTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/** 最近一次调用的 token 用量（为后续计费预留） */
let lastUsage: LLMTokenUsage | undefined;

export function getLastTokenUsage(): LLMTokenUsage | undefined {
  return lastUsage;
}

function getConfig() {
  const baseUrl = process.env.LLM_BASE_URL;
  const apiKey = process.env.LLM_API_KEY;
  const model = process.env.LLM_MODEL || 'gpt-4o-mini';
  if (!baseUrl || !apiKey) {
    throw new Error(
      'LLM 网关未配置：请设置 LLM_BASE_URL 和 LLM_API_KEY 环境变量',
    );
  }
  return { baseUrl, apiKey, model };
}

/** 判断是否为 LLM mock 模式（无需真实 LLM Key 的全链路测试） */
export function isLLMMockMode(): boolean {
  const v = (process.env.LLM_MOCK_MODE ?? '').toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

/** 中文人名粗提取：2~3 个连续汉字且非高频词 */
const STOP_WORDS = new Set([
  '第一章', '第二章', '第三章', '第四章', '第五章',
  '无人', '知晓', '一道', '一柄', '狂风', '金光', '云海',
  '山巅', '城池', '街市', '人声', '少年', '古剑', '剑诀',
]);
/** 常见非人名用字，出现在候选词中则排除 */
const BAD_CHARS = new Set(
  '站走看说在了中下上一道化作呼啸翻阅握持伸他她它这那有无人知鼎沸繁城剑风狂金云海巅远眺破空至来入'.split(''),
);
function extractNames(text: string): string[] {
  const candidates = text.match(/[\u4e00-\u9fa5]{2,3}/g) ?? [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const c of candidates) {
    if (STOP_WORDS.has(c) || seen.has(c)) continue;
    if ([...c].some((ch) => BAD_CHARS.has(ch))) continue;
    seen.add(c);
    names.push(c);
    if (names.length >= 3) break;
  }
  return names;
}

/** 剥离 user prompt 中的指令前缀（指令与正文以空行分隔） */
function stripInstructionPrefix(user: string): string {
  const idx = user.indexOf('\n\n');
  return idx >= 0 ? user.slice(idx + 2) : user;
}

/** 生成确定性 mock 资产 */
function mockAssets(text: string) {
  const names = extractNames(text);
  const characters = names.map((name) => ({
    name,
    appearance: `${name}的外貌（mock）`,
    clothing: `${name}的服装（mock）`,
    temperament: '沉稳（mock）',
  }));
  const scenes = [
    {
      name: '主要场景',
      location: '故事场景（mock）',
      lighting: '自然光（mock）',
      props: '基础道具（mock）',
    },
  ];
  return { characters, scenes };
}

function mockLLMResponse(system: string, user: string): string {
  const text = user.split('小说原文：\n').at(-1) ?? user;
  if (system.includes('资产提取器')) return JSON.stringify(mockAssets(stripInstructionPrefix(user)));
  if (system.includes('影视编剧')) {
    return JSON.stringify({ scenes: [{ sceneNo: 1, location: '模拟场景', timeOfDay: '', lighting: '',
      characters: [], emotion: '', content: text, sourceText: text }] });
  }
  return JSON.stringify({ genre: '模拟分析', mainPlot: text.slice(0, 50), characters: [] });
}

/** JSON 直接返回解析结果。仅对格式错误修正一次，网络和 HTTP 错误不自动重复提交。 */
async function complete(options: CallLLMOptions) {
  const { system, user, responseFormat } = options;
  const json = responseFormat === 'json';
  if (isLLMMockMode()) {
    const content = mockLLMResponse(system, user);
    lastUsage = { promptTokens: system.length + user.length, completionTokens: content.length,
      totalTokens: system.length + user.length + content.length };
    return { content, value: json ? JSON.parse(content) : undefined };
  }
  const { baseUrl, apiKey, model } = getConfig();
  const url = baseUrl.replace(/\/+$/, '') + '/chat/completions';
  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  for (let attempt = 0; ; attempt++) {
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(90_000),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages, temperature: attempt ? 0 : options.temperature ?? 0.7,
        response_format: json ? { type: 'json_object' } : undefined }),
    });
    if (!resp.ok) {
      await resp.body?.cancel();
      throw new Error(`LLM API 错误 ${resp.status}，请检查模型及服务配置`);
    }
    const data = await resp.json() as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const content = data.choices?.[0]?.message?.content ?? '';
    lastUsage = { promptTokens: data.usage?.prompt_tokens, completionTokens: data.usage?.completion_tokens,
      totalTokens: data.usage?.total_tokens };
    if (!json) return { content };
    try {
      // 兼容仅在外围附加 Markdown 围栏的网关，避免再次计费。
      const raw = content.trim().replace(/^`{3}(?:json)?\s*([\s\S]*?)\s*`{3}$/i, '$1');
      return { content: raw, value: JSON.parse(raw) };
    } catch {
      if (attempt) throw new Error('LLM JSON 模式重试后仍无法解析');
      messages.push({ role: 'assistant', content },
        { role: 'user', content: '请修正格式，只返回合法 JSON 对象，保留原始内容。' });
    }
  }
}

export async function callLLM(options: CallLLMOptions): Promise<string> {
  return (await complete(options)).content;
}

export async function callLLMAsJSON<T = unknown>(
  options: Omit<CallLLMOptions, 'responseFormat'>,
): Promise<T> {
  return (await complete({ ...options, responseFormat: 'json' })).value as T;
}
