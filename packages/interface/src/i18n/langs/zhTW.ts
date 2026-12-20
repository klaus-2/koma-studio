import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './zhTW/aio';
import { authMessages } from './zhTW/auth';
import { benchmarkMessages } from './zhTW/benchmark';
import { commonMessages } from './zhTW/common';
import { dashboardMessages } from './zhTW/dashboard';
import { dashboardEditorMessages } from './zhTW/dashboardEditor';
import { dashboardToolsMessages } from './zhTW/dashboardTools';
import { feedMessages } from './zhTW/feed';
import { modelManagerMessages } from './zhTW/modelManager';
import { modelsMessages } from './zhTW/models';
import { onboardingMessages } from './zhTW/onboarding';
import { settingsMessages } from './zhTW/settings';
import { typographyMessages } from './zhTW/typography';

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
