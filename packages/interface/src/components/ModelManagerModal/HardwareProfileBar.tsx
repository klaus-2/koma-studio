import { createFamilyComponent } from '@koma/ui/themes/family-skins';

import HardwareProfileBarClassic from './HardwareProfileBarClassic';
import HardwareProfileBarNoir from './noir/HardwareProfileBarNoir';

export type { HardwareProfileBarProps } from './HardwareProfileBarClassic';

export const HardwareProfileBar = createFamilyComponent(
  HardwareProfileBarClassic,
  HardwareProfileBarNoir,
);

export default HardwareProfileBar;
