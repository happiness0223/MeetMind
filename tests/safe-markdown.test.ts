import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
// @ts-expect-error TS6142: SafeMarkdown.tsx is JSX-checked by tsconfig.web.json; Vitest only matches tests/**/*.test.ts.
import { SafeMarkdown } from '../src/renderer/src/components/SafeMarkdown';

describe('SafeMarkdown', () => {
  it('escapes raw HTML/XSS, blocks javascript: links, and renders anchor buttons only outside code/links', () => {
    const md = [
      '结论见 [03:15] 与 [Keyframe #2 @ 01:02]，代码示例 `[04:20]`。',
      '',
      '```txt',
      '代码块内 [05:30]',
      '```',
      '',
      '[恶意链接](javascript:alert(1)) [数据链接](data:text/html,<script>alert(1)</script>) [文件链接](file:///etc/passwd) [邮件链接](mailto:test@example.com) [HTTP链接](http://example.com) [合法链接](https://example.com) 和 <img src=x onerror=alert(1)>',
    ].join('\n');

    const html = renderToStaticMarkup(
      createElement(SafeMarkdown, {
        content: md,
        onSeekAnchor: () => undefined,
      }),
    );

    expect(html).toContain('class="md-ts-anchor mono "');
    expect(html).toContain('[03:15]</button>');
    expect(html).toContain('is-keyframe');
    expect(html).toContain('[Keyframe #2 @ 01:02]</button>');
    expect(html).toContain('<code>[04:20]</code>');
    expect(html).not.toContain('[05:30]</button>');
    expect(html).not.toContain('javascript:alert');
    expect(html).not.toContain('data:text/html');
    expect(html).not.toContain('file:///etc/passwd');
    expect(html).not.toContain('mailto:test@example.com');
    expect(html).not.toContain('<a href=""');
    expect(html).toContain('<span>恶意链接</span>');
    expect(html).toContain('<span>数据链接</span>');
    expect(html).toContain('<span>文件链接</span>');
    expect(html).toContain('<span>邮件链接</span>');
    expect(html).toContain('<a href="http://example.com/"');
    expect(html).toContain('<a href="https://example.com/"');
    expect(html).not.toContain('<img ');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});
