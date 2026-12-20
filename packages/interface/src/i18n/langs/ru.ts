import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './ru/aio';
import { authMessages } from './ru/auth';
import { benchmarkMessages } from './ru/benchmark';
import { commonMessages } from './ru/common';
import { dashboardMessages } from './ru/dashboard';
import { dashboardEditorMessages } from './ru/dashboardEditor';
import { dashboardToolsMessages } from './ru/dashboardTools';
import { feedMessages } from './ru/feed';
import { modelManagerMessages } from './ru/modelManager';
import { modelsMessages } from './ru/models';
import { onboardingMessages } from './ru/onboarding';
import { settingsMessages } from './ru/settings';
import { typographyMessages } from './ru/typography';

export const ruMessages: TranslationCatalog = applyCanonicalAliases({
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
