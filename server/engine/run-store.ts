import { type RunState, isTerminalPhase } from "../../shared/run-state";

/** Runs kept in memory per workspace. Finished runs beyond the limit are dropped, oldest first. */
export class RunStore<Record extends { state: RunState }> {
  private readonly byId = new Map<string, Record>();
  private readonly byWorkspace = new Map<string, string[]>();

  constructor(private readonly maxRunsPerWorkspace = 20) {}

  add(record: Record): void {
    const { id, workspaceId } = record.state;
    this.byId.set(id, record);
    const ids = this.byWorkspace.get(workspaceId) ?? [];
    ids.push(id);
    this.byWorkspace.set(workspaceId, ids);
    this.prune(workspaceId);
  }

  get(id: string): Record | undefined {
    return this.byId.get(id);
  }

  /** Newest first. */
  list(workspaceId: string): Record[] {
    const ids = this.byWorkspace.get(workspaceId) ?? [];
    return ids
      .map((id) => this.byId.get(id))
      .filter((record): record is Record => record !== undefined)
      .reverse();
  }

  active(): Record[] {
    return [...this.byId.values()].filter((record) => !isTerminalPhase(record.state.phase));
  }

  activeFor(workspaceId: string): Record[] {
    return this.list(workspaceId).filter((record) => !isTerminalPhase(record.state.phase));
  }

  private prune(workspaceId: string): void {
    const ids = this.byWorkspace.get(workspaceId) ?? [];
    let excess = ids.length - this.maxRunsPerWorkspace;
    for (const id of [...ids]) {
      if (excess <= 0) break;
      const record = this.byId.get(id);
      if (record && !isTerminalPhase(record.state.phase)) continue;
      this.byId.delete(id);
      ids.splice(ids.indexOf(id), 1);
      excess -= 1;
    }
  }
}
