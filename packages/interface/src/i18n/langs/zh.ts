import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './zh/aio';
import { authMessages } from './zh/auth';
import { benchmarkMessages } from './zh/benchmark';
import { commonMessages } from './zh/common';
import { dashboardMessages } from './zh/dashboard';
import { dashboardEditorMessages } from './zh/dashboardEditor';
import { dashboardToolsMessages } from './zh/dashboardTools';
import { feedMessages } from './zh/feed';
import { modelManagerMessages } from './zh/modelManager';
import { modelsMessages } from './zh/models';
import { onboardingMessages } from './zh/onboarding';
import { settingsMessages } from './zh/settings';
import { typographyMessages } from './zh/typography';

export const zhMessages: TranslationCatalog = applyCanonicalAliases({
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
