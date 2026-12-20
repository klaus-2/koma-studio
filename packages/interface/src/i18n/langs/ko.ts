import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './ko/aio';
import { authMessages } from './ko/auth';
import { benchmarkMessages } from './ko/benchmark';
import { commonMessages } from './ko/common';
import { dashboardMessages } from './ko/dashboard';
import { dashboardEditorMessages } from './ko/dashboardEditor';
import { dashboardToolsMessages } from './ko/dashboardTools';
import { feedMessages } from './ko/feed';
import { modelManagerMessages } from './ko/modelManager';
import { modelsMessages } from './ko/models';
import { onboardingMessages } from './ko/onboarding';
import { settingsMessages } from './ko/settings';
import { typographyMessages } from './ko/typography';

export const koMessages: TranslationCatalog = applyCanonicalAliases({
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
