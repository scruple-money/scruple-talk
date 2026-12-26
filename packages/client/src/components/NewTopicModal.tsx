import React, { useEffect, useState } from 'react';
import { useAuth } from '../state/AuthContext';
import { useConfig } from '../state/ConfigContext';
import { useForum } from '../state/ForumContext';
import { PostComposer } from './PostComposer';

interface NewTopicModalProps {
  open: boolean;
  defaultCategorySlug?: string;
  onClose: () => void;
  onCreated: (topicId: string) => void;
}

export const NewTopicModal: React.FC<NewTopicModalProps> = ({
  open,
  defaultCategorySlug,
  onClose,
  onCreated,
}) => {
  const { config } = useConfig();
  const { pubkey } = useAuth();
  const { createTopic, memberPubkeys, postCountByAuthor } = useForum();

  const [categorySlug, setCategorySlug] = useState(
    defaultCategorySlug || config.categories[0]?.slug || 'general-discussion',
  );
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setCategorySlug(defaultCategorySlug || config.categories[0]?.slug || 'general-discussion');
      setError(null);
    }
  }, [open, defaultCategorySlug, config.categories]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const handlePublish = async (resolvedContent?: string) => {
    const cleanTitle = title.trim();
    const cleanContent = (resolvedContent ?? content).trim();
    if (!cleanTitle) {
      setError('Please enter a topic title.');
      return;
    }
    if (cleanTitle.length > 200) {
      setError('Topic title must be 200 characters or fewer.');
      return;
    }
    if (!cleanContent) {
      setError('Please write a message body.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const created = await createTopic({
        title: cleanTitle,
        categorySlug,
        content: cleanContent,
      });
      setTitle('');
      setContent('');
      onClose();
      onCreated(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to publish topic.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-topic-title"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div className="modal-dialog modal-dialog-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div className="eyebrow" style={{ marginBottom: '0.35rem' }}>
              KIND 11 · NIP-70 PROTECTED TOPIC
            </div>
            <h2 id="new-topic-title" className="modal-title">
              File a new discussion topic
            </h2>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close modal"
          >
            ×
          </button>
        </div>

        <div className="modal-body">
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr) 230px',
              gap: '0.9rem',
              marginBottom: '1rem',
            }}
          >
            <div>
              <label htmlFor="topic-title-input" className="field-label">
                TOPIC TITLE
              </label>
              <input
                id="topic-title-input"
                type="text"
                className="input"
                maxLength={200}
                placeholder="e.g. Evaluating RandomX thread scaling on 16-core nodes"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={submitting}
                autoFocus
              />
            </div>
            <div>
              <label htmlFor="topic-category-select" className="field-label">
                FORUM BOARD
              </label>
              <select
                id="topic-category-select"
                className="select"
                value={categorySlug}
                onChange={(e) => setCategorySlug(e.target.value)}
                disabled={submitting}
              >
                {config.categories.map((cat) => (
                  <option key={cat.slug} value={cat.slug}>
                    {String(cat.order).padStart(2, '0')} · {cat.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <PostComposer
            value={content}
            onChange={setContent}
            onSubmit={handlePublish}
            submitLabel="PUBLISH TOPIC"
            submitting={submitting}
            error={error}
            memberPubkeys={memberPubkeys}
            postCountByAuthor={postCountByAuthor}
            currentUserPubkey={pubkey}
            disabled={!title.trim()}
          />
        </div>
      </div>
    </div>
  );
};
