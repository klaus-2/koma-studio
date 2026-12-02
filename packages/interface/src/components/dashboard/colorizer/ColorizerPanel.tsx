import type { ReactElement } from 'react';
import { createFamilyComponent } from '@koma/ui/themes/family-skins';
import {
  ColorizerPanelClassic,
  type ColorizerPanelProps,
} from './ColorizerPanelClassic';
import ColorizerPanelNoir from './ColorizerPanelNoir';

const ColorizerPanelFamily = createFamilyComponent(
  ColorizerPanelClassic,
  ColorizerPanelNoir,
);

export default function ColorizerPanel(props: ColorizerPanelProps): ReactElement {
  return <ColorizerPanelFamily {...props} />;
}
