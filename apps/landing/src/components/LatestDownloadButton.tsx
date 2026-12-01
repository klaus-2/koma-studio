"use client";
import { useEffect, useState } from "react";
import { Download } from "lucide-react";
import { SITE_RELEASES_URL } from "@/lib/project";
import {
  formatInstallerMeta,
  RELEASES_LIST_API,
  resolveLatestWindowsInstaller,
  type GithubReleaseSummary,
  type ResolvedWindowsInstaller,
} from "@/lib/release-download";

export default function LatestDownloadButton() {
  const [installer, setInstaller] = useState<ResolvedWindowsInstaller | null>(null);

  useEffect(() => {
    let alive = true;

    const load = async () => {
      try {
        const response = await fetch(RELEASES_LIST_API);
        if (!response.ok) return;
        const payload: unknown = await response.json();
        if (!alive || !Array.isArray(payload)) return;

        const resolved = resolveLatestWindowsInstaller(
          payload as ReadonlyArray<GithubReleaseSummary>,
        );
        if (resolved) {
          setInstaller(resolved);
        }
      } catch {
      }
    };

    void load();
    return () => {
      alive = false;
    };
  }, []);

  return (
    <a
      data-latest-download
      href={installer?.url ?? SITE_RELEASES_URL}
      target="_blank"
      rel="noreferrer"
      className="btn-ghost"
    >
      <Download size={18} /> Download for Windows
      {installer && (
        <span className="font-[family-name:var(--font-mono)] text-[11px] uppercase tracking-widest text-paper/50">
          {formatInstallerMeta(installer)}
        </span>
      )}
      <span
        data-latest-meta
        className="font-[family-name:var(--font-mono)] text-[11px] uppercase tracking-widest text-paper/50"
        hidden
      />
    </a>
  );
}
