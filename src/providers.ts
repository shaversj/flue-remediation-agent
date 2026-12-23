import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

const defaultModel = "minimax/MiniMax-M4";
const providers = [
  { name: "minimax", keyName: "MINIMAX_API_KEY", create: minimaxProvider },
  { name: "openai", keyName: "OPENAI_API_KEY", create: openaiProvider },
  {
    name: "anthropic",
    keyName: "ANTHROPIC_API_KEY",
    create: anthropicProvider,
  },
] as const;
export const providerNames = providers.map(({ name }) => name);
export const providerKeys = providers.map(({ keyName }) => keyName);

// Only fixed, non-sensitive configuration errors may reach CLI and CI logs.
export class ModelConfigurationError extends Error {}

export function selectModel(override?: string, configured?: string) {
  const specifier = override?.trim() || configured?.trim() || defaultModel;
  // Match the entire specifier against the pinned catalog. Configuration
  // cannot supply an endpoint, module path or credential name.
  const [name] = specifier.split("/");
  const provider = providers.find((entry) => entry.name === name);
  const models = provider?.create().getModels();
  const model = models?.find(({ id }) => name + "/" + id === specifier);
  if (!provider || !model)
    throw new ModelConfigurationError("Unsupported FLUE_MODEL");
  return Object.freeze({
    provider: provider.name,
    id: model.id,
    specifier,
    keyName: provider.keyName,
  });
}
