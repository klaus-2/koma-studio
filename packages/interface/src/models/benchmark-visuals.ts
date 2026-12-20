import aioEndToEndImg from "../assets/benchmarks/aio-ai-end-to-end.jpg";
import cleaningManhwaImg from "../assets/benchmarks/cleaning-colored-manhwa.jpg";
import cleaningMangaImg from "../assets/benchmarks/cleaning-manga-screentone.jpg";
import cleaningWebtoonImg from "../assets/benchmarks/cleaning-webtoon-strip.jpg";
import detectionBubblesImg from "../assets/benchmarks/detection-bubble-shapes.png";
import type { BenchmarkVisualItem } from "./benchmark-dataset.types";

export const BENCHMARK_VISUAL_GALLERY: readonly BenchmarkVisualItem[] = [
  {
    id: "detection-bubble-shapes",
    stage: "detectText",
    src: detectionBubblesImg,
    titleKey: "benchmark.visuals.detectionBubbles.title",
    captionKey: "benchmark.visuals.detectionBubbles.caption",
    tradeoffKey: "benchmark.visuals.detectionBubbles.tradeoff",
    featuredModels: ["font_rtdetr_v2", "pp_doclayout_v3", "comic_text_detector"],
    historicalNoteKey: "benchmark.visuals.historicalNote",
  },
  {
    id: "cleaning-manga-screentone",
    stage: "cleanImage",
    src: cleaningMangaImg,
    titleKey: "benchmark.visuals.cleaningManga.title",
    captionKey: "benchmark.visuals.cleaningManga.caption",
    tradeoffKey: "benchmark.visuals.cleaningManga.tradeoff",
    featuredModels: ["lama_manga", "migan_onnx", "aot", "lama_fp32"],
    historicalNoteKey: "benchmark.visuals.historicalNote",
  },
  {
    id: "cleaning-colored-manhwa",
    stage: "cleanImage",
    src: cleaningManhwaImg,
    titleKey: "benchmark.visuals.cleaningManhwa.title",
    captionKey: "benchmark.visuals.cleaningManhwa.caption",
    tradeoffKey: "benchmark.visuals.cleaningManhwa.tradeoff",
    featuredModels: ["lama_manga", "migan_onnx", "lama_large_onnx"],
    historicalNoteKey: "benchmark.visuals.historicalNote",
  },
  {
    id: "cleaning-webtoon-strip",
    stage: "cleanImage",
    src: cleaningWebtoonImg,
    titleKey: "benchmark.visuals.cleaningWebtoon.title",
    captionKey: "benchmark.visuals.cleaningWebtoon.caption",
    tradeoffKey: "benchmark.visuals.cleaningWebtoon.tradeoff",
    featuredModels: ["lama_manga", "migan_onnx", "ctd_text_seg"],
    historicalNoteKey: "benchmark.visuals.historicalNote",
  },
  {
    id: "aio-ai-end-to-end",
    stage: "pipeline",
    src: aioEndToEndImg,
    titleKey: "benchmark.visuals.aioEndToEnd.title",
    captionKey: "benchmark.visuals.aioEndToEnd.caption",
    tradeoffKey: "benchmark.visuals.aioEndToEnd.tradeoff",
    featuredModels: [
      "font_rtdetr_v2",
      "baberu_ocr_v1_2",
      "hayai_ocr_v2_7",
      "ctd_text_seg",
      "lama_manga",
    ],
    historicalNoteKey: "benchmark.visuals.historicalNote",
  },
];
