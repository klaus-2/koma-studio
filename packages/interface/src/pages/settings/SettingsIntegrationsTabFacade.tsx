import { createFamilyRender } from '@koma/ui/themes/family-skins';
import { renderSettingsIntegrationsTab as renderSettingsIntegrationsTabClassic } from './SettingsIntegrationsTab';
import { renderSettingsIntegrationsTabNoir } from './noir/SettingsIntegrationsTabNoir';

export const renderSettingsIntegrationsTab = createFamilyRender(
  renderSettingsIntegrationsTabClassic,
  renderSettingsIntegrationsTabNoir,
);

export default renderSettingsIntegrationsTab;
