import React, { useMemo, useState } from 'react';
import { pubkeyToNpub, truncateNpub } from '@scruple-talk/shared';
import {
  extractReferencedPubkeys,
  parseContent,
  type ContentBlock,
  type InlineNode,
} from '../lib/content';
import { copyToClipboard } from '../lib/format';
import { getDisplayName, profilePool } from '../lib/profile-pool';
import {
  parseForumPostLink,
  type ForumLinkParseOptions,
  type ForumPostLinkRef,
} from '../lib/routes';
import { isPreviewablePublicUrl } from '../lib/link-preview';
import { useHydrateProfiles, useProfile } from '../state/useProfile';
import { UrlPreviewCard } from './UrlPreviewCard';

interface ContentRendererProps {
  content: string;
  onImageClick?: (url: string, alt?: string) => void;
  onOpenTopic?: (eventId: string) => void;
  onNavigate?: (path: string) => void;
  forumLinkOptions?: ForumLinkParseOptions;
  renderForumPostPreview?: (ref: ForumPostLinkRef, key: string) => React.ReactNode;
  enableUrlPreviews?: boolean;
}

const NostrProfileChip: React.FC<{
  pubkey: string;
  bech32: string;
  onNavigate?: (path: string) => void;
}> = ({ pubkey, bech32, onNavigate }) => {
  const profile = useProfile(pubkey);
  const name = getDisplayName(pubkey, profile);
  if (onNavigate) {
    let profilePath: string;
    try {
      profilePath = `/u/${pubkeyToNpub(pubkey)}`;
    } catch {
      profilePath = `/u/${pubkey}`;
    }
    return (
      <a
        href={profilePath}
        className="nostr-chip"
        title={`nostr:${bech32}`}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          onNavigate(profilePath);
        }}
      >
        @{name}
      </a>
    );
  }
  return (
    <span className="nostr-chip" title={`nostr:${bech32}`}>
      @{name}
    </span>
  );
};

const InlineImage: React.FC<{
  url: string;
  alt: string;
  onImageClick?: (url: string, alt?: string) => void;
}> = ({ url, alt, onImageClick }) => {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className="content-link"
      >
        {alt || url}
      </a>
    );
  }

  return (
    <figure className="inline-image-figure">
      <button
        type="button"
        className="inline-image-frame"
        onClick={() => onImageClick?.(url, alt)}
        aria-label={alt ? `Zoom image: ${alt}` : 'Zoom image'}
      >
        <img
          src={url}
          alt={alt || 'Forum attachment'}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </button>
      <figcaption className="inline-image-caption">
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="content-link"
        >
          {alt || url}
        </a>
      </figcaption>
    </figure>
  );
};

const InlineVideo: React.FC<{ url: string; alt?: string }> = ({ url, alt }) => {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer nofollow" className="content-link">
        {alt || url}
      </a>
    );
  }

  return (
    <figure className="inline-video-figure">
      <video
        className="inline-video"
        src={url}
        controls
        playsInline
        preload="metadata"
        onError={() => setFailed(true)}
      >
        {alt || 'Forum video attachment'}
      </video>
      <figcaption className="inline-image-caption">
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="content-link"
        >
          {alt || url}
        </a>
      </figcaption>
    </figure>
  );
};

const CodeBlockView: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await copyToClipboard(code);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div className="code-block">
      <div className="code-block-chrome">
        <div className="code-chrome-left">
          <span className="code-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span className="code-lang">{lang || 'text'}</span>
        </div>
        <button type="button" className="code-copy-btn" onClick={() => void handleCopy()}>
          {copied ? 'COPIED ✓' : 'COPY'}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
};

interface RenderContext {
  onImageClick?: (url: string, alt?: string) => void;
  onOpenTopic?: (eventId: string) => void;
  onNavigate?: (path: string) => void;
  forumLinkOptions?: ForumLinkParseOptions;
  renderForumPostPreview?: (ref: ForumPostLinkRef, key: string) => React.ReactNode;
  enableUrlPreviews?: boolean;
}

