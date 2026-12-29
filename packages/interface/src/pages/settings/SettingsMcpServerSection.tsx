import { useId, type JSX } from "react";
import { AlertTriangle, CheckCircle2 } from "lucide-react";

import type { useI18n } from "../../i18n";
import type { BloggerFeedbackState } from "./settings.types";

type TranslationFn = ReturnType<typeof useI18n>["t"];

export interface SettingsMcpServerSectionProps {
  t: TranslationFn;
  mcpEnabled: boolean;
  mcpEndpoint: string;
  mcpPending: boolean;
  mcpFeedback: BloggerFeedbackState;
  onToggleMcpEnabled: (enabled: boolean) => void | Promise<void>;
}

export const SettingsMcpServerSection = ({
  t,
  mcpEnabled,
  mcpEndpoint,
  mcpPending,
  mcpFeedback,
  onToggleMcpEnabled,
}: SettingsMcpServerSectionProps): JSX.Element => {
  const endpointInputId = useId();

  return (
  <section className="koma-integ-card">
    <div className="koma-integ-card__head">
      <div className="koma-integ-card__title-group">
        <h3 className="koma-integ-card__title">
          {t("settings.integrations.mcp.title")}
          <span className={`koma-integ-status${mcpEnabled ? " koma-integ-status--on" : " koma-integ-status--off"}`} />
        </h3>
        <p className="koma-integ-card__desc">{t("settings.integrations.mcp.description")}</p>
      </div>
    </div>
    <div className="koma-integ-body">
      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={mcpEnabled}
          disabled={mcpPending}
          onChange={(e) => void onToggleMcpEnabled(e.target.checked)}
        />
        <span>{t("settings.integrations.mcp.enableLabel")}</span>
      </label>
      <div className="koma-ig-field">
        <label htmlFor={endpointInputId} className="koma-ig-field__label">
          {t("settings.integrations.mcp.endpointLabel")}
        </label>
        <input
          id={endpointInputId}
          type="text"
          readOnly
          className="koma-ig-field__input"
          value={mcpEndpoint}
        />
      </div>
      {mcpFeedback && (
        <div
          className={`koma-ig-alert${mcpFeedback.type === "error" ? " koma-ig-alert--error" : " koma-ig-alert--success"}`}
          role={mcpFeedback.type === "error" ? "alert" : "status"}
        >
          {mcpFeedback.type === "error" ? (
            <AlertTriangle size={11} className="koma-ig-alert__icon" />
          ) : (
            <CheckCircle2 size={11} className="koma-ig-alert__icon" />
          )}
          <span>{mcpFeedback.message}</span>
        </div>
      )}
    </div>
  </section>
  );
};
