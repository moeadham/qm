export const SPEECH_ORIGIN = "wss://api.allmodels.io";

export interface SpeechConfig {
  apiKey: string;
  model: string;
  url: string;
}

export function speechConfig(env: NodeJS.ProcessEnv): SpeechConfig | undefined {
  const apiKey = env.ALLMODELS_API_KEY?.trim();
  if (!apiKey) return undefined;
  return { apiKey, model: "assemblyai/universal-3-5-pro-realtime", url: `${SPEECH_ORIGIN}/oai/realtime` };
}
