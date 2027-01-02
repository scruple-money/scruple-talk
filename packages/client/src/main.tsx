import React from 'react';
import ReactDOM from 'react-dom/client';

// Self-hosted offline fonts
import '@fontsource/instrument-serif/400.css';
import '@fontsource/instrument-serif/400-italic.css';
import '@fontsource-variable/atkinson-hyperlegible-next/index.css';
import '@fontsource-variable/atkinson-hyperlegible-next/wght-italic.css';
import '@fontsource-variable/newsreader/index.css';
import '@fontsource-variable/newsreader/standard-italic.css';
import '@fontsource-variable/jetbrains-mono/index.css';
import '@fontsource-variable/noto-serif-display/index.css';

import './styles/tokens.css';
import './styles/global.css';
import './styles/forum.css';
import './styles/messages.css';
import './styles/chatrooms.css';
import './styles/trade.css';
import './styles/nostr.css';
import './styles/ads.css';

import { App } from './App';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
