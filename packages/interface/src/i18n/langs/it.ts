import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './it/aio';
import { authMessages } from './it/auth';
import { benchmarkMessages } from './it/benchmark';
import { commonMessages } from './it/common';
import { dashboardMessages } from './it/dashboard';
import { dashboardEditorMessages } from './it/dashboardEditor';
import { dashboardToolsMessages } from './it/dashboardTools';
import { feedMessages } from './it/feed';
import { modelManagerMessages } from './it/modelManager';
import { modelsMessages } from './it/models';
import { onboardingMessages } from './it/onboarding';
import { settingsMessages } from './it/settings';
import { typographyMessages } from './it/typography';

export const itMessages: TranslationCatalog = applyCanonicalAliases({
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
