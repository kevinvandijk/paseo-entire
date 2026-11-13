// An in-memory settings store with the write rules of Paseo's daemon (PluginSettingsStore in
// @getpaseo/server 0.15.0, which a plugin cannot import): the SDK's own write contract, the
// revision check ("missing" before the first save), the plugin's schema, then a JSON check of
// the parsed values. A rejection carries only the joined issue messages, as Paseo reports it.
import { createHash } from "node:crypto";
import { settingsRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { type EntireSettings, entireSettings } from "../../shared/settings";

export type StoreWrite =
  | { status: "saved"; revision: string; values: unknown }
  | { status: "conflict"; error: string }
  | { status: "invalid"; error: string };

function message(error: unknown): string {
  if (error instanceof z.ZodError) return error.issues.map((issue) => issue.message).join("\n");
  return error instanceof Error ? error.message : String(error);
}

export function createSettingsStore() {
  const rpc = settingsRpc(entireSettings.id);
  let raw: string | null = null;
  const writes: StoreWrite[] = [];
  const revision = () => (raw === null ? "missing" : createHash("sha256").update(raw).digest("hex"));

  async function write(values: unknown, expected: string): Promise<StoreWrite> {
    try {
      const request = rpc.write.input.parse({ revision: expected, values });
      if (request.revision !== revision()) {
        return { status: "conflict", error: "Settings changed on another client. Reload before saving again." };
      }
      const parsed = await entireSettings.schema.parseAsync(request.values);
      z.json().parse(parsed);
      raw = JSON.stringify({ version: entireSettings.version, values: parsed });
      return { status: "saved", revision: revision(), values: parsed };
    } catch (error) {
      return { status: "invalid", error: message(error) };
    }
  }

  const recordedWrite = async (values: unknown, expected: string): Promise<StoreWrite> => {
    const result = await write(values, expected);
    writes.push(result);
    return result;
  };

  return {
    /** The stored file, or null before the first save. */
    get raw() {
      return raw;
    },
    writes,
    read: async (): Promise<{ status: "ready"; revision: string; values: EntireSettings }> => {
      const values = raw === null ? {} : (JSON.parse(raw) as { values: unknown }).values;
      return { status: "ready", revision: revision(), values: await entireSettings.schema.parseAsync(values) };
    },
    write: recordedWrite,
    /** `useSettings(...).save`: true when saved; a rejection's error is the screen's save error. */
    save: async (values: EntireSettings, expected: string): Promise<boolean> => (await recordedWrite(values, expected)).status === "saved",
  };
}
