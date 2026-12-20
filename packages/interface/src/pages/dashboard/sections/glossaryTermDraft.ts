import type { GlossaryTerm } from '../../../utils/glossary';

export interface GlossaryDraftRow {
  id: number;
  term: GlossaryTerm;
}

export const glossaryTermsEqual = (
  a: GlossaryTerm[],
  b: GlossaryTerm[],
): boolean =>
  a.length === b.length &&
  a.every((term, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      term.source === other.source &&
      term.target === other.target &&
      term.never_translate === other.never_translate &&
      term.enforce === other.enforce
    );
  });
