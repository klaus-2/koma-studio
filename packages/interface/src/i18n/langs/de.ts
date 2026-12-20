import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './de/aio';
import { authMessages } from './de/auth';
import { benchmarkMessages } from './de/benchmark';
import { commonMessages } from './de/common';
import { dashboardMessages } from './de/dashboard';
import { dashboardEditorMessages } from './de/dashboardEditor';
import { dashboardToolsMessages } from './de/dashboardTools';
import { feedMessages } from './de/feed';
import { modelManagerMessages } from './de/modelManager';
import { modelsMessages } from './de/models';
import { onboardingMessages } from './de/onboarding';
import { settingsMessages } from './de/settings';
import { typographyMessages } from './de/typography';

export const deMessages: TranslationCatalog = applyCanonicalAliases({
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
