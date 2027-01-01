import React, { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { NostrEvent } from '@scruple-talk/shared';
import {
  BLOSSOM_SERVER_LIST_KIND,
  BlossomUploadError,
  blossomServersFromEvent,
  buildBlossomServerListTemplate,
  resolveBlossomBaseUrl,
  uploadBlob,
  type BlossomBlobDescriptor,
} from '../lib/blossom-client';
import { useAuth } from '../state/AuthContext';
import { useConfig } from '../state/ConfigContext';
import { useRelay } from '../state/RelayContext';

export interface MediaUploaderHandle {
  uploadFiles: (files: FileList | File[]) => void;
  openPicker: () => void;
}

interface MediaUploaderProps {
  ref?: React.Ref<MediaUploaderHandle>;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  compact?: boolean;
  onUploadingChange?: (uploading: boolean) => void;
}

type AttachmentStatus = 'uploading' | 'done' | 'error';

interface Attachment {
  id: string;
  name: string;
  kind: 'image' | 'video';
  status: AttachmentStatus;
  progress: number;
  url?: string;
  error?: string;
  controller?: AbortController;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

function fileKind(file: File): 'image' | 'video' | null {
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('video/')) return 'video';
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'heic', 'heif'].includes(ext)) return 'image';
  if (['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv'].includes(ext)) return 'video';
  return null;
}

