import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import LoginPage from "./pages/Auth/Login";
import ResetPassword from "./pages/Auth/ResetPassword";
import MailSettings from "./pages/Admin/MailSettings";
import Backups from "./pages/Admin/Backups";
import SslSettings from "./pages/Admin/Ssl";
import RemoteDesktop from "./pages/RemoteDesktop";
import RemoteDesktopMobile from "./pages/RemoteDesktopMobile";
import Winbox from "./pages/Winbox";
import { ProtectedRoute } from "./components/auth/ProtectedRoute";
import Isps from "./pages/Admin/Isps";
import Dashboard from "./pages/Dashboard";
import Settings from "./pages/Settings";
import Diagnostics from "./pages/Diagnostics";
import Onus from "./pages/Onus";
import IspAcs from "./pages/IspAcs";
import Network from "./pages/Network";
import Assist from "./pages/Assist";
import InstallKits from "./pages/InstallKits";
import Techs from "./pages/Techs";
import KitPolicy from "./pages/KitPolicy";
import KitLanding from "./pages/KitLanding";
import PppoeUsers from "./pages/PppoeUsers";
import Topology from "./pages/Topology";
import NetMonitor from "./pages/NetMonitor";
import RouterConfig from "./pages/RouterConfig";
import WhatsApp from "./pages/WhatsApp";
import Permissions from "./pages/Admin/Permissions";
import UsersAdmin from "./pages/Admin/Users";
import RegisterUser from "./pages/Admin/RegisterUser";

import NotFound from "./pages/NotFound";
import { AppErrorBoundary } from "./components/AppErrorBoundary";

const queryClient = new QueryClient();

const App = () => (
  <QueryClientProvider client={queryClient}>
    <AppErrorBoundary>
      <Toaster />
      <Sonner />
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Navigate to="/login" replace />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/isp/:slug" element={<LoginPage />} />
          <Route path="/isp/:slug/*" element={<LoginPage />} />
          <Route path="/i/:slug" element={<LoginPage />} />
          <Route path="/isp" element={<Navigate to="/login" replace />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/signup" element={<Navigate to="/login" replace />} />

          {/* Panel de gestión de ONUs */}
          <Route path="/dashboard" element={<ProtectedRoute><Dashboard /></ProtectedRoute>} />
          <Route path="/onus" element={<ProtectedRoute module="onus" section="onus"><Onus /></ProtectedRoute>} />
          <Route path="/mikrotik" element={<ProtectedRoute module="mikrotik" section="mikrotik|red"><Network /></ProtectedRoute>} />
          <Route path="/pppoe" element={<ProtectedRoute module="mikrotik" section="pppoe"><PppoeUsers /></ProtectedRoute>} />
          <Route path="/topology" element={<ProtectedRoute module="mikrotik" section="topology"><Topology /></ProtectedRoute>} />
          <Route path="/monitor" element={<ProtectedRoute module="mikrotik" section="mikrotik"><NetMonitor /></ProtectedRoute>} />
          <Route path="/kit/:code" element={<KitLanding />} />
          <Route path="/kit/:code/politica" element={<KitPolicy />} />
          <Route path="/kits" element={<ProtectedRoute module="mikrotik" section="red"><InstallKits /></ProtectedRoute>} />
          <Route path="/tecnicos" element={<ProtectedRoute requireAdmin><Techs /></ProtectedRoute>} />
          <Route path="/asistencia" element={<ProtectedRoute module="mikrotik" section="red"><Assist /></ProtectedRoute>} />
          <Route path="/config-routers" element={<ProtectedRoute module="mikrotik" section="mikrotik"><RouterConfig /></ProtectedRoute>} />
          <Route path="/whatsapp" element={<ProtectedRoute module="whatsapp" section="whatsapp"><WhatsApp /></ProtectedRoute>} />
          <Route path="/acs" element={<ProtectedRoute section="vpn"><IspAcs /></ProtectedRoute>} />
          <Route path="/settings" element={<ProtectedRoute section="configuracion"><Settings /></ProtectedRoute>} />
          <Route path="/diagnostics" element={<ProtectedRoute section="diagnostico"><Diagnostics /></ProtectedRoute>} />


          {/* Administración */}
          <Route path="/admin/permissions" element={<ProtectedRoute requireAdmin><Permissions /></ProtectedRoute>} />
          <Route path="/admin/isps" element={<ProtectedRoute requireSuperAdmin><Isps /></ProtectedRoute>} />
          <Route path="/admin/users" element={<ProtectedRoute requireAdmin><UsersAdmin /></ProtectedRoute>} />
          <Route path="/admin/register-user" element={<ProtectedRoute requireAdmin><RegisterUser /></ProtectedRoute>} />
          <Route path="/admin/correo" element={<ProtectedRoute requireSuperAdmin><MailSettings /></ProtectedRoute>} />
          <Route path="/admin/dominio" element={<ProtectedRoute requireSuperAdmin><SslSettings /></ProtectedRoute>} />
          <Route path="/admin/respaldos" element={<ProtectedRoute requireAdmin><Backups /></ProtectedRoute>} />
          

          {/* ADD ALL CUSTOM ROUTES ABOVE THE CATCH-ALL "*" ROUTE */}
          <Route path="/vnc" element={<ProtectedRoute section="escritorio"><RemoteDesktop /></ProtectedRoute>} />
          <Route path="/vnc-movil" element={<ProtectedRoute section="escritorio"><RemoteDesktopMobile /></ProtectedRoute>} />
          <Route path="/winbox" element={<ProtectedRoute section="winbox"><Winbox /></ProtectedRoute>} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </BrowserRouter>
    </AppErrorBoundary>
  </QueryClientProvider>
);

export default App;
