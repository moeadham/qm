export const SPEECH_ORIGIN = "wss://api.allmodels.io";

export interface SpeechConfig {
  apiKey: string;
  model: string;
  language?: string;
}

export function speechConfig(env: NodeJS.ProcessEnv): SpeechConfig | undefined {
  const apiKey = env.ALLMODELS_API_KEY?.trim();
  if (!apiKey) return undefined;
  const language = env.ALLMODELS_STT_LANGUAGE?.trim();
  return {
    apiKey,
    model: env.ALLMODELS_STT_MODEL?.trim() || "assemblyai/universal-3-5-pro-realtime",
    ...(language ? { language } : {}),
  };
}
