/**
 * Audio-listening AI suggestions.
 *
 * Records a short snippet of what friends are talking about on the phone and
 * asks Google AI Studio's free-tier Gemini API for 3 ready-to-read-aloud next
 * topics that balance conversational-cue bridges with persona-guided pivots.
 */

import {
  BodyTooLargeError,
  InvalidJsonError,
  readBody,
  sendJson,
  sendPayloadTooLarge,
} from "../../core/http.js";
import type { ModuleDef } from "../../core/modules.js";
import {
  asListenTone,
  configuredModels,
  geminiApiKey,
  ListenUpstreamError,
  MAX_AUDIO_BYTES,
  MAX_LISTEN_BODY_BYTES,
  sanitizeCooldownOpeners,
  sanitizeDislikedOpeners,
  sanitizePreviousHeard,
  sanitizeRecentOpeners,
  sanitizeUserPersona,
  suggestFromAudio,
  validateAudioInput,
} from "./gemini.js";

export const listenModule: ModuleDef = {
  id: "listen",
  title: "Listen",

  routes: [
    {
      method: "GET",
      paths: ["/api/listen/status"],
      async handle({ res }) {
        sendJson(res, 200, {
          configured: geminiApiKey() !== null,
          models: configuredModels(),
          maxAudioBytes: MAX_AUDIO_BYTES,
        });
      },
    },
    {
      method: "POST",
      paths: ["/api/listen/suggest"],
      async handle({ req, res }) {
        let raw: unknown;
        try {
          raw = await readBody(req, {
            maxBytes: MAX_LISTEN_BODY_BYTES,
            strictJson: true,
          });
        } catch (err) {
          if (err instanceof BodyTooLargeError) {
            sendPayloadTooLarge(
              res,
              req,
              "Recording is too large — keep clips under a minute."
            );
            return;
          }
          if (err instanceof InvalidJsonError) {
            sendJson(res, 400, { error: "Expected a JSON request body." });
            return;
          }
          throw err;
        }

        const body = (raw && typeof raw === "object" ? raw : {}) as {
          audioBase64?: unknown;
          mimeType?: unknown;
          tone?: unknown;
          recentOpeners?: unknown;
          previousHeard?: unknown;
          dislikedOpeners?: unknown;
          cooldownOpeners?: unknown;
          userPersona?: unknown;
        };

        const validated = validateAudioInput(body.audioBase64, body.mimeType);
        if (!validated.ok) {
          sendJson(res, validated.status, { error: validated.error });
          return;
        }

        const ac = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        res.on("close", onClose);

        try {
          const result = await suggestFromAudio(
            {
              audioBase64: validated.data,
              mimeType: validated.mimeType,
              tone: asListenTone(body.tone),
              recentOpeners: sanitizeRecentOpeners(body.recentOpeners),
              previousHeard: sanitizePreviousHeard(body.previousHeard),
              dislikedOpeners: sanitizeDislikedOpeners(body.dislikedOpeners),
              cooldownOpeners: sanitizeCooldownOpeners(body.cooldownOpeners),
              userPersona: sanitizeUserPersona(body.userPersona),
            },
            { signal: ac.signal }
          );
          if (ac.signal.aborted || res.writableEnded || res.destroyed) return;
          sendJson(res, 200, result);
        } catch (err) {
          if (ac.signal.aborted || res.writableEnded || res.destroyed) return;
          if (err instanceof ListenUpstreamError) {
            sendJson(res, err.status, { error: err.message });
            return;
          }
          throw err;
        } finally {
          res.off("close", onClose);
        }
      },
    },
  ],
};
