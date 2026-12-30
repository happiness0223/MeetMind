import { ToastHost } from './components/ui/ToastHost';
import { AppProvider, useApp } from './context/AppContext';
import { SettingsProvider } from './context/SettingsContext';
import { MeetingsPage } from './pages/MeetingsPage';
import { SettingsModal } from './pages/SettingsModal';

function AppShell() {
  const { settingsOpen } = useApp();

  return (
    <div className="app-shell">
      <MeetingsPage />
      {settingsOpen && <SettingsModal />}
      <ToastHost />
    </div>
  );
}

export function App() {
  return (
    <AppProvider>
      <SettingsProvider>
        <AppShell />
      </SettingsProvider>
    </AppProvider>
  );
}
