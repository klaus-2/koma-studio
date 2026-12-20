import { CheckCircle2, Download, Play, Save, Sparkles } from "lucide-react";
import { useI18n } from "../../../i18n";
import { BENCHMARK_METADATA, getBenchmarkRecordsByStage } from "../../../models/benchmark-dataset";
import { getLocalAioModelById } from "../../../models/translation-models-registry";
import type { ModelBenchmarkScope, ModelInstallState } from "../../../models/types";
import type {
  AioLanguageModelPreset,
  AioStageKey,
  AioStageSelection,
} from "../../../types/aioModelPresets";
import { ModelQualityBadge } from "../ModelQualityBadge";
import styles from "./benchmarkStyles.module.css";

interface BenchmarkPresetBuilderProps {
  readonly presets: readonly AioLanguageModelPreset[];
  readonly presetTargetId: string;
  readonly onSelectExistingPreset: (id: string) => void;
  readonly presetSourceLang: string;
  readonly onChangeSourceLang: (lang: string) => void;
  readonly presetName: string;
  readonly onChangeName: (name: string) => void;
  readonly presetDescription: string;
  readonly onChangeDescription: (desc: string) => void;
  readonly draftStages: AioStageSelection;
  readonly onChangeDraftStage: (stage: AioStageKey, modelId: string) => void;
  readonly applyCleanDefaults: boolean;
  readonly onToggleApplyCleanDefaults: (checked: boolean) => void;
  readonly entries: Record<string, ModelInstallState>;
  readonly onInstallModel: (modelId: string) => Promise<void>;
  readonly onFillWinners: (lang: string, preferLocalTranslation?: boolean) => void;
  readonly onSavePreset: () => void;
  readonly onApplyToPipeline: () => void;
  readonly skin: "classic" | "noir";
}

const STAGE_SLOTS: ReadonlyArray<{
  readonly aioStage: AioStageKey;
  readonly benchStage: ModelBenchmarkScope;
}> = [
  { aioStage: "detectText", benchStage: "detectText" },
  { aioStage: "recognizeText", benchStage: "recognizeText" },
  { aioStage: "getTranslations", benchStage: "translation" },
  { aioStage: "segmentText", benchStage: "segmentText" },
  { aioStage: "cleanImage", benchStage: "cleanImage" },
];

