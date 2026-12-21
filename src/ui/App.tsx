import { CallHistory } from './CallHistory.tsx';
import { Dialogs } from './Dialogs.tsx';
import { Onboarding } from './Onboarding.tsx';
import { PeopleCard } from './PeopleCard.tsx';
import { SettingsDialog } from './SettingsDialog.tsx';
import { Stage } from './Stage.tsx';
import { Titlebar } from './Titlebar.tsx';
import { windowState } from './store.ts';

function PreferencesNotice() {
  return (
    <p
      id="preferences"
      class="notice"
      role="status"
      hidden={!windowState.value?.preferencesError}
    >
      Preferences could not be saved. Check available disk space, then retry.
    </p>
  );
}

export function App() {
  return (
    <>
      <Titlebar />
      <main>
        <div class="workspace">
          <Stage />
          <PeopleCard />
        </div>
        <CallHistory />
        <Onboarding />
        <PreferencesNotice />
      </main>
      <SettingsDialog />
      <Dialogs />
    </>
  );
}
