import React, { useMemo, useState } from 'react';
import { truncateNpub } from '@scruple-talk/shared';
import {
  extractReferencedPubkeys,
  parseContent,
  type ContentBlock,
  type InlineNode,
} from '../lib/content';
import { copyToClipboard } from '../lib/format';
import { getDisplayName, profilePool } from '../lib/profile-pool';
import { useHydrateProfiles, useProfile } from '../state/useProfile';

interface ContentRendererProps {
  content: string;
  onImageClick?: (url: string, alt?: string) => void;
  onOpenTopic?: (eventId: string) => void;
}

const NostrProfileChip: React.FC<{ pubkey: string; bech32: string }> = ({ pubkey, bech32 }) => {
  const profile = useProfile(pubkey);
  const name = getDisplayName(pubkey, profile);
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

function renderInlineNodes(
  nodes: InlineNode[],
  keyPrefix: string,
  onImageClick?: (url: string, alt?: string) => void,
  onOpenTopic?: (eventId: string) => void,
): React.ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case 'text':
        return <React.Fragment key={key}>{node.text}</React.Fragment>;
      case 'bold':
        return (
          <strong key={key}>
            {renderInlineNodes(node.children, key, onImageClick, onOpenTopic)}
          </strong>
        );
      case 'italic':
        return (
          <em key={key}>
            {renderInlineNodes(node.children, key, onImageClick, onOpenTopic)}
          </em>
        );
      case 'strike':
        return (
          <del key={key}>
            {renderInlineNodes(node.children, key, onImageClick, onOpenTopic)}
          </del>
        );
      case 'code':
        return (
          <code key={key} className="inline-code">
            {node.code}
          </code>
        );
      case 'link':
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
      case 'image':
        return <InlineImage key={key} url={node.url} alt={node.alt} onImageClick={onImageClick} />;
      case 'nostr_profile':
        return <NostrProfileChip key={key} pubkey={node.pubkey} bech32={node.bech32} />;
      case 'nostr_event': {
        const short = truncateNpub(node.bech32, 10, 6);
        if (onOpenTopic) {
          return (
            <button
              key={key}
              type="button"
              className="nostr-chip"
              onClick={() => onOpenTopic(node.eventId)}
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

function renderBlocks(
  blocks: ContentBlock[],
  keyPrefix: string,
  onImageClick?: (url: string, alt?: string) => void,
  onOpenTopic?: (eventId: string) => void,
): React.ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-b${idx}`;
    switch (block.type) {
      case 'heading':
        return block.level === 3 ? (
          <h3 key={key}>{renderInlineNodes(block.children, key, onImageClick, onOpenTopic)}</h3>
        ) : (
          <h4 key={key}>{renderInlineNodes(block.children, key, onImageClick, onOpenTopic)}</h4>
        );
      case 'paragraph':
        return (
          <p key={key} style={{ whiteSpace: 'pre-wrap' }}>
            {renderInlineNodes(block.children, key, onImageClick, onOpenTopic)}
          </p>
        );
      case 'codeblock':
        return <CodeBlockView key={key} lang={block.lang} code={block.code} />;
      case 'blockquote':
        return (
          <blockquote key={key} className="content-quote">
            {renderBlocks(block.blocks, key, onImageClick, onOpenTopic)}
          </blockquote>
        );
      case 'list':
        return block.ordered ? (
          <ol key={key}>
            {block.items.map((item, itemIdx) => (
              <li key={`${key}-li${itemIdx}`}>
                {renderInlineNodes(item, `${key}-li${itemIdx}`, onImageClick, onOpenTopic)}
              </li>
            ))}
          </ol>
        ) : (
          <ul key={key}>
            {block.items.map((item, itemIdx) => (
              <li key={`${key}-li${itemIdx}`}>
                {renderInlineNodes(item, `${key}-li${itemIdx}`, onImageClick, onOpenTopic)}
              </li>
            ))}
          </ul>
        );
      case 'image':
        return <InlineImage key={key} url={block.url} alt={block.alt} onImageClick={onImageClick} />;
      default:
        return null;
    }
  });
}

export const ContentRenderer: React.FC<ContentRendererProps> = ({
  content,
  onImageClick,
  onOpenTopic,
}) => {
  const blocks = useMemo(() => parseContent(content), [content]);
  const referencedPubkeys = useMemo(() => extractReferencedPubkeys(content), [content]);

  useHydrateProfiles(referencedPubkeys);

  // Also ensure cached lookup stays reactive if pre-populated synchronously (e.g. SSR/tests)
  void profilePool;

  return <div className="doc">{renderBlocks(blocks, 'root', onImageClick, onOpenTopic)}</div>;
};
