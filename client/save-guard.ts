/**
 * Tracks settings saves still in flight. While one is pending, closing or discarding the form
 * is ignored: the save could still persist the draft the person meant to throw away.
 */
export interface SaveGuard {
  readonly saving: boolean;
  /** Runs a save, marking the form as saving until it settles (resolved or rejected). */
  run<Result>(save: () => Promise<Result>): Promise<Result>;
  /** An action that does nothing while a save is pending. */
  guard(action: () => void): () => void;
}

export function createSaveGuard(onChange: (saving: boolean) => void): SaveGuard {
  let pending = 0;
  return {
    get saving() {
      return pending > 0;
    },
    async run(save) {
      pending += 1;
      onChange(true);
      try {
        return await save();
      } finally {
        pending -= 1;
        onChange(pending > 0);
      }
    },
    guard(action) {
      return () => {
        if (pending === 0) action();
      };
    },
  };
}
