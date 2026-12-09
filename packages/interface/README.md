# @koma/interface

Shared React UI consumed by the `apps/tauri` desktop shell.
Every user-facing screen, hook, and feature lives here; the shells only wire up
the bridge (`@koma/interface/adapters/*`) before importing `@koma/interface/main`.

## Layout

```
packages/interface   ← this package: React app (pages, features, hooks…)
packages/ui          ← design system
packages/auth        ← auth client (RuntimeAdapter)
packages/types       ← shared contracts (desktop-api, desktop-events, workspace…)
apps/tauri           ← Tauri shell implementing the desktop-api contract
```

## Shell entry point

```ts
// 1. Register the Tauri bridge provider before any UI import.
import { setDesktopBridgeProvider } from "@/lib/desktop-bridge";

// 2. Render the app (side-effect import — registers i18n, query client, etc.).
import "@koma/interface/main";
```

See `packages/interface/src/lib/tauri/register.ts` for the working example.
