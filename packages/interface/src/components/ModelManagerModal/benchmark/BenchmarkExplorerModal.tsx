import { memo } from "react";
import { createFamilyComponent } from "@koma/ui/themes/family-skins";
import { BenchmarkExplorerClassic } from "./BenchmarkExplorerClassic";
import { BenchmarkExplorerNoir } from "./BenchmarkExplorerNoir";

export type { BenchmarkExplorerModalProps } from "./BenchmarkExplorerContent";

export const BenchmarkExplorerModal = memo(
  createFamilyComponent(memo(BenchmarkExplorerClassic), memo(BenchmarkExplorerNoir)),
);

export default BenchmarkExplorerModal;
