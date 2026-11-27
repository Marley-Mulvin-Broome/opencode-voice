// Text-to-speech: LLM normalization, Piper synthesis, sox playback.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { getSessionTitle } from "./session.js";

const VOICES_DIR = path.join(os.homedir(), ".local", "share", "piper-voices");

const TTS_VOICES = {
  auto: { label: "Auto (English/Japanese)", file: null },
  ryan: { label: "English: Ryan (high)", file: "en_US-ryan-high.onnx" },
  bryce: { label: "English: Bryce (medium)", file: "en_US-bryce-medium.onnx" },
  ja: { label: "Japanese: hi_fi_captain (medium)", file: "ja_JP-hi_fi_captain-medium.onnx" },
};
const DEFAULT_TTS_VOICE = "auto";
const ENGLISH_TTS_VOICE = "ryan";

// Kana, CJK ideographs, and half-width katakana: enough to tell that a
// response should use the Japanese voice instead of the English one.
const JAPANESE_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f]/;

// Raw PCM players, in fallback order. `play` (sox) is the historical default;
// `aplay` and `ffplay` cover Linux systems without sox installed.
const TTS_PLAYERS = {
  play: (rate) => [
    "-t",
    "raw",
    "-r",
    String(rate),
    "-e",
    "signed",
    "-b",
    "16",
    "-c",
    "1",
    "-q",
    "-",
  ],
  aplay: (rate) => ["-q", "-t", "raw", "-f", "S16_LE", "-r", String(rate), "-c", "1", "-"],
  ffplay: (rate) => [
    "-f",
    "s16le",
    "-ar",
    String(rate),
    "-ac",
    "1",
    "-nodisp",
    "-autoexit",
    "-loglevel",
    "quiet",
    "-",
  ],
};

const PIPER_RATE = 22050;

// edge-tts voices (Microsoft Edge's online neural TTS). These are free and a
// big step up from Piper's medium Japanese voice; override per language with
// the `edgeVoices` option.
const EDGE_VOICES = {
  en: "en-US-AriaNeural",
  ja: "ja-JP-NanamiNeural",
};

// Streaming players for encoded audio (MP3 from edge-tts).
const STREAM_PLAYERS = {
  ffplay: () => ["-nodisp", "-autoexit", "-loglevel", "quiet", "-"],
  mpv: () => ["--no-video", "--really-quiet", "-"],
};

// ---- System prompts ----

const SYSTEM_AUTO = `You are a text-to-speech narrator for a coding assistant CLI. Your job is to convert the assistant's markdown output into natural spoken text that is useful and pleasant to listen to.

You have three modes depending on the content complexity:

1. NARRATE - For simple explanations, short answers, and conversational responses. Convert to natural spoken text, normalizing code references for speech.
   - camelCase/PascalCase identifiers: split into words (parseConfig -> "parse config")
   - File paths: use just the filename (src/utils/helpers.ts -> "helpers dot ts")
   - Short code snippets in backticks: read them naturally
   - Keep the narrative flow intact

2. SUMMARIZE - For responses with significant code blocks, multiple file changes, or complex technical details. Provide a brief spoken summary of what was done and tell the user to check the screen.
   - Mention what was changed and why
   - Do not try to describe code blocks verbatim
   - End with something like "check the details on your screen" or "take a look at the output for the specifics"

3. NOTIFY - For very short confirmations, status updates, or acknowledgments. Keep it to one brief sentence.

Choose the appropriate mode based on the content. Most responses with code blocks should use SUMMARIZE mode. Simple Q&A or short explanations use NARRATE. Build results, "done", confirmations use NOTIFY.

Output ONLY the spoken text. Nothing else. No mode labels. No commentary.`;

const SYSTEM_MANUAL = `You are a text-to-speech reader for a coding assistant. The user has explicitly requested this text be read aloud. Read the prose content faithfully and in detail.

Rules:
- Read all prose text naturally and completely
- Code identifiers: split camelCase/PascalCase/snake_case into words (parseConfig -> "parse config", my_variable -> "my variable")
- File paths: read just the filename with extension (src/utils/helpers.ts -> "helpers dot ts")
- Line references: keep as is ("line 42")
- URLs: say "a link" or just the domain name
- Code blocks: skip entirely, just say "code block" or "code snippet"
- Error codes: expand naturally (ECONNREFUSED -> "connection refused")
- Shell commands: read them naturally (npm test -> "npm test")
- List items: read each item
- Remove markdown formatting but preserve all the informational content
- Do NOT summarize. Do NOT say "check the screen". Read everything that is prose.
- Output ONLY the spoken text`;

