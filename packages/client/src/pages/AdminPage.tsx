import React, { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  COMMUNITY_AD_BADGE_PRESETS,
  COMMUNITY_AD_LIMITS,
  DEFAULT_COMMUNITY_AD_SETTINGS,
  isSafeAdImageUrl,
  isSafeAdTargetUrl,
  type AdminAdsSummaryDTO,
  type AdminCommunityAdDTO,
  type CommunityAdLayout,
  type CommunityAdRotationMode,
  type CommunityAdSettingsDTO,
  type CommunityAdStatus,
} from '@scruple-talk/shared';
import { CommunityAdSlot } from '../components/CommunityAdBanner';
import {
  AdminAdsApiError,
  createAdminAd,
  deleteAdminAd,
  fetchAdminAds,
  reorderAdminAds,
  updateAdminAd,
  updateAdminAdSettings,
} from '../lib/ads-client';
import { BlossomUploadError, uploadBlob } from '../lib/blossom-client';
import { formatCount, formatExactTimestamp } from '../lib/format';
import { useOptionalAds } from '../state/AdsContext';
import { useAuth } from '../state/AuthContext';
import { useConfig } from '../state/ConfigContext';

export interface AdminPageProps {
  onNavigate: (path: string) => void;
  onOpenAuth: () => void;
}

interface AdFormState {
  title: string;
  tagline: string;
  badge: string;
  targetUrl: string;
  imageUrl: string;
  layout: CommunityAdLayout;
  active: boolean;
  weight: number;
  startsAtLocal: string;
  endsAtLocal: string;
}

const EMPTY_FORM: AdFormState = {
  title: '',
  tagline: '',
  badge: COMMUNITY_AD_LIMITS.defaultBadge,
  targetUrl: '',
  imageUrl: '',
  layout: 'card',
  active: true,
  weight: 1,
  startsAtLocal: '',
  endsAtLocal: '',
};

