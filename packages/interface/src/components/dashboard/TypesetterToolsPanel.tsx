import type { ComponentProps } from 'react';
import { TypographerToolbox } from '../typography/TypographerToolbox';

export type TypesetterToolsPanelProps = ComponentProps<typeof TypographerToolbox>;

export default function TypesetterToolsPanel(props: TypesetterToolsPanelProps) {
  return <TypographerToolbox {...props} />;
}
