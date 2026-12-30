import { Children, cloneElement, isValidElement, useMemo, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import {
  parseTimestampAnchors,
  type ParsedTimestampAnchor,
} from '@shared/utils/timestamp-anchors';

export interface SafeMarkdownProps {
  content: string;
  onSeekAnchor?: (anchor: ParsedTimestampAnchor) => void;
}

const ALLOWED_PROTOCOLS = ['https:', 'http:'];

function sanitizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (ALLOWED_PROTOCOLS.includes(parsed.protocol)) {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

function renderTextWithAnchors(
  text: string,
  onSeekAnchor: (anchor: ParsedTimestampAnchor) => void,
  keyPrefix: string,
): ReactNode {
  const parts = parseTimestampAnchors(text);
  if (parts.length === 1 && parts[0].type === 'text') {
    return text;
  }
  return parts.map((part, idx) => {
    if (part.type === 'text') {
      return part.value;
    }
    const { anchor } = part;
    return (
      <button
        key={`${keyPrefix}-${idx}-${anchor.matchStart}`}
        type="button"
        className={`md-ts-anchor mono ${anchor.kind === 'keyframe' ? 'is-keyframe' : ''}`}
        title={
          anchor.kind === 'keyframe'
            ? `跳转至关键帧 #${anchor.keyframeIndex} (${anchor.rawLabel})`
            : `跳转至 ${anchor.rawLabel}`
        }
        onClick={() => onSeekAnchor(anchor)}
      >
        {anchor.rawLabel}
      </button>
    );
  });
}

function isSkippedElement(node: ReactNode): boolean {
  if (!isValidElement(node)) return false;
  const tag = node.type;
  return tag === 'code' || tag === 'pre' || tag === 'a' || tag === 'button';
}

function transformChildren(
  children: ReactNode,
  onSeekAnchor: (anchor: ParsedTimestampAnchor) => void,
  keyPrefix: string,
): ReactNode {
  return Children.map(children, (child, idx) => {
    if (typeof child === 'string') {
      return renderTextWithAnchors(child, onSeekAnchor, `${keyPrefix}-${idx}`);
    }
    if (!isValidElement<{ children?: ReactNode }>(child) || isSkippedElement(child)) {
      return child;
    }
    if (child.props.children == null) {
      return child;
    }
    return cloneElement(child, {
      children: transformChildren(child.props.children, onSeekAnchor, `${keyPrefix}-${idx}`),
    });
  });
}

function buildComponents(onSeekAnchor?: (anchor: ParsedTimestampAnchor) => void): Components {
  const wrap = (Tag: 'p' | 'li' | 'blockquote' | 'td' | 'th' | 'strong' | 'em' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') => {
    if (!onSeekAnchor) return undefined;
    return function AnchorAwareElement({ children }: { children?: ReactNode }) {
      return <Tag>{transformChildren(children, onSeekAnchor, Tag)}</Tag>;
    };
  };

  return {
    a: ({ href, children }) =>
      href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            e.preventDefault();
            const safeHref = sanitizeUrl(href);
            if (!safeHref) return;
            if (typeof window !== 'undefined' && window.meetmind?.openExternal) {
              void window.meetmind.openExternal(safeHref).catch(() => undefined);
            }
          }}
        >
          {children}
        </a>
      ) : (
        <span>{children}</span>
      ),
    ...(onSeekAnchor
      ? {
          p: wrap('p'),
          li: wrap('li'),
          blockquote: wrap('blockquote'),
          td: wrap('td'),
          th: wrap('th'),
          strong: wrap('strong'),
          em: wrap('em'),
          h1: wrap('h1'),
          h2: wrap('h2'),
          h3: wrap('h3'),
          h4: wrap('h4'),
          h5: wrap('h5'),
          h6: wrap('h6'),
        }
      : {}),
  };
}

/**
 * Renders meeting summaries safely (#5 P1-5):
 * - Uses react-markdown WITHOUT rehype-raw (raw HTML is escaped, never injected).
 * - Restricts link protocols strictly to https:/http: and opens via Main `openExternal`.
 * - Optionally converts validated `[MM:SS]` / `[Keyframe #k @ MM:SS]` tokens inside
 *   non-code/non-link prose into native `<button>` elements for player seeking.
 */
export function SafeMarkdown({ content, onSeekAnchor }: SafeMarkdownProps) {
  const components = useMemo(() => buildComponents(onSeekAnchor), [onSeekAnchor]);
  return (
    <div className="safe-markdown">
      <ReactMarkdown urlTransform={sanitizeUrl} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
