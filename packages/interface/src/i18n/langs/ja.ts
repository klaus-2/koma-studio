import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './ja/aio';
import { authMessages } from './ja/auth';
import { benchmarkMessages } from './ja/benchmark';
import { commonMessages } from './ja/common';
import { dashboardMessages } from './ja/dashboard';
import { dashboardEditorMessages } from './ja/dashboardEditor';
import { dashboardToolsMessages } from './ja/dashboardTools';
import { feedMessages } from './ja/feed';
import { modelManagerMessages } from './ja/modelManager';
import { modelsMessages } from './ja/models';
import { onboardingMessages } from './ja/onboarding';
import { settingsMessages } from './ja/settings';
import { typographyMessages } from './ja/typography';

export const jaMessages: TranslationCatalog = applyCanonicalAliases({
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
