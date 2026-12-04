import { createFamilyRender } from '@koma/ui/themes/family-skins';
import { renderSettingsPerformanceTab as renderSettingsPerformanceTabClassic } from './SettingsPerformanceTab';
import { renderSettingsPerformanceTabNoir } from './noir/SettingsPerformanceTabNoir';

export const renderSettingsPerformanceTab = createFamilyRender(
  renderSettingsPerformanceTabClassic,
  renderSettingsPerformanceTabNoir,
);

export default renderSettingsPerformanceTab;
