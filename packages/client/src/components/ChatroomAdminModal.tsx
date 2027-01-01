import React, { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  normalizePubkey,
  pubkeyToNpub,
  truncateNpub,
  type ParsedGroupModerationEvent,
} from '@scruple-talk/shared';
import { copyToClipboard, formatExactTimestamp, formatRelativeTime } from '../lib/format';
import { getDisplayName } from '../lib/profile-pool';
import { useChatrooms } from '../state/ChatroomsContext';
import { useHydrateProfiles, useProfile } from '../state/useProfile';
import { Avatar } from './Avatar';

export interface ChatroomAdminModalProps {
  open: boolean;
  groupId: string | null;
  onClose: () => void;
  onDeleted: (groupId: string) => void;
}

type AdminTab = 'settings' | 'members' | 'bans' | 'invites' | 'modlog' | 'danger';

function generateInviteCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(10);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let suffix = '';
  for (const b of bytes) {
    suffix += alphabet[b % alphabet.length];
  }
  return `xsl-${suffix}`;
}

function modActionLabel(action: ParsedGroupModerationEvent['action']): {
  label: string;
  badgeClass: string;
} {
  switch (action) {
    case 'put_user':
      return { label: 'PUT USER', badgeClass: 'badge-olive' };
    case 'remove_user':
      return { label: 'REMOVE / BAN', badgeClass: 'badge-rust' };
    case 'edit_metadata':
      return { label: 'EDIT META', badgeClass: 'badge-gold' };
    case 'delete_event':
      return { label: 'DELETE MSG', badgeClass: 'badge-rust' };
    case 'create_group':
      return { label: 'CREATE ROOM', badgeClass: 'badge-olive' };
    case 'delete_group':
      return { label: 'DELETE ROOM', badgeClass: 'badge-rust' };
    case 'create_invite':
      return { label: 'INVITE', badgeClass: 'badge-neutral' };
  }
}

const UserIdentityLine: React.FC<{ pubkey: string; isRelayAdmin?: boolean }> = ({
  pubkey,
  isRelayAdmin = false,
}) => {
  const profile = useProfile(pubkey);
  const name = getDisplayName(pubkey, profile);
  const shortNpub = (() => {
    try {
      return truncateNpub(pubkeyToNpub(pubkey), 10, 6);
    } catch {
      return pubkey.slice(0, 12);
    }
  })();

  return (
    <div className="mod-user-ident">
      <Avatar pubkey={pubkey} profile={profile} size={28} />
      <div className="mod-user-text">
        <div className="mod-user-name-row">
          <span className="mod-user-name">{name}</span>
          {isRelayAdmin && <span className="badge badge-rust">ADMIN</span>}
        </div>
        <div className="mod-user-npub">{shortNpub}</div>
      </div>
    </div>
  );
};

