import React, { useEffect } from 'react';

interface ImageLightboxProps {
  url: string | null;
  alt?: string;
  onClose: () => void;
}

export const ImageLightbox: React.FC<ImageLightboxProps> = ({ url, alt, onClose }) => {
  useEffect(() => {
    if (!url) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [url, onClose]);

  if (!url) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Image preview"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', alignItems: 'flex-end' }}
      >
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="btn btn-sm"
            style={{ borderColor: '#faf7ef' }}
          >
            OPEN ORIGINAL <span className="arrow">↗</span>
          </a>
          <button type="button" className="btn btn-sm" onClick={onClose} style={{ borderColor: '#faf7ef' }}>
            CLOSE ×
          </button>
        </div>
        <img
          src={url}
          alt={alt || 'Embedded forum image'}
          className="lightbox-img"
          referrerPolicy="no-referrer"
        />
      </div>
    </div>
  );
};