function trimInlineEdges(nodes: InlineNode[]): InlineNode[] {
  const result = nodes.slice();

  while (result.length > 0 && result[0].type === 'text') {
    const trimmedStart = result[0].text.replace(/^\s+/, '');
    if (trimmedStart.length === 0) {
      result.shift();
    } else {
      result[0] = { type: 'text', text: trimmedStart };
      break;
    }
  }

  while (result.length > 0) {
    const lastIdx = result.length - 1;
    const last = result[lastIdx];
    if (last.type !== 'text') break;
    const trimmedEnd = last.text.replace(/\s+$/, '');
    if (trimmedEnd.length === 0) {
      result.pop();
    } else {
      result[lastIdx] = { type: 'text', text: trimmedEnd };
      break;
    }
  }

  return result;
}

function collectNestedCustomLinks(
  nodes: readonly InlineNode[],
  ctx: RenderContext,
  forumOut: ForumPostLinkRef[],
  urlOut: string[],
): void {
  for (const node of nodes) {
    if (node.type === 'link') {
      const ref = ctx.renderForumPostPreview
        ? parseForumPostLink(node.url, ctx.forumLinkOptions)
        : null;
      if (ref) {
        forumOut.push(ref);
      } else if (ctx.enableUrlPreviews && isPreviewablePublicUrl(node.url, ctx.forumLinkOptions)) {
        urlOut.push(node.url);
      }
    } else if (node.type === 'bold' || node.type === 'italic' || node.type === 'strike') {
      collectNestedCustomLinks(node.children, ctx, forumOut, urlOut);
    }
  }
}

function renderInlineNodes(
  nodes: InlineNode[],
  keyPrefix: string,
  ctx: RenderContext,
): React.ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case 'text':
        return <React.Fragment key={key}>{node.text}</React.Fragment>;
      case 'bold':
        return <strong key={key}>{renderInlineNodes(node.children, key, ctx)}</strong>;
      case 'italic':
        return <em key={key}>{renderInlineNodes(node.children, key, ctx)}</em>;
      case 'strike':
        return <del key={key}>{renderInlineNodes(node.children, key, ctx)}</del>;
      case 'code':
        return (
          <code key={key} className="inline-code">
            {node.code}
          </code>
        );
      case 'link': {
        const forumRef =
          ctx.onNavigate || ctx.renderForumPostPreview
            ? parseForumPostLink(node.url, ctx.forumLinkOptions)
            : null;
        if (forumRef && ctx.onNavigate) {
          return (
            <a
              key={key}
              href={forumRef.path}
              className="content-link"
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                ctx.onNavigate?.(forumRef.path);
              }}
            >
              {node.label}
            </a>
          );
        }
        return (
          <a
            key={key}
            href={node.url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="content-link"
          >
            {node.label}
          </a>
        );
      }
      case 'image':
        return <InlineImage key={key} url={node.url} alt={node.alt} onImageClick={ctx.onImageClick} />;
      case 'video':
        return <InlineVideo key={key} url={node.url} alt={node.alt} />;
      case 'nostr_profile':
        return (
          <NostrProfileChip
            key={key}
            pubkey={node.pubkey}
            bech32={node.bech32}
            onNavigate={ctx.onNavigate}
          />
        );
      case 'nostr_event': {
        const short = truncateNpub(node.bech32, 10, 6);
        if (ctx.onOpenTopic) {
          return (
            <button
              key={key}
              type="button"
              className="nostr-chip"
              onClick={() => ctx.onOpenTopic?.(node.eventId)}
              title={node.raw}
            >
              ↗ {short}
            </button>
          );
        }
        return (
          <span key={key} className="nostr-chip" title={node.raw}>
            ↗ {short}
          </span>
        );
      }
      default:
        return null;
    }
  });
}

