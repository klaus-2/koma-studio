import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './en/aio';
import { authMessages } from './en/auth';
import { benchmarkMessages } from './en/benchmark';
import { commonMessages } from './en/common';
import { dashboardMessages } from './en/dashboard';
import { dashboardEditorMessages } from './en/dashboardEditor';
import { dashboardToolsMessages } from './en/dashboardTools';
import { feedMessages } from './en/feed';
import { modelManagerMessages } from './en/modelManager';
import { modelsMessages } from './en/models';
import { onboardingMessages } from './en/onboarding';
import { settingsMessages } from './en/settings';
import { typographyMessages } from './en/typography';

export const enMessages = applyCanonicalAliases({
  ...aioMessages,
  ...authMessages,
  ...benchmarkMessages,
  ...commonMessages,
  ...dashboardMessages,
  ...dashboardEditorMessages,
  ...dashboardToolsMessages,
  ...feedMessages,
  ...modelManagerMessages,
  ...modelsMessages,
  ...onboardingMessages,
  ...settingsMessages,
  ...typographyMessages,
});
