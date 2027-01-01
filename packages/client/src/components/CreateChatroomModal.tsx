import React, { useEffect, useState, type FormEvent } from 'react';
import { isValidGroupId, slugifyGroupId } from '@scruple-talk/shared';
import { useChatrooms } from '../state/ChatroomsContext';

export interface CreateChatroomModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (groupId: string) => void;
}

export const CreateChatroomModal: React.FC<CreateChatroomModalProps> = ({
  open,
  onClose,
  onCreated,
}) => {
  const { isAdmin, roomsById, createChatroom } = useChatrooms();

  const [name, setName] = useState('');
  const [groupId, setGroupId] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [about, setAbout] = useState('');
  const [picture, setPicture] = useState('');
  const [isPrivate, setIsPrivate] = useState(false);
  const [isRestricted, setIsRestricted] = useState(false);
  const [isClosed, setIsClosed] = useState(false);
  const [isHidden, setIsHidden] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setName('');
      setGroupId('');
      setSlugTouched(false);
      setAbout('');
      setPicture('');
      setIsPrivate(false);
      setIsRestricted(false);
      setIsClosed(false);
      setIsHidden(false);
      setError(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open || !isAdmin) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, isAdmin, submitting, onClose]);

  if (!open || !isAdmin) return null;

  const trimmedSlug = groupId.trim().toLowerCase();
  const slugValid = isValidGroupId(trimmedSlug);
  const slugExists = slugValid && roomsById.has(trimmedSlug);

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (!slugTouched) {
      setGroupId(slugifyGroupId(nextName));
    }
    if (error) setError(null);
  };

  const handleSlugChange = (nextSlug: string) => {
    setSlugTouched(true);
    setGroupId(nextSlug.toLowerCase().replace(/[^a-z0-9_-]/g, ''));
    if (error) setError(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setError('Enter a chatroom name.');
      return;
    }
    if (!isValidGroupId(trimmedSlug)) {
      setError('Room ID must be 1–64 lowercase letters, numbers, hyphens, or underscores.');
      return;
    }
    if (slugExists) {
      setError(`Chatroom "#${trimmedSlug}" already exists.`);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      await createChatroom({
        groupId: trimmedSlug,
        name: cleanName,
        about: about.trim(),
        picture: picture.trim(),
        isPrivate,
        isRestricted,
        isClosed,
        isHidden,
      });
      onClose();
      onCreated(trimmedSlug);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create chatroom.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-chatroom-title"
      data-testid="create-chatroom-modal"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div className="modal-dialog modal-dialog-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div className="eyebrow" style={{ marginBottom: '0.35rem' }}>
              KIND 9007 · ADMIN-ONLY NIP-29 GROUP
            </div>
            <h2 id="create-chatroom-title" className="modal-title">
              Create a new chatroom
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

        <form className="modal-body" onSubmit={handleSubmit}>
          <div className="chatroom-form-grid">
            <div>
              <label htmlFor="create-room-name" className="field-label">
                CHATROOM NAME
              </label>
              <input
                id="create-room-name"
                data-testid="create-room-name-input"
                type="text"
                className="input"
                maxLength={80}
                placeholder="e.g. Mining & Hardware"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                disabled={submitting}
                autoFocus
              />
            </div>

            <div>
              <label htmlFor="create-room-slug" className="field-label">
                ROOM ID (SLUG / H-TAG)
              </label>
              <input
                id="create-room-slug"
                data-testid="create-room-slug-input"
                type="text"
                className="input input-mono"
                maxLength={64}
                placeholder="mining-hardware"
                value={groupId}
                onChange={(e) => handleSlugChange(e.target.value)}
                disabled={submitting}
              />
              {groupId.length > 0 && !slugValid && (
                <div className="chatroom-field-hint chatroom-field-error">
                  Lowercase a–z, 0–9, hyphen, underscore (1–64 chars).
                </div>
              )}
              {slugExists && (
                <div className="chatroom-field-hint chatroom-field-error">
                  A chatroom with ID &ldquo;{trimmedSlug}&rdquo; already exists.
                </div>
              )}
            </div>
          </div>

          <div className="chatroom-form-field">
            <label htmlFor="create-room-about" className="field-label">
              DESCRIPTION (ABOUT)
            </label>
            <textarea
              id="create-room-about"
              data-testid="create-room-about-input"
              className="textarea chatroom-textarea-sm"
              rows={3}
              maxLength={400}
              placeholder="Topic scope, guidelines, or purpose of this room…"
              value={about}
              onChange={(e) => setAbout(e.target.value)}
              disabled={submitting}
            />
          </div>

          <div className="chatroom-form-field">
            <label htmlFor="create-room-picture" className="field-label">
              PICTURE URL (OPTIONAL)
            </label>
            <input
              id="create-room-picture"
              type="url"
              className="input input-mono"
              placeholder="https://example.com/room-icon.png"
              value={picture}
              onChange={(e) => setPicture(e.target.value)}
              disabled={submitting}
            />
          </div>

          <fieldset className="chatroom-flags-fieldset">
            <legend className="field-label">NIP-29 ACCESS &amp; VISIBILITY FLAGS</legend>
            <div className="chatroom-flags-grid">
              <label className="chatroom-flag-card">
                <input
                  type="checkbox"
                  data-testid="create-room-private-toggle"
                  checked={isPrivate}
                  onChange={(e) => setIsPrivate(e.target.checked)}
                  disabled={submitting}
                />
                <span>
                  <strong className="mono-label">PRIVATE</strong>
                  <span className="chatroom-flag-desc">
                    Only members and admins can read messages.
                  </span>
                </span>
              </label>

              <label className="chatroom-flag-card">
                <input
                  type="checkbox"
                  data-testid="create-room-restricted-toggle"
                  checked={isRestricted}
                  onChange={(e) => setIsRestricted(e.target.checked)}
                  disabled={submitting}
                />
                <span>
                  <strong className="mono-label">RESTRICTED</strong>
                  <span className="chatroom-flag-desc">
                    Only approved members and admins can post messages.
                  </span>
                </span>
              </label>

              <label className="chatroom-flag-card">
                <input
                  type="checkbox"
                  data-testid="create-room-closed-toggle"
                  checked={isClosed}
                  onChange={(e) => setIsClosed(e.target.checked)}
                  disabled={submitting}
                />
                <span>
                  <strong className="mono-label">CLOSED</strong>
                  <span className="chatroom-flag-desc">
                    Joining requires an invite code or admin approval.
                  </span>
                </span>
              </label>

              <label className="chatroom-flag-card">
                <input
                  type="checkbox"
                  data-testid="create-room-hidden-toggle"
                  checked={isHidden}
                  onChange={(e) => setIsHidden(e.target.checked)}
                  disabled={submitting}
                />
                <span>
                  <strong className="mono-label">HIDDEN</strong>
                  <span className="chatroom-flag-desc">
                    Hidden from non-member chatroom directory listings.
                  </span>
                </span>
              </label>
            </div>
          </fieldset>

          {error && (
            <div className="callout" style={{ marginTop: '0.85rem' }} role="alert">
              {error}
            </div>
          )}

          <div className="chatroom-modal-footer">
            <span className="badge badge-olive">NIP-70 [&quot;-&quot;] · RELAY ADMIN</span>
            <div className="chatroom-modal-actions">
              <button
                type="button"
                className="btn btn-subtle btn-sm"
                onClick={onClose}
                disabled={submitting}
              >
                CANCEL
              </button>
              <button
                type="submit"
                className="btn btn-sm"
                data-testid="create-room-submit-btn"
                disabled={submitting || !name.trim() || !slugValid || slugExists}
              >
                {submitting ? 'CREATING…' : 'CREATE CHATROOM →'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
