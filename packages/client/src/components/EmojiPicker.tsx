import React, { useMemo, useState } from 'react';

interface EmojiItem {
  emoji: string;
  keywords: string;
}

const EMOJI_CATEGORIES: Record<string, readonly EmojiItem[]> = {
  Quick: [
    { emoji: '👍', keywords: 'thumbs up like approve yes' },
    { emoji: '🔥', keywords: 'fire lit hot' },
    { emoji: '℈', keywords: 'scruple xsl coin grain apothecary' },
    { emoji: '🪙', keywords: 'coin money gold scruple' },
    { emoji: '⚡', keywords: 'zap lightning fast energy' },
    { emoji: '❤️', keywords: 'heart love' },
    { emoji: '👀', keywords: 'eyes look watch' },
    { emoji: '🎉', keywords: 'party celebrate tada' },
    { emoji: '🫡', keywords: 'salute respect' },
    { emoji: '🧠', keywords: 'brain smart think' },
    { emoji: '⛏️', keywords: 'pickaxe mine mining randomx' },
    { emoji: '🔐', keywords: 'lock key crypto post quantum' },
    { emoji: '✅', keywords: 'check verified ok' },
    { emoji: '🙏', keywords: 'thanks pray please' },
  ],
  Finance: [
    { emoji: '℈', keywords: 'scruple symbol xsl' },
    { emoji: '🪙', keywords: 'coin' },
    { emoji: '⚖️', keywords: 'scales balance weight grain' },
    { emoji: '🏛️', keywords: 'bank vault treasury' },
    { emoji: '📜', keywords: 'scroll ledger spec whitepaper' },
    { emoji: '⛏️', keywords: 'mining pow' },
    { emoji: '💎', keywords: 'gem diamond hold' },
    { emoji: '📈', keywords: 'chart up' },
    { emoji: '📉', keywords: 'chart down' },
    { emoji: '🧮', keywords: 'abacus math count' },
    { emoji: '🔑', keywords: 'key private' },
    { emoji: '🛡️', keywords: 'shield security' },
    { emoji: '⚙️', keywords: 'gear node protocol' },
    { emoji: '🧱', keywords: 'brick block chain' },
  ],
  Faces: [
    { emoji: '😀', keywords: 'smile grin happy' },
    { emoji: '😂', keywords: 'laugh lol tears' },
    { emoji: '😊', keywords: 'blush warm' },
    { emoji: '🤔', keywords: 'thinking hmm' },
    { emoji: '🧐', keywords: 'monocle inspect verify' },
    { emoji: '😎', keywords: 'cool sunglasses' },
    { emoji: '🤯', keywords: 'mind blown' },
    { emoji: '😮', keywords: 'surprised wow' },
    { emoji: '😅', keywords: 'sweat relief' },
    { emoji: '🙌', keywords: 'hands hooray' },
    { emoji: '👏', keywords: 'clap applause' },
    { emoji: '🤝', keywords: 'handshake agree deal' },
    { emoji: '👎', keywords: 'thumbs down no' },
    { emoji: '🤷', keywords: 'shrug dunno' },
  ],
  Symbols: [
    { emoji: '✨', keywords: 'sparkles magic' },
    { emoji: '🚀', keywords: 'rocket launch' },
    { emoji: '🎯', keywords: 'target bullseye exact' },
    { emoji: '📌', keywords: 'pin note' },
    { emoji: '🧭', keywords: 'compass direction' },
    { emoji: '🧪', keywords: 'test lab experiment' },
    { emoji: '🐛', keywords: 'bug issue' },
    { emoji: '🛠️', keywords: 'tools build fix' },
    { emoji: '📡', keywords: 'relay nostr broadcast' },
    { emoji: '🌐', keywords: 'globe network' },
    { emoji: '⏱️', keywords: 'stopwatch fast mempool' },
    { emoji: '🔔', keywords: 'bell alert' },
    { emoji: '💡', keywords: 'idea bulb' },
    { emoji: '☕', keywords: 'coffee break' },
  ],
};

const TAB_KEYS = Object.keys(EMOJI_CATEGORIES);

interface EmojiPickerProps {
  onSelect: (emoji: string) => void;
  onClose?: () => void;
}

export const EmojiPicker: React.FC<EmojiPickerProps> = ({ onSelect, onClose }) => {
  const [activeTab, setActiveTab] = useState<string>(TAB_KEYS[0]);
  const [query, setQuery] = useState('');

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return EMOJI_CATEGORIES[activeTab] ?? [];
    const seen = new Set<string>();
    const matches: EmojiItem[] = [];
    for (const list of Object.values(EMOJI_CATEGORIES)) {
      for (const item of list) {
        if (seen.has(item.emoji)) continue;
        if (item.keywords.includes(q) || item.emoji.includes(q)) {
          seen.add(item.emoji);
          matches.push(item);
        }
      }
    }
    return matches;
  }, [activeTab, query]);

  return (
    <div className="emoji-popover" role="dialog" aria-label="Emoji picker">
      <div className="emoji-popover-search">
        <input
          type="text"
          className="input input-mono"
          placeholder="Search emoji (scruple, fire, mine…)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
      </div>
      {!query.trim() && (
        <div className="emoji-cat-tabs" role="tablist">
          {TAB_KEYS.map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={activeTab === tab}
              className={`emoji-cat-tab ${activeTab === tab ? 'active' : ''}`}
              onClick={() => setActiveTab(tab)}
            >
              {tab}
            </button>
          ))}
        </div>
      )}
      <div className="emoji-grid">
        {items.length === 0 ? (
          <div
            style={{
              gridColumn: '1 / -1',
              padding: '0.8rem',
              textAlign: 'center',
              fontFamily: 'var(--mono)',
              fontSize: '0.68rem',
              color: 'var(--muted)',
            }}
          >
            No matching emoji
          </div>
        ) : (
          items.map((item) => (
            <button
              key={item.emoji}
              type="button"
              className="emoji-cell"
              title={item.keywords}
              onClick={() => {
                onSelect(item.emoji);
                onClose?.();
              }}
            >
              {item.emoji}
            </button>
          ))
        )}
      </div>
    </div>
  );
};
