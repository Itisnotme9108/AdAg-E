import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AuthProvider } from "./AuthContext";
import { MediaSessionProvider } from "./MediaSessionContext";
import { ProfilePage, SettingsPage } from "../features/account/AccountPages";
import { ApiKeysPage } from "../features/api-keys/ApiKeysPage";
import { ApiPlaygroundPage } from "../features/api-playground/ApiPlaygroundPage";
import { LoginPage, ProtectedRoute, RegisterPage } from "../features/authentication/AuthPages";
import { ClientDemoPage } from "../features/client-demo/ClientDemoPage";
import { DashboardPage } from "../features/dashboard/DashboardPage";
import { DiagnosticsPage } from "../features/diagnostics/DiagnosticsPage";
import { EventLogsPage } from "../features/events/EventLogsPage";
import { ParticipantsPage } from "../features/participants/ParticipantsPage";
import { ProjectDetailPage, ProjectsPage } from "../features/projects/ProjectsPage";
import { RoomDetailPage } from "../features/rooms/RoomDetailPage";
import { RoomsPage } from "../features/rooms/RoomsPage";
import { SessionsPage } from "../features/sessions/SessionsPage";
import { UsagePage } from "../features/usage/UsagePage";
import { VoicePlaygroundPage } from "../features/voice-playground/VoicePlaygroundPage";
import { WebhooksPage } from "../features/webhooks/WebhooksPage";
import { ConsoleLayout } from "../layouts/ConsoleLayout";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 0,
      refetchOnMount: "always",
      retry: 1,
      refetchOnWindowFocus: false
    }
  }
});

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            {/* Public Client Demo (completely isolated from developer console & auth) */}
            <Route path="/demo" element={<ClientDemoPage />} />

            {/* Developer Auth Routes */}
            <Route path="/login" element={<LoginPage />} />
            <Route path="/register" element={<RegisterPage />} />

            {/* Protected Developer Console */}
            <Route
              element={
                <ProtectedRoute>
                  <MediaSessionProvider>
                    <ConsoleLayout />
                  </MediaSessionProvider>
                </ProtectedRoute>
              }
            >
              <Route path="/" element={<DashboardPage />} />
              <Route path="/projects" element={<ProjectsPage />} />
              <Route path="/projects/:projectId" element={<ProjectDetailPage />} />
              <Route path="/api-keys" element={<ApiKeysPage />} />
              <Route path="/rooms" element={<RoomsPage />} />
              <Route path="/rooms/:roomId" element={<RoomDetailPage />} />
              <Route path="/sessions" element={<SessionsPage />} />
              <Route path="/participants" element={<ParticipantsPage />} />
              <Route path="/usage" element={<UsagePage />} />
              <Route path="/webhooks" element={<WebhooksPage />} />
              <Route path="/tools/api-playground" element={<ApiPlaygroundPage />} />
              <Route path="/tools/voice-playground" element={<VoicePlaygroundPage />} />
              <Route path="/tools/diagnostics" element={<DiagnosticsPage />} />
              <Route path="/tools/events" element={<EventLogsPage />} />
              <Route path="/account/profile" element={<ProfilePage />} />
              <Route path="/account/settings" element={<SettingsPage />} />
            </Route>

            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </QueryClientProvider>
  );
}
export default App;
