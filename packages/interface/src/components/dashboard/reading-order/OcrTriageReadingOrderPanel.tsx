import type { ReactElement } from 'react';
import { createFamilyComponent } from '@koma/ui/themes/family-skins';
import {
  OcrTriageReadingOrderPanelClassic,
  type OcrTriageReadingOrderPanelProps,
} from './OcrTriageReadingOrderPanelClassic';
import OcrTriageReadingOrderPanelNoir from './OcrTriageReadingOrderPanelNoir';

const OcrTriageReadingOrderFamily = createFamilyComponent(
  OcrTriageReadingOrderPanelClassic,
  OcrTriageReadingOrderPanelNoir,
);

export default function OcrTriageReadingOrderPanel(
  props: OcrTriageReadingOrderPanelProps,
): ReactElement {
  return <OcrTriageReadingOrderFamily {...props} />;
}
