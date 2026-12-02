import type { ReactElement } from 'react';
import { createFamilyComponent } from '@koma/ui/themes/family-skins';
import {
  BookSpreadReaderModalClassic,
  type BookSpreadReaderModalProps,
} from './BookSpreadReaderModalClassic';
import BookSpreadReaderModalNoir from './BookSpreadReaderModalNoir';

const BookSpreadReaderFamily = createFamilyComponent(
  BookSpreadReaderModalClassic,
  BookSpreadReaderModalNoir,
);

export default function BookSpreadReaderModal(
  props: BookSpreadReaderModalProps,
): ReactElement {
  return <BookSpreadReaderFamily {...props} />;
}
