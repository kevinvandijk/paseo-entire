import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export type PaseoApi = PluginHandlerContext["paseo"];

/** The directory of a Paseo workspace, or null when the daemon does not know the workspace. */
export async function workspaceDirectory(
  paseo: PaseoApi,
  workspaceId: string,
): Promise<string | null> {
  const workspace = await paseo.workspaces.ref(workspaceId).refresh();
  if (!workspace) return null;
  return workspace.workspaceDirectory ?? workspace.projectRootPath ?? null;
}
