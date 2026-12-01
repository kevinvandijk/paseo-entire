import type { PluginClientContext } from "@getpaseo/plugin/client";
import { RepositorySettings } from "./client/repository-settings";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "repositories",
    title: "Repositories",
    icon: "FolderGit2",
    Component: RepositorySettings,
  });
  client.addCommandCenterItem({
    id: "configure",
    title: "Configure Entire Reviews",
    icon: "Settings",
    context: "global",
    onSelect({ openSettings }) {
      openSettings("repositories");
    },
  });
  return () => {};
}
