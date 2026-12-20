import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './es/aio';
import { authMessages } from './es/auth';
import { benchmarkMessages } from './es/benchmark';
import { commonMessages } from './es/common';
import { dashboardMessages } from './es/dashboard';
import { dashboardEditorMessages } from './es/dashboardEditor';
import { dashboardToolsMessages } from './es/dashboardTools';
import { feedMessages } from './es/feed';
import { modelManagerMessages } from './es/modelManager';
import { modelsMessages } from './es/models';
import { onboardingMessages } from './es/onboarding';
import { settingsMessages } from './es/settings';
import { typographyMessages } from './es/typography';

export const esMessages: TranslationCatalog = applyCanonicalAliases({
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