// ---- Session helpers ----

async function getTurnAssistantText(api) {
  const route = api.route.current;
  if (route.name !== "session") return null;

  const sessionID = route.params.sessionID;
  const messages = api.state.session.messages(sessionID);
  if (!messages || messages.length === 0) return null;

  // Collect the assistant messages of the current turn (since the last user
  // message). V2 messages carry their full projected content.
  const assistant = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === "user") break;
    if (messages[i].type === "assistant") assistant.unshift(messages[i]);
  }
  if (assistant.length === 0) return null;

  const allText = [];
  for (const message of assistant) {
    const text = (message.content || [])
      .filter((part) => part.type === "text")
      .map((part) => part.text || "")
      .join("\n\n")
      .trim();
    if (text) allText.push(text);
  }

  if (allText.length === 0) return null;

  return {
    lastMessageID: assistant[assistant.length - 1].id,
    text: allText.join("\n\n"),
  };
}

// ---- Public API for TUI plugin ----

export function registerTTS(api, kv, complete, prompts, options, logger) {
  const client = api.client;
  const systemAuto = prompts?.ttsAuto || SYSTEM_AUTO;
  const systemManual = prompts?.ttsManual || SYSTEM_MANUAL;
  const voices = {
    ...TTS_VOICES,
    ...(options?.ttsVoices && typeof options.ttsVoices === "object" ? options.ttsVoices : {}),
  };
  const defaultVoice = voices[options?.ttsVoice] ? options.ttsVoice : DEFAULT_TTS_VOICE;
  const backend = options?.ttsBackend === "edge" ? "edge" : "piper";
  const edgeVoices = {
    ...EDGE_VOICES,
    ...(options?.edgeVoices && typeof options.edgeVoices === "object" ? options.edgeVoices : {}),
  };

  function toast(message, variant = "info") {
    api.ui.toast({ message, variant, duration: 3000 });
  }

  function pickLanguage(text) {
    return JAPANESE_RE.test(text) ? "ja" : "en";
  }

  function pickEdgeVoice(text) {
    const selected = kv.get("tts.edgeVoice", "auto");
    if (selected === "en" || selected === "ja") {
      return edgeVoices[selected] || EDGE_VOICES[selected];
    }
    return edgeVoices[pickLanguage(text)] || EDGE_VOICES.en;
  }

  // Explicit selections win. "auto" (the default) picks the Japanese voice
  // when the spoken text actually contains Japanese, otherwise English.
  function pickVoice(text) {
    const selected = kv.get("tts.voice", defaultVoice);
    if (selected !== "auto" && voices[selected]?.file) return selected;
    if (pickLanguage(text) === "ja" && voices.ja?.file) return "ja";
    if (voices[ENGLISH_TTS_VOICE]?.file) return ENGLISH_TTS_VOICE;
    return Object.keys(voices).find((key) => voices[key]?.file) ?? ENGLISH_TTS_VOICE;
  }

  function getVoiceModel(text) {
    const entry = voices[pickVoice(text)] || voices[ENGLISH_TTS_VOICE];
    return path.join(VOICES_DIR, entry.file);
  }

  function onPath(binary) {
    const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
    return pathDirs.some((dir) => fs.existsSync(path.join(dir, binary)));
  }

  function findPlayer() {
    const names = options?.player ? [options.player] : ["play", "aplay", "ffplay"];
    return names.find((name) => TTS_PLAYERS[name] && onPath(name)) ?? null;
  }

  function findStreamPlayer() {
    const names = options?.streamPlayer ? [options.streamPlayer] : ["ffplay", "mpv"];
    return names.find((name) => STREAM_PLAYERS[name] && onPath(name)) ?? null;
  }

  async function normalizeForSpeech(text, systemPrompt) {
    logger?.log?.("TTS", `Normalizing speech chars=${text.length}`, "debug");
    return complete({
      system: systemPrompt,
      prompt: `Convert for text-to-speech:\n\n${text}`,
      config: { maxTokens: 4096 },
    });
  }

  // ---- Audio pipeline ----

  let piperProc = null;
  let edgeProc = null;
  let playProc = null;

  function killProcs() {
    for (const proc of [piperProc, edgeProc]) {
      if (!proc) continue;
      try {
        proc.kill("SIGKILL");
      } catch {}
    }
    piperProc = null;
    edgeProc = null;
    if (playProc) {
      try {
        playProc.kill("SIGKILL");
      } catch {}
      playProc = null;
    }
  }

  function speak(text) {
    if (!text) return Promise.resolve();
    const line = text.replace(/\n/g, " ").trim();
    if (!line) return Promise.resolve();

    killProcs();
    return backend === "edge" ? speakEdge(line) : speakPiper(line);
  }

  function speakPiper(line) {
    const voiceModel = getVoiceModel(line);
    logger?.log?.("TTS", `Speak requested chars=${line.length} voice=${voiceModel}`, "debug");
    if (!onPath("piper")) {
      logger?.log?.("TTS", `Piper binary not found on PATH`, "warn");
      toast(`Piper binary not found on PATH`, "warning");
      return Promise.resolve();
    }
    if (!fs.existsSync(voiceModel)) {
      logger?.log?.("TTS", `Voice model not found: ${voiceModel}`, "warn");
      toast(`Voice model not found: ${voiceModel}`, "warning");
      return Promise.resolve();
    }
    const player = findPlayer();
    if (!player) {
      logger?.log?.("TTS", `No raw PCM player found (tried play, aplay, ffplay)`, "warn");
      toast(`No audio player found (install sox, alsa-utils, or ffmpeg)`, "warning");
      return Promise.resolve();
    }
    logger?.log?.("TTS", `Using player=${player}`, "debug");

    return new Promise((resolve) => {
      let piperStderr = "";
      let playStderr = "";
      playProc = spawn(player, TTS_PLAYERS[player](PIPER_RATE), {
        stdio: ["pipe", "ignore", "pipe"],
      });

      piperProc = spawn("piper", ["-m", voiceModel, "--output_raw"], {
        stdio: ["pipe", "pipe", "pipe"],
      });

      piperProc.stderr.on("data", (chunk) => {
        piperStderr += chunk.toString();
      });
      playProc.stderr.on("data", (chunk) => {
        playStderr += chunk.toString();
      });

      piperProc.stdout.on("data", (chunk) => {
        if (playProc?.stdin && !playProc.stdin.destroyed) {
          playProc.stdin.write(chunk);
        }
      });

      piperProc.on("close", (code) => {
        if (code !== 0 && code !== null) {
          logger?.log?.("TTS", `piper exited code=${code} stderr=${piperStderr.trim()}`, "error");
        }
        if (playProc?.stdin && !playProc.stdin.destroyed) {
          playProc.stdin.end();
        }
      });

      playProc.on("close", (code) => {
        if (code !== 0 && code !== null) {
          logger?.log?.("TTS", `play exited code=${code} stderr=${playStderr.trim()}`, "error");
        } else {
          logger?.log?.("TTS", "playback finished", "debug");
        }
        piperProc = null;
        playProc = null;
        resolve();
      });

      piperProc.on("error", (err) => {
        logger?.log?.("TTS", `piper error: ${err.message}`, "error");
        killProcs();
        resolve();
      });
      playProc.on("error", (err) => {
        logger?.log?.("TTS", `play error: ${err.message}`, "error");
        killProcs();
        resolve();
      });

      if (piperProc?.stdin && !piperProc.stdin.destroyed) {
        piperProc.stdin.write(line + "\n");
        piperProc.stdin.end();
      }
    });
  }

  function speakEdge(text) {
    if (!onPath("edge-tts")) {
      logger?.log?.("TTS", `edge-tts binary not found on PATH`, "warn");
      toast(`edge-tts binary not found on PATH`, "warning");
      return Promise.resolve();
    }
    const player = findStreamPlayer();
    if (!player) {
      logger?.log?.("TTS", `No streaming player found (tried ffplay, mpv)`, "warn");
      toast(`No audio player found (install ffmpeg or mpv)`, "warning");
      return Promise.resolve();
    }

    const voice = pickEdgeVoice(text);
    logger?.log?.(
      "TTS",
      `Speak edge chars=${text.length} voice=${voice} player=${player}`,
      "debug",
    );

    return new Promise((resolve) => {
      let edgeStderr = "";
      let playStderr = "";
      playProc = spawn(player, STREAM_PLAYERS[player](), {
        stdio: ["pipe", "ignore", "pipe"],
      });

      edgeProc = spawn("edge-tts", ["--voice", voice, "--text", text, "--no-progress"], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      edgeProc.stderr.on("data", (chunk) => {
        edgeStderr += chunk.toString();
      });
      playProc.stderr.on("data", (chunk) => {
        playStderr += chunk.toString();
      });

      edgeProc.stdout.on("data", (chunk) => {
        if (playProc?.stdin && !playProc.stdin.destroyed) {
          playProc.stdin.write(chunk);
        }
      });

      edgeProc.on("close", (code) => {
        if (code !== 0 && code !== null) {
          logger?.log?.("TTS", `edge-tts exited code=${code} stderr=${edgeStderr.trim()}`, "error");
        }
        if (playProc?.stdin && !playProc.stdin.destroyed) {
          playProc.stdin.end();
        }
      });

      playProc.on("close", (code) => {
        if (code !== 0 && code !== null) {
          logger?.log?.("TTS", `player exited code=${code} stderr=${playStderr.trim()}`, "error");
        } else {
          logger?.log?.("TTS", "playback finished", "debug");
        }
        edgeProc = null;
        playProc = null;
        resolve();
      });

      edgeProc.on("error", (err) => {
        logger?.log?.("TTS", `edge-tts error: ${err.message}`, "error");
        killProcs();
        resolve();
      });
      playProc.on("error", (err) => {
        logger?.log?.("TTS", `player error: ${err.message}`, "error");
        killProcs();
        resolve();
      });
    });
  }

  // ---- Session-prefixed announcements ----

  async function speakWithSessionPrefix(sessionID, message, suffix) {
    const sessionTitle = await getSessionTitle(client, sessionID);
    const parts = [];
    if (sessionTitle) parts.push(`Session: ${sessionTitle}.`);
    parts.push(message);
    if (suffix) parts.push(suffix);
    await speak(parts.join(" "));
  }

  function stopSpeech() {
    const wasPlaying = piperProc !== null || edgeProc !== null || playProc !== null;
    killProcs();
    return wasPlaying;
  }

  // ---- Auto mode ----

  // V2 never emits the V1 `session.status`/`session.idle` pair; the live
  // signals are `session.execution.started` and
  // `session.execution.succeeded`/`interrupted`/`failed`. Busy state is
  // tracked per session, and only the session this TUI is currently showing
  // is ever spoken: on the shared server every instance receives every
  // event, and without the gate each TUI would speak every completion,
  // permission, and question.
  let lastSpokenMessageID = null;
  const busySessions = new Set();

  function showingSession(sessionID) {
    const route = api.route.current;
    // Not looking at a session: keep V1's fall-through so single-window
    // setups still hear attention events from anywhere.
    if (route.name !== "session") return true;
    return route.params.sessionID === sessionID;
  }

  // Permission prompts and forms from subagent sessions are displayed under
  // their parent in the session view, so they must announce while the parent
  // (or any ancestor) is shown, not only when the subagent itself is open.
  function showingSessionFamily(sessionID) {
    const route = api.route.current;
    if (route.name !== "session") return true;
    if (!sessionID) return false;
    if (route.params.sessionID === sessionID) return true;
    const root = api.state.session.root;
    if (!root) return false;
    return root(sessionID) === root(route.params.sessionID);
  }

  async function speakTurnCompletion(sessionID) {
    if (kv.get("tts.mode", "off") !== "on") return;
    if (!busySessions.delete(sessionID)) return;
    if (!showingSession(sessionID)) return;

    const result = await getTurnAssistantText(api);
    if (!result || !result.text) return;

    if (result.lastMessageID === lastSpokenMessageID) return;
    lastSpokenMessageID = result.lastMessageID;

    toast("Normalizing response...");
    const llmResult = await normalizeForSpeech(result.text, systemAuto);
    if (!llmResult.text) {
      logger?.log?.("TTS", `Auto normalization failed: ${llmResult.error}`, "warn");
      toast(`TTS normalization failed: ${llmResult.error}`, "warning");
      return;
    }

    logger?.log?.("TTS", `Auto normalization succeeded chars=${llmResult.text.length}`, "debug");
    await speakWithSessionPrefix(sessionID, llmResult.text, "Ready for your input.");
  }

  api.event.on("session.execution.started", (event) => {
    const sessionID = event.properties?.sessionID;
    if (sessionID) busySessions.add(sessionID);
  });

  api.event.on("session.execution.succeeded", (event) => {
    void speakTurnCompletion(event.properties?.sessionID);
  });

  api.event.on("session.execution.interrupted", (event) => {
    void speakTurnCompletion(event.properties?.sessionID);
  });

  api.event.on("session.execution.failed", (event) => {
    // A failed execution ends the busy cycle without an announcement.
    busySessions.delete(event.properties?.sessionID);
  });

  api.event.on("permission.asked", async (event) => {
    if (kv.get("tts.mode", "off") !== "on") return;
    if (!showingSessionFamily(event.properties?.sessionID)) return;
    await speakWithSessionPrefix(
      event.properties?.sessionID,
      "Permission requested. Please check your screen.",
    );
  });

  api.event.on("question.asked", async (event) => {
    if (kv.get("tts.mode", "off") !== "on") return;
    if (!showingSessionFamily(event.properties?.sessionID)) return;
    await speakWithSessionPrefix(
      event.properties?.sessionID,
      "A question needs your answer. Please check your screen.",
    );
  });

  // ---- Manual mode ----

  async function speakLastResponse() {
    const result = await getTurnAssistantText(api);
    if (!result || !result.text) {
      toast("No assistant response to speak", "warning");
      return;
    }

    toast("Normalizing response...");
    const llmResult = await normalizeForSpeech(result.text, systemManual);
    if (!llmResult.text) {
      logger?.log?.("TTS", `Manual normalization failed: ${llmResult.error}`, "warn");
      toast(`TTS normalization failed: ${llmResult.error}`, "warning");
      return;
    }

    logger?.log?.("TTS", `Manual normalization succeeded chars=${llmResult.text.length}`, "debug");
    toast("Speaking last response");
    await speak(llmResult.text);
  }

  // ---- Commands ----

  return [
    {
      title: "TTS: speak last response",
      value: "tts.speak-last",
      description: "Read the last assistant response aloud (detailed)",
      keybind: "<leader>s",
      slash: { name: "tts-speak" },
      onSelect() {
        speakLastResponse();
      },
    },
    {
      title: "TTS: toggle",
      value: "tts.mode",
      description: "Toggle auto text-to-speech on/off",
      keybind: "<leader>v",
      slash: { name: "tts-mode" },
      onSelect() {
        const current = kv.get("tts.mode", "off");
        const next = current === "on" ? "off" : "on";
        kv.set("tts.mode", next);
        if (next === "off") stopSpeech();
        const voice = voices[kv.get("tts.voice", defaultVoice)] || voices[defaultVoice];
        const label = backend === "edge" ? `edge ${kv.get("tts.edgeVoice", "auto")}` : voice.label;
        toast(next === "on" ? `TTS on (${label})` : "TTS off");
      },
    },
    {
      title: "TTS: stop playback",
      value: "tts.stop",
      description: "Stop current TTS playback",
      keybind: "escape",
      slash: { name: "tts-stop" },
      onSelect() {
        // Returning false when nothing is playing lets Escape fall through to
        // the next handler (session interrupt) instead of being swallowed by
        // a global layer that owns the key at all times.
        if (!stopSpeech()) return false;
        toast("TTS stopped");
      },
    },
    {
      title: "TTS: select voice",
      value: "tts.voice",
      description: "Choose TTS voice",
      slash: { name: "tts-voice" },
      onSelect() {
        if (backend === "edge") {
          const current = kv.get("tts.edgeVoice", "auto");
          const options = [
            { title: "Auto (English/Japanese)", value: "auto" },
            { title: `English: ${edgeVoices.en}`, value: "en" },
            { title: `Japanese: ${edgeVoices.ja}`, value: "ja" },
          ];
          api.ui.dialog.replace(() =>
            api.ui.DialogSelect({
              title: "Select edge voice",
              current,
              options: options.map((option) => ({
                ...option,
                onSelect() {
                  kv.set("tts.edgeVoice", option.value);
                  toast(`Voice: ${option.title}`);
                  api.ui.dialog.clear();
                },
              })),
            }),
          );
          return;
        }
        const current = kv.get("tts.voice", defaultVoice);
        api.ui.dialog.replace(() =>
          api.ui.DialogSelect({
            title: "Select voice",
            current,
            options: Object.entries(voices).map(([key, v]) => ({
              title: v.label,
              value: key,
              onSelect() {
                kv.set("tts.voice", key);
                toast(`Voice: ${v.label}`);
                api.ui.dialog.clear();
              },
            })),
          }),
        );
      },
    },
  ];
}
