import type { PluginClientContext } from "@getpaseo/plugin/client";
import { copy } from "./client/copy";
import { ReviewsPanel } from "./client/panel/reviews-panel";
import { SettingsScreen } from "./client/settings-screen";
import { startFromAgent } from "./client/start-review";
import { PANEL_ID, SETTINGS_SCREEN_ID, setClient } from "./client/store";
import { ReviewTimelineRow } from "./client/timeline-row";
import { TIMELINE_ROW_KIND, TIMELINE_ROW_VERSION, timelineRowSchema } from "./shared/timeline-row";

export default function contribute(client: PluginClientContext) {
  setClient(client);
  const cleanups = [
    client.addWorkspacePanel({
      id: PANEL_ID,
      title: copy.panelTitle,
      icon: "ScanSearch",
      locations: ["explorer", "workspace"],
      Component: ReviewsPanel,
    }),
    client.addSettingsScreen({
      id: SETTINGS_SCREEN_ID,
      title: copy.settings.screenTitle,
      icon: "FolderGit2",
      Component: SettingsScreen,
    }),
    client.addSlashCommand({
      name: "entire-review",
      description: copy.commands.slashDescription,
      argumentHint: copy.commands.slashHint,
      context: "agent",
      onSubmit: (context) => startFromAgent(context, context.args),
    }),
    client.addCommandCenterItem({
      id: "start-review",
      title: copy.commands.startReview,
      icon: "ScanSearch",
      context: "agent",
      keywords: ["entire", "review", "code review", "reviewers", "judge", "gate"],
      onSelect: (context) => startFromAgent(context),
    }),
    client.addCommandCenterItem({
      id: "open-reviews",
      title: copy.commands.openReviews,
      icon: "ScanSearch",
      context: "workspace",
      keywords: ["entire", "review", "reviews", "findings", "verdict", "gate"],
      onSelect({ openPanel }) {
        openPanel(PANEL_ID, { location: "explorer" });
      },
    }),
    client.addCommandCenterItem({
      id: "open-settings",
      title: copy.commands.settings,
      icon: "Settings",
      context: "global",
      onSelect({ openSettings }) {
        openSettings(SETTINGS_SCREEN_ID);
      },
    }),
    client.addTimelineRenderer({
      kind: TIMELINE_ROW_KIND,
      version: TIMELINE_ROW_VERSION,
      schema: timelineRowSchema,
      Component: ReviewTimelineRow,
    }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
    setClient(null);
  };
}