function renderParagraphBlock(
  children: InlineNode[],
  key: string,
  ctx: RenderContext,
): React.ReactNode {
  if (!ctx.renderForumPostPreview && !ctx.enableUrlPreviews) {
    return (
      <p key={key} style={{ whiteSpace: 'pre-wrap' }}>
        {renderInlineNodes(children, key, ctx)}
      </p>
    );
  }

  const elements: React.ReactNode[] = [];
  let buffer: InlineNode[] = [];
  const deferredForumPreviews: ForumPostLinkRef[] = [];
  const deferredUrlPreviews: string[] = [];
  const renderedForumPaths = new Set<string>();
  const renderedUrls = new Set<string>();
  let segmentIdx = 0;

  const flushBuffer = () => {
    const trimmed = trimInlineEdges(buffer);
    buffer = [];
    if (trimmed.length === 0) return;
    const segKey = `${key}-s${segmentIdx++}`;
    elements.push(
      <p key={segKey} style={{ whiteSpace: 'pre-wrap' }}>
        {renderInlineNodes(trimmed, segKey, ctx)}
      </p>,
    );
  };

  children.forEach((node, idx) => {
    if (node.type === 'link') {
      const ref = ctx.renderForumPostPreview
        ? parseForumPostLink(node.url, ctx.forumLinkOptions)
        : null;
      if (ref && ctx.renderForumPostPreview) {
        if (node.label === node.url) {
          flushBuffer();
          renderedForumPaths.add(ref.path);
          elements.push(ctx.renderForumPostPreview(ref, `${key}-fp${idx}`));
          return;
        }
        deferredForumPreviews.push(ref);
      } else if (ctx.enableUrlPreviews && isPreviewablePublicUrl(node.url, ctx.forumLinkOptions)) {
        if (node.label === node.url) {
          flushBuffer();
          renderedUrls.add(node.url);
          elements.push(<UrlPreviewCard key={`${key}-up${idx}`} url={node.url} fallbackToLink />);
          return;
        }
        deferredUrlPreviews.push(node.url);
      }
    } else if (node.type === 'bold' || node.type === 'italic' || node.type === 'strike') {
      collectNestedCustomLinks(node.children, ctx, deferredForumPreviews, deferredUrlPreviews);
    }
    buffer.push(node);
  });

  flushBuffer();

  deferredForumPreviews.forEach((ref, idx) => {
    if (renderedForumPaths.has(ref.path)) return;
    renderedForumPaths.add(ref.path);
    elements.push(ctx.renderForumPostPreview!(ref, `${key}-dfp${idx}`));
  });

  deferredUrlPreviews.forEach((url, idx) => {
    if (renderedUrls.has(url)) return;
    renderedUrls.add(url);
    elements.push(<UrlPreviewCard key={`${key}-dup${idx}`} url={url} />);
  });

  if (elements.length === 1) return elements[0];
  return <React.Fragment key={key}>{elements}</React.Fragment>;
}

function renderBlocks(
  blocks: ContentBlock[],
  keyPrefix: string,
  ctx: RenderContext,
): React.ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-b${idx}`;
    switch (block.type) {
      case 'heading':
        return block.level === 3 ? (
          <h3 key={key}>{renderInlineNodes(block.children, key, ctx)}</h3>
        ) : (
          <h4 key={key}>{renderInlineNodes(block.children, key, ctx)}</h4>
        );
      case 'paragraph':
        return renderParagraphBlock(block.children, key, ctx);
      case 'codeblock':
        return <CodeBlockView key={key} lang={block.lang} code={block.code} />;
      case 'blockquote':
        return (
          <blockquote key={key} className="content-quote">
            {renderBlocks(block.blocks, key, ctx)}
          </blockquote>
        );
      case 'list':
        return block.ordered ? (
          <ol key={key}>
            {block.items.map((item, itemIdx) => (
              <li key={`${key}-li${itemIdx}`}>
                {renderInlineNodes(item, `${key}-li${itemIdx}`, ctx)}
              </li>
            ))}
          </ol>
        ) : (
          <ul key={key}>
            {block.items.map((item, itemIdx) => (
              <li key={`${key}-li${itemIdx}`}>
                {renderInlineNodes(item, `${key}-li${itemIdx}`, ctx)}
              </li>
            ))}
          </ul>
        );
      case 'image':
        return <InlineImage key={key} url={block.url} alt={block.alt} onImageClick={ctx.onImageClick} />;
      case 'video':
        return <InlineVideo key={key} url={block.url} alt={block.alt} />;
      default:
        return null;
    }
  });
}

export const ContentRenderer: React.FC<ContentRendererProps> = ({
  content,
  onImageClick,
  onOpenTopic,
  onNavigate,
  forumLinkOptions,
  renderForumPostPreview,
  enableUrlPreviews = false,
}) => {
  const blocks = useMemo(() => parseContent(content), [content]);
  const referencedPubkeys = useMemo(() => extractReferencedPubkeys(content), [content]);

  useHydrateProfiles(referencedPubkeys);

  // Also ensure cached lookup stays reactive if pre-populated synchronously (e.g. SSR/tests)
  void profilePool;

  const ctx: RenderContext = {
    onImageClick,
    onOpenTopic,
    onNavigate,
    forumLinkOptions,
    renderForumPostPreview,
    enableUrlPreviews,
  };

  return <div className="doc">{renderBlocks(blocks, 'root', ctx)}</div>;
};
