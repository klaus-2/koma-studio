import { createFamilyRender } from '@koma/ui/themes/family-skins';
import { renderSettingsRuntimeTab as renderSettingsRuntimeTabClassic } from './SettingsRuntimeTab';
import { renderSettingsRuntimeTabNoir } from './noir/SettingsRuntimeTabNoir';

export const renderSettingsRuntimeTab = createFamilyRender(
  renderSettingsRuntimeTabClassic,
  renderSettingsRuntimeTabNoir,
);

export default renderSettingsRuntimeTab;
