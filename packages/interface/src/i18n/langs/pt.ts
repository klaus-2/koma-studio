import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './pt/aio';
import { authMessages } from './pt/auth';
import { benchmarkMessages } from './pt/benchmark';
import { commonMessages } from './pt/common';
import { dashboardMessages } from './pt/dashboard';
import { dashboardEditorMessages } from './pt/dashboardEditor';
import { dashboardToolsMessages } from './pt/dashboardTools';
import { feedMessages } from './pt/feed';
import { modelManagerMessages } from './pt/modelManager';
import { modelsMessages } from './pt/models';
import { onboardingMessages } from './pt/onboarding';
import { settingsMessages } from './pt/settings';
import { typographyMessages } from './pt/typography';

export const ptMessages: TranslationCatalog = applyCanonicalAliases({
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
