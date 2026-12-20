import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './fr/aio';
import { authMessages } from './fr/auth';
import { benchmarkMessages } from './fr/benchmark';
import { commonMessages } from './fr/common';
import { dashboardMessages } from './fr/dashboard';
import { dashboardEditorMessages } from './fr/dashboardEditor';
import { dashboardToolsMessages } from './fr/dashboardTools';
import { feedMessages } from './fr/feed';
import { modelManagerMessages } from './fr/modelManager';
import { modelsMessages } from './fr/models';
import { onboardingMessages } from './fr/onboarding';
import { settingsMessages } from './fr/settings';
import { typographyMessages } from './fr/typography';

export const frMessages: TranslationCatalog = applyCanonicalAliases({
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
