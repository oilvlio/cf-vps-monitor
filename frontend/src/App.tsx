import React, { Suspense, lazy } from 'react';
import { Navigate, Routes, Route, useLocation } from 'react-router-dom';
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
const SiteDataPage = lazy(adminChunkLoaders.siteData);
const AdminAccount = lazy(adminChunkLoaders.systemAccount);
const AdminLogs = lazy(adminChunkLoaders.systemAudit);
const AdminAbout = lazy(adminChunkLoaders.systemAbout);

function LegacyAccountRedirect() {
  const { search } = useLocation();
  const tab = new URLSearchParams(search).get('tab') === 'security' ? 'security' : 'account';
  return <Navigate to={`/admin/settings/${tab}`} replace />;
}

const LOGIN_PATHS = new Set(['/login']);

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
                  <Route path="instance/:id" element={<LiveDataRoute><Instance /></LiveDataRoute>} />
                </Route>

                <Route path="/login" element={<Login />} />
                <Route path="/db-init" element={<DbInit />} />

                <Route path="/admin" element={<AdminLayout />}>
                  <Route index element={<Navigate to="/admin/servers" replace />} />
                  <Route path="servers" element={<LiveDataRoute><ServersListPage /></LiveDataRoute>} />

                  <Route path="probe" element={<Navigate to="/admin/probe/tasks" replace />} />
                  <Route path="probe/tasks" element={<AgentTasksPage />} />

                  <Route path="alerts" element={<Navigate to="/admin/alerts/rules" replace />} />
                  <Route path="alerts/rules" element={<AlertRulesPage />} />
                  <Route path="alerts/channels" element={<AlertChannelsPage />} />

                  <Route path="audit" element={<AdminLogs />} />

                  <Route path="settings" element={<Navigate to="/admin/settings/site" replace />} />
                  <Route path="settings/site" element={<SiteGeneralPage />} />
                  <Route path="settings/agent" element={<AgentPolicyPage />} />
                  <Route path="settings/data" element={<SiteDataPage />} />
                  <Route path="settings/account" element={<AdminAccount tab="credentials" />} />
                  <Route path="settings/security" element={<AdminAccount tab="security" />} />
                  <Route path="settings/about" element={<AdminAbout />} />

                  {/* 旧地址跳转，保住收藏的链接 */}
                  <Route path="probe/policy" element={<Navigate to="/admin/settings/agent" replace />} />
                  <Route path="probe/data" element={<Navigate to="/admin/settings/data" replace />} />
                  <Route path="site" element={<Navigate to="/admin/settings/site" replace />} />
                  <Route path="site/general" element={<Navigate to="/admin/settings/site" replace />} />
                  <Route path="site/themes" element={<Navigate to="/admin/settings/site" replace />} />
                  <Route path="site/data" element={<Navigate to="/admin/settings/data" replace />} />
                  <Route path="site/about" element={<Navigate to="/admin/settings/about" replace />} />
                  <Route path="account" element={<LegacyAccountRedirect />} />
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
