import { useRpc } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { startReviewRpc } from "../../shared/rpc";
import { copy } from "../copy";
import { Button, ErrorLine, IconButton, TextButton, useText, useUi } from "../ui-kit";

type MaybeText = string | null;

/** "Start review" with the optional extra prompt (state D). Hidden while a run is active. */
export function StartArea({
  workspaceId,
  takesExtraPrompt,
  blocked,
  checking,
  hasRuns,
  onStarted,
}: {
  workspaceId: string;
  takesExtraPrompt: boolean;
  blocked: boolean;
  checking: boolean;
  hasRuns: boolean;
  onStarted(): void;
}) {
  const text = useText();
  const { theme, width } = useUi();
  const start = useRpc(startReviewRpc);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MaybeText>(null);
  const [promptOpen, setPromptOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const disabled = blocked || checking;

  const press = async () => {
    setBusy(true);
    setError(null);
    try {
      const extraPrompt = takesExtraPrompt && promptOpen ? prompt.trim() : "";
      const result = await start({ workspaceId, ...(extraPrompt ? { extraPrompt } : {}) });
      if (!result.ok) setError(copy.couldNotStart(result.error.message));
      else onStarted();
    } catch (failure) {
      setError(copy.couldNotStart(failure instanceof Error ? failure.message : String(failure)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ gap: 8 }}>
      <Button
        label={copy.startReview}
        busyLabel={copy.starting}
        icon="Play"
        variant="primary"
        busy={busy}
        disabled={disabled}
        fullWidth={width === "narrow"}
        onPress={() => void press()}
      />
      {error ? <ErrorLine message={error} /> : null}
      {blocked ? <Text style={text.secondary}>{copy.fixProblemFirst}</Text> : checking ? <Text style={text.secondary}>{copy.checking}</Text> : null}
      {takesExtraPrompt ? (
        promptOpen ? (
          <View style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text style={[text.secondary, { flex: 1 }]}>{copy.extraPrompt}</Text>
              <IconButton
                icon="X"
                accessibilityLabel={copy.removeExtraPrompt}
                onPress={() => {
                  setPrompt("");
                  setPromptOpen(false);
                }}
              />
            </View>
            <TextInput
              accessibilityLabel={copy.extraPrompt}
              value={prompt}
              onChangeText={setPrompt}
              placeholder={copy.extraPromptPlaceholder}
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              numberOfLines={2}
              style={{
                minHeight: 44,
                maxHeight: 120,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                borderRadius: 6,
                padding: 8,
                color: theme.colors.foreground,
                fontSize: 13,
                textAlignVertical: "top",
              }}
            />
            <Text style={text.secondary}>{copy.extraPromptHint}</Text>
          </View>
        ) : (
          <TextButton label={copy.addExtraPrompt} icon="Plus" onPress={() => setPromptOpen(true)} />
        )
      ) : null}
      {!hasRuns ? <Text style={text.secondary}>{copy.noRunsYet}</Text> : null}
    </View>
  );
}
