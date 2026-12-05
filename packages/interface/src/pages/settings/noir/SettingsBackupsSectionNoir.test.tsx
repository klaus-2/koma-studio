import { fireEvent, render, screen } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  WorkspaceBackupsState,
  WorkspaceBackupsTranslationFn,
} from "../useWorkspaceBackups";
import { SettingsBackupsSectionNoir } from "./SettingsBackupsSectionNoir";

const mockUseWorkspaceBackups = vi.fn<() => WorkspaceBackupsState>();

vi.mock("../useWorkspaceBackups", () => ({
  formatBackupSize: (sizeBytes: number): string => `${sizeBytes} B`,
  formatBackupTimestamp: (modifiedAt: string): string => modifiedAt,
  useWorkspaceBackups: (): WorkspaceBackupsState => mockUseWorkspaceBackups(),
}));

const t: WorkspaceBackupsTranslationFn = (key, params) => {
  if (params && "value" in params) {
    return `${key}:${String(params.value)}`;
  }
  return key;
};

function createState(overrides: Partial<WorkspaceBackupsState> = {}): WorkspaceBackupsState {
  return {
    available: true,
    loading: false,
    backups: [
      {
        fileName: "workspace-2026-04-01.koma",
        path: "/backups/workspace-2026-04-01.koma",
        modifiedAt: "2026-04-01T12:00:00Z",
        sizeBytes: 2048,
      },
    ],
    confirmingFileName: null,
    busyFileName: null,
    feedback: null,
    requestRestore: vi.fn(),
    confirmRestore: vi.fn(),
    cancelRestore: vi.fn(),
    ...overrides,
  };
}

class MockIntersectionObserver implements IntersectionObserver {
  readonly root: Element | Document | null = null;
  readonly rootMargin: string = "";
  readonly thresholds: ReadonlyArray<number> = [];

  disconnect(): void {}
  observe(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  unobserve(): void {}
}

describe("SettingsBackupsSectionNoir", () => {
  beforeAll(() => {
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    mockUseWorkspaceBackups.mockReset();
  });

  it("renders the restore confirmation dialog with title and body when confirmingFileName is set", () => {
    mockUseWorkspaceBackups.mockReturnValue(
      createState({ confirmingFileName: "workspace-2026-04-01.koma" }),
    );

    render(<SettingsBackupsSectionNoir t={t} />);

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeTruthy();
    expect(screen.getByText("desktop.backups.restoreConfirmTitle")).toBeTruthy();
    expect(
      screen.getByText("desktop.backups.restoreConfirmBody:workspace-2026-04-01.koma"),
    ).toBeTruthy();
  });

  it("calls cancelRestore on Escape and closes the dialog when confirmingFileName becomes null", () => {
    const cancelRestore = vi.fn();
    mockUseWorkspaceBackups.mockReturnValue(
      createState({
        confirmingFileName: "workspace-2026-04-01.koma",
        cancelRestore,
      }),
    );

    const { rerender } = render(<SettingsBackupsSectionNoir t={t} />);
    expect(screen.getByRole("dialog")).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(cancelRestore).toHaveBeenCalledTimes(1);

    mockUseWorkspaceBackups.mockReturnValue(
      createState({
        confirmingFileName: null,
        cancelRestore,
      }),
    );
    rerender(<SettingsBackupsSectionNoir t={t} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("calls cancelRestore when clicking the Cancel button", () => {
    const cancelRestore = vi.fn();
    mockUseWorkspaceBackups.mockReturnValue(
      createState({
        confirmingFileName: "workspace-2026-04-01.koma",
        cancelRestore,
      }),
    );

    render(<SettingsBackupsSectionNoir t={t} />);
    fireEvent.click(screen.getByRole("button", { name: "desktop.backups.restoreConfirmCancel" }));
    expect(cancelRestore).toHaveBeenCalledTimes(1);
  });

  it("calls confirmRestore when clicking the Accept button and disables it while busy", () => {
    const confirmRestore = vi.fn();
    mockUseWorkspaceBackups.mockReturnValue(
      createState({
        confirmingFileName: "workspace-2026-04-01.koma",
        confirmRestore,
      }),
    );

    const { rerender } = render(<SettingsBackupsSectionNoir t={t} />);
    const acceptButton = screen.getByRole("button", {
      name: "desktop.backups.restoreConfirmAccept",
    });
    expect(acceptButton.hasAttribute("disabled")).toBe(false);

    fireEvent.click(acceptButton);
    expect(confirmRestore).toHaveBeenCalledTimes(1);

    mockUseWorkspaceBackups.mockReturnValue(
      createState({
        confirmingFileName: "workspace-2026-04-01.koma",
        busyFileName: "workspace-2026-04-01.koma",
        confirmRestore,
      }),
    );
    rerender(<SettingsBackupsSectionNoir t={t} />);
    expect(
      screen
        .getByRole("button", { name: "desktop.backups.restoreConfirmAccept" })
        .hasAttribute("disabled"),
    ).toBe(true);
  });
});
