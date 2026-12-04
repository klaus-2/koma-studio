import { createFamilyRender } from '@koma/ui/themes/family-skins';
import { renderSettingsPresetsTab as renderSettingsPresetsTabClassic } from './SettingsPresetsTab';
import { renderSettingsPresetsTabNoir } from './noir/SettingsPresetsTabNoir';

export const renderSettingsPresetsTab = createFamilyRender(
  renderSettingsPresetsTabClassic,
  renderSettingsPresetsTabNoir,
);

export default renderSettingsPresetsTab;
