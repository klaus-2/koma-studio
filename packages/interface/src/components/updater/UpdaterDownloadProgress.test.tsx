import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useThemeStore } from "@koma/ui/stores/theme-store";
import { I18nProvider } from "../../i18n";
import { setDesktopBridgeProvider } from "../../lib/desktop-bridge";
import type { UseUpdaterApi } from "../../hooks/useUpdater";
import type { UpdaterProgress } from "../../types";
import UpdaterDownloadProgress from "./UpdaterDownloadProgress";
import { UpdateModalNoir } from "./noir/UpdateModalNoir";

const progressState: UpdaterProgress = {
  percent: 0,
  transferred: 0,
  total: 0,
  speed: 0,
};

vi.mock("../../hooks/useUpdater", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../hooks/useUpdater")>();
  return {
    ...actual,
    useUpdaterProgress: () => progressState,
  };
});

vi.mock("../../hooks/useUpdaterSync", () => ({
  isSourceSyncVisible: () => false,
}));

const setProgress = (next: Partial<UpdaterProgress>): void => {
  progressState.percent = next.percent ?? 0;
  progressState.transferred = next.transferred ?? 0;
  progressState.total = next.total ?? 0;
  progressState.speed = next.speed ?? 0;
};

const makeUpdater = (overrides: Partial<UseUpdaterApi> = {}): UseUpdaterApi => ({
  status: "downloading",
  currentVersion: "1.4.2",
  newVersion: "1.4.4",
  mandatory: false,
  blocking: false,
  blockingReason: null,
  releaseNotes: "Fixes and improvements.",
  channel: "stable",
  provider: "github",
  autoInstallOnQuit: true,
  checkedAt: null,
  downloadedAt: null,
  error: null,
  autoInstallSupported: true,
  checkForUpdates: vi.fn(async () => undefined),
  downloadUpdate: vi.fn(async () => undefined),
  installUpdate: vi.fn(async () => undefined),
  rollbackUpdate: vi.fn(async () => undefined),
  postpone: vi.fn(async () => undefined),
  openReleasePage: vi.fn(async () => undefined),
  setChannel: vi.fn(async () => undefined),
  setAutoInstall: vi.fn(async () => undefined),
  ...overrides,
});

describe("UpdaterDownloadProgress", () => {
  beforeAll(() => {
    setDesktopBridgeProvider({ desktop: null });
  });

  beforeEach(() => {
    setProgress({ percent: 0, transferred: 0, total: 0, speed: 0 });
    useThemeStore.setState({ family: "noir" });
  });

  afterEach(() => {
    cleanup();
    useThemeStore.setState({ family: "classic" });
  });

  it("renders Noir skin without Classic classes and displays percentage once", () => {
    setProgress({
      percent: 42.4,
      transferred: 4_194_304,
      total: 10_485_760,
      speed: 524_288,
    });

    const { container } = render(
      <I18nProvider>
        <UpdaterDownloadProgress />
      </I18nProvider>,
    );

    expect(container.querySelector(".koma-modal__progress")).toBeNull();
    expect(container.querySelector(".koma-progress-bar")).toBeNull();
    const statusText = screen.getByRole("status").textContent ?? "";
    expect(statusText).not.toContain("42%42%");
    expect(statusText).toContain("42%");
    expect(statusText).toContain("512.0 KB/s");

    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
  });

  it("renders an indeterminate progressbar when total and percent are zero", () => {
    setProgress({ percent: 0, transferred: 0, total: 0, speed: 0 });

    render(
      <I18nProvider>
        <UpdaterDownloadProgress />
      </I18nProvider>,
    );

    const statusText = screen.getByRole("status").textContent ?? "";
    expect(statusText).not.toContain("0%0%");
    expect(statusText).toContain("0%");

    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
  });

  it("renders Classic skin without duplicating the percentage", () => {
    useThemeStore.setState({ family: "classic" });
    setProgress({
      percent: 37,
      transferred: 3_000_000,
      total: 8_000_000,
      speed: 0,
    });

    const { container } = render(
      <I18nProvider>
        <UpdaterDownloadProgress />
      </I18nProvider>,
    );

    expect(container.querySelector(".koma-modal__progress")).not.toBeNull();
    const statusText = screen.getByRole("status").textContent ?? "";
    expect(statusText).not.toContain("37%37%");
    expect(statusText).toContain("37%");
  });
});

describe("UpdateModalNoir", () => {
  beforeEach(() => {
    setProgress({ percent: 15, transferred: 1_048_576, total: 6_291_456, speed: 262_144 });
    useThemeStore.setState({ family: "noir" });
  });

  afterEach(() => {
    cleanup();
    useThemeStore.setState({ family: "classic" });
  });

  it("places progress above the action button row so Later does not stretch inline", () => {
    const onClose = vi.fn();

    render(
      <I18nProvider>
        <UpdateModalNoir
          open
          currentVersion="1.4.2"
          newVersion="1.4.4"
          releaseNotes={"### FIXED\n- Runtime bootstrap"}
          onClose={onClose}
          updater={makeUpdater({ status: "downloading" })}
        />
      </I18nProvider>,
    );

    const status = screen.getByRole("status");
    const laterButton = screen.getByRole("button", { name: "Later" });
    const footer = laterButton.closest("footer");
    expect(footer).not.toBeNull();
    expect(footer?.contains(status)).toBe(true);
    // The progress status block sits directly inside the column footer, while
    // `Later` sits in a dedicated child row below it.
    expect(laterButton.parentElement).not.toBe(status.parentElement);
    expect(status.parentElement).toBe(footer);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
