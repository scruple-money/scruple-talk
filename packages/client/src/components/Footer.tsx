import React from 'react';
import { formatGrains, formatXslFromGrains } from '@scruple-talk/shared';
import { useConfig } from '../state/ConfigContext';
import { ScrupleMedallion } from './BrandMark';

interface FooterProps {
  onNavigate: (path: string) => void;
}

export const Footer: React.FC<FooterProps> = ({ onNavigate }) => {
  const { config } = useConfig();

  return (
    <footer className="site-footer">
      <div className="container footer-inner">
        <div className="footer-brand">
          <ScrupleMedallion size={26} />
          <div>
            <div className="footer-title">Scruple Talk</div>
            <div className="footer-meta">
              NIP-42 AUTH · NIP-70 PROTECTED [&quot;-&quot;] · {formatGrains(config.requiredGrains)}{' '}
              ({formatXslFromGrains(config.requiredGrains)} {config.symbol}) ADMISSION
            </div>
          </div>
        </div>

        <div className="footer-links">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('/');
            }}
          >
            FORUMS
          </a>
          <a
            href="/nostr"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('/nostr');
            }}
          >
            NOSTR DASHBOARD
          </a>
          <a
            href="/access"
            onClick={(e) => {
              e.preventDefault();
              onNavigate('/access');
            }}
          >
            ADMISSION GATE
          </a>
          <a href="https://scruple.money" target="_blank" rel="noopener noreferrer">
            SCRUPLE.MONEY ↗
          </a>
          <a href="https://explorer.scruple.money" target="_blank" rel="noopener noreferrer">
            EXPLORER ↗
          </a>
        </div>
      </div>
    </footer>
  );
};