export const BenchmarkPresetBuilder = ({
  presets,
  presetTargetId,
  onSelectExistingPreset,
  presetSourceLang,
  onChangeSourceLang,
  presetName,
  onChangeName,
  presetDescription,
  onChangeDescription,
  draftStages,
  onChangeDraftStage,
  applyCleanDefaults,
  onToggleApplyCleanDefaults,
  entries,
  onInstallModel,
  onFillWinners,
  onSavePreset,
  onApplyToPipeline,
  skin,
}: BenchmarkPresetBuilderProps) => {
  const { t } = useI18n();
  const noir = skin === "noir";

  const fieldCls = noir
    ? "panel-cut-sm border border-paper/20 bg-ink px-2.5 py-1.5 font-mono text-[11px] text-paper"
    : styles.input;
  const selectCls = noir
    ? "panel-cut-sm border border-paper/20 bg-ink px-2.5 py-1.5 font-mono text-[11px] text-paper"
    : styles.select;
  const btnPrimary = noir
    ? "panel-cut-sm hard-hover inline-flex items-center gap-1.5 bg-crimson px-3.5 py-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.16em] text-ink"
    : styles.primaryBtn;
  const btnGhost = noir
    ? "panel-cut-sm hard-hover inline-flex items-center gap-1.5 border border-paper/20 px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-paper/80 hover:border-azure hover:text-azure"
    : styles.ghostBtn;

  return (
    <div className="flex flex-col gap-4">
      <div
        className={`flex flex-wrap items-center justify-between gap-2 border p-3 ${
          noir ? "panel-cut-sm border-paper/12 bg-ink-2" : "rounded-xl border-slate-500/20"
        }`}
      >
        <div>
          <h4 className="text-xs font-bold">{t("benchmark.presets.title")}</h4>
          <p className="mt-0.5 text-[11px] opacity-75">{t("benchmark.presets.subtitle")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={btnGhost}
            onClick={() => onFillWinners(presetSourceLang, false)}
          >
            <Sparkles size={11} aria-hidden="true" />
            {t("benchmark.presets.fillWinners")}
          </button>
          <button
            type="button"
            className={btnGhost}
            onClick={() => onFillWinners(presetSourceLang, true)}
          >
            <Sparkles size={11} aria-hidden="true" />
            {t("benchmark.presets.fillLocalWinners")}
          </button>
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
        <label className="flex flex-col gap-1 text-[11px]">
          <span className="font-semibold opacity-80">{t("benchmark.presets.targetLabel")}</span>
          <select
            aria-label={t("benchmark.presets.targetLabel")}
            value={presetTargetId}
            onChange={(e) => onSelectExistingPreset(e.target.value)}
            className={selectCls}
          >
            <option value="__new__">{t("benchmark.presets.createNewOption")}</option>
            {presets.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.name} ({preset.sourceLanguage.toUpperCase()})
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1 text-[11px]">
          <span className="font-semibold opacity-80">{t("benchmark.presets.sourceLangLabel")}</span>
          <select
            aria-label={t("benchmark.presets.sourceLangLabel")}
            value={presetSourceLang}
            onChange={(e) => onChangeSourceLang(e.target.value)}
            className={selectCls}
          >
            {BENCHMARK_METADATA.primaryLanguages.map((lang) => (
              <option key={lang} value={lang}>
                {lang.toUpperCase()}
              </option>
            ))}
            <option value="fr">FR</option>
            <option value="it">IT</option>
            <option value="nl">NL</option>
          </select>
        </label>

        <label className="flex flex-col gap-1 text-[11px]">
          <span className="font-semibold opacity-80">{t("benchmark.presets.nameLabel")}</span>
          <input
            type="text"
            aria-label={t("benchmark.presets.nameLabel")}
            value={presetName}
            onChange={(e) => onChangeName(e.target.value)}
            className={fieldCls}
          />
        </label>

        <label className="flex flex-col gap-1 text-[11px]">
          <span className="font-semibold opacity-80">{t("benchmark.presets.descLabel")}</span>
          <input
            type="text"
            aria-label={t("benchmark.presets.descLabel")}
            value={presetDescription}
            onChange={(e) => onChangeDescription(e.target.value)}
            className={fieldCls}
          />
        </label>
      </div>

      <div className="grid gap-2.5">
        {STAGE_SLOTS.map(({ aioStage, benchStage }) => {
          const currentId = draftStages[aioStage];
          const options = getBenchmarkRecordsByStage(benchStage, { includeBackendOnly: false });
          const entry = entries[currentId];
          const isInstalled =
            entry?.status === "installed" || entry?.status === "update_available";
          const isBusy =
            entry?.status === "downloading" ||
            entry?.status === "queued" ||
            entry?.status === "verifying";

          return (
            <div
              key={aioStage}
              className={`flex flex-wrap items-center justify-between gap-2 border px-3 py-2 ${
                noir ? "panel-cut-sm border-paper/12 bg-ink/50" : "rounded-lg border-slate-500/20"
              }`}
            >
              <div className="flex min-w-[200px] flex-1 flex-wrap items-center gap-2">
                <span className="w-28 shrink-0 font-mono text-[10px] font-bold uppercase opacity-75">
                  {t(`aio.stage.${aioStage}`)}
                </span>
                <select
                  aria-label={t(`aio.stage.${aioStage}`)}
                  value={currentId}
                  onChange={(e) => onChangeDraftStage(aioStage, e.target.value)}
                  className={`${selectCls} min-w-[200px] flex-1`}
                >
                  {!options.some((opt) => opt.id === currentId) && currentId && (
                    <option value={currentId}>{currentId}</option>
                  )}
                  {options.map((opt) => {
                    const name = getLocalAioModelById(opt.id)?.name ?? opt.id;
                    const suffix =
                      opt.status === "measured" && opt.score !== null
                        ? ` (${opt.score.toFixed(2)})`
                        : "";
                    return (
                      <option key={opt.id} value={opt.id}>
                        {name}
                        {suffix}
                      </option>
                    );
                  })}
                </select>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {currentId && (
                  <ModelQualityBadge
                    modelKey={currentId}
                    stage={benchStage}
                    sourceLanguage={presetSourceLang}
                    skin={skin}
                  />
                )}
                {entry && !isInstalled && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void onInstallModel(currentId)}
                    className={btnGhost}
                  >
                    <Download size={11} aria-hidden="true" />
                    {isBusy ? t("modelCard.status.downloading") : t("modelCard.action.install")}
                  </button>
                )}
                {entry && isInstalled && (
                  <span className="inline-flex items-center gap-1 font-mono text-[10px] text-emerald-400">
                    <CheckCircle2 size={11} aria-hidden="true" />
                    {t("modelManager.filters.installed")}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-current/15 pt-3">
        <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={applyCleanDefaults}
            onChange={(e) => onToggleApplyCleanDefaults(e.target.checked)}
          />
          <span>{t("benchmark.presets.applyCleanDefaultsToggle")}</span>
        </label>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={onSavePreset} className={btnPrimary}>
            <Save size={12} aria-hidden="true" />
            {presetTargetId === "__new__"
              ? t("benchmark.presets.createButton")
              : t("benchmark.presets.updateButton")}
          </button>
          <button type="button" onClick={onApplyToPipeline} className={btnGhost}>
            <Play size={12} aria-hidden="true" />
            {t("benchmark.presets.applyPipelineButton")}
          </button>
        </div>
      </div>
    </div>
  );
};
