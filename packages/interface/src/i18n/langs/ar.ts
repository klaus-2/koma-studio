import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './ar/aio';
import { authMessages } from './ar/auth';
import { benchmarkMessages } from './ar/benchmark';
import { commonMessages } from './ar/common';
import { dashboardMessages } from './ar/dashboard';
import { dashboardEditorMessages } from './ar/dashboardEditor';
import { dashboardToolsMessages } from './ar/dashboardTools';
import { feedMessages } from './ar/feed';
import { modelManagerMessages } from './ar/modelManager';
import { modelsMessages } from './ar/models';
import { onboardingMessages } from './ar/onboarding';
import { settingsMessages } from './ar/settings';
import { typographyMessages } from './ar/typography';

export const arMessages: TranslationCatalog = applyCanonicalAliases({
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