const ModLogRow: React.FC<{ entry: ParsedGroupModerationEvent }> = ({ entry }) => {
  const actorProfile = useProfile(entry.pubkey);
  const targetProfile = useProfile(entry.targetPubkey);
  const actorName = getDisplayName(entry.pubkey, actorProfile);
  const targetName = entry.targetPubkey
    ? getDisplayName(entry.targetPubkey, targetProfile)
    : null;
  const { label, badgeClass } = modActionLabel(entry.action);

  const detail = useMemo(() => {
    if (entry.action === 'put_user' && targetName) {
      const roles = entry.roles.length > 0 ? ` [${entry.roles.join(', ')}]` : '';
      return `Added ${targetName}${roles}`;
    }
    if (entry.action === 'remove_user' && targetName) {
      return `${entry.ban ? 'Banned' : 'Removed'} ${targetName}`;
    }
    if (entry.action === 'delete_event' && entry.targetEventId) {
      return `Deleted event ${entry.targetEventId.slice(0, 12)}…`;
    }
    if (entry.action === 'create_invite' && entry.code) {
      return `Code ${entry.code}`;
    }
    if (entry.action === 'edit_metadata' && entry.metadata) {
      const parts: string[] = [];
      if (entry.metadata.name) parts.push(`name="${entry.metadata.name}"`);
      if (entry.metadata.isPrivate !== undefined) {
        parts.push(entry.metadata.isPrivate ? 'private' : 'public');
      }
      if (entry.metadata.isRestricted !== undefined) {
        parts.push(entry.metadata.isRestricted ? 'restricted' : 'unrestricted');
      }
      if (entry.metadata.isClosed !== undefined) {
        parts.push(entry.metadata.isClosed ? 'closed' : 'open');
      }
      if (entry.metadata.isHidden !== undefined) {
        parts.push(entry.metadata.isHidden ? 'hidden' : 'visible');
      }
      return parts.join(', ') || 'Updated room metadata';
    }
    if (entry.action === 'create_group') return 'Created chatroom';
    if (entry.action === 'delete_group') return 'Deleted chatroom';
    return entry.action;
  }, [entry, targetName]);

  return (
    <tr>
      <td className="mono" style={{ fontSize: '0.68rem', whiteSpace: 'nowrap' }}>
        <time title={formatExactTimestamp(entry.createdAt)}>
          {formatRelativeTime(entry.createdAt)}
        </time>
      </td>
      <td>
        <span className={`badge ${badgeClass}`}>{label}</span>
      </td>
      <td style={{ fontSize: '0.86rem' }}>{actorName}</td>
      <td style={{ fontSize: '0.86rem' }}>
        <div>{detail}</div>
        {entry.reason && (
          <div className="muted" style={{ fontSize: '0.78rem', marginTop: '0.15rem' }}>
            Reason: {entry.reason}
          </div>
        )}
      </td>
    </tr>
  );
};