export const MediaUploader: React.FC<MediaUploaderProps> = ({
  ref,
  value,
  onChange,
  disabled = false,
  compact = false,
  onUploadingChange,
}) => {
  const { signer, pubkey } = useAuth();
  const { config } = useConfig();
  const { subscribe, publishEvent } = useRelay();

  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [uploaderError, setUploaderError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const valueRef = useRef(value);
  const serverListChecked = useRef(false);

  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  useEffect(() => {
    serverListChecked.current = false;
  }, [pubkey, config.blossomUrl]);

  useEffect(() => {
    onUploadingChange?.(attachments.some((attachment) => attachment.status === 'uploading'));
  }, [attachments, onUploadingChange]);

  const blossomUrl = config.blossomUrl?.trim() ?? '';
  const maxBytes = config.blossomUploadMaxBytes > 0 ? config.blossomUploadMaxBytes : 0;
  const canUpload = Boolean(signer && blossomUrl && !disabled);

  const appendUrl = useCallback(
    (url: string) => {
      const current = valueRef.current;
      if (current.split('\n').some((line) => line.trim() === url)) return;
      const separator = current.trim().length === 0 ? '' : current.endsWith('\n') ? '\n' : '\n\n';
      const next = `${current}${separator}${url}`;
      valueRef.current = next;
      onChange(next);
    },
    [onChange],
  );

  const removeUrl = useCallback(
    (url: string) => {
      const next = valueRef.current
        .split('\n')
        .filter((line) => line.trim() !== url)
        .join('\n')
        .replace(/\n{3,}/g, '\n\n');
      valueRef.current = next;
      onChange(next);
    },
    [onChange],
  );

  const ensureBlossomServerListed = useCallback(() => {
    if (!signer || !pubkey || !blossomUrl || serverListChecked.current) return;
    serverListChecked.current = true;

    const absoluteServerUrl = resolveBlossomBaseUrl(blossomUrl);
    const storageKey = `scruple-talk:blossom-list:${pubkey}:${absoluteServerUrl}`;
    try {
      if (window.sessionStorage.getItem(storageKey)) return;
    } catch {
      // Ignore private browsing storage errors.
    }

    let existing: NostrEvent | null = null;
    let finished = false;
    let unsubscribe: (() => void) | null = null;

    const finish = () => {
      if (finished) return;
      finished = true;
      unsubscribe?.();
      const servers = existing ? blossomServersFromEvent(existing) : [];
      if (!servers.includes(absoluteServerUrl)) {
        void publishEvent(
          buildBlossomServerListTemplate({
            blossomUrl: absoluteServerUrl,
            existingServers: servers,
          }),
        ).catch(() => {
          // Advertising the server list is best-effort; the upload already succeeded.
        });
      }
      try {
        window.sessionStorage.setItem(storageKey, '1');
      } catch {
        // Ignore.
      }
    };

    unsubscribe = subscribe(
      `blossom-list-${pubkey.slice(0, 12)}`,
      [{ kinds: [BLOSSOM_SERVER_LIST_KIND], authors: [pubkey], limit: 1 }],
      {
        onEvent: (event) => {
          existing = event;
        },
        onEose: finish,
        onClosed: finish,
      },
    );
    setTimeout(finish, 2500);
  }, [signer, pubkey, blossomUrl, subscribe, publishEvent]);

  const startUpload = useCallback(
    (file: File, attachmentId: string, controller: AbortController) => {
      if (!signer || !blossomUrl) return;
      void uploadBlob({
        signer,
        blossomUrl,
        file,
        maxBytes: maxBytes || undefined,
        signal: controller.signal,
        onProgress: (progress) => {
          setAttachments((prev) =>
            prev.map((attachment) =>
              attachment.id === attachmentId
                ? { ...attachment, progress: progress.fraction }
                : attachment,
            ),
          );
        },
      })
        .then((descriptor: BlossomBlobDescriptor) => {
          setAttachments((prev) =>
            prev.map((attachment) =>
              attachment.id === attachmentId
                ? { ...attachment, status: 'done', progress: 1, url: descriptor.url }
                : attachment,
            ),
          );
          appendUrl(descriptor.url);
          try {
            ensureBlossomServerListed();
          } catch {
            // Server-list advertising is best-effort.
          }
        })
        .catch((err: unknown) => {
          const reason = err instanceof BlossomUploadError ? err.reason : '';
          if (reason === 'aborted') {
            setAttachments((prev) => prev.filter((attachment) => attachment.id !== attachmentId));
            return;
          }
          setAttachments((prev) =>
            prev.map((attachment) =>
              attachment.id === attachmentId
                ? {
                    ...attachment,
                    status: 'error',
                    error: err instanceof Error ? err.message : 'Upload failed.',
                  }
                : attachment,
            ),
          );
        });
    },
    [signer, blossomUrl, maxBytes, appendUrl, ensureBlossomServerListed],
  );

  const uploadFiles = useCallback(
    (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      if (!signer) {
        setUploaderError('Sign in to attach images and videos.');
        return;
      }
      if (!blossomUrl) {
        setUploaderError('The Scruple Talk media server is not configured.');
        return;
      }

      setUploaderError(null);
      const accepted: Array<{ file: File; kind: 'image' | 'video' }> = [];
      for (const file of list) {
        const kind = fileKind(file);
        if (!kind) {
          setUploaderError(
            `Unsupported file type${file.name ? `: ${file.name}` : ''}. Attach images or videos only.`,
          );
          continue;
        }
        if (maxBytes > 0 && file.size > maxBytes) {
          setUploaderError(
            `${file.name} is ${formatBytes(file.size)}; the limit is ${formatBytes(maxBytes)}.`,
          );
          continue;
        }
        accepted.push({ file, kind });
      }

      for (const { file, kind } of accepted) {
        const id =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const controller = new AbortController();
        setAttachments((prev) => [
          ...prev,
          {
            id,
            name: file.name || 'media',
            kind,
            status: 'uploading',
            progress: 0,
            controller,
          },
        ]);
        startUpload(file, id, controller);
      }
    },
    [signer, blossomUrl, maxBytes, startUpload],
  );

  const openPicker = useCallback(() => {
    if (disabled || !canUpload) return;
    inputRef.current?.click();
  }, [disabled, canUpload]);

  useImperativeHandle(ref, () => ({ uploadFiles, openPicker }), [uploadFiles, openPicker]);

  const removeAttachment = useCallback(
    (attachment: Attachment) => {
      if (attachment.status === 'uploading') {
        attachment.controller?.abort();
        return;
      }
      if (attachment.url) removeUrl(attachment.url);
      setAttachments((prev) => prev.filter((item) => item.id !== attachment.id));
    },
    [removeUrl],
  );

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    if (disabled || !canUpload) return;
    uploadFiles(event.dataTransfer.files);
  };

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (disabled || !canUpload) return;
    setDragActive(true);
  };

  const handleDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
  };

  const maxLabel = useMemo(
    () => (maxBytes > 0 ? formatBytes(maxBytes) : 'server limit'),
    [maxBytes],
  );

  if (compact) {
    return (
      <div className={`media-uploader-compact ${attachments.length > 0 || uploaderError ? 'has-content' : ''}`}>
        <input
          ref={inputRef}
          type="file"
          accept="image/*,video/*"
          multiple
          hidden
          onChange={(event) => {
            if (event.target.files) uploadFiles(event.target.files);
            event.target.value = '';
          }}
        />
        {uploaderError && (
          <div className="callout media-uploader-error" role="alert">
            {uploaderError}
          </div>
        )}
        {attachments.length > 0 && (
          <ul className="media-attachment-list">
            {attachments.map((attachment) => (
              <li key={attachment.id} className={`media-attachment media-attachment-${attachment.status}`}>
                <div className="media-attachment-thumb">
                  {attachment.url && attachment.kind === 'image' ? (
                    <img src={attachment.url} alt={attachment.name} loading="lazy" referrerPolicy="no-referrer" />
                  ) : (
                    <span className="media-attachment-kind">
                      {attachment.kind === 'video' ? 'VIDEO' : 'IMAGE'}
                    </span>
                  )}
                </div>
                <div className="media-attachment-body">
                  <div className="media-attachment-name">{attachment.name}</div>
                  {attachment.status === 'uploading' && (
                    <>
                      <div className="media-upload-progress">
                        <span
                          className="media-upload-progress-bar"
                          style={{ width: `${Math.round(attachment.progress * 100)}%` }}
                        />
                      </div>
                      <div className="media-attachment-meta">
                        UPLOADING {Math.round(attachment.progress * 100)}%
                      </div>
                    </>
                  )}
                  {attachment.status === 'done' && attachment.url && (
                    <div className="media-attachment-meta">
                      <span className="badge badge-olive">ATTACHED</span>
                      <a
                        href={attachment.url}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        className="content-link media-attachment-link"
                      >
                        OPEN ↗
                      </a>
                    </div>
                  )}
                  {attachment.status === 'error' && (
                    <div className="media-attachment-meta media-attachment-error">
                      {attachment.error ?? 'Upload failed.'}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="media-attachment-remove"
                  onClick={() => removeAttachment(attachment)}
                  title={attachment.status === 'uploading' ? 'Cancel upload' : 'Remove attachment'}
                  aria-label={attachment.status === 'uploading' ? 'Cancel upload' : 'Remove attachment'}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div
      className={`media-uploader ${dragActive ? 'drag-active' : ''} ${disabled ? 'disabled' : ''}`}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
    >
      <div className="media-uploader-head">
        <button
          type="button"
          className="btn btn-xs btn-subtle media-attach-btn"
          onClick={() => inputRef.current?.click()}
          disabled={disabled || !canUpload}
        >
          + ATTACH IMAGE / VIDEO
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="image/*,video/*"
          multiple
          hidden
          onChange={(event) => {
            if (event.target.files) uploadFiles(event.target.files);
            event.target.value = '';
          }}
        />
        <span className="media-uploader-hint">
          {!signer
            ? 'SIGN IN TO ATTACH MEDIA'
            : !blossomUrl
              ? 'MEDIA SERVER DISABLED'
              : `DROP FILES OR PASTE AN IMAGE · MAX ${maxLabel.toUpperCase()}`}
        </span>
      </div>

      {uploaderError && (
        <div className="callout media-uploader-error" role="alert">
          {uploaderError}
        </div>
      )}

      {attachments.length > 0 && (
        <ul className="media-attachment-list">
          {attachments.map((attachment) => (
            <li key={attachment.id} className={`media-attachment media-attachment-${attachment.status}`}>
              <div className="media-attachment-thumb">
                {attachment.url && attachment.kind === 'image' ? (
                  <img src={attachment.url} alt={attachment.name} loading="lazy" referrerPolicy="no-referrer" />
                ) : (
                  <span className="media-attachment-kind">
                    {attachment.kind === 'video' ? 'VIDEO' : 'IMAGE'}
                  </span>
                )}
              </div>
              <div className="media-attachment-body">
                <div className="media-attachment-name">{attachment.name}</div>
                {attachment.status === 'uploading' && (
                  <>
                    <div className="media-upload-progress">
                      <span
                        className="media-upload-progress-bar"
                        style={{ width: `${Math.round(attachment.progress * 100)}%` }}
                      />
                    </div>
                    <div className="media-attachment-meta">
                      UPLOADING {Math.round(attachment.progress * 100)}%
                    </div>
                  </>
                )}
                {attachment.status === 'done' && attachment.url && (
                  <div className="media-attachment-meta">
                    <span className="badge badge-olive">ATTACHED</span>
                    <a
                      href={attachment.url}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="content-link media-attachment-link"
                    >
                      OPEN ↗
                    </a>
                  </div>
                )}
                {attachment.status === 'error' && (
                  <div className="media-attachment-meta media-attachment-error">
                    {attachment.error ?? 'Upload failed.'}
                  </div>
                )}
              </div>
              <button
                type="button"
                className="media-attachment-remove"
                onClick={() => removeAttachment(attachment)}
                title={attachment.status === 'uploading' ? 'Cancel upload' : 'Remove attachment'}
                aria-label={attachment.status === 'uploading' ? 'Cancel upload' : 'Remove attachment'}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
