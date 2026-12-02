import { settingsProxy } from "@/lib/settings-proxy";

export const { GET, PUT, DELETE } = settingsProxy(
  () => "/teleport-delegation",
  "Teleport delegation session"
);
