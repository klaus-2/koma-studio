import type { TranslationCatalog } from '../messages';
import { applyCanonicalAliases } from '../canonicalAliases';
import { aioMessages } from './ptBR/aio';
import { authMessages } from './ptBR/auth';
import { benchmarkMessages } from './ptBR/benchmark';
import { commonMessages } from './ptBR/common';
import { dashboardMessages } from './ptBR/dashboard';
import { dashboardEditorMessages } from './ptBR/dashboardEditor';
import { dashboardToolsMessages } from './ptBR/dashboardTools';
import { feedMessages } from './ptBR/feed';
import { modelManagerMessages } from './ptBR/modelManager';
import { modelsMessages } from './ptBR/models';
import { onboardingMessages } from './ptBR/onboarding';
import { settingsMessages } from './ptBR/settings';
import { typographyMessages } from './ptBR/typography';

export const ptBrMessages: TranslationCatalog = applyCanonicalAliases({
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
