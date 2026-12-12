import React, { Suspense, lazy } from 'react';
import { Navigate, Routes, Route } from 'react-router-dom';
import { Toaster } from 'sonner';
import { AuthProvider } from './contexts/AuthContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { LiveDataProvider } from './contexts/LiveDataContext';
import Loading from './components/Loading';
import ErrorBoundary from './components/ErrorBoundary';
import { PUBLIC_DATA_READY_EVENT } from './utils/publicDataEvents';
import { getSessionStorageItem } from './utils/browserStorage';
import { AUTH_USER_STORAGE_KEY } from './contexts/auth-state';
import { adminChunkLoaders, preloadAdminRouteChunks } from './adminRoutes';

const loadLayout = () => import('./pages/Layout');
const loadIndex = () => import('./pages/Index');
const loadInstance = () => import('./pages/Instance');
const loadLogin = () => import('./pages/Login');
const loadDbInit = () => import('./pages/DbInit');
const loadNotFound = () => import('./pages/NotFound');

const Layout = lazy(loadLayout);
const Index = lazy(loadIndex);
const Instance = lazy(loadInstance);
const Login = lazy(loadLogin);
const DbInit = lazy(loadDbInit);
const NotFound = lazy(loadNotFound);

const AdminLayout = lazy(adminChunkLoaders.layout);
const ServersListPage = lazy(adminChunkLoaders.serversList);
const AgentTasksPage = lazy(adminChunkLoaders.agentTasks);
const AgentPolicyPage = lazy(adminChunkLoaders.agentPolicy);
const AlertRulesPage = lazy(adminChunkLoaders.alertRules);
const AlertChannelsPage = lazy(adminChunkLoaders.alertChannels);
const SiteGeneralPage = lazy(adminChunkLoaders.siteGeneral);
const SiteThemePage = lazy(adminChunkLoaders.themes);
const SiteDataPage = lazy(adminChunkLoaders.siteData);
const AdminAccount = lazy(adminChunkLoaders.systemAccount);
const AdminLogs = lazy(adminChunkLoaders.systemAudit);
const AdminAbout = lazy(adminChunkLoaders.systemAbout);

const LOGIN_PATHS = new Set(['/login', '/admin/login']);

function preloadPublicRouteChunks() {
  void loadLayout();
  void loadIndex();
  void loadInstance();
}

function LiveDataRoute({
  children,
  enabled = true,
}: {
  children: React.ReactNode;
  enabled?: boolean;
}) {
  return <LiveDataProvider enabled={enabled} viewer>{children}</LiveDataProvider>;
}

function PublicIndexRoute() {
  return <Index />;
}

export default function App() {
  React.useEffect(() => {
    const scheduledTasks: Array<{ cancel: () => void }> = [];
    let publicPreloaded = false;
    let adminPreloaded = false;

    const scheduleIdle = (callback: () => void) => {
      if (window.requestIdleCallback) {
        const id = window.requestIdleCallback(callback);
        scheduledTasks.push({ cancel: () => window.cancelIdleCallback(id) });
      } else {
        const id = window.setTimeout(callback, 0);
        scheduledTasks.push({ cancel: () => window.clearTimeout(id) });
      }
    };

    const schedulePublicPreload = () => {
      if (publicPreloaded) return;
      const pathname = window.location.pathname;
      if (LOGIN_PATHS.has(pathname) || pathname.startsWith('/admin') || pathname === '/db-init') return;
      publicPreloaded = true;
      scheduleIdle(preloadPublicRouteChunks);
    };

    const scheduleAdminPreload = () => {
      if (adminPreloaded) return;
      adminPreloaded = true;
      scheduleIdle(preloadAdminRouteChunks);
    };

    const timeoutId = window.setTimeout(schedulePublicPreload, 30_000);
    window.addEventListener(PUBLIC_DATA_READY_EVENT, schedulePublicPreload, { once: true });

    if (getSessionStorageItem(AUTH_USER_STORAGE_KEY)) scheduleAdminPreload();

    const handleLoginInteraction = () => {
      if (LOGIN_PATHS.has(window.location.pathname)) scheduleAdminPreload();
    };
    window.addEventListener('focusin', handleLoginInteraction);
    window.addEventListener('pointerdown', handleLoginInteraction);

    return () => {
      window.clearTimeout(timeoutId);
      window.removeEventListener(PUBLIC_DATA_READY_EVENT, schedulePublicPreload);
      window.removeEventListener('focusin', handleLoginInteraction);
      window.removeEventListener('pointerdown', handleLoginInteraction);
      for (const task of scheduledTasks) task.cancel();
    };
  }, []);

  return (
    <ThemeProvider>
        <AuthProvider>
          <ErrorBoundary>
            <Suspense fallback={<Loading fullScreen />}>
              <Routes>
                <Route path="/" element={<Layout />}>
                  <Route index element={<LiveDataRoute><PublicIndexRoute /></LiveDataRoute>} />
                  <Route path="instance/:uuid" element={<LiveDataRoute><Instance /></LiveDataRoute>} />
                </Route>

                <Route path="/login" element={<Login />} />
                <Route path="/admin/login" element={<Login />} />
                <Route path="/db-init" element={<DbInit />} />

                <Route path="/admin" element={<AdminLayout />}>
                  <Route index element={<Navigate to="/admin/servers" replace />} />
                  <Route path="servers" element={<LiveDataRoute><ServersListPage /></LiveDataRoute>} />

                  <Route path="agent" element={<Navigate to="/admin/agent/tasks" replace />} />
                  <Route path="agent/tasks" element={<AgentTasksPage />} />
                  <Route path="agent/policy" element={<AgentPolicyPage />} />

                  <Route path="alerts" element={<Navigate to="/admin/alerts/rules" replace />} />
                  <Route path="alerts/rules" element={<AlertRulesPage />} />
                  <Route path="alerts/channels" element={<AlertChannelsPage />} />

                  <Route path="system" element={<Navigate to="/admin/system/account" replace />} />
                  <Route path="system/account" element={<AdminAccount />} />
                  <Route path="system/audit" element={<AdminLogs />} />

                  <Route path="themes" element={<SiteThemePage />} />

                  <Route path="site" element={<Navigate to="/admin/site/general" replace />} />
                  <Route path="site/general" element={<SiteGeneralPage />} />
                  <Route path="site/data" element={<SiteDataPage />} />
                  <Route path="site/about" element={<AdminAbout />} />
                </Route>

                <Route path="*" element={<NotFound />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
          <Toaster
            position="bottom-right"
            richColors
            closeButton
            duration={4000}
            style={{ fontFamily: 'inherit' }}
          />
        </AuthProvider>
    </ThemeProvider>
  );
}
