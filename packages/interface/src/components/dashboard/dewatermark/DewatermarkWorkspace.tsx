import { createFamilyComponent } from '@koma/ui/themes/family-skins';

import DewatermarkWorkspaceClassic from './DewatermarkWorkspaceClassic';
import DewatermarkWorkspaceNoir from '../noir/DewatermarkWorkspaceNoir';

const DewatermarkWorkspace = createFamilyComponent(
  DewatermarkWorkspaceClassic,
  DewatermarkWorkspaceNoir,
);

export default DewatermarkWorkspace;
