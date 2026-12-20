import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './hi/aio';
import { authMessages } from './hi/auth';
import { benchmarkMessages } from './hi/benchmark';
import { commonMessages } from './hi/common';
import { dashboardMessages } from './hi/dashboard';
import { dashboardEditorMessages } from './hi/dashboardEditor';
import { dashboardToolsMessages } from './hi/dashboardTools';
import { feedMessages } from './hi/feed';
import { modelManagerMessages } from './hi/modelManager';
import { modelsMessages } from './hi/models';
import { onboardingMessages } from './hi/onboarding';
import { settingsMessages } from './hi/settings';
import { typographyMessages } from './hi/typography';

export const hiMessages: TranslationCatalog = applyCanonicalAliases({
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
