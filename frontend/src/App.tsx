import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import type { ReactNode } from 'react';
import { AuthProvider } from './context/AuthContext';
import { ConfirmProvider } from './context/ConfirmContext';
import { useAuth } from './hooks/useAuth';
import { DomainsProvider } from './context/DomainsContext';
import { DashboardLayout } from './layouts/DashboardLayout';
import Home from './pages/Home';
import Callback from './pages/Callback';
import Device from './pages/Device';
import Marketplace from './pages/Marketplace';
import AwsMarketplace from './pages/AwsMarketplace';
import Invitation from './pages/Invitation';
import Overview from './pages/Overview';
import Settings from './pages/Settings';
import DomainManagement from './components/DomainManagement';
import CertificateManagement from './components/CertificateManagement';
import ApiKeys from './pages/ApiKeys';
import EndpointManagement from './components/EndpointManagement';
import Feedback from './components/Feedback';
import Billing from './pages/Billing';
import Organizations from './pages/Organizations';
import Reports from './pages/Reports';
import ReportDetail from './pages/ReportDetail';
import SharedReport from './pages/SharedReport';
import Connectors from './pages/Connectors';
import ConnectorDetail from './pages/ConnectorDetail';

const ProtectedRoute = ({ children }: { children: {} & ReactNode }) => {
  const { isAuthenticated, isLoading } = useAuth();

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-screen bg-bg">
        <div className="text-zinc-500 text-sm">Loading...</div>
      </div>
    );
  }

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
      <Route
        path="/dashboard"
        element={
          <ProtectedRoute>
            <DomainsProvider>
              <DashboardLayout />
            </DomainsProvider>
          </ProtectedRoute>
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
      <Route
        path="/settings"
        element={
          <ProtectedRoute>
            <DashboardLayout />
          </ProtectedRoute>
        }
      >
        <Route index element={<Settings />} />
      </Route>
    </Routes>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <ConfirmProvider>
          <AppRoutes />
        </ConfirmProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}

export default App;
