/*!
 * audio-to-midi.js - audio (file or recorded tab) -> MIDI, fully inside the browser. No server, no Python.
 *
 * The note detector is Spotify's "Basic Pitch" (ICASSP 2022), model files in models/basic-pitch/ and the post-processing code
 * below are taken from @spotify/basic-pitch 1.0.1 (Apache License 2.0, Copyright 2022 Spotify AB), adapted to plain browser JS:
 * no bundler, uses the global `tf` from lib/tf.min.js (TensorFlow.js 3.21, Apache-2.0, Google LLC).
 * Changes: tensors are disposed after every window (the original leaks memory on long files), the pitch-bend output is not used,
 * the slow "melodia" pass is off, thresholds are tuned for piano, velocities are normalised per piece.
 *
 * Basic Pitch is a small general-purpose model. For clean SOLO PIANO it is good, but a piano-specific model (e.g. Transkun)
 * is more accurate on dense, fast or pedal-heavy music.
 *
 * API:  const r = await AudioToMidi.transcribe(arrayBufferOfAudioFile, { sensitivity: "normal", onProgress(p, text) {} });
 *       r.midi -> ArrayBuffer (.mid)   r.notes -> [{midi,time,duration,velocity}]
 */
(function () {
  "use strict";
  const BASE = (document.currentScript && document.currentScript.src) ? new URL(".", document.currentScript.src).href : "./";
  const TF_URL = new URL("lib/tf.min.js", BASE).href, MODEL_URL = new URL("models/basic-pitch/model.json", BASE).href;
  const SAMPLE_RATE = 22050;
  const OUT = { frames: "Identity_1", onsets: "Identity_2" };

  // ------------------------------------------------------------------ post-processing (from @spotify/basic-pitch, Apache-2.0)
    const MIDI_OFFSET = 21;
    const AUDIO_SAMPLE_RATE = 22050;
    const AUDIO_WINDOW_LENGTH = 2;
    const FFT_HOP = 256;
    const ANNOTATIONS_FPS = Math.floor(AUDIO_SAMPLE_RATE / FFT_HOP);
    const ANNOT_N_FRAMES = ANNOTATIONS_FPS * AUDIO_WINDOW_LENGTH;
    const AUDIO_N_SAMPLES = AUDIO_SAMPLE_RATE * AUDIO_WINDOW_LENGTH - FFT_HOP;
    const WINDOW_OFFSET = (FFT_HOP / AUDIO_SAMPLE_RATE) * (ANNOT_N_FRAMES - AUDIO_N_SAMPLES / FFT_HOP) +
        0.0018;
    const MAX_FREQ_IDX = 87;
    const CONTOURS_BINS_PER_SEMITONE = 3;
    const ANNOTATIONS_BASE_FREQUENCY = 27.5;
    const ANNOTATIONS_N_SEMITONES = 88;
    const N_FREQ_BINS_CONTOURS = ANNOTATIONS_N_SEMITONES * CONTOURS_BINS_PER_SEMITONE;
    const hzToMidi = (hz) => 12 * (Math.log2(hz) - Math.log2(440.0)) + 69;
    const midiToHz = (midi) => 440.0 * 2.0 ** ((midi - 69.0) / 12.0);
    const modelFrameToTime = (frame) => (frame * FFT_HOP) / AUDIO_SAMPLE_RATE -
        WINDOW_OFFSET * Math.floor(frame / ANNOT_N_FRAMES);
    function argMax(arr) {
        return arr.length === 0
            ? null
            : arr.reduce((maxIndex, currentValue, index) => arr[maxIndex] > currentValue ? maxIndex : index, -1);
    }
    const argMaxAxis1 = (arr) => arr.map(row => argMax(row));
    function whereGreaterThanAxis1(arr2d, threshold) {
        const outputX = [];
        const outputY = [];
        for (let i = 0; i < arr2d.length; i++) {
            for (let j = 0; j < arr2d[i].length; j++) {
                if (arr2d[i][j] > threshold) {
                    outputX.push(i);
                    outputY.push(j);
                }
            }
        }
        return [outputX, outputY];
    }
    function meanStdDev(array) {
        const [sum, sumSquared, count] = array.reduce((prev, row) => {
            const [rowSum, rowSumsSquared, rowCount] = row.reduce((p, value) => [p[0] + value, p[1] + value * value, p[2] + 1], [0, 0, 0]);
            return [prev[0] + rowSum, prev[1] + rowSumsSquared, prev[2] + rowCount];
        }, [0, 0, 0]);
        const mean = sum / count;
        const std = Math.sqrt((1 / (count - 1)) * (sumSquared - (sum * sum) / count));
        return [mean, std];
    }
    function globalMax(array) {
        return array.reduce((prev, row) => Math.max(prev, ...row), 0);
    }
    function min3dForAxis0(array) {
        const minArray = array[0].map(v => v.slice());
        for (let x = 1; x < array.length; ++x) {
            for (let y = 0; y < array[0].length; ++y) {
                for (let z = 0; z < array[0][0].length; ++z) {
                    minArray[y][z] = Math.min(minArray[y][z], array[x][y][z]);
                }
            }
        }
        return minArray;
    }
    function argRelMax(array, order = 1) {
        const result = [];
        for (let col = 0; col < array[0].length; ++col) {
            for (let row = 0; row < array.length; ++row) {
                let isRelMax = true;
                for (let comparisonRow = Math.max(0, row - order); isRelMax && comparisonRow <= Math.min(array.length - 1, row + order); ++comparisonRow) {
                    if (comparisonRow !== row) {
                        isRelMax = isRelMax && array[row][col] > array[comparisonRow][col];
                    }
                }
                if (isRelMax) {
                    result.push([row, col]);
                }
            }
        }
        return result;
    }
    function max3dForAxis0(array) {
        const maxArray = array[0].map(v => v.slice());
        for (let x = 1; x < array.length; ++x) {
            for (let y = 0; y < array[0].length; ++y) {
                for (let z = 0; z < array[0][0].length; ++z) {
                    maxArray[y][z] = Math.max(maxArray[y][z], array[x][y][z]);
                }
            }
        }
        return maxArray;
    }
    function isNotNull(t) {
        return t !== null;
    }
    function constrainFrequency(onsets, frames, maxFreq, minFreq) {
        if (maxFreq) {
            const maxFreqIdx = hzToMidi(maxFreq) - MIDI_OFFSET;
            for (let i = 0; i < onsets.length; i++) {
                onsets[i].fill(0, maxFreqIdx);
            }
            for (let i = 0; i < frames.length; i++) {
                frames[i].fill(0, maxFreqIdx);
            }
        }
        if (minFreq) {
            const minFreqIdx = hzToMidi(minFreq) - MIDI_OFFSET;
            for (let i = 0; i < onsets.length; i++) {
                onsets[i].fill(0, 0, minFreqIdx);
            }
            for (let i = 0; i < frames.length; i++) {
                frames[i].fill(0, 0, minFreqIdx);
            }
        }
    }
    function getInferredOnsets(onsets, frames, nDiff = 2) {
        const diffs = Array.from(Array(nDiff).keys())
            .map(n => n + 1)
            .map(n => {
            const framesAppended = Array(n)
                .fill(Array(frames[0].length).fill(0))
                .concat(frames);
            const nPlus = framesAppended.slice(n);
            const minusN = framesAppended.slice(0, -n);
            if (nPlus.length !== minusN.length) {
                throw new Error(`nPlus length !== minusN length: ${nPlus.length} !== ${minusN.length}`);
            }
            return nPlus.map((row, r) => row.map((v, c) => v - minusN[r][c]));
        });
        let frameDiff = min3dForAxis0(diffs);
        frameDiff = frameDiff.map(row => row.map(v => Math.max(v, 0)));
        frameDiff = frameDiff.map((row, r) => (r < nDiff ? row.fill(0) : row));
        const onsetMax = globalMax(onsets);
        const frameDiffMax = globalMax(frameDiff);
        frameDiff = frameDiff.map(row => row.map(v => (onsetMax * v) / frameDiffMax));
        return max3dForAxis0([onsets, frameDiff]);
    }
    function outputToNotesPoly(frames, onsets, onsetThresh = 0.5, frameThresh = 0.3, minNoteLen = 5, inferOnsets = true, maxFreq = null, minFreq = null, melodiaTrick = true, energyTolerance = 11) {
        let inferredFrameThresh = frameThresh;
        if (inferredFrameThresh === null) {
            const [mean, std] = meanStdDev(frames);
            inferredFrameThresh = mean + std;
        }
        const nFrames = frames.length;
        constrainFrequency(onsets, frames, maxFreq, minFreq);
        let inferredOnsets = onsets;
        if (inferOnsets) {
            inferredOnsets = getInferredOnsets(onsets, frames);
        }
        const peakThresholdMatrix = inferredOnsets.map(o => o.map(() => 0));
        argRelMax(inferredOnsets).forEach(([row, col]) => {
            peakThresholdMatrix[row][col] = inferredOnsets[row][col];
        });
        const [noteStarts, freqIdxs] = whereGreaterThanAxis1(peakThresholdMatrix, onsetThresh);
        noteStarts.reverse();
        freqIdxs.reverse();
        const remainingEnergy = frames.map(frame => frame.slice());
        const noteEvents = noteStarts
            .map((noteStartIdx, idx) => {
            const freqIdx = freqIdxs[idx];
            if (noteStartIdx >= nFrames - 1) {
                return null;
            }
            let i = noteStartIdx + 1;
            let k = 0;
            while (i < nFrames - 1 && k < energyTolerance) {
                if (remainingEnergy[i][freqIdx] < inferredFrameThresh) {
                    k += 1;
                }
                else {
                    k = 0;
                }
                i += 1;
            }
            i -= k;
            if (i - noteStartIdx <= minNoteLen) {
                return null;
            }
            for (let j = noteStartIdx; j < i; ++j) {
                remainingEnergy[j][freqIdx] = 0;
                if (freqIdx < MAX_FREQ_IDX) {
                    remainingEnergy[j][freqIdx + 1] = 0;
                }
                if (freqIdx > 0) {
                    remainingEnergy[j][freqIdx - 1] = 0;
                }
            }
            const amplitude = frames
                .slice(noteStartIdx, i)
                .reduce((prev, row) => prev + row[freqIdx], 0) /
                (i - noteStartIdx);
            return {
                startFrame: noteStartIdx,
                durationFrames: i - noteStartIdx,
                pitchMidi: freqIdx + MIDI_OFFSET,
                amplitude: amplitude,
            };
        })
            .filter(isNotNull);
        if (melodiaTrick === true) {
            while (globalMax(remainingEnergy) > inferredFrameThresh) {
                const [iMid, freqIdx] = remainingEnergy.reduce((prevCoord, currRow, rowIdx) => {
                    const colMaxIdx = argMax(currRow);
                    return currRow[colMaxIdx] >
                        remainingEnergy[prevCoord[0]][prevCoord[1]]
                        ? [rowIdx, colMaxIdx]
                        : prevCoord;
                }, [0, 0]);
                remainingEnergy[iMid][freqIdx] = 0;
                let i = iMid + 1;
                let k = 0;
                while (i < nFrames - 1 && k < energyTolerance) {
                    if (remainingEnergy[i][freqIdx] < inferredFrameThresh) {
                        k += 1;
                    }
                    else {
                        k = 0;
                    }
                    remainingEnergy[i][freqIdx] = 0;
                    if (freqIdx < MAX_FREQ_IDX) {
                        remainingEnergy[i][freqIdx + 1] = 0;
                    }
                    if (freqIdx > 0) {
                        remainingEnergy[i][freqIdx - 1] = 0;
                    }
                    i += 1;
                }
                const iEnd = i - 1 - k;
                i = iMid - 1;
                k = 0;
                while (i > 0 && k < energyTolerance) {
                    if (remainingEnergy[i][freqIdx] < inferredFrameThresh) {
                        k += 1;
                    }
                    else {
                        k = 0;
                    }
                    remainingEnergy[i][freqIdx] = 0;
                    if (freqIdx < MAX_FREQ_IDX) {
                        remainingEnergy[i][freqIdx + 1] = 0;
                    }
                    if (freqIdx > 0) {
                        remainingEnergy[i][freqIdx - 1] = 0;
                    }
                    i -= 1;
                }
                const iStart = i + 1 + k;
                if (iStart < 0) {
                    throw new Error(`iStart is not positive! value: ${iStart}`);
                }
                if (iEnd >= nFrames) {
                    throw new Error(`iEnd is past end of times. (iEnd, times.length): (${iEnd}, ${nFrames})`);
                }
                const amplitude = frames.slice(iStart, iEnd).reduce((sum, row) => sum + row[freqIdx], 0) /
                    (iEnd - iStart);
                if (iEnd - iStart <= minNoteLen) {
                    continue;
                }
                noteEvents.push({
                    startFrame: iStart,
                    durationFrames: iEnd - iStart,
                    pitchMidi: freqIdx + MIDI_OFFSET,
                    amplitude: amplitude,
                });
            }
        }
        return noteEvents;
    }
    const gaussian = (M, std) => Array.from(Array(M).keys()).map(n => Math.exp((-1 * (n - (M - 1) / 2) ** 2) / (2 * std ** 2)));
    const midiPitchToContourBin = (pitchMidi) => 12.0 *
        CONTOURS_BINS_PER_SEMITONE *
        Math.log2(midiToHz(pitchMidi) / ANNOTATIONS_BASE_FREQUENCY);
    function addPitchBendsToNoteEvents(contours, notes, nBinsTolerance = 25) {
        const windowLength = nBinsTolerance * 2 + 1;
        const freqGaussian = gaussian(windowLength, 5);
        return notes.map(note => {
            const freqIdx = Math.floor(Math.round(midiPitchToContourBin(note.pitchMidi)));
            const freqStartIdx = Math.max(freqIdx - nBinsTolerance, 0);
            const freqEndIdx = Math.min(N_FREQ_BINS_CONTOURS, freqIdx + nBinsTolerance + 1);
            const freqGuassianSubMatrix = freqGaussian.slice(Math.max(0, nBinsTolerance - freqIdx), windowLength -
                Math.max(0, freqIdx - (N_FREQ_BINS_CONTOURS - nBinsTolerance - 1)));
            const pitchBendSubmatrix = contours
                .slice(note.startFrame, note.startFrame + note.durationFrames)
                .map(d => d
                .slice(freqStartIdx, freqEndIdx)
                .map((v, col) => v * freqGuassianSubMatrix[col]));
            const pbShift = nBinsTolerance - Math.max(0, nBinsTolerance - freqIdx);
            const bends = argMaxAxis1(pitchBendSubmatrix).map(v => v - pbShift);
            return Object.assign(Object.assign({}, note), { pitchBends: bends });
        });
    }
    const noteFramesToTime = (notes) => notes.map(note => {
        return {
            pitchMidi: note.pitchMidi,
            amplitude: note.amplitude,
            pitchBends: note.pitchBends,
            startTimeSeconds: modelFrameToTime(note.startFrame),
            durationSeconds: modelFrameToTime(note.startFrame + note.durationFrames) -
                modelFrameToTime(note.startFrame),
        };
    });

  // window layout of the network (same numbers as in @spotify/basic-pitch)
  const N_OVERLAPPING_FRAMES = 30, N_OVERLAP_OVER_2 = N_OVERLAPPING_FRAMES / 2;
  const OVERLAP_LENGTH_FRAMES = N_OVERLAPPING_FRAMES * FFT_HOP, HOP_SIZE = AUDIO_N_SAMPLES - OVERLAP_LENGTH_FRAMES;

  // ------------------------------------------------------------------ loading
  let tfPromise = null, modelPromise = null;
  function loadTf() {
    if (window.tf) return Promise.resolve(window.tf);
    if (!tfPromise) tfPromise = new Promise((res, rej) => {
      const s = document.createElement("script"); s.src = TF_URL;
      s.onload = () => res(window.tf); s.onerror = () => { tfPromise = null; rej(new Error("Could not load " + TF_URL)); };
      document.head.appendChild(s);
    });
    return tfPromise;
  }
  async function getModel() {
    const tf = await loadTf();
    if (!modelPromise) modelPromise = (async () => {
      try { await tf.setBackend("webgl"); } catch (e) { await tf.setBackend("cpu"); }
      await tf.ready();
      return tf.loadGraphModel(MODEL_URL);
    })().catch((e) => { modelPromise = null; throw e; });
    return modelPromise;
  }

  // ------------------------------------------------------------------ audio -> mono Float32 @ 22050 Hz
  async function toMono22k(arrayBuffer) {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ac = new AC();
    let buf;
    try { buf = await ac.decodeAudioData(arrayBuffer.slice(0)); } finally { if (ac.close) ac.close(); }
    const len = Math.max(1, Math.ceil(buf.duration * SAMPLE_RATE));
    const oc = new OfflineAudioContext(1, len, SAMPLE_RATE);          // resamples and mixes down to mono
    const src = oc.createBufferSource(); src.buffer = buf; src.connect(oc.destination); src.start();
    const out = await oc.startRendering();
    return out.getChannelData(0);
  }

  // ------------------------------------------------------------------ the network, window by window
  async function runModel(audio, onProgress) {
    const tf = await loadTf(), model = await getModel();
    const frames = [], onsets = [];
    const padded = tf.concat1d([tf.zeros([OVERLAP_LENGTH_FRAMES / 2], "float32"), tf.tensor(audio)]);
    const input = tf.tidy(() => tf.expandDims(tf.signal.frame(padded, AUDIO_N_SAMPLES, HOP_SIZE, true, 0), -1));
    padded.dispose();
    const nWin = input.shape[0], nOutFramesOriginal = Math.floor(audio.length * (ANNOTATIONS_FPS / SAMPLE_RATE));
    const unwrap = (t) => { const s = t.slice([0, N_OVERLAP_OVER_2, 0], [-1, t.shape[1] - 2 * N_OVERLAP_OVER_2, -1]); return s.reshape([s.shape[0] * s.shape[1], s.shape[2]]); };
    let done = 0;
    try {
      for (let i = 0; i < nWin; i++) {
        onProgress && onProgress(i / nWin);
        const res = tf.tidy(() => { const r = model.execute(tf.slice(input, i, 1), [OUT.frames, OUT.onsets]); return [unwrap(r[0]), unwrap(r[1])]; });
        let [f, o] = res;
        const got = f.shape[0];
        if (done < nOutFramesOriginal) {
          if (got + done >= nOutFramesOriginal) { const keep = nOutFramesOriginal - done; const f2 = f.slice([0, 0], [keep, -1]), o2 = o.slice([0, 0], [keep, -1]); f.dispose(); o.dispose(); f = f2; o = o2; }
          const fa = await f.array(), oa = await o.array();
          for (let k = 0; k < fa.length; k++) { frames.push(fa[k]); onsets.push(oa[k]); }
        }
        done += got; f.dispose(); o.dispose();
        await tf.nextFrame();                                            // keep the page responsive
      }
    } finally { input.dispose(); }
    onProgress && onProgress(1);
    return { frames, onsets };
  }

  const SENS = { low: [0.55, 0.32, 9], normal: [0.42, 0.26, 7], high: [0.3, 0.2, 6] };   // onset threshold, frame threshold, min note frames

  // A loud note makes the network "hear" its overtones as quiet extra notes at the same moment (octave, octave+fifth, 2 octaves, +major
  // third...). Real octave doublings are about as loud as the note below, so only clearly weaker (< 55 %) simultaneous notes at a
  // harmonic interval above a stronger one are dropped.
  const HARMONIC_INTERVALS = new Set([12, 19, 24, 28, 31, 34, 36]);
  function cleanHarmonics(notes) {
    const drop = new Uint8Array(notes.length);
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      for (let j = i - 1; j >= 0 && n.startTimeSeconds - notes[j].startTimeSeconds <= 0.06; j--) {
        const l = notes[j];
        if (HARMONIC_INTERVALS.has(n.pitchMidi - l.pitchMidi) && n.amplitude < 0.55 * l.amplitude) { drop[i] = 1; break; }
      }
      if (!drop[i]) for (let j = i + 1; j < notes.length && notes[j].startTimeSeconds - n.startTimeSeconds <= 0.06; j++) {
        const l = notes[j];                                              // (a lower note that sorted after it because it started slightly later)
        if (HARMONIC_INTERVALS.has(n.pitchMidi - l.pitchMidi) && n.amplitude < 0.55 * l.amplitude) { drop[i] = 1; break; }
      }
    }
    return notes.filter((_, i) => !drop[i]);
  }

  // notes -> MIDI file (uses the global Midi class of @tonejs/midi that the player already loads)
  function notesToMidi(notes, MidiClass) {
    const M = MidiClass || window.Midi;
    const midi = new M(), track = midi.addTrack();
    const amps = notes.map((n) => n.amplitude).sort((a, b) => a - b), ref = amps.length ? Math.max(0.05, amps[Math.floor(amps.length * 0.9)]) : 1;
    const out = [];
    for (const n of notes) {
      const v = Math.max(0.2, Math.min(1, 0.3 + 0.7 * (n.amplitude / ref)));
      track.addNote({ midi: n.pitchMidi, time: n.startTimeSeconds, duration: Math.max(0.03, n.durationSeconds), velocity: v });
      out.push({ midi: n.pitchMidi, time: n.startTimeSeconds, duration: n.durationSeconds, velocity: v });
    }
    const arr = midi.toArray();
    return { midi: arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength), notes: out };
  }

  async function transcribe(arrayBuffer, opts) {
    opts = opts || {};
    const say = (p, t) => opts.onProgress && opts.onProgress(p, t);
    say(0, "Decoding audio...");
    const audio = await toMono22k(arrayBuffer);
    if (audio.length < SAMPLE_RATE) throw new Error("The audio is shorter than 1 second.");
    say(0, "Loading the model...");
    await getModel();
    const { frames, onsets } = await runModel(audio, (p) => say(p, "Listening... " + Math.round(p * 100) + "%"));
    say(1, "Finding the notes...");
    await new Promise((r) => setTimeout(r, 0));
    const [onT, frT, minLen] = SENS[opts.sensitivity] || SENS.normal;
    const ev = outputToNotesPoly(frames, onsets, onT, frT, minLen, true, null, null, false);   // melodia pass off: it is very slow on long pieces
    const notes = noteFramesToTime(ev).filter((n) => n.pitchMidi >= 21 && n.pitchMidi <= 108).sort((a, b) => a.startTimeSeconds - b.startTimeSeconds || a.pitchMidi - b.pitchMidi);
    const cleaned = opts.cleanHarmonics === false ? notes : cleanHarmonics(notes);
    notes.length = 0; Array.prototype.push.apply(notes, cleaned);
    if (!notes.length) throw new Error("No notes found (is this solo piano, and is the audio loud enough?).");
    const r = notesToMidi(notes, opts.MidiClass);
    say(1, "Done: " + notes.length + " notes");
    return r;
  }

  window.AudioToMidi = { transcribe, notesToMidi, cleanHarmonics, _internals: { outputToNotesPoly, noteFramesToTime, runModel, getModel, toMono22k } };
})();
