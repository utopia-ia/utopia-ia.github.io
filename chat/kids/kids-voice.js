// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The voice of Elffuss Kids: Fus listens once and reads its answer aloud, sentence by sentence.
//
// Listening: the microphone opens inside the child's tap (an iPad grants the microphone and starts sound only from a
// tap, and nothing after its awaits), the chat's endpointer (voice-core.js) ends what was said after a pause, and the
// chat's Whisper (media-tools transcribe, language fixed to Spanish: Whisper without a language writes English)
// turns it into words in this browser. Nothing of the audio leaves the device.
//
// Reading: the chat's voice (owner decision 2026-11-28: «la del chat hasta que elija otra»). On a phone or tablet the
// chat reads with the device's own voice (speechSynthesis, Spain's Spanish), so Fus does too; each sentence is one
// utterance, so the screen can light the sentence being said.

import { createEndpointer, resampleTo16k, isHallucination } from '../voice-core.js';

const MIC = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } };

/**
 * Split text into sentences that can be read one by one, punctuation and Spanish opening marks («¡», «¿») kept: the
 * same cut as the answer streaming in (sentenceStream), so «Otra vez» and Mis cosas read what was read the first time.
 */
export function sentences(text) {
  const ss = sentenceStream();
  return [...ss.push(`${String(text).replace(/\s+/g, ' ').trim()} `), ...ss.end()];
}

