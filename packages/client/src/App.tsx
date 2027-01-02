import React, { useCallback, useEffect, useState } from 'react';
import { AuthModal } from './components/AuthModal';
import { ChatroomAdminModal } from './components/ChatroomAdminModal';
import { ChatroomsSidebar } from './components/ChatroomsSidebar';
import { CommunityAdBanner } from './components/CommunityAdBanner';
import { CreateChatroomModal } from './components/CreateChatroomModal';
import { Footer } from './components/Footer';
import { Header } from './components/Header';
import { NewTopicModal } from './components/NewTopicModal';
import { PreferencesModal } from './components/PreferencesModal';
import { AdminPage } from './pages/AdminPage';
import { CategoryPage } from './pages/CategoryPage';
import { ChatroomPage } from './pages/ChatroomPage';
import { ForumIndexPage } from './pages/ForumIndexPage';
import { LatestTopicsPage } from './pages/LatestTopicsPage';
import { LeaderboardPage } from './pages/LeaderboardPage';
import { MessagesPage } from './pages/MessagesPage';
import { NostrDashboardPage } from './pages/NostrDashboardPage';
import { NostrProfilePage } from './pages/NostrProfilePage';
import { NostrThreadPage } from './pages/NostrThreadPage';
import { PaywallPage } from './pages/PaywallPage';
import { ProfilePage } from './pages/ProfilePage';
import { TopicPage } from './pages/TopicPage';
import { TradePage } from './pages/TradePage';
import { AdsProvider } from './state/AdsContext';
import { AuthProvider } from './state/AuthContext';
import { ChatroomsProvider, useChatrooms } from './state/ChatroomsContext';
import { ConfigProvider } from './state/ConfigContext';
import { ForumProvider } from './state/ForumContext';
import { MessagesProvider } from './state/MessagesContext';
import { NotificationsProvider } from './state/NotificationsContext';
import { PreferencesProvider } from './state/PreferencesContext';
import { RelayProvider } from './state/RelayContext';
import { ThemeProvider } from './state/ThemeContext';
import { TradeProvider } from './state/TradeContext';
import { matchRoute, readCurrentLocation, type NavigateOptions } from './lib/routes';

