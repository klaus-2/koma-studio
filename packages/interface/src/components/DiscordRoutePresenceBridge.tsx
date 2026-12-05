import { useEffect } from "react";

import type { RoutePath } from "../app-router";
import type { AuthUser } from "../contexts/AuthContext";
import { resolveRoutePresence } from "../discord-route-presence";
import { useDiscordRPC } from "../hooks/useDiscordRPC";

export interface DiscordRoutePresenceBridgeProps {
  user: AuthUser | null;
  route: RoutePath;
  isAuthenticated: boolean;
  isLoading: boolean;
}

export const DiscordRoutePresenceBridge = ({
  user,
  route,
  isAuthenticated,
  isLoading,
}: DiscordRoutePresenceBridgeProps) => {
  const discord = useDiscordRPC(user);
  const {
    setDashboard: setDiscordDashboard,
    setIdle: setDiscordIdle,
    setPreset: setDiscordPreset,
  } = discord;

  useEffect(() => {
    if (isLoading || !discord.enabled || !discord.isAvailable) {
      return;
    }

    const syncRoutePresence = async (): Promise<void> => {
      if (route === "dashboard" && isAuthenticated) {
        return;
      }

      const presence = resolveRoutePresence(route, isAuthenticated);

      if (presence.kind === "preset") {
        await setDiscordPreset(presence.preset);
        return;
      }
      if (presence.kind === "dashboard") {
        await setDiscordDashboard();
        return;
      }
      await setDiscordIdle();
    };

    void syncRoutePresence();
  }, [
    discord.enabled,
    discord.isAvailable,
    isAuthenticated,
    isLoading,
    route,
    setDiscordDashboard,
    setDiscordIdle,
    setDiscordPreset,
  ]);

  return null;
};
