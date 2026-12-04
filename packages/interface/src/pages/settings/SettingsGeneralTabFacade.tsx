import { createFamilyRender } from '@koma/ui/themes/family-skins';
import { renderSettingsGeneralTab as renderSettingsGeneralTabClassic } from './SettingsGeneralTab';
import { renderSettingsGeneralTabNoir } from './noir/SettingsGeneralTabNoir';

export const renderSettingsGeneralTab = createFamilyRender(
  renderSettingsGeneralTabClassic,
  renderSettingsGeneralTabNoir,
);

export default renderSettingsGeneralTab;
