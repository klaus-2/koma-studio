import type React from "react";

import type { useI18n } from "../../../i18n";
import type { BloggerFeedbackState } from "../settings.types";
import { Alert, Field, InkToggle, Sec, inputCls } from "./primitives";

type TranslationFn = ReturnType<typeof useI18n>["t"];

export interface SettingsMcpServerSectionNoirProps {
  t: TranslationFn;
  mcpEnabled: boolean;
  mcpEndpoint: string;
  mcpPending: boolean;
  mcpFeedback: BloggerFeedbackState;
  onToggleMcpEnabled: (enabled: boolean) => void | Promise<void>;
}

export const SettingsMcpServerSectionNoir = ({
  t,
  mcpEnabled,
  mcpEndpoint,
  mcpPending,
  mcpFeedback,
  onToggleMcpEnabled,
}: SettingsMcpServerSectionNoirProps): React.ReactElement => (
  <Sec
    icon={<span className="font-mono text-[10px] font-bold">MCP</span>}
    title={t("settings.integrations.mcp.title")}
    desc={t("settings.integrations.mcp.description")}
    actions={
      <span
        aria-hidden
        className={`ms-2 inline-block h-2 w-2 ${mcpEnabled ? "blink bg-mint" : "bg-paper/20"}`}
      />
    }
  >
    <div className="space-y-4">
      <InkToggle
        checked={mcpEnabled}
        disabled={mcpPending}
        onChange={(next) => void onToggleMcpEnabled(next)}
        label={t("settings.integrations.mcp.enableLabel")}
      />
      <Field label={t("settings.integrations.mcp.endpointLabel")}>
        <input type="text" readOnly className={inputCls} value={mcpEndpoint} />
      </Field>
      {mcpFeedback && (
        <Alert tone={mcpFeedback.type === "error" ? "error" : "success"}>
          {mcpFeedback.message}
        </Alert>
      )}
    </div>
  </Sec>
);