/** Pulls whole sentences out of a token stream: push(tok) → [new sentences]; end() → the rest. */
export function sentenceStream() {
  let buf = '';
  return {
    push(tok) {
      buf += tok;
      const out = [];
      for (;;) {
        const m = /[.!?…]+["»”)]?(?=\s)|\n/.exec(buf);
        if (!m) break;
        const s = buf.slice(0, m.index + m[0].length).trim();
        buf = buf.slice(m.index + m[0].length);
        if (s) out.push(s);
      }
      return out;
    },
    end() {
      const s = buf.trim();
      buf = '';
      return s ? [s] : [];
    },
  };
}

/**
 * @param {{ transcribe: (samples: Float32Array, o: {language: 'es', signal?: AbortSignal}) => Promise<{text?: string, error?: string, reason?: string}> }} hooks
 */
export function createKidsVoice(hooks) {
  let ac = null;
  const coarse = () => !!globalThis.matchMedia?.('(pointer: coarse)').matches;

  function context() {
    if (!ac || ac.state === 'closed') {
      const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
      ac = new Ctx();
    }
    return ac;
  }

  // ---------------- reading aloud
  const synth = () => globalThis.speechSynthesis;
  function spanishVoice() {
    const all = synth()?.getVoices?.() || [];
    const es = all.filter((v) => (v.lang || '').replace('_', '-') === 'es-ES');
    return es.find((v) => /m[oó]nica/i.test(v.name)) || es.find((v) => v.localService) || es[0] || all.find((v) => (v.lang || '').startsWith('es')) || null;
  }
  /** From a tap: a silent utterance, so the device lets later ones speak (Safari on an iPad). */
  function unlockSpeech() {
    try {
      const u = new SpeechSynthesisUtterance('');
      u.volume = 0;
      synth()?.speak(u);
    } catch {
      /* no voice here */
    }
  }

  /**
   * A reader that says sentences in order as they are given. onSay(i) when sentence i starts; onDone() when the
   * last one given before end() has been said, or stop() was called.
   */
  function reader({ onSay = () => {}, onDone = () => {}, rate = 1 } = {}) {
    const queue = [];
    let i = 0, speaking = false, ended = false, stopped = false;
    const v = spanishVoice();
    const next = () => {
      if (stopped || speaking) return;
      if (i >= queue.length) {
        if (ended) {
          stopped = true;
          onDone();
        }
        return;
      }
      const k = i++;
      speaking = true;
      const u = new SpeechSynthesisUtterance(queue[k]);
      u.lang = 'es-ES';
      if (v) u.voice = v;
      u.rate = rate;
      u.onstart = () => onSay(k);
      const after = () => {
        speaking = false;
        next();
      };
      u.onend = after;
      u.onerror = after;
      try {
        synth().speak(u);
      } catch {
        after();
      }
    };
    return {
      push(s) {
        if (stopped) return;
        queue.push(s);
        next();
      },
      end() {
        ended = true;
        next();
      },
      stop() {
        if (stopped) return;
        stopped = true;
        try {
          synth()?.cancel();
        } catch {
          /* — */
        }
        onDone();
      },
      get count() {
        return queue.length;
      },
    };
  }

  // ---------------- listening
  /**
   * Call from the tap itself. Resolves {text} (what was said), {text: ''} (nothing heard), or rejects with
   * {code: 'mic-denied'|'no-audio'|'asr'}; onPhase('escuchando'|'pensando') as it goes; stop() ends what is being said.
   */
  function listen({ onPhase = () => {}, signal, quietMs = 8000, silenceMs = 1200 } = {}) {
    const ctx = context();
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    unlockSpeech();
    let micP;
    try {
      micP = navigator.mediaDevices.getUserMedia(MIC);
    } catch (e) {
      micP = Promise.reject(e);
    }
    let finish = null;
    let stream = null, node = null, src = null, mute = null, timer = 0;
    const ep = createEndpointer({ silenceMs, maxMs: 15000 });
    const done = new Promise((resolve, reject) => {
      const close = () => {
        clearTimeout(timer);
        try {
          node?.disconnect();
          src?.disconnect();
          mute?.disconnect();
        } catch {
          /* gone */
        }
        if (node?.port) node.port.onmessage = null;
        stream?.getTracks().forEach((t) => t.stop());
      };
      let settled = false;
      finish = async (audio) => {
        if (settled) return;
        settled = true;
        close();
        if (!audio) return resolve({ text: '' });
        onPhase('pensando');
        try {
          const r = await hooks.transcribe(audio, { language: 'es', signal });
          if (r?.error != null || r?.reason) return reject(Object.assign(new Error(r.error || r.reason), { code: r.reason === 'denied' ? 'asr-missing' : 'asr' }));
          const text = String(r?.text || '').trim();
          resolve({ text: !text || isHallucination(text) ? '' : text });
        } catch (e) {
          reject(e?.name === 'AbortError' ? e : Object.assign(new Error('asr'), { code: 'asr' }));
        }
      };
      signal?.addEventListener('abort', () => {
        if (settled) return;
        settled = true;
        close();
        reject(Object.assign(new Error('stopped'), { name: 'AbortError' }));
      }, { once: true });
      micP.then(async (s) => {
        stream = s;
        if (settled) return close();
        if (ctx.state !== 'running') await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
        src = ctx.createMediaStreamSource(s);
        const onSamples = (x) => {
          for (const ev of ep.push(resampleTo16k(x, ctx.sampleRate))) if (ev.type === 'end') finish(ev.audio);
        };
        try {
          ctx.kidsWorklet ||= ctx.audioWorklet.addModule(new URL('../voice-worklet.js', import.meta.url));
          await ctx.kidsWorklet;
          node = new AudioWorkletNode(ctx, 'voice-capture');
          node.port.onmessage = (e) => onSamples(e.data);
        } catch {
          node = ctx.createScriptProcessor(1024, 1, 1);
          node.onaudioprocess = (e) => onSamples(e.inputBuffer.getChannelData(0).slice(0));
        }
        src.connect(node);
        mute = ctx.createGain();
        mute.gain.value = 0;
        node.connect(mute);
        mute.connect(ctx.destination);
        onPhase('escuchando');
        // Nothing said for a while: «No te he oído bien».
        timer = setTimeout(() => !ep.speaking && finish(null), quietMs);
      }, (err) => {
        if (settled) return;
        settled = true;
        reject(Object.assign(new Error('mic'), { code: err?.name === 'NotAllowedError' || err?.name === 'SecurityError' ? 'mic-denied' : 'no-audio' }));
      });
    });
    return {
      done,
      /** End now: what was said so far is used (a second tap on Fus). */
      stop: () => finish?.(ep.end()?.audio ?? null),
      level: () => ep.level,
    };
  }

  return { listen, reader, unlockSpeech, sentences, coarse };
}
