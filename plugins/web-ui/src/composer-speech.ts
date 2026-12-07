import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { ref } from "lit/directives/ref.js";
import { Mic, Square, X } from "lucide";
import { api } from "./core-bridge";
import { icon } from "./icons";
import { appState } from "./shell-state";
import { SpeechInput, type SpeechConnection } from "./speech";
import { SpeechWaveform } from "./speech-waveform";
import { tip } from "./tooltip";
import { fieldSelect } from "./ui";

function joiner(draft: string): string {
  return draft && !/\s$/.test(draft) ? " " : "";
}

function appendToDraft(draft: string, text: string): string {
  return text ? `${draft}${joiner(draft)}${text}` : draft;
}

export interface ComposerSpeechHost {
  draft: () => string;
  thread: () => string | null;
  draw: () => void;
  resize: () => void;
  idle: () => void;
  error: (message: string) => void;
  dictated: (draft: string) => void;
}

export interface ComposerSpeechView {
  blocked: boolean;
  input: () => TemplateResult;
  toolbar: () => TemplateResult;
  send: () => TemplateResult;
}

export function createComposerSpeech(host: ComposerSpeechHost) {
  let disposed = false;
  let sending = false;
  let thread: string | null = null;
  let preview = "";
  let followTail = true;
  const display = document.createElement("div");
  display.className = "composer-input speech-input-display";
  display.setAttribute("aria-hidden", "true");
  display.dir = "auto";
  const waveform = new SpeechWaveform();
  const speech = new SpeechInput({
    amplitude: (level) => waveform.push(level),
    changed: () => {
      if (!disposed) host.draw();
    },
    state: (state) => {
      if (state === "idle" || state === "starting") {
        preview = "";
        followTail = true;
        waveform.reset();
      }
      if (disposed) return;
      host.draw();
      host.resize();
      if (state === "idle") host.idle();
    },
    error: (message) => {
      if (!disposed) host.error(message);
    },
    text: (text) => {
      if (!disposed && host.thread() === thread) host.dictated(appendToDraft(host.draft(), text));
    },
    preview: (text) => {
      preview = text;
      if (disposed) return;
      host.draw();
      host.resize();
    },
    configure: (signal) => api<SpeechConnection>("/api/speech", { signal }),
  });
  const refreshDevices = () => {
    void speech.refreshMicrophones();
  };
  refreshDevices();
  navigator.mediaDevices?.addEventListener?.("devicechange", refreshDevices);
  const cancelHidden = () => {
    if (document.visibilityState === "hidden") speech.cancel();
  };
  document.addEventListener("visibilitychange", cancelHidden);

  const active = () => speech.state !== "idle";
  const draft = () => appendToDraft(host.draft(), preview);

  function input(): TemplateResult {
    const current = host.draft();
    render(
      html`${current}${preview ? html`${joiner(current)}<span class="speech-partial">${preview}</span>` : nothing}`,
      display,
    );
    return html`<div class="speech-input-wrap">
      <textarea
        class="composer-input speech-input-readonly"
        dir="auto"
        rows="1"
        readonly
        aria-label="Dictation draft"
        placeholder="Speak your instruction…"
        .value=${live(draft())}
        @input=${(event: InputEvent) => {
          (event.currentTarget as HTMLTextAreaElement).value = draft();
        }}
        @scroll=${(event: Event) => {
          const textarea = event.currentTarget as HTMLTextAreaElement;
          followTail = textarea.scrollHeight - textarea.clientHeight - textarea.scrollTop <= 8;
          display.scrollTop = textarea.scrollTop;
        }}
      ></textarea>
      ${display}
    </div>`;
  }

  function devices(blocked: boolean): TemplateResult {
    const selected = speech.selectedMicrophone;
    return html`<div class="speech-devices">
      <label @focusin=${refreshDevices}
        >Microphone
        ${fieldSelect({
          ariaLabel: "Microphone",
          value: selected,
          disabled: blocked || speech.switchingMicrophone,
          compact: true,
          onChange: (value) => {
            host.error("");
            void speech.selectMicrophone(value);
          },
          options: html`<option value="" ?selected=${!selected}>System default</option>
            ${
              selected && !speech.microphones.some((device) => device.deviceId === selected)
                ? html`<option value=${selected} selected>Previously selected microphone (unavailable)</option>`
                : nothing
            }
            ${speech.microphones.map((device) => html`<option value=${device.deviceId} ?selected=${device.deviceId === selected}>${device.label}</option>`)}`,
        })}
      </label>
    </div>`;
  }

  function recordingToolbar(send: TemplateResult): TemplateResult {
    return html`<div class="composer-toolbar speech-recording-toolbar">
      <button
        type="button"
        class="icon-btn speech-recording-cancel"
        aria-label="Cancel dictation"
        ${tip("Cancel dictation")}
        @click=${() => speech.cancel()}
      >
        ${icon(X, 18)}
      </button>
      <div
        class="speech-recording-track"
        role="img"
        aria-label="Live microphone waveform: newest sound enters from the right"
      >
        <canvas class="speech-recording-waveform" aria-hidden="true" ${ref(waveform.attach)}></canvas>
      </div>
      <button
        type="button"
        class="icon-btn composer-mic recording"
        aria-label="Stop recording"
        ${tip("Stop dictation")}
        @click=${() => speech.stop()}
      >
        ${icon(Square, 18)}
      </button>
      ${send}
    </div>`;
  }

  function pendingToolbar(send: TemplateResult): TemplateResult {
    const starting = speech.state === "starting";
    return html`<div class="composer-toolbar speech-pending-toolbar">
      <span role="status">${starting ? "Connecting microphone…" : "Finishing transcription…"}</span>
      ${
        starting
          ? html`<button type="button" class="icon-btn" aria-label="Cancel dictation" @click=${() => speech.cancel()}>
              ${icon(X, 18)}
            </button>`
          : nothing
      }
      ${send}
    </div>`;
  }

  return {
    active,
    draft,
    busy: () => sending || speech.state === "starting",
    render(view: ComposerSpeechView): TemplateResult {
      if (!active()) return html`${view.input()} ${view.toolbar()}`;
      if (view.blocked || host.thread() !== thread) queueMicrotask(() => speech.cancel());
      if (speech.state === "recording")
        return html`${input()} ${devices(view.blocked)} ${recordingToolbar(view.send())}`;
      return html`${input()} ${pendingToolbar(view.send())}`;
    },
    button(disabled: boolean): TemplateResult | typeof nothing {
      if (appState.me?.speechEnabled !== true) return nothing;
      return html`<button
        type="button"
        class="icon-btn composer-mic"
        aria-label="Dictate instruction"
        aria-pressed="false"
        ${tip("Dictate instruction")}
        ?disabled=${disabled || sending}
        @click=${() => {
          thread = host.thread();
          host.error("");
          void speech.start();
        }}
      >
        ${icon(Mic, 18)}
      </button>`;
    },
    follow(textarea: HTMLTextAreaElement): void {
      if (!textarea.readOnly) return;
      if (followTail) textarea.scrollTop = textarea.scrollHeight;
      const scrollbar = Math.max(0, textarea.offsetWidth - textarea.clientWidth);
      display.style.paddingRight = `${(parseFloat(getComputedStyle(textarea).paddingRight) || 0) + scrollbar}px`;
      display.scrollTop = textarea.scrollTop;
    },
    async stopForSend(): Promise<boolean> {
      sending = true;
      try {
        return await speech.stop();
      } finally {
        sending = false;
        if (!disposed) host.draw();
      }
    },
    cancel: () => speech.cancel(),
    dispose(): void {
      disposed = true;
      speech.cancel();
      waveform.dispose();
      navigator.mediaDevices?.removeEventListener?.("devicechange", refreshDevices);
      document.removeEventListener("visibilitychange", cancelHidden);
    },
  };
}