export const ChatroomAdminModal: React.FC<ChatroomAdminModalProps> = ({
  open,
  groupId,
  onClose,
  onDeleted,
}) => {
  const {
    isAdmin,
    adminPubkeySet,
    roomsById,
    membersByGroup,
    bansByGroup,
    pendingJoinRequestsByGroup,
    invitesByGroup,
    modLogByGroup,
    setModeratingGroupId,
    editChatroomMetadata,
    putUser,
    removeUser,
    createInvite,
    deleteChatroom,
  } = useChatrooms();

  const room = groupId ? roomsById.get(groupId) ?? null : null;

  const [tab, setTab] = useState<AdminTab>('settings');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Settings tab state
  const [editName, setEditName] = useState('');
  const [editAbout, setEditAbout] = useState('');
  const [editPicture, setEditPicture] = useState('');
  const [editPrivate, setEditPrivate] = useState(false);
  const [editRestricted, setEditRestricted] = useState(false);
  const [editClosed, setEditClosed] = useState(false);
  const [editHidden, setEditHidden] = useState(false);

  // Members tab state
  const [addMemberInput, setAddMemberInput] = useState('');
  const [addMemberReason, setAddMemberReason] = useState('');

  // Bans tab state
  const [banInput, setBanInput] = useState('');
  const [banReason, setBanReason] = useState('');

  // Invites tab state
  const [inviteCodeInput, setInviteCodeInput] = useState('');
  const [copiedInviteKey, setCopiedInviteKey] = useState<string | null>(null);

  // Danger zone state
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleteReason, setDeleteReason] = useState('');

  // Keep moderation/invite/join history subscribed for the target group while modal is open
  // (critical when opened via sidebar gear from / or another room, or /chat lobby MODERATE button).
  useEffect(() => {
    if (open && isAdmin && groupId) {
      setModeratingGroupId(groupId);
    } else {
      setModeratingGroupId(null);
    }
    return () => {
      setModeratingGroupId(null);
    };
  }, [open, isAdmin, groupId, setModeratingGroupId]);

  // Sync form state whenever opened for a room
  useEffect(() => {
    if (!open || !room) return;
    setTab('settings');
    setStatusMsg(null);
    setErrorMsg(null);
    setEditName(room.name);
    setEditAbout(room.about);
    setEditPicture(room.picture);
    setEditPrivate(room.isPrivate);
    setEditRestricted(room.isRestricted);
    setEditClosed(room.isClosed);
    setEditHidden(room.isHidden);
    setAddMemberInput('');
    setAddMemberReason('');
    setBanInput('');
    setBanReason('');
    setInviteCodeInput('');
    setDeleteConfirm('');
    setDeleteReason('');
  }, [open, room?.groupId]);

  useEffect(() => {
    if (!open || !isAdmin) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, isAdmin, busy, onClose]);

  const members = useMemo(
    () => (groupId ? (membersByGroup.get(groupId) ?? []) : []),
    [groupId, membersByGroup],
  );
  const bans = useMemo(
    () => (groupId ? (bansByGroup.get(groupId) ?? []) : []),
    [groupId, bansByGroup],
  );
  const pendingRequests = useMemo(
    () => (groupId ? (pendingJoinRequestsByGroup.get(groupId) ?? []) : []),
    [groupId, pendingJoinRequestsByGroup],
  );
  const invites = useMemo(
    () => (groupId ? (invitesByGroup.get(groupId) ?? []) : []),
    [groupId, invitesByGroup],
  );
  const modLog = useMemo(
    () => (groupId ? (modLogByGroup.get(groupId) ?? []) : []),
    [groupId, modLogByGroup],
  );

  const pubkeysToHydrate = useMemo(() => {
    const set = new Set<string>();
    for (const pk of members) set.add(pk);
    for (const b of bans) set.add(b.pubkey);
    for (const req of pendingRequests) set.add(req.pubkey);
    for (const ev of modLog.slice(0, 40)) {
      set.add(ev.pubkey);
      if (ev.targetPubkey) set.add(ev.targetPubkey);
    }
    return Array.from(set);
  }, [members, bans, pendingRequests, modLog]);
  useHydrateProfiles(pubkeysToHydrate);

  if (!open || !isAdmin || !groupId || !room) return null;

  const clearFeedback = () => {
    setStatusMsg(null);
    setErrorMsg(null);
  };

  const handleSaveMetadata = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    const cleanName = editName.trim();
    if (!cleanName) {
      setErrorMsg('Chatroom name cannot be empty.');
      return;
    }
    setBusy(true);
    try {
      await editChatroomMetadata({
        groupId,
        name: cleanName,
        about: editAbout.trim(),
        picture: editPicture.trim(),
        isPrivate: editPrivate,
        isRestricted: editRestricted,
        isClosed: editClosed,
        isHidden: editHidden,
      });
      setStatusMsg('Updated chatroom metadata (kind: 9002).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save metadata.');
    } finally {
      setBusy(false);
    }
  };

  const handleAddMember = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    const target = normalizePubkey(addMemberInput);
    if (!target) {
      setErrorMsg('Enter a valid npub1…, nprofile1…, or 64-character hex pubkey.');
      return;
    }
    setBusy(true);
    try {
      await putUser(groupId, target, {
        reason: addMemberReason.trim() || undefined,
      });
      setAddMemberInput('');
      setAddMemberReason('');
      setStatusMsg('Added member to chatroom (kind: 9000).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to add member.');
    } finally {
      setBusy(false);
    }
  };

  const handleApproveRequest = async (requesterPubkey: string) => {
    clearFeedback();
    setBusy(true);
    try {
      await putUser(groupId, requesterPubkey, { reason: 'Join request approved' });
      setStatusMsg('Approved join request (kind: 9000).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to approve request.');
    } finally {
      setBusy(false);
    }
  };

  const handleRejectRequest = async (requesterPubkey: string) => {
    clearFeedback();
    setBusy(true);
    try {
      await removeUser(groupId, requesterPubkey, {
        ban: false,
        reason: 'Join request declined',
      });
      setStatusMsg('Declined join request (kind: 9001).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to reject request.');
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveOrBan = async (targetPubkey: string, ban: boolean, reason?: string) => {
    clearFeedback();
    setBusy(true);
    try {
      await removeUser(groupId, targetPubkey, { ban, reason });
      setStatusMsg(ban ? 'Banned user from chatroom (kind: 9001).' : 'Removed member (kind: 9001).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update member.');
    } finally {
      setBusy(false);
    }
  };

  const handleManualBan = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    const target = normalizePubkey(banInput);
    if (!target) {
      setErrorMsg('Enter a valid npub1…, nprofile1…, or 64-character hex pubkey.');
      return;
    }
    if (adminPubkeySet.has(target)) {
      setErrorMsg('Relay admins cannot be banned.');
      return;
    }
    await handleRemoveOrBan(target, true, banReason.trim() || undefined);
    setBanInput('');
    setBanReason('');
  };

  const handleUnban = async (targetPubkey: string) => {
    clearFeedback();
    setBusy(true);
    try {
      await putUser(groupId, targetPubkey, { reason: 'Unbanned by admin' });
      setStatusMsg('Unbanned user and restored access (kind: 9000).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to unban user.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateInvite = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    const code = inviteCodeInput.trim() || generateInviteCode();
    setBusy(true);
    try {
      await createInvite(groupId, code);
      setInviteCodeInput('');
      setStatusMsg(`Created invite code "${code}" (kind: 9009).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create invite.');
    } finally {
      setBusy(false);
    }
  };

  const handleCopyInvite = async (code: string, mode: 'code' | 'link') => {
    const origin =
      typeof window !== 'undefined' && window.location ? window.location.origin : '';
    const text =
      mode === 'link'
        ? `${origin}/chat/${encodeURIComponent(groupId)}?invite=${encodeURIComponent(code)}`
        : code;
    const ok = await copyToClipboard(text);
    if (ok) {
      const key = `${mode}:${code}`;
      setCopiedInviteKey(key);
      setTimeout(() => setCopiedInviteKey((curr) => (curr === key ? null : curr)), 1600);
    }
  };

  const handleDeleteRoom = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    if (deleteConfirm.trim() !== groupId) {
      setErrorMsg(`Type "${groupId}" exactly to confirm deletion.`);
      return;
    }
    setBusy(true);
    try {
      await deleteChatroom(groupId, deleteReason.trim() || undefined);
      onClose();
      onDeleted(groupId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete chatroom.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="chatroom-admin-modal-title"
      data-testid="chatroom-admin-modal"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div className="modal-dialog modal-dialog-wide chatroom-admin-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div className="eyebrow" style={{ marginBottom: '0.35rem' }}>
              NIP-29 ADMIN MODERATION · #{room.groupId}
            </div>
            <h2 id="chatroom-admin-modal-title" className="modal-title">
              Moderate #{room.name}
            </h2>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={onClose}
            disabled={busy}
            aria-label="Close moderation modal"
          >
            ×
          </button>
        </div>

        <div className="seg-tabs" role="tablist" aria-label="Moderation sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'settings'}
            data-testid="mod-tab-settings"
            className={`seg-tab ${tab === 'settings' ? 'active' : ''}`}
            onClick={() => {
              clearFeedback();
              setTab('settings');
            }}
          >
            SETTINGS
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'members'}
            data-testid="mod-tab-members"
            className={`seg-tab ${tab === 'members' ? 'active' : ''}`}
            onClick={() => {
              clearFeedback();
              setTab('members');
            }}
          >
            <span className="seg-tab-with-badge">
              <span>MEMBERS ({members.length})</span>
              {pendingRequests.length > 0 && (
                <span className="badge badge-rust">{pendingRequests.length} REQ</span>
              )}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'bans'}
            data-testid="mod-tab-bans"
            className={`seg-tab ${tab === 'bans' ? 'active' : ''}`}
            onClick={() => {
              clearFeedback();
              setTab('bans');
            }}
          >
            BANS ({bans.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'invites'}
            data-testid="mod-tab-invites"
            className={`seg-tab ${tab === 'invites' ? 'active' : ''}`}
            onClick={() => {
              clearFeedback();
              setTab('invites');
            }}
          >
            INVITES ({invites.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'modlog'}
            data-testid="mod-tab-modlog"
            className={`seg-tab ${tab === 'modlog' ? 'active' : ''}`}
            onClick={() => {
              clearFeedback();
              setTab('modlog');
            }}
          >
            MOD LOG ({modLog.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'danger'}
            data-testid="mod-tab-danger"
            className={`seg-tab ${tab === 'danger' ? 'active' : ''}`}
            onClick={() => {
              clearFeedback();
              setTab('danger');
            }}
          >
            DANGER ZONE
          </button>
        </div>

        <div className="modal-body">
          {statusMsg && (
            <div className="callout callout-olive" style={{ marginBottom: '1rem' }} role="status">
              {statusMsg}
            </div>
          )}
          {errorMsg && (
            <div className="callout" style={{ marginBottom: '1rem' }} role="alert">
              {errorMsg}
            </div>
          )}

          {/* TAB 1: SETTINGS */}
          {tab === 'settings' && (
            <form onSubmit={handleSaveMetadata} data-testid="mod-panel-settings">
              <div className="chatroom-form-field">
                <label htmlFor="edit-room-name" className="field-label">
                  CHATROOM NAME
                </label>
                <input
                  id="edit-room-name"
                  data-testid="edit-room-name-input"
                  type="text"
                  className="input"
                  maxLength={80}
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  disabled={busy}
                />
              </div>

              <div className="chatroom-form-field">
                <label htmlFor="edit-room-about" className="field-label">
                  DESCRIPTION (ABOUT)
                </label>
                <textarea
                  id="edit-room-about"
                  className="textarea chatroom-textarea-sm"
                  rows={3}
                  maxLength={400}
                  value={editAbout}
                  onChange={(e) => setEditAbout(e.target.value)}
                  disabled={busy}
                />
              </div>

              <div className="chatroom-form-field">
                <label htmlFor="edit-room-picture" className="field-label">
                  PICTURE URL
                </label>
                <input
                  id="edit-room-picture"
                  type="url"
                  className="input input-mono"
                  placeholder="https://example.com/room-icon.png"
                  value={editPicture}
                  onChange={(e) => setEditPicture(e.target.value)}
                  disabled={busy}
                />
              </div>

              <fieldset className="chatroom-flags-fieldset">
                <legend className="field-label">NIP-29 ACCESS &amp; VISIBILITY FLAGS</legend>
                <div className="chatroom-flags-grid">
                  <label className="chatroom-flag-card">
                    <input
                      type="checkbox"
                      checked={editPrivate}
                      onChange={(e) => setEditPrivate(e.target.checked)}
                      disabled={busy}
                    />
                    <span>
                      <strong className="mono-label">PRIVATE</strong>
                      <span className="chatroom-flag-desc">Members &amp; admins only can read.</span>
                    </span>
                  </label>
                  <label className="chatroom-flag-card">
                    <input
                      type="checkbox"
                      checked={editRestricted}
                      onChange={(e) => setEditRestricted(e.target.checked)}
                      disabled={busy}
                    />
                    <span>
                      <strong className="mono-label">RESTRICTED</strong>
                      <span className="chatroom-flag-desc">Members &amp; admins only can post.</span>
                    </span>
                  </label>
                  <label className="chatroom-flag-card">
                    <input
                      type="checkbox"
                      checked={editClosed}
                      onChange={(e) => setEditClosed(e.target.checked)}
                      disabled={busy}
                    />
                    <span>
                      <strong className="mono-label">CLOSED</strong>
                      <span className="chatroom-flag-desc">Invite code or admin approval to join.</span>
                    </span>
                  </label>
                  <label className="chatroom-flag-card">
                    <input
                      type="checkbox"
                      checked={editHidden}
                      onChange={(e) => setEditHidden(e.target.checked)}
                      disabled={busy}
                    />
                    <span>
                      <strong className="mono-label">HIDDEN</strong>
                      <span className="chatroom-flag-desc">Omit from non-member directory.</span>
                    </span>
                  </label>
                </div>
              </fieldset>

              <div className="chatroom-modal-footer">
                <span className="mono-micro muted">PUBLISHES KIND 9002 → RELAY UPDATES 39000</span>
                <button
                  type="submit"
                  className="btn btn-sm"
                  data-testid="save-room-metadata-btn"
                  disabled={busy || !editName.trim()}
                >
                  {busy ? 'SAVING…' : 'SAVE METADATA →'}
                </button>
              </div>
            </form>
          )}

          {/* TAB 2: MEMBERS & REQUESTS */}
          {tab === 'members' && (
            <div data-testid="mod-panel-members">
              {pendingRequests.length > 0 && (
                <section className="mod-section">
                  <div className="mono-label" style={{ color: 'var(--rust)', marginBottom: '0.65rem' }}>
                    PENDING JOIN REQUESTS ({pendingRequests.length})
                  </div>
                  <div className="mod-list">
                    {pendingRequests.map((req) => (
                      <div key={req.id} className="mod-list-row" data-testid={`pending-join-${req.pubkey}`}>
                        <div className="mod-list-row-main">
                          <UserIdentityLine pubkey={req.pubkey} />
                          <div className="mod-request-meta">
                            <span>Requested {formatRelativeTime(req.createdAt)}</span>
                            {req.code && <span className="badge badge-gold">CODE: {req.code}</span>}
                            {req.reason && <span className="muted">&ldquo;{req.reason}&rdquo;</span>}
                          </div>
                        </div>
                        <div className="mod-row-actions">
                          <button
                            type="button"
                            className="btn btn-xs btn-olive"
                            data-testid={`approve-join-${req.pubkey}`}
                            disabled={busy}
                            onClick={() => void handleApproveRequest(req.pubkey)}
                          >
                            APPROVE
                          </button>
                          <button
                            type="button"
                            className="btn btn-xs btn-rust-outline"
                            data-testid={`reject-join-${req.pubkey}`}
                            disabled={busy}
                            onClick={() => void handleRejectRequest(req.pubkey)}
                          >
                            REJECT
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <section className="mod-section">
                <form onSubmit={handleAddMember} className="mod-inline-form">
                  <label htmlFor="mod-add-member" className="field-label">
                    ADD MEMBER BY NPUB OR HEX (KIND 9000)
                  </label>
                  <div className="mod-inline-row">
                    <input
                      id="mod-add-member"
                      data-testid="mod-add-member-input"
                      type="text"
                      className="input input-mono"
                      placeholder="npub1… or 64-char hex pubkey"
                      value={addMemberInput}
                      onChange={(e) => setAddMemberInput(e.target.value)}
                      disabled={busy}
                    />
                    <input
                      type="text"
                      className="input"
                      placeholder="Optional note"
                      value={addMemberReason}
                      onChange={(e) => setAddMemberReason(e.target.value)}
                      disabled={busy}
                    />
                    <button
                      type="submit"
                      className="btn btn-sm"
                      data-testid="mod-add-member-btn"
                      disabled={busy || !addMemberInput.trim()}
                    >
                      ADD MEMBER
                    </button>
                  </div>
                </form>
              </section>

              <section className="mod-section">
                <div className="mono-label" style={{ marginBottom: '0.65rem' }}>
                  MEMBER ROSTER ({members.length})
                </div>
                {members.length === 0 ? (
                  <p className="muted" style={{ fontSize: '0.9rem' }}>
                    No members recorded yet in relay event 39002.
                  </p>
                ) : (
                  <div className="mod-list">
                    {members.map((memberPk) => {
                      const memberIsAdmin = adminPubkeySet.has(memberPk);
                      return (
                        <div key={memberPk} className="mod-list-row">
                          <UserIdentityLine pubkey={memberPk} isRelayAdmin={memberIsAdmin} />
                          {!memberIsAdmin && (
                            <div className="mod-row-actions">
                              <button
                                type="button"
                                className="btn btn-xs btn-subtle"
                                data-testid={`roster-remove-${memberPk}`}
                                disabled={busy}
                                onClick={() =>
                                  void handleRemoveOrBan(memberPk, false, 'Removed by admin')
                                }
                              >
                                REMOVE
                              </button>
                              <button
                                type="button"
                                className="btn btn-xs btn-rust-outline"
                                data-testid={`roster-ban-${memberPk}`}
                                disabled={busy}
                                onClick={() =>
                                  void handleRemoveOrBan(memberPk, true, 'Banned by admin')
                                }
                              >
                                BAN
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TAB 3: BANS */}
          {tab === 'bans' && (
            <div data-testid="mod-panel-bans">
              <section className="mod-section">
                <form onSubmit={handleManualBan} className="mod-inline-form">
                  <label htmlFor="mod-ban-input" className="field-label">
                    BAN PUBKEY FROM CHATROOM (KIND 9001 + [&quot;ban&quot;])
                  </label>
                  <div className="mod-inline-row">
                    <input
                      id="mod-ban-input"
                      data-testid="mod-ban-input"
                      type="text"
                      className="input input-mono"
                      placeholder="npub1… or 64-char hex pubkey"
                      value={banInput}
                      onChange={(e) => setBanInput(e.target.value)}
                      disabled={busy}
                    />
                    <input
                      type="text"
                      className="input"
                      placeholder="Reason (optional)"
                      value={banReason}
                      onChange={(e) => setBanReason(e.target.value)}
                      disabled={busy}
                    />
                    <button
                      type="submit"
                      className="btn btn-sm btn-rust-outline"
                      data-testid="mod-ban-submit-btn"
                      disabled={busy || !banInput.trim()}
                    >
                      BAN USER
                    </button>
                  </div>
                </form>
              </section>

              <section className="mod-section">
                <div className="mono-label" style={{ marginBottom: '0.65rem' }}>
                  ACTIVE BANS ({bans.length})
                </div>
                {bans.length === 0 ? (
                  <p className="muted" style={{ fontSize: '0.9rem' }}>
                    No users are currently banned from this chatroom.
                  </p>
                ) : (
                  <div className="mod-list">
                    {bans.map((b) => (
                      <div key={b.pubkey} className="mod-list-row" data-testid={`ban-row-${b.pubkey}`}>
                        <div className="mod-list-row-main">
                          <UserIdentityLine pubkey={b.pubkey} />
                          <div className="mod-request-meta">
                            <span>Banned {formatRelativeTime(b.bannedAt)}</span>
                            {b.reason && <span className="muted">Reason: {b.reason}</span>}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-xs btn-olive"
                          data-testid={`unban-user-${b.pubkey}`}
                          disabled={busy}
                          onClick={() => void handleUnban(b.pubkey)}
                        >
                          UNBAN (9000)
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TAB 4: INVITES */}
          {tab === 'invites' && (
            <div data-testid="mod-panel-invites">
              <section className="mod-section">
                <form onSubmit={handleCreateInvite} className="mod-inline-form">
                  <label htmlFor="mod-invite-code" className="field-label">
                    CREATE INVITE CODE (KIND 9009 · ADMIN-ONLY VISIBILITY)
                  </label>
                  <div className="mod-inline-row">
                    <input
                      id="mod-invite-code"
                      data-testid="mod-invite-code-input"
                      type="text"
                      className="input input-mono"
                      placeholder="Leave blank to generate random code"
                      value={inviteCodeInput}
                      onChange={(e) => setInviteCodeInput(e.target.value)}
                      disabled={busy}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-subtle"
                      disabled={busy}
                      onClick={() => setInviteCodeInput(generateInviteCode())}
                    >
                      RANDOM
                    </button>
                    <button
                      type="submit"
                      className="btn btn-sm"
                      data-testid="mod-create-invite-btn"
                      disabled={busy}
                    >
                      CREATE INVITE
                    </button>
                  </div>
                </form>
              </section>

              <section className="mod-section">
                <div className="mono-label" style={{ marginBottom: '0.65rem' }}>
                  ISSUED INVITE CODES ({invites.length})
                </div>
                {invites.length === 0 ? (
                  <p className="muted" style={{ fontSize: '0.9rem' }}>
                    No invite codes created yet. Generate one above to share a direct join link.
                  </p>
                ) : (
                  <div className="mod-list">
                    {invites.map((inv) => (
                      <div key={inv.id} className="mod-list-row" data-testid={`invite-row-${inv.code}`}>
                        <div className="mod-list-row-main">
                          <code className="mod-invite-code">{inv.code}</code>
                          <div className="mod-request-meta">
                            Created {formatExactTimestamp(inv.createdAt)}
                          </div>
                        </div>
                        <div className="mod-row-actions">
                          <button
                            type="button"
                            className="btn btn-xs btn-subtle"
                            onClick={() => void handleCopyInvite(inv.code, 'code')}
                          >
                            {copiedInviteKey === `code:${inv.code}` ? 'COPIED ✓' : 'COPY CODE'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-xs btn-subtle"
                            onClick={() => void handleCopyInvite(inv.code, 'link')}
                          >
                            {copiedInviteKey === `link:${inv.code}` ? 'LINK COPIED ✓' : 'COPY LINK'}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TAB 5: MOD LOG */}
          {tab === 'modlog' && (
            <div data-testid="mod-panel-modlog">
              {modLog.length === 0 ? (
                <p className="muted" style={{ fontSize: '0.9rem' }}>
                  No moderation events recorded for this chatroom yet.
                </p>
              ) : (
                <div className="mod-table-wrap">
                  <table className="ledger-table">
                    <thead>
                      <tr>
                        <th>TIME</th>
                        <th>ACTION</th>
                        <th>ADMIN</th>
                        <th>DETAILS</th>
                      </tr>
                    </thead>
                    <tbody>
                      {modLog.map((entry) => (
                        <ModLogRow key={entry.id} entry={entry} />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* TAB 6: DANGER ZONE */}
          {tab === 'danger' && (
            <form onSubmit={handleDeleteRoom} data-testid="mod-panel-danger">
              <div className="callout" style={{ marginBottom: '1rem' }}>
                <div className="mono-label" style={{ color: 'var(--rust)', marginBottom: '0.3rem' }}>
                  PERMANENT CHATROOM DELETION (KIND 9008)
                </div>
                Deleting <strong>#{room.name}</strong> publishes a NIP-29{' '}
                <code className="inline-code">kind: 9008</code> event, removes relay metadata
                (<code className="inline-code">39000–39003</code>) and stored messages, and removes
                the room from all member sidebars.
              </div>

              <div className="chatroom-form-field">
                <label htmlFor="delete-room-reason" className="field-label">
                  REASON (OPTIONAL)
                </label>
                <input
                  id="delete-room-reason"
                  type="text"
                  className="input"
                  placeholder="e.g. Archived / merged into general"
                  value={deleteReason}
                  onChange={(e) => setDeleteReason(e.target.value)}
                  disabled={busy}
                />
              </div>

              <div className="chatroom-form-field">
                <label htmlFor="delete-room-confirm" className="field-label">
                  TYPE <code className="inline-code">{groupId}</code> TO CONFIRM
                </label>
                <input
                  id="delete-room-confirm"
                  data-testid="delete-room-confirm-input"
                  type="text"
                  className="input input-mono"
                  placeholder={groupId}
                  value={deleteConfirm}
                  onChange={(e) => setDeleteConfirm(e.target.value)}
                  disabled={busy}
                />
              </div>

              <div className="chatroom-modal-footer">
                <span className="mono-micro" style={{ color: 'var(--rust)' }}>
                  THIS ACTION CANNOT BE UNDONE
                </span>
                <button
                  type="submit"
                  className="btn btn-sm btn-rust-outline"
                  data-testid="delete-room-submit-btn"
                  disabled={busy || deleteConfirm.trim() !== groupId}
                >
                  {busy ? 'DELETING…' : 'DELETE CHATROOM PERMANENTLY'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
