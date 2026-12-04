import { createFamilyRender } from '@koma/ui/themes/family-skins';
import { renderSettingsTypographerTab as renderSettingsTypographerTabClassic } from './SettingsTypographerTab';
import { renderSettingsTypographerTabNoir } from './noir/SettingsTypographerTabNoir';

export const renderSettingsTypographerTab = createFamilyRender(
  renderSettingsTypographerTabClassic,
  renderSettingsTypographerTabNoir,
);

export default renderSettingsTypographerTab;
