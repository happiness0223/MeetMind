import { describe, expect, it } from 'vitest';
import { parseSmartChapters } from '../src/shared/utils/smart-chapters';

describe('smart-chapters', () => {
  it('parses canonical 4-section Tencent Meeting style smart chapters with bullets and endMs', () => {
    const md = [
      '## 全文概览',
      '本次会议敲定了 Q1 产品与研发计划。',
      '',
      '## 智能章节',
      '### [00:00] 背景与目标',
      '- 回顾上周用户反馈',
      '- 明确简化体验为 Q1 头号目标',
      '### [08:40] **核心方案与权衡**',
      '- 采用单 Key 自动打通转写和纪要',
      '- 保留高级设置折叠区',
      '- 不新增额外依赖',
      '- 第四条要点应被截断只留三条',
      '### [72:05] 长期演进',
      '- 本地离线模型放在第二批',
      '',
      '## 核心结论与决策',
      '- 拍板采用左右双栏',
    ].join('\n');

    const chapters = parseSmartChapters(md, 4_800_000);
    expect(chapters).toHaveLength(3);
    expect(chapters[0]).toMatchObject({
      id: 'ch-0-0',
      index: 0,
      title: '背景与目标',
      startMs: 0,
      endMs: 520_000,
      summarySnippet: '回顾上周用户反馈',
    });
    expect(chapters[1].title).toBe('核心方案与权衡');
    expect(chapters[1].bullets).toHaveLength(3);
    expect(chapters[2]).toMatchObject({
      startMs: 4_325_000,
      endMs: 4_800_000,
      title: '长期演进',
    });
  });

  it('supports HH:MM:SS, legacy bullet fallback, ignores fenced code blocks, and rejects out-of-range clocks', () => {
    const md = [
      '```markdown',
      '### [01:00] 代码块假章节',
      '### [02:00] 代码块假章节2',
      '```',
      '',
      '- **[00:10] 开场同步。** 简短介绍议程',
      '- **[01:05:20] 超长会议收尾**',
      '- **[99:99] 非法时间**',
      '- **[50:00:00] 越界时间**',
    ].join('\n');

    const chapters = parseSmartChapters(md, 4_000_000);
    expect(chapters).toHaveLength(2);
    expect(chapters[0].title).toBe('开场同步');
    expect(chapters[1]).toMatchObject({
      startMs: 3_920_000,
      endMs: 4_000_000,
      title: '超长会议收尾',
    });
  });

  it('returns empty array when fewer than 2 valid chapters exist', () => {
    expect(parseSmartChapters('')).toEqual([]);
    expect(parseSmartChapters('## 智能章节\n### [00:00] 唯一章节')).toEqual([]);
    expect(parseSmartChapters('## 智能章节\n### [10:00] 越界1\n### [20:00] 越界2', 60_000)).toEqual(
      [],
    );
  });

  it('deduplicates identical startMs and sorts monotonically', () => {
    const md = [
      '## 章节要点',
      '### [05:00] 后半段',
      '### [01:00] 开场',
      '### [01:00] 重复时间',
    ].join('\n');

    const chapters = parseSmartChapters(md, 600_000);
    expect(chapters.map((c) => c.startMs)).toEqual([60_000, 300_000]);
  });
});
