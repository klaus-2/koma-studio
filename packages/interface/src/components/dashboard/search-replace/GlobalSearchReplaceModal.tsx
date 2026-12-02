import type { ReactElement } from 'react';
import { createFamilyComponent } from '@koma/ui/themes/family-skins';
import {
  GlobalSearchReplaceModalClassic,
  type GlobalSearchReplaceModalProps,
} from './GlobalSearchReplaceModalClassic';
import GlobalSearchReplaceModalNoir from './GlobalSearchReplaceModalNoir';

const GlobalSearchReplaceFamily = createFamilyComponent(
  GlobalSearchReplaceModalClassic,
  GlobalSearchReplaceModalNoir,
);

export default function GlobalSearchReplaceModal(
  props: GlobalSearchReplaceModalProps,
): ReactElement {
  return <GlobalSearchReplaceFamily {...props} />;
}
