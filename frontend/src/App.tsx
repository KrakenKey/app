import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
  Outlet,
} from 'react-router-dom';
import type { ReactNode } from 'react';
import { AuthProvider } from './context/AuthContext';
import { ConfirmProvider } from './context/ConfirmContext';
import { useAuth } from './hooks/useAuth';
import { DomainsProvider } from './context/DomainsContext';
import { DashboardLayout } from './layouts/DashboardLayout';
import { PageBoundary } from './components/PageBoundary';
import { lazyPage } from './utils/lazyPage';
import Home from './pages/Home';
import Callback from './pages/Callback';
// Not a chunk of its own: with an expired session the API client leaves for
// the home page at once, and this page has to remember its link before that.
import Invitation from './pages/Invitation';

// The sign-in pages above are in the entry bundle; every other page is a
// chunk of its own, loaded when it is first opened.
const Device = lazyPage(() => import('./pages/Device'));
const Marketplace = lazyPage(() => import('./pages/Marketplace'));
const AwsMarketplace = lazyPage(() => import('./pages/AwsMarketplace'));
const Overview = lazyPage(() => import('./pages/Overview'));
const Settings = lazyPage(() => import('./pages/Settings'));
const DomainManagement = lazyPage(
  () => import('./components/DomainManagement'),
);
const CertificateManagement = lazyPage(
  () => import('./components/CertificateManagement'),
);
const ApiKeys = lazyPage(() => import('./pages/ApiKeys'));
const EndpointManagement = lazyPage(
  () => import('./components/EndpointManagement'),
);
const Feedback = lazyPage(() => import('./components/Feedback'));
const Billing = lazyPage(() => import('./pages/Billing'));
const Organizations = lazyPage(() => import('./pages/Organizations'));
const Reports = lazyPage(() => import('./pages/Reports'));
const ReportDetail = lazyPage(() => import('./pages/ReportDetail'));
const SharedReport = lazyPage(() => import('./pages/SharedReport'));
const Connectors = lazyPage(() => import('./pages/Connectors'));
const ConnectorDetail = lazyPage(() => import('./pages/ConnectorDetail'));

const FullPageLoading = () => (
  <div className="flex items-center justify-center h-screen bg-bg">
    <div className="text-zinc-500 text-sm">Loading...</div>
  </div>
);

const ProtectedRoute = ({ children }: { children: {} & ReactNode }) => {
  const { isAuthenticated, isLoading } = useAuth();

  if (isLoading) return <FullPageLoading />;

  if (!isAuthenticated) {
    return <Navigate to="/" replace />;
  }

  return children;
};

function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/auth/callback" element={<Callback />} />
      <Route path="/device" element={<Device />} />
      <Route path="/marketplace" element={<Marketplace />} />
      <Route path="/aws-marketplace" element={<AwsMarketplace />} />
      <Route path="/invitation" element={<Invitation />} />
      <Route path="/r/:token" element={<SharedReport />} />
      {/* One layout for both, so moving between them keeps its health data */}
      <Route
        element={
          <ProtectedRoute>
            <DashboardLayout />
          </ProtectedRoute>
        }
      >
        <Route
          path="/dashboard"
          element={
            <DomainsProvider>
              <Outlet />
            </DomainsProvider>
          }
        >
          <Route index element={<Overview />} />
          <Route path="domains" element={<DomainManagement />} />
          <Route path="certificates" element={<CertificateManagement />} />
          <Route path="endpoints" element={<EndpointManagement />} />
          <Route path="reports" element={<Reports />} />
          <Route path="reports/:id" element={<ReportDetail />} />
          <Route path="api-keys" element={<ApiKeys />} />
          <Route path="connectors" element={<Connectors />} />
          <Route path="connectors/:id" element={<ConnectorDetail />} />
          <Route path="billing" element={<Billing />} />
          <Route path="organizations" element={<Organizations />} />
          <Route path="feedback" element={<Feedback />} />
        </Route>
        <Route path="/settings" element={<Settings />} />
      </Route>
    </Routes>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <ConfirmProvider>
          <PageBoundary fallback={<FullPageLoading />}>
            <AppRoutes />
          </PageBoundary>
        </ConfirmProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}

export default App;
