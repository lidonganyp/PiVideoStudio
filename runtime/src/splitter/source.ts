import type { Segment, ShotPlan } from '../types';

/** 保留所有空白、重复句和标点。切分点只在对白之外，避免拆开说话人和台词。 */
export function sourceUnits(raw: string): string[] {
  const units: string[] = [];
  const pairs: Record<string, string> = { '“': '”', '「': '」', '『': '』', '"': '"' };
  let start = 0;
  let closing = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    const endQuote = closing && closing === c;
    if (endQuote) closing = '';
    else if (!closing && pairs[c]) closing = pairs[c];
    if (closing) continue;
    if (endQuote && (!/[。！？!?…]/u.test(raw[i - 1]) ||
        /^[\p{Script=Han}]{1,6}(?:低声|轻声|大声)?[说问喊答]道?[，。！？,\s]/u.test(raw.slice(i + 1, i + 13)))) continue;
    if (!endQuote && !/[。！？!?\n；]/u.test(c) && !(i - start >= 55 && /[，,、]/u.test(c))) continue;
    while (i + 1 < raw.length && /[\s。！？!?]/u.test(raw[i + 1])) i++;
    const unit = raw.slice(start, i + 1);
    if (!unit.trim()) continue;
    units.push(unit);
    start = i + 1;
  }
  if (start < raw.length) units.push(raw.slice(start));
  return units;
}

export function dialogueCues(text: string, names: string[] = []) {
  const lines: { line: string; speaker?: string; delivery?: string }[] = [];
  // 区分对白、内心活动、物件上的文字。支持小说及已有的剧本式标注。
  for (const match of text.matchAll(/“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"|(?:^|\n)[\p{Script=Han}]{1,8}[（(][^）)\n]{1,12}[）)][:：]\s*([^“「『"\n][^\n]*)/gu)) {
    const before = text.slice(Math.max(0, match.index! - 12), match.index);
    if (/(?:心想|心道|暗想|默念|心中想|写着|印着|刻着|名为|叫作|标题)[：:，,\s]*$/u.test(before)) continue;
    const line = match.slice(1).find(Boolean)?.trim();
    if (!line) continue;
    if (!names.length) {
      lines.push({ line });
      continue;
    }
    // 只采用紧贴引语的明确署名。“甲对乙说”不能标为乙。
    const after = text.slice(match.index! + match[0].length, match.index! + match[0].length + 24);
    const lead = before.match(/(低声|轻声|大声|小声|冷冷|哽咽着)?(?:说(?:道)?|答(?:道)?|问(?:道)?|喊(?:道)?|道|叫道|回应)[：:，,\s]*$/u);
    const prefix = lead ? before.slice(0, lead.index) : before.replace(/[：:\s]+$/u, '');
    const speaker = names.find(name => {
      if (match[5]) return match[0].trimStart().startsWith(name + '（') || match[0].trimStart().startsWith(name + '(');
      if (lead && names.some(listener => ['对','向','朝'].some(word =>
        prefix.endsWith(name + word + listener)))) return true;
      if (prefix.endsWith(name) && (lead || /[：:]\s*$/u.test(before)) &&
          !/[对向朝跟和给]$/u.test(prefix.slice(0, -name.length))) return true;
      return !lead && after.startsWith(name) &&
        /^(?:低声|轻声|大声)?(?:说|答|问|喊)道?[。！？，,\s]/u.test(after.slice(name.length));
    });
    const delivery = match[5] ? match[0].match(/[（(]([^）)\n]+)[）)]/u)?.[1] : lead?.[1];
    lines.push({ line, speaker, delivery });
  }
  return lines;
}

export function dialogueLines(text: string): string[] {
  return dialogueCues(text).map(c => c.line);
}

export function speechSeconds(text: string): number {
  return Math.ceil(Array.from(text.replace(/[\p{P}\s]/gu, '')).length / 4);
}

export function assertCoverage(raw: string | undefined, parts: Array<{ sourceText?: string }>) {
  if (!raw?.trim() || !parts.length || parts.some(p => !p.sourceText?.trim()) ||
      parts.map(p => p.sourceText).join('').replace(/\s/g, '') !== raw.replace(/\s/g, '')) {
    throw new Error('分镜与小说原文不一致，可能有漏句、改写或顺序变化。请重新拆分后核对。');
  }
}

export function shotSeconds(timeRange: string) {
  const range = /^(\d+(?:\.\d+)?)s?\s*[-~–]\s*(\d+(?:\.\d+)?)s?$/.exec(timeRange);
  return range ? { start: Number(range[1]), end: Number(range[2]) } : undefined;
}

export function assertTimeline(shots: ShotPlan[] | undefined, duration: number) {
  if (!Array.isArray(shots) || !shots.length) throw new Error('缺少镜头动作，请编辑分镜后再生成');
  let elapsed = 0;
  for (const [i, shot] of shots.entries()) {
    const range = shotSeconds(shot?.timeRange);
    if (!range || range.start !== elapsed || range.end <= elapsed ||
        typeof shot.action !== 'string' || !shot.action.trim() || shot.action.length > 500) {
      throw new Error(`第 ${i + 1} 个镜头动作为空、过长或时间不连续，请核对分镜`);
    }
    elapsed = range.end;
  }
  if (elapsed !== duration || elapsed > 30 || elapsed < 5) throw new Error('分镜时长应为 5 至 30 秒，且与镜头时间轴一致');
}

export function assertPlan(seg: Segment) {
  assertTimeline(seg.shots, seg.estimatedSeconds);
  if (seg.shots?.some(s => s.sourceText !== undefined)) assertCoverage(seg.sourceText, seg.shots);
  if (speechSeconds(dialogueLines(seg.sourceText).join('')) > seg.estimatedSeconds) {
    throw new Error(`第 ${seg.order} 段对白超出片长，请拆分为更短的段落`);
  }
}
