import type { ReactElement } from 'react';
import { createFamilyComponent } from '@koma/ui/themes/family-skins';
import {
  ConditionalBatchEditorModalClassic,
  type ConditionalBatchEditorModalProps,
} from './ConditionalBatchEditorModalClassic';
import ConditionalBatchEditorModalNoir from './ConditionalBatchEditorModalNoir';

const ConditionalBatchEditorFamily = createFamilyComponent(
  ConditionalBatchEditorModalClassic,
  ConditionalBatchEditorModalNoir,
);

export default function ConditionalBatchEditorModal(
  props: ConditionalBatchEditorModalProps,
): ReactElement {
  return <ConditionalBatchEditorFamily {...props} />;
}