const AppShell: React.FC = () => {
  const [path, setPath] = useState<string>(() => readCurrentLocation());
  const [focusTrigger, setFocusTrigger] = useState(0);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [prefsModalOpen, setPrefsModalOpen] = useState(false);
  const [newTopicCategory, setNewTopicCategory] = useState<string | null>(null);
  const [createRoomModalOpen, setCreateRoomModalOpen] = useState(false);
  const [modRoomGroupId, setModRoomGroupId] = useState<string | null>(null);
  const { setSidebarGroupId, setSidebarCollapsed } = useChatrooms();

  const navigate = useCallback((nextPath: string, options?: NavigateOptions) => {
    const normalized = nextPath.startsWith('/') ? nextPath : `/${nextPath}`;
    if (typeof window !== 'undefined') {
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (current !== normalized) {
        if (options?.replace) {
          window.history.replaceState(null, '', normalized);
        } else {
          window.history.pushState(null, '', normalized);
        }
      }
    }
    setPath(normalized);
    if (!options?.replace) {
      setFocusTrigger((tick) => tick + 1);
    }
    const nextRoute = matchRoute(normalized);
    const hasPostTarget = nextRoute.view === 'topic' && Boolean(nextRoute.targetPostId);
    if (typeof window !== 'undefined' && !hasPostTarget && !options?.replace) {
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    }
  }, []);

  useEffect(() => {
    const onPop = () => {
      setPath(readCurrentLocation());
      setFocusTrigger((tick) => tick + 1);
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('hashchange', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('hashchange', onPop);
    };
  }, []);

  const route = matchRoute(path);
  const headerPath = path.split(/[?#]/)[0] || '/';

  return (
    <div className="app-shell">
      <Header
        currentPath={headerPath}
        onNavigate={navigate}
        onOpenAuth={() => setAuthModalOpen(true)}
        onOpenPreferences={() => setPrefsModalOpen(true)}
      />

      <div className="app-workspace">
        <ChatroomsSidebar
          currentPath={headerPath}
          onNavigate={navigate}
          onOpenAuth={() => setAuthModalOpen(true)}
          onOpenCreateRoom={() => setCreateRoomModalOpen(true)}
          onOpenModRoom={(gid) => setModRoomGroupId(gid)}
        />

        <div className="app-content-column">
          {route.view !== 'admin' && route.view !== 'chat' && (
            <CommunityAdBanner onNavigate={navigate} />
          )}

          <main id="main-content" className="app-main">
            {route.view === 'index' && (
              <ForumIndexPage
                onNavigate={navigate}
                onOpenNewTopic={(slug) => setNewTopicCategory(slug ?? 'general-discussion')}
              />
            )}

            {route.view === 'latest' && (
              <LatestTopicsPage
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
                onOpenNewTopic={() => setNewTopicCategory('general-discussion')}
              />
            )}

            {route.view === 'leaderboards' && (
              <LeaderboardPage
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
              />
            )}

            {route.view === 'nostr' && (
              <NostrDashboardPage
                initialTab={route.tab}
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
              />
            )}

            {route.view === 'nostr-thread' && (
              <NostrThreadPage
                eventId={route.eventId}
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
              />
            )}

            {route.view === 'nostr-profile' && (
              <NostrProfilePage
                pubkeyParam={route.pubkeyParam}
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
              />
            )}

            {route.view === 'category' && (
              <CategoryPage
                slug={route.slug}
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
                onOpenNewTopic={(slug) => setNewTopicCategory(slug)}
              />
            )}

            {route.view === 'topic' && (
              <TopicPage
                topicId={route.topicId}
                targetPostId={route.targetPostId}
                focusTrigger={focusTrigger}
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
              />
            )}

            {route.view === 'profile' && (
              <ProfilePage
                pubkeyParam={route.pubkeyParam}
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
              />
            )}

            {route.view === 'messages' && (
              <MessagesPage
                peerPubkeyParam={route.peerPubkeyParam}
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
              />
            )}

            {route.view === 'chat' && (
              <ChatroomPage
                groupId={route.groupId}
                inviteCode={route.inviteCode}
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
                onOpenCreateRoom={() => setCreateRoomModalOpen(true)}
                onOpenModRoom={(gid) => setModRoomGroupId(gid)}
              />
            )}

            {route.view === 'trade' && (
              <TradePage
                initialOrderId={route.orderId}
                initialTradeId={route.tradeId}
                initialTab={route.tab}
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
              />
            )}

            {route.view === 'access' && <PaywallPage onNavigate={navigate} />}

            {route.view === 'admin' && (
              <AdminPage
                onNavigate={navigate}
                onOpenAuth={() => setAuthModalOpen(true)}
              />
            )}
          </main>

          <Footer onNavigate={navigate} />
        </div>
      </div>

      <AuthModal
        open={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onOpenAccess={() => navigate('/access')}
      />

      <PreferencesModal open={prefsModalOpen} onClose={() => setPrefsModalOpen(false)} />

      <NewTopicModal
        open={newTopicCategory !== null}
        defaultCategorySlug={newTopicCategory ?? undefined}
        onClose={() => setNewTopicCategory(null)}
        onCreated={(topicId) => navigate(`/t/${topicId}`)}
      />

      <CreateChatroomModal
        open={createRoomModalOpen}
        onClose={() => setCreateRoomModalOpen(false)}
        onCreated={(gid) => {
          setSidebarGroupId(gid);
          setSidebarCollapsed(false);
          if (route.view === 'chat') {
            navigate(`/chat/${encodeURIComponent(gid)}`);
          }
        }}
      />

      <ChatroomAdminModal
        open={modRoomGroupId !== null}
        groupId={modRoomGroupId}
        onClose={() => setModRoomGroupId(null)}
        onDeleted={(deletedId) => {
          setModRoomGroupId(null);
          if (route.view === 'chat' && route.groupId === deletedId) {
            navigate('/chat');
          }
        }}
      />
    </div>
  );
};

export const App: React.FC = () => (
  <ThemeProvider>
    <PreferencesProvider>
      <ConfigProvider>
        <AdsProvider>
          <AuthProvider>
            <RelayProvider>
              <ForumProvider>
                <ChatroomsProvider>
                  <MessagesProvider>
                    <TradeProvider>
                      <NotificationsProvider>
                        <AppShell />
                      </NotificationsProvider>
                    </TradeProvider>
                  </MessagesProvider>
                </ChatroomsProvider>
              </ForumProvider>
            </RelayProvider>
          </AuthProvider>
        </AdsProvider>
      </ConfigProvider>
    </PreferencesProvider>
  </ThemeProvider>
);

export default App;