function epochToLocalDatetimeInput(epochSec: number | null): string {
  if (epochSec === null || !Number.isFinite(epochSec)) return '';
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function localDatetimeInputToEpoch(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.floor(ms / 1000);
}

function formatCtr(impressions: number, clicks: number): string {
  if (impressions <= 0) return '0.0%';
  return `${((clicks / impressions) * 100).toFixed(1)}%`;
}

function statusBadgeInfo(status: CommunityAdStatus): { label: string; cls: string } {
  switch (status) {
    case 'live':
      return { label: 'LIVE', cls: 'badge-olive' };
    case 'paused':
      return { label: 'PAUSED', cls: 'badge-neutral' };
    case 'scheduled':
      return { label: 'SCHEDULED', cls: 'badge-gold' };
    case 'expired':
      return { label: 'EXPIRED', cls: 'badge-rust' };
  }
}

export const AdminPage: React.FC<AdminPageProps> = ({ onNavigate, onOpenAuth }) => {
  const { pubkey, signer } = useAuth();
  const { config } = useConfig();
  const adsCtx = useOptionalAds();

  const normalizedPubkey = pubkey ? pubkey.trim().toLowerCase() : null;
  const isAdmin = Boolean(
    normalizedPubkey &&
      config.adminPubkeys?.some((pk) => pk.trim().toLowerCase() === normalizedPubkey),
  );

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ads, setAds] = useState<AdminCommunityAdDTO[]>([]);
  const [settings, setSettings] = useState<CommunityAdSettingsDTO>(DEFAULT_COMMUNITY_AD_SETTINGS);
  const [summary, setSummary] = useState<AdminAdsSummaryDTO>({
    totalAds: 0,
    liveAds: 0,
    pausedAds: 0,
    scheduledAds: 0,
    expiredAds: 0,
    totalImpressions: 0,
    totalClicks: 0,
  });

  // Settings draft
  const [settingsDraft, setSettingsDraft] = useState<CommunityAdSettingsDTO>(
    DEFAULT_COMMUNITY_AD_SETTINGS,
  );
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsMessage, setSettingsMessage] = useState<string | null>(null);

  // Create / Edit Ad form
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<AdFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Blossom image upload
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Row-level busy/delete confirm states
  const [busyAdId, setBusyAdId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadAdminAds = useCallback(async () => {
    if (!isAdmin || !normalizedPubkey) return;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await fetchAdminAds(signer, normalizedPubkey);
      setAds(data.ads);
      setSettings(data.settings);
      setSettingsDraft(data.settings);
      setSummary(data.summary);
    } catch (err) {
      if (err instanceof AdminAdsApiError) {
        setLoadError(err.message);
      } else {
        setLoadError(err instanceof Error ? err.message : 'Failed to load admin ads.');
      }
    } finally {
      setLoading(false);
    }
  }, [isAdmin, normalizedPubkey, signer]);

  useEffect(() => {
    if (!isAdmin || !normalizedPubkey) return;
    void loadAdminAds();
  }, [isAdmin, normalizedPubkey, loadAdminAds]);

  const syncAll = useCallback(async () => {
    await Promise.all([loadAdminAds(), adsCtx?.refreshPublicAds() ?? Promise.resolve()]);
  }, [loadAdminAds, adsCtx]);

  const settingsDirty =
    settingsDraft.enabled !== settings.enabled ||
    settingsDraft.rotationIntervalSeconds !== settings.rotationIntervalSeconds ||
    settingsDraft.rotationMode !== settings.rotationMode;

  const handleSaveSettings = async (e: FormEvent) => {
    e.preventDefault();
    if (!normalizedPubkey) return;
    setSavingSettings(true);
    setSettingsMessage(null);
    setActionError(null);
    try {
      const updated = await updateAdminAdSettings(signer, normalizedPubkey, settingsDraft);
      setSettings(updated);
      setSettingsDraft(updated);
      setSettingsMessage('Display settings saved.');
      await adsCtx?.refreshPublicAds();
      setTimeout(() => setSettingsMessage(null), 2400);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to save settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleQuickToggleEnabled = async () => {
    if (!normalizedPubkey) return;
    setSavingSettings(true);
    setActionError(null);
    try {
      const next = !settings.enabled;
      const updated = await updateAdminAdSettings(signer, normalizedPubkey, { enabled: next });
      setSettings(updated);
      setSettingsDraft(updated);
      setSettingsMessage(next ? 'Header ad slot enabled.' : 'Header ad slot paused.');
      await adsCtx?.refreshPublicAds();
      setTimeout(() => setSettingsMessage(null), 2400);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to toggle ad slot.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleStartEdit = (ad: AdminCommunityAdDTO) => {
    setEditingId(ad.id);
    setForm({
      title: ad.title,
      tagline: ad.tagline,
      badge: ad.badge,
      targetUrl: ad.targetUrl,
      imageUrl: ad.imageUrl,
      layout: ad.layout,
      active: ad.active,
      weight: ad.weight,
      startsAtLocal: epochToLocalDatetimeInput(ad.startsAt),
      endsAtLocal: epochToLocalDatetimeInput(ad.endsAt),
    });
    setFormError(null);
    setFormSuccess(null);
    setUploadError(null);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleResetForm = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setUploadError(null);
  };

  const handleUploadImageFile = async (file: File) => {
    if (!signer || !config.blossomUrl) {
      setUploadError('Blossom media upload is unavailable. Paste an https:// image URL instead.');
      return;
    }
    if (!file.type.startsWith('image/')) {
      setUploadError('Please choose an image file (PNG, JPG, WebP, GIF, or SVG).');
      return;
    }
    setUploadingImage(true);
    setUploadProgress(0);
    setUploadError(null);
    try {
      const descriptor = await uploadBlob({
        signer,
        blossomUrl: config.blossomUrl,
        file,
        maxBytes: config.blossomUploadMaxBytes || undefined,
        onProgress: (p) => setUploadProgress(Math.round(p.fraction * 100)),
      });
      setForm((prev) => ({ ...prev, imageUrl: descriptor.url }));
    } catch (err) {
      if (err instanceof BlossomUploadError) {
        setUploadError(err.message);
      } else {
        setUploadError(err instanceof Error ? err.message : 'Image upload failed.');
      }
    } finally {
      setUploadingImage(false);
    }
  };

  const handleSubmitAd = async (e: FormEvent) => {
    e.preventDefault();
    if (!normalizedPubkey) return;
    setFormError(null);
    setFormSuccess(null);

    const title = form.title.trim();
    const tagline = form.tagline.trim();
    const badge = form.badge.trim() || COMMUNITY_AD_LIMITS.defaultBadge;
    const targetUrl = form.targetUrl.trim();
    const imageUrl = form.imageUrl.trim();

    if (!title) {
      setFormError('Project title is required.');
      return;
    }
    if (!isSafeAdTargetUrl(targetUrl)) {
      setFormError('Destination URL must start with https://, http://, or a relative / path.');
      return;
    }
    if (!isSafeAdImageUrl(imageUrl)) {
      setFormError('Image URL must be empty or a valid https://, http://, or /media/... URL.');
      return;
    }
    if (form.layout === 'banner' && !imageUrl) {
      setFormError('Banner layout requires an uploaded banner image or image URL.');
      return;
    }

    const startsAt = localDatetimeInputToEpoch(form.startsAtLocal);
    const endsAt = localDatetimeInputToEpoch(form.endsAtLocal);
    if (startsAt !== null && endsAt !== null && endsAt < startsAt) {
      setFormError('Schedule end date must be after start date.');
      return;
    }

    setSubmitting(true);
    try {
      const payload = {
        title,
        tagline,
        badge,
        targetUrl,
        imageUrl,
        layout: form.layout,
        active: form.active,
        weight: form.weight,
        startsAt,
        endsAt,
      };
      if (editingId) {
        await updateAdminAd(signer, normalizedPubkey, editingId, payload);
        setFormSuccess(`Updated "${title}".`);
      } else {
        await createAdminAd(signer, normalizedPubkey, payload);
        setFormSuccess(`Added "${title}" to the community ad rotation.`);
      }
      setEditingId(null);
      setForm(EMPTY_FORM);
      await syncAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save community ad.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleAdActive = async (ad: AdminCommunityAdDTO) => {
    if (!normalizedPubkey) return;
    setBusyAdId(ad.id);
    setActionError(null);
    try {
      await updateAdminAd(signer, normalizedPubkey, ad.id, { active: !ad.active });
      await syncAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to update ad status.');
    } finally {
      setBusyAdId(null);
    }
  };

  const handleResetAdStats = async (ad: AdminCommunityAdDTO) => {
    if (!normalizedPubkey) return;
    setBusyAdId(ad.id);
    setActionError(null);
    try {
      await updateAdminAd(signer, normalizedPubkey, ad.id, { resetStats: true });
      await syncAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to reset ad counters.');
    } finally {
      setBusyAdId(null);
    }
  };

  const handleMoveAd = async (index: number, delta: -1 | 1) => {
    if (!normalizedPubkey) return;
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= ads.length) return;
    const nextOrder = ads.map((a) => a.id);
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(targetIdx, 0, moved);

    setBusyAdId(moved);
    setActionError(null);
    try {
      const updated = await reorderAdminAds(signer, normalizedPubkey, nextOrder);
      setAds(updated);
      await adsCtx?.refreshPublicAds();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to reorder ads.');
    } finally {
      setBusyAdId(null);
    }
  };

  const handleDeleteAd = async (ad: AdminCommunityAdDTO) => {
    if (!normalizedPubkey) return;
    setBusyAdId(ad.id);
    setActionError(null);
    try {
      await deleteAdminAd(signer, normalizedPubkey, ad.id);
      if (editingId === ad.id) {
        handleResetForm();
      }
      setConfirmDeleteId(null);
      await syncAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete ad.');
    } finally {
      setBusyAdId(null);
    }
  };

  const previewAd = useMemo(() => {
    const hasDraftInput =
      form.title.trim().length > 0 ||
      form.tagline.trim().length > 0 ||
      form.imageUrl.trim().length > 0 ||
      form.targetUrl.trim().length > 0;

    if (hasDraftInput) {
      return {
        id: editingId ?? 'draft-preview',
        title: form.title.trim() || 'Scruple Community Project',
        tagline: form.tagline.trim() || 'Your project tagline appears here in the top-right header.',
        badge: form.badge.trim() || COMMUNITY_AD_LIMITS.defaultBadge,
        targetUrl: form.targetUrl.trim() || 'https://scruple.money',
        imageUrl: form.imageUrl.trim(),
        layout: form.layout,
      };
    }

    const firstLive = ads.find((a) => a.status === 'live') ?? ads[0];
    if (firstLive) {
      return firstLive;
    }

    return {
      id: 'sample-preview',
      title: 'Scruple Explorer — Live Chain & Mempool',
      tagline: 'Community-built RandomX block inspector and address tracker.',
      badge: 'EXPLORER',
      targetUrl: 'https://scruple.money',
      imageUrl: '',
      layout: 'card' as CommunityAdLayout,
    };
  }, [form, editingId, ads]);

  // Gate 1: Not signed in
  if (!normalizedPubkey) {
    return (
      <div className="container page-section" data-testid="admin-auth-gate">
        <div className="panel-elevated admin-gate-card">
          <span className="sec-index">ADMIN CONSOLE</span>
          <h1 className="display admin-gate-title">Relay Admin Sign-In Required</h1>
          <p className="muted" style={{ maxWidth: '48ch' }}>
            Sign in with a configured relay admin Nostr key to manage rotating community project ads
            and display settings.
          </p>
          <div style={{ display: 'flex', gap: '0.65rem', flexWrap: 'wrap', marginTop: '1rem' }}>
            <button type="button" className="btn btn-sm" onClick={onOpenAuth}>
              SIGN IN WITH NOSTR
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onNavigate('/')}>
              ← BACK TO FORUMS
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Gate 2: Signed in, not a configured admin
  if (!isAdmin) {
    return (
      <div className="container page-section" data-testid="admin-forbidden-gate">
        <div className="panel-elevated admin-gate-card">
          <span className="sec-index">ACCESS RESTRICTED</span>
          <h1 className="display admin-gate-title">Admin Privileges Required</h1>
          <p className="muted" style={{ maxWidth: '50ch' }}>
            Your active Nostr identity is not listed in the relay&apos;s administrator keys. Only
            configured relay admins can access the Scruple Talk admin area.
          </p>
          <div style={{ marginTop: '1rem' }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onNavigate('/')}>
              ← RETURN TO FORUMS
            </button>
          </div>
        </div>
      </div>
    );
  }

  const blossomAvailable = Boolean(signer && config.blossomUrl);

  return (
    <div className="container page-section admin-page" data-testid="admin-page">
      <div className="admin-page-head">
        <div className="admin-page-title-block">
          <div className="sec-head-left">
            <span className="sec-index">ADMIN CONSOLE / COMMUNITY SPOTLIGHT</span>
            <h1 className="sec-title">Community Project Ads</h1>
          </div>
          <p className="admin-page-sub">
            Curate rotating community projects displayed to the right of forum page titles. Changes
            go live immediately.
          </p>
        </div>

        <div className="admin-head-actions">
          <button
            type="button"
            className={`btn btn-sm ${settings.enabled ? 'btn-subtle' : ''}`}
            data-testid="admin-master-toggle-btn"
            disabled={savingSettings}
            onClick={() => void handleQuickToggleEnabled()}
          >
            <span
              className={`status-dot ${settings.enabled ? 'status-dot-olive' : 'status-dot-rust'}`}
            />
            {settings.enabled ? 'HEADER SLOT: LIVE' : 'HEADER SLOT: PAUSED'}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={loading}
            onClick={() => void loadAdminAds()}
          >
            {loading ? 'REFRESHING…' : 'REFRESH ↻'}
          </button>
        </div>
      </div>

      {/* Summary KPI Ledger */}
      <div className="admin-kpi-grid" data-testid="admin-kpi-grid">
        <div className="admin-kpi-card">
          <span className="mono-micro muted">LIVE IN ROTATION</span>
          <strong className="admin-kpi-val tabular">
            {formatCount(summary.liveAds)}
            <span className="admin-kpi-sub"> / {formatCount(summary.totalAds)} total</span>
          </strong>
        </div>
        <div className="admin-kpi-card">
          <span className="mono-micro muted">IMPRESSIONS</span>
          <strong className="admin-kpi-val tabular">{formatCount(summary.totalImpressions)}</strong>
        </div>
        <div className="admin-kpi-card">
          <span className="mono-micro muted">CLICKS</span>
          <strong className="admin-kpi-val tabular">{formatCount(summary.totalClicks)}</strong>
        </div>
        <div className="admin-kpi-card">
          <span className="mono-micro muted">AVG CLICK RATE</span>
          <strong className="admin-kpi-val tabular">
            {formatCtr(summary.totalImpressions, summary.totalClicks)}
          </strong>
        </div>
      </div>

      {(loadError || actionError) && (
        <div className="callout admin-alert" role="alert" data-testid="admin-error-callout">
          <span>{loadError || actionError}</span>
          {loadError && (
            <button type="button" className="btn btn-xs btn-subtle" onClick={() => void loadAdminAds()}>
              RETRY ↻
            </button>
          )}
        </div>
      )}

      {/* Global Rotation Settings Bar */}
      <form
        className="panel-elevated admin-settings-bar"
        data-testid="admin-settings-form"
        onSubmit={(e) => void handleSaveSettings(e)}
      >
        <div className="admin-settings-fields">
          <label className="admin-inline-field">
            <span className="mono-micro muted">ROTATION MODE</span>
            <select
              className="input admin-select"
              data-testid="admin-rotation-mode-select"
              value={settingsDraft.rotationMode}
              onChange={(e) =>
                setSettingsDraft((prev) => ({
                  ...prev,
                  rotationMode: e.target.value as CommunityAdRotationMode,
                }))
              }
            >
              <option value="weighted">Weighted (by priority weight)</option>
              <option value="sequential">Sequential (fixed order)</option>
              <option value="random">Random (equal chance)</option>
            </select>
          </label>

          <label className="admin-inline-field">
            <span className="mono-micro muted">INTERVAL (SECONDS)</span>
            <input
              type="number"
              className="input admin-num-input tabular"
              data-testid="admin-rotation-interval-input"
              min={COMMUNITY_AD_LIMITS.minRotationSeconds}
              max={COMMUNITY_AD_LIMITS.maxRotationSeconds}
              value={settingsDraft.rotationIntervalSeconds}
              onChange={(e) =>
                setSettingsDraft((prev) => ({
                  ...prev,
                  rotationIntervalSeconds: Math.max(
                    COMMUNITY_AD_LIMITS.minRotationSeconds,
                    Math.min(
                      COMMUNITY_AD_LIMITS.maxRotationSeconds,
                      Number.parseInt(e.target.value || '12', 10) || 12,
                    ),
                  ),
                }))
              }
            />
          </label>

          <label className="admin-checkbox-inline">
            <input
              type="checkbox"
              checked={settingsDraft.enabled}
              onChange={(e) =>
                setSettingsDraft((prev) => ({ ...prev, enabled: e.target.checked }))
              }
            />
            <span className="mono-micro">SHOW HEADER AD SLOT</span>
          </label>
        </div>

        <div className="admin-settings-actions">
          {settingsMessage && (
            <span className="mono-micro" style={{ color: 'var(--olive)' }}>
              ✓ {settingsMessage}
            </span>
          )}
          <button
            type="submit"
            className="btn btn-sm"
            data-testid="admin-save-settings-btn"
            disabled={savingSettings || !settingsDirty}
          >
            {savingSettings ? 'SAVING…' : 'SAVE SETTINGS'}
          </button>
        </div>
      </form>

      {/* Live Header Slot WYSIWYG Preview */}
      <div className="panel-elevated admin-preview-panel" data-testid="admin-live-preview">
        <div className="admin-preview-head">
          <span className="mono-micro muted">
            LIVE PAGE HEADER PREVIEW{' '}
            {editingId ? '· EDITING AD' : form.title.trim() ? '· DRAFT' : '· ACTIVE SLOT'}
          </span>
          <span className="mono-micro muted">420 × 64 px SLOT · PAUSES ON HOVER</span>
        </div>
        <div className="admin-preview-stage">
          <div className="admin-preview-chrome">
            <span className="mono-micro muted">PAGE TITLE · RIGHT SLOT</span>
            <CommunityAdSlot ad={previewAd} preview />
          </div>
        </div>
      </div>

      {/* Main Two-Column Workspace: Editor + Ads Roster */}
      <div className="admin-workspace-grid">
        {/* Left: Create / Edit Ad Editor */}
        <section className="panel-elevated admin-editor-panel" aria-label="Community ad editor">
          <div className="admin-panel-head">
            <div>
              <span className="mono-micro muted">{editingId ? 'EDIT EXISTING AD' : 'NEW AD'}</span>
              <h2 className="admin-panel-title">
                {editingId ? 'Edit Community Project' : 'Add Community Project'}
              </h2>
            </div>
            {editingId && (
              <button type="button" className="btn btn-xs btn-ghost" onClick={handleResetForm}>
                CANCEL EDIT ×
              </button>
            )}
          </div>

          <form
            className="admin-ad-form"
            data-testid="admin-ad-form"
            onSubmit={(e) => void handleSubmitAd(e)}
          >
            {/* Layout Selector */}
            <div className="admin-field">
              <span className="mono-micro muted">CREATIVE FORMAT</span>
              <div className="admin-layout-toggle" role="radiogroup" aria-label="Ad format">
                <button
                  type="button"
                  role="radio"
                  aria-checked={form.layout === 'card'}
                  className={`admin-seg-btn ${form.layout === 'card' ? 'active' : ''}`}
                  data-testid="admin-layout-card"
                  onClick={() => setForm((prev) => ({ ...prev, layout: 'card' }))}
                >
                  EDITORIAL CARD
                  <span className="admin-seg-hint">Title + tagline + optional icon</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={form.layout === 'banner'}
                  className={`admin-seg-btn ${form.layout === 'banner' ? 'active' : ''}`}
                  data-testid="admin-layout-banner"
                  onClick={() => setForm((prev) => ({ ...prev, layout: 'banner' }))}
                >
                  IMAGE BANNER
                  <span className="admin-seg-hint">Full 468×60 / wide graphic</span>
                </button>
              </div>
            </div>

            <label className="admin-field">
              <span className="admin-field-label">
                <span className="mono-micro muted">PROJECT TITLE *</span>
                <span className="mono-micro muted tabular">
                  {form.title.length}/{COMMUNITY_AD_LIMITS.maxTitleLength}
                </span>
              </span>
              <input
                type="text"
                className="input"
                data-testid="admin-ad-title-input"
                required
                maxLength={COMMUNITY_AD_LIMITS.maxTitleLength}
                placeholder="e.g. Scruple Explorer — Live RandomX Chain Inspector"
                value={form.title}
                onChange={(e) => setForm((prev) => ({ ...prev, title: e.target.value }))}
              />
            </label>

            <label className="admin-field">
              <span className="admin-field-label">
                <span className="mono-micro muted">TAGLINE</span>
                <span className="mono-micro muted tabular">
                  {form.tagline.length}/{COMMUNITY_AD_LIMITS.maxTaglineLength}
                </span>
              </span>
              <input
                type="text"
                className="input"
                data-testid="admin-ad-tagline-input"
                maxLength={COMMUNITY_AD_LIMITS.maxTaglineLength}
                placeholder="Short one-line pitch shown beneath the title"
                value={form.tagline}
                onChange={(e) => setForm((prev) => ({ ...prev, tagline: e.target.value }))}
              />
            </label>

            <div className="admin-field">
              <span className="admin-field-label">
                <span className="mono-micro muted">CATEGORY BADGE</span>
                <span className="mono-micro muted tabular">
                  {form.badge.length}/{COMMUNITY_AD_LIMITS.maxBadgeLength}
                </span>
              </span>
              <input
                type="text"
                className="input"
                data-testid="admin-ad-badge-input"
                maxLength={COMMUNITY_AD_LIMITS.maxBadgeLength}
                placeholder="COMMUNITY"
                value={form.badge}
                onChange={(e) => setForm((prev) => ({ ...prev, badge: e.target.value }))}
              />
              <div className="admin-badge-presets">
                {COMMUNITY_AD_BADGE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`admin-preset-chip ${
                      form.badge.trim().toUpperCase() === preset ? 'active' : ''
                    }`}
                    onClick={() => setForm((prev) => ({ ...prev, badge: preset }))}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>

            <label className="admin-field">
              <span className="mono-micro muted">DESTINATION URL *</span>
              <input
                type="text"
                className="input"
                data-testid="admin-ad-url-input"
                required
                placeholder="https://project.example or /c/project-showcase"
                value={form.targetUrl}
                onChange={(e) => setForm((prev) => ({ ...prev, targetUrl: e.target.value }))}
              />
            </label>

            <div className="admin-field">
              <span className="admin-field-label">
                <span className="mono-micro muted">
                  {form.layout === 'banner' ? 'BANNER IMAGE URL *' : 'LOGO / THUMBNAIL IMAGE (OPTIONAL)'}
                </span>
                {form.imageUrl && (
                  <button
                    type="button"
                    className="admin-link-btn"
                    onClick={() => setForm((prev) => ({ ...prev, imageUrl: '' }))}
                  >
                    CLEAR IMAGE
                  </button>
                )}
              </span>
              <div className="admin-image-input-row">
                <input
                  type="text"
                  className="input"
                  data-testid="admin-ad-image-input"
                  placeholder="https://... or upload via Blossom →"
                  value={form.imageUrl}
                  onChange={(e) => setForm((prev) => ({ ...prev, imageUrl: e.target.value }))}
                />
                {blossomAvailable && (
                  <>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/avif"
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (file) void handleUploadImageFile(file);
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      disabled={uploadingImage}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {uploadingImage ? `UPLOADING ${uploadProgress}%` : 'UPLOAD ↑'}
                    </button>
                  </>
                )}
              </div>
              {uploadError && (
                <div className="mono-micro" style={{ color: 'var(--rust)', marginTop: '0.25rem' }}>
                  {uploadError}
                </div>
              )}
              <span className="admin-field-hint">
                {form.layout === 'banner'
                  ? 'Recommended size: 960×128 px (2× retina) or 468×60 px landscape banner.'
                  : 'Square logo/icon (e.g. 128×128 px) works cleanly alongside text.'}
              </span>
            </div>

            <div className="admin-two-col">
              <label className="admin-field">
                <span className="mono-micro muted">WEIGHT (1–10)</span>
                <select
                  className="input"
                  data-testid="admin-ad-weight-select"
                  value={form.weight}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, weight: Number.parseInt(e.target.value, 10) || 1 }))
                  }
                >
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((w) => (
                    <option key={w} value={w}>
                      ×{w} {w === 1 ? '(Standard)' : w >= 5 ? '(Featured)' : ''}
                    </option>
                  ))}
                </select>
              </label>

              <label className="admin-checkbox-box">
                <input
                  type="checkbox"
                  data-testid="admin-ad-active-checkbox"
                  checked={form.active}
                  onChange={(e) => setForm((prev) => ({ ...prev, active: e.target.checked }))}
                />
                <span>
                  <strong className="mono-micro" style={{ display: 'block' }}>
                    ACTIVE IN ROTATION
                  </strong>
                  <span className="admin-field-hint">Uncheck to save as paused draft</span>
                </span>
              </label>
            </div>

            <div className="admin-two-col">
              <label className="admin-field">
                <span className="mono-micro muted">SCHEDULE START (OPTIONAL)</span>
                <input
                  type="datetime-local"
                  className="input"
                  value={form.startsAtLocal}
                  onChange={(e) => setForm((prev) => ({ ...prev, startsAtLocal: e.target.value }))}
                />
              </label>

              <label className="admin-field">
                <span className="mono-micro muted">SCHEDULE END (OPTIONAL)</span>
                <input
                  type="datetime-local"
                  className="input"
                  value={form.endsAtLocal}
                  onChange={(e) => setForm((prev) => ({ ...prev, endsAtLocal: e.target.value }))}
                />
              </label>
            </div>

            {formError && (
              <div className="callout" role="alert" data-testid="admin-form-error">
                {formError}
              </div>
            )}

            {formSuccess && (
              <div className="admin-success-note" role="status" data-testid="admin-form-success">
                ✓ {formSuccess}
              </div>
            )}

            <div className="admin-form-footer">
              <button
                type="submit"
                className="btn btn-sm"
                data-testid="admin-ad-submit-btn"
                disabled={submitting || uploadingImage}
              >
                {submitting
                  ? 'SAVING…'
                  : editingId
                    ? 'SAVE AD CHANGES'
                    : 'ADD TO ROTATION +'}
              </button>
              {editingId && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleResetForm}>
                  CANCEL
                </button>
              )}
            </div>
          </form>
        </section>

        {/* Right: Managed Ads Roster */}
        <section className="panel-elevated admin-roster-panel" aria-label="Managed community ads">
          <div className="admin-panel-head">
            <div>
              <span className="mono-micro muted">ACTIVE &amp; ARCHIVED CAMPAIGNS</span>
              <h2 className="admin-panel-title">Ad Rotation Queue ({ads.length})</h2>
            </div>
          </div>

          {loading && ads.length === 0 ? (
            <div className="admin-empty-state">
              <span className="mono-micro muted">LOADING COMMUNITY ADS…</span>
            </div>
          ) : ads.length === 0 ? (
            <div className="admin-empty-state" data-testid="admin-ads-empty">
              <p style={{ fontFamily: 'var(--display)', fontSize: '1.35rem', color: 'var(--ink)' }}>
                No community project ads yet
              </p>
              <p className="muted" style={{ maxWidth: '42ch', marginTop: '0.35rem' }}>
                Add your first Scruple community project using the editor on the left. Once active,
                it will rotate automatically in the top-right forum header.
              </p>
            </div>
          ) : (
            <div className="admin-ads-list" data-testid="admin-ads-list">
              {ads.map((ad, idx) => {
                const statusInfo = statusBadgeInfo(ad.status);
                const isBusy = busyAdId === ad.id;
                const isConfirmingDelete = confirmDeleteId === ad.id;
                const isBeingEdited = editingId === ad.id;

                return (
                  <article
                    key={ad.id}
                    className={`admin-ad-row ${isBeingEdited ? 'is-editing' : ''}`}
                    data-testid={`admin-ad-row-${ad.id}`}
                  >
                    <div className="admin-ad-row-top">
                      <div className="admin-ad-row-badges">
                        <span className={`badge ${statusInfo.cls}`}>{statusInfo.label}</span>
                        <span className="badge badge-neutral">{ad.badge}</span>
                        <span className="badge badge-neutral">{ad.layout.toUpperCase()}</span>
                        <span className="mono-micro muted tabular">WEIGHT ×{ad.weight}</span>
                      </div>

                      <div className="admin-ad-order-btns">
                        <button
                          type="button"
                          className="admin-icon-btn"
                          title="Move up"
                          aria-label={`Move ${ad.title} up`}
                          disabled={isBusy || idx === 0}
                          onClick={() => void handleMoveAd(idx, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="admin-icon-btn"
                          title="Move down"
                          aria-label={`Move ${ad.title} down`}
                          disabled={isBusy || idx === ads.length - 1}
                          onClick={() => void handleMoveAd(idx, 1)}
                        >
                          ↓
                        </button>
                      </div>
                    </div>

                    <div className="admin-ad-row-main">
                      {ad.imageUrl && (
                        <img
                          src={ad.imageUrl}
                          alt=""
                          className={`admin-ad-row-thumb ${
                            ad.layout === 'banner' ? 'is-banner' : ''
                          }`}
                        />
                      )}
                      <div className="admin-ad-row-text">
                        <div className="admin-ad-row-title">{ad.title}</div>
                        {ad.tagline && <div className="admin-ad-row-tagline">{ad.tagline}</div>}
                        <a
                          href={ad.targetUrl}
                          target={ad.targetUrl.startsWith('/') ? undefined : '_blank'}
                          rel={ad.targetUrl.startsWith('/') ? undefined : 'noopener noreferrer'}
                          className="admin-ad-row-url"
                          onClick={(e) => {
                            if (ad.targetUrl.startsWith('/')) {
                              e.preventDefault();
                              onNavigate(ad.targetUrl);
                            }
                          }}
                        >
                          {ad.targetUrl}
                        </a>
                        {(ad.startsAt !== null || ad.endsAt !== null) && (
                          <div className="mono-micro muted" style={{ marginTop: '0.25rem' }}>
                            {ad.startsAt !== null ? `FROM ${formatExactTimestamp(ad.startsAt)}` : ''}
                            {ad.startsAt !== null && ad.endsAt !== null ? ' · ' : ''}
                            {ad.endsAt !== null ? `UNTIL ${formatExactTimestamp(ad.endsAt)}` : ''}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="admin-ad-row-foot">
                      <div className="admin-ad-metrics mono-micro tabular">
                        <span>{formatCount(ad.impressions)} VIEWS</span>
                        <span>·</span>
                        <span>{formatCount(ad.clicks)} CLICKS</span>
                        <span>·</span>
                        <span>{formatCtr(ad.impressions, ad.clicks)} CTR</span>
                      </div>

                      <div className="admin-ad-row-actions">
                        <button
                          type="button"
                          className="btn btn-xs btn-subtle"
                          data-testid={`admin-toggle-ad-${ad.id}`}
                          disabled={isBusy}
                          onClick={() => void handleToggleAdActive(ad)}
                        >
                          {ad.active ? 'PAUSE' : 'RESUME'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-subtle"
                          data-testid={`admin-edit-ad-${ad.id}`}
                          disabled={isBusy}
                          onClick={() => handleStartEdit(ad)}
                        >
                          EDIT
                        </button>
                        {(ad.impressions > 0 || ad.clicks > 0) && (
                          <button
                            type="button"
                            className="btn btn-xs btn-ghost"
                            disabled={isBusy}
                            onClick={() => void handleResetAdStats(ad)}
                          >
                            RESET STATS
                          </button>
                        )}
                        {isConfirmingDelete ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-xs admin-danger-btn"
                              data-testid={`admin-confirm-delete-ad-${ad.id}`}
                              disabled={isBusy}
                              onClick={() => void handleDeleteAd(ad)}
                            >
                              CONFIRM DELETE
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs btn-ghost"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              CANCEL
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-xs btn-ghost"
                            data-testid={`admin-delete-ad-${ad.id}`}
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteId(ad.id)}
                          >
                            DELETE
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
